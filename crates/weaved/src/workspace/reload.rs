//! Scoped reload: passive observation, approval-bound preparation and one
//! atomic admission before switching the selected resources.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures_util::future::{BoxFuture, join_all};
use sha2::{Digest, Sha256};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::mcp::McpServerState;
use sigil_protocol::rpc::reload::{
  REASON_RELOAD_REVISION_CHANGED, ReloadCommitParams, ReloadCommitResult, ReloadComponent,
  ReloadOutcome, ReloadOutcomeComponent, ReloadPreviewParams, ReloadPreviewResult, ReloadStatus,
};
use sigil_protocol::rpc::shared::REASON_TASK_FAILED;
use sigil_protocol::rpc::workspace::WorkspaceStatus;

use super::usage::{Fence, Gate, Resource, busy};
use super::*;
use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode};
use crate::shell::LinkContext;

pub(crate) fn run(
  task: StreamTask,
  link: LinkContext,
  registry: Arc<Registry>,
  mcp: Arc<McpRuntime>,
  lsp: Arc<LspRuntime>,
  commit: bool,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    match request(task, link, Runtime { registry, mcp, lsp }, commit).await {
      Ok(result) => Terminal::Ok(result),
      Err(error) => Terminal::Err(error),
    }
  })
}

#[derive(Clone)]
struct Runtime {
  registry: Arc<Registry>,
  mcp: Arc<McpRuntime>,
  lsp: Arc<LspRuntime>,
}

async fn request(
  task: StreamTask,
  link: LinkContext,
  runtime: Runtime,
  commit: bool,
) -> Result<Value, ProtocolError> {
  let StreamTask { request, stop, .. } = task;
  let (params, revision, wait_ms) = if commit {
    let params: ReloadCommitParams = decode(&request)?;
    if params.timeout_ms == Some(0) {
      return Err(invalid_params(
        "timeout_ms",
        "reload timeout must be positive",
      ));
    }
    (
      ReloadPreviewParams {
        workspace: params.workspace,
        component: params.component,
        server: params.server,
      },
      Some(params.revision),
      params.timeout_ms,
    )
  } else {
    (decode(&request)?, None, None)
  };
  let agent = request
    .agent
    .as_deref()
    .filter(|agent| !agent.is_empty())
    .ok_or_else(|| invalid_params("agent", "scoped reload requires an Agent identity"))?;
  let caller = link.users.identify(Some(agent));
  let budget = Duration::from_millis(
    wait_ms
      .unwrap_or(request.deadline_ms)
      .min(request.deadline_ms),
  );
  let remaining = || budget.saturating_sub(link.received.elapsed());
  let plan = {
    let registry = Arc::clone(&runtime.registry);
    let mut read =
      tokio::task::spawn_blocking(move || Plan::read(&registry, &request, params, caller));
    tokio::select! {
      biased;
      () = stop.stopped() => return Err(cancelled("cancelled")),
      () = tokio::time::sleep(remaining()) => return Err(deadline_error(budget)),
      plan = &mut read => plan.map_err(task_failed)??,
    }
  };
  let Some(revision) = revision else {
    return serde_json::to_value(plan.inspect(&runtime, None)?.0.preview).map_err(encode_failed);
  };

  // Drain already-admitted work without owning an exclusive fence. A turn
  // finishing on the same resident interpreter does not change its approval.
  let waiting = async {
    let mut changed = plan.gate.subscribe();
    loop {
      let (snapshot, _) = plan.inspect(&runtime, None)?;
      if snapshot.preview.revision != revision {
        return Err(revision_changed());
      }
      if !snapshot.busy {
        return Ok(());
      }
      if let Some(activity) = &snapshot.activity {
        tokio::select! { _ = changed.changed() => (), () = activity.drained() => () }
      } else {
        let _ = changed.changed().await;
      }
    }
  };
  tokio::select! {
    biased;
    () = stop.stopped() => return Err(cancelled("cancelled")),
    () = tokio::time::sleep(remaining()) => return Err(busy()),
    ready = waiting => ready?,
  }
  // Environment preparation does not exclude ordinary work. Recheck the
  // approved resources under the admission lock before installing anything.
  let preparation = plan.gate.prepare(&plan.selection)?;
  let plan = Arc::new(plan);
  let mut prepared = tokio::task::spawn_blocking({
    let plan = Arc::clone(&plan);
    let registry = Arc::clone(&runtime.registry);
    let received = link.received;
    move || {
      let environment = plan.prepare_environment(&registry, received, budget)?;
      Ok::<_, ProtocolError>((preparation, environment))
    }
  });
  let (preparation, environment) = tokio::select! {
    biased;
    () = stop.stopped() => return Err(cancelled("cancelled")),
    () = tokio::time::sleep(remaining()) => return Err(deadline_error(budget)),
    environment = &mut prepared => environment.map_err(task_failed)??,
  };
  let (snapshot, fence) = plan.inspect(&runtime, Some(&revision))?;
  let fence = fence.expect("successful commit passed final admission");
  drop(preparation);

  // Keep the one correlated answer until the accepted operation settles.
  // Dropping the link's request task no longer cancels accepted work.
  let result = tokio::spawn(plan.execute(runtime, link, snapshot, fence, environment))
    .await
    .map_err(task_failed)??;
  serde_json::to_value(result).map_err(encode_failed)
}

struct Plan {
  scope: Option<String>,
  registration: Option<String>,
  registration_number: Option<u64>,
  gate: Arc<Gate>,
  selection: Vec<Resource>,
  caller: Arc<usage::Consumer>,
  root: Option<PathBuf>,
  env_source: Option<EnvironmentSource>,
  direnv: Option<bool>,
  files: Vec<PathBuf>,
  fingerprint: [u8; 32],
  mcp: Option<McpReload>,
  lsp: LspPlan,
  named: Option<Vec<String>>,
}

#[derive(Default)]
struct LspPlan {
  names: Vec<String>,
  configs: Option<Vec<LspServer>>,
}

struct AcceptedFence {
  switch: Fence,
  _workspace: Option<WorkGuard>,
}

struct Snapshot {
  preview: ReloadPreviewResult,
  activity: Option<Arc<Activity>>,
  busy: bool,
  had_resident: bool,
}

impl Plan {
  fn read(
    registry: &Registry,
    request: &Request,
    params: ReloadPreviewParams,
    caller: Arc<usage::Consumer>,
  ) -> Result<Self, ProtocolError> {
    let ReloadPreviewParams {
      workspace: scope,
      component,
      server,
    } = params;
    let component = component.unwrap_or_default();
    let named_server = server.as_deref();
    if let Some(server) = named_server
      && (!matches!(component, ReloadComponent::Lsp | ReloadComponent::Mcp)
        || server.trim().is_empty()
        || server.contains('\0'))
    {
      return Err(invalid_params(
        "server",
        "server requires mcp or lsp and an exact nonempty name",
      ));
    }
    let all = component == ReloadComponent::All;
    let wants_mcp = all || component == ReloadComponent::Mcp;
    let wants_lsp = component == ReloadComponent::Lsp || all && scope.is_some();
    let wants_shell = all || component == ReloadComponent::Shell;
    let binding = scope
      .as_deref()
      .map(|name| {
        let expected = crate::exec::bound_registration(request, name)?;
        let bindings = registry.read();
        let current = binding(&bindings, name, expected)?;
        Ok::<_, ProtocolError>((
          current.registration_token.clone(),
          current.registration,
          current.path.clone(),
          current.direnv,
          Arc::clone(&current.usage),
          wants_mcp.then(|| current.mcp_workspace(name)),
          wants_lsp.then(|| {
            current
              .lsp
              .iter()
              .map(|entry| entry.name.clone())
              .collect::<Vec<_>>()
          }),
        ))
      })
      .transpose()?;
    let (registration, registration_number, root, direnv, gate, previous_mcp, previous_lsp, source) =
      match binding {
        Some((token, generation, root, direnv, gate, mcp, lsp)) => (
          Some(token),
          Some(generation),
          Some(root),
          direnv,
          gate,
          mcp,
          lsp,
          None,
        ),
        None => {
          if request
            .binding
            .as_ref()
            .is_some_and(|binding| binding.registration.is_some())
          {
            return Err(invalid_params(
              "workspace",
              "a workspace registration cannot bind a node reload",
            ));
          }
          crate::exec::check_result_binding(request, None)?;
          if component == ReloadComponent::Lsp {
            return Err(invalid_params(
              "component",
              "LSP is only available in a workspace",
            ));
          }
          let node = registry.node_read();
          (
            None,
            None,
            None,
            None,
            Arc::clone(&registry.node_usage),
            wants_mcp.then(|| descriptor(&node)),
            None,
            node.source.clone(),
          )
        }
      };
    let env_source = if all && root.is_some() {
      Some(if direnv == Some(false) {
        EnvironmentSource::Native
      } else {
        registry
          .environment
          .source()
          .map_err(|err| invalid_params("component", &err.to_string()))?
      })
    } else {
      None
    };
    let mut inputs = Inputs::default();
    let mcp = previous_mcp
      .map(|previous| {
        let servers = match (&root, &source) {
          (Some(root), _) => mcp::config::declared(inputs.json(root.join(".mcp.json"))?)?,
          (_, Some(file)) => {
            let bytes = inputs
              .read(file.clone())?
              .ok_or_else(|| unreadable(file, &std::io::ErrorKind::NotFound.into()))?;
            mcp::config::parse_node_bytes(file, &bytes)?
          }
          _ => previous.servers.clone(),
        };
        Ok::<_, ProtocolError>(McpReload {
          name: scope.clone(),
          current: McpWorkspace {
            servers,
            ..previous.clone()
          },
          previous,
        })
      })
      .transpose()?;
    let lsp = match (previous_lsp, &root) {
      (Some(mut names), Some(root)) => {
        let declared = lsp::reload_declarations(root, inputs.json(root.join(".lsp.json"))?)?;
        if let Some(name) = named_server {
          if !names.iter().any(|held| held == name)
            && !declared.servers.iter().any(|entry| entry.name == name)
            && !declared.disabled.contains(name)
          {
            return Err(invalid_params(
              "server",
              "no such LSP server in this workspace",
            ));
          }
          names = vec![name.to_owned()];
        } else {
          names.extend(declared.servers.iter().map(|entry| entry.name.clone()));
          names.sort_unstable();
          names.dedup();
        }
        LspPlan {
          names,
          configs: Some(declared.servers),
        }
      }
      _ => LspPlan::default(),
    };
    if let Some(reload) = &mcp
      && let Some(name) = named_server
      && !reload
        .previous
        .servers
        .iter()
        .chain(&reload.current.servers)
        .any(|entry| entry.name == name)
    {
      return Err(invalid_params("server", "no such MCP server in this scope"));
    }
    let mut selection = Vec::new();
    if all && scope.is_some() {
      selection.push(Resource::new(ReloadComponent::All, None));
    } else {
      if wants_mcp {
        selection.push(Resource::new(ReloadComponent::Mcp, named_server));
      }
      if wants_lsp {
        selection.push(Resource::new(ReloadComponent::Lsp, named_server));
      }
      if wants_shell {
        selection.push(Resource::new(ReloadComponent::Shell, Some(caller.name())));
      }
    }
    if let Some((root, source)) = root.as_ref().zip(env_source) {
      for file in attunement::watch_files(source) {
        inputs.read(root.join(file))?;
      }
    }
    let files = inputs.files;
    let fingerprint = inputs.hash.finalize().into();
    let plan = Self {
      scope,
      registration,
      registration_number,
      gate,
      selection,
      caller,
      root,
      env_source,
      direnv,
      files,
      fingerprint,
      mcp,
      lsp,
      named: server.map(|name| vec![name]),
    };
    plan.check_files()?;
    Ok(plan)
  }

  fn check_files(&self) -> Result<(), ProtocolError> {
    if fingerprint(&self.files)? != self.fingerprint {
      return Err(revision_changed());
    }
    // Root-marker applicability is configuration too, even when the text of
    // .lsp.json did not change during environment preparation.
    if let Some((root, configs)) = self.root.as_deref().zip(self.lsp.configs.as_ref())
      && lsp::observe(root)?.servers != *configs
    {
      return Err(revision_changed());
    }
    Ok(())
  }

  fn inspect(
    &self,
    runtime: &Runtime,
    commit: Option<&str>,
  ) -> Result<(Snapshot, Option<AcceptedFence>), ProtocolError> {
    // A workspace operation checks its generation and begins activity under a
    // registry read lock. Taking the write lock here includes that admission
    // in the same decision as exact resource claims and the replacement fence.
    if !self.caller.live() {
      return Err(cancelled("agent_released"));
    }
    let registry = &runtime.registry;
    let bindings = self.scope.as_ref().map(|_| registry.write());
    let current = match (&bindings, &self.scope) {
      (Some(bindings), Some(name)) => Some(binding(bindings, name, self.registration.as_deref())?),
      _ => None,
    };
    let activity = current
      .filter(|_| self.env_source.is_some())
      .map(|ws| Arc::clone(&ws.activity));
    let working = activity
      .as_ref()
      .is_some_and(|work| work.in_flight.load(Ordering::Acquire) != 0);
    let (snapshot, fence) = self
      .gate
      .inspect(&self.selection, self.caller.name(), |view| {
        let mut hash = Sha256::new();
        hash.update(self.gate.salt());
        hash.update(self.registration_number.unwrap_or_default().to_le_bytes());
        hash.update(self.fingerprint);
        if let Some(configs) = &self.lsp.configs {
          for config in configs.iter().filter(|config| {
            self
              .named
              .as_ref()
              .is_none_or(|names| names.contains(&config.name))
          }) {
            hash_field(&mut hash, config.name.as_bytes());
          }
        }
        for version in &view.versions {
          hash.update(version.to_le_bytes());
        }
        if let Some(mcp) = &self.mcp {
          runtime
            .mcp
            .reload_usage(&mcp.previous, self.named.as_deref(), view, &mut hash)?;
        }
        if self.lsp.configs.is_some()
          && let Some(name) = &self.scope
        {
          runtime
            .lsp
            .reload_usage(name, self.named.as_deref(), view, &mut hash)?;
        }
        let configuration = STANDARD.encode(hash.finalize_reset());
        let notify_agents = match current.map(|ws| &ws.state) {
          Some(WorkspaceState::Open { holders }) if self.env_source.is_some() => {
            holders.iter().cloned().collect::<Vec<_>>()
          }
          _ => Vec::new(),
        };
        hash.update(configuration.as_bytes());
        hash_field(&mut hash, self.caller.name().as_bytes());
        hash.update(self.caller.id().to_le_bytes());
        hash.update((self.selection.len() as u64).to_le_bytes());
        for resource in &self.selection {
          hash.update([resource.component as u8]);
          hash_field(
            &mut hash,
            resource.name.as_deref().unwrap_or_default().as_bytes(),
          );
        }
        hash.update((view.residents.len() as u64).to_le_bytes());
        for resident in &view.residents {
          hash.update(resident.to_le_bytes());
        }
        hash.update((view.incarnations.len() as u64).to_le_bytes());
        for user in &view.incarnations {
          hash.update(user.to_le_bytes());
        }
        // In-flight operations are drained regardless of approval. Only state
        // that would still be lost after the drain binds the commit revision.
        let affected = view.affected(|agent, impact| {
          hash_field(&mut hash, agent.as_bytes());
          hash.update([impact.component as u8]);
          hash_field(
            &mut hash,
            impact.server.as_deref().unwrap_or_default().as_bytes(),
          );
          hash_field(
            &mut hash,
            impact.generation.as_deref().unwrap_or_default().as_bytes(),
          );
        });
        let preview = ReloadPreviewResult {
          revision: STANDARD.encode(hash.finalize()),
          configuration,
          affected,
          notify_agents,
        };
        let busy_now = working || view.active;
        if let Some(expected) = commit {
          if preview.revision != expected {
            return Err(revision_changed());
          }
          if busy_now {
            return Err(busy());
          }
        }
        Ok((
          Snapshot {
            preview,
            activity: if working { activity.clone() } else { None },
            busy: busy_now,
            had_resident: !view.residents.is_empty(),
          },
          commit.is_some(),
        ))
      })?;
    let accepted = fence.map(|fence| AcceptedFence {
      switch: fence,
      _workspace: current.map(|ws| ws.activity.enter()),
    });
    Ok((snapshot, accepted))
  }

  fn prepare_environment(
    &self,
    registry: &Registry,
    received: Instant,
    budget: Duration,
  ) -> Result<Option<Environment>, ProtocolError> {
    self.check_files()?;
    let environment = match (&self.root, self.env_source) {
      (Some(root), Some(_)) => Some(Environment::activate(
        root,
        &registry.environment,
        self.direnv,
        None,
        Some(budget.saturating_sub(received.elapsed())),
      )?),
      _ => None,
    };
    self.check_files()?;
    Ok(environment)
  }

  async fn execute(
    self: Arc<Self>,
    runtime: Runtime,
    link: LinkContext,
    snapshot: Snapshot,
    fence: AcceptedFence,
    environment: Option<Environment>,
  ) -> Result<ReloadCommitResult, ProtocolError> {
    let mut applied = self.install(&runtime, &fence.switch, environment)?;
    let mut outcomes = Vec::new();
    let full = self.env_source.is_some();
    if full {
      outcomes.push(outcome(
        ReloadOutcomeComponent::Env,
        None,
        ReloadStatus::Reset,
        None,
      ));
    }
    if full
      || self
        .selection
        .iter()
        .any(|r| r.component == ReloadComponent::Shell)
    {
      let agent = (!full).then(|| self.caller.name());
      #[cfg(any(target_os = "linux", windows))]
      let reset = link.sessions.reset(self.scope.as_deref(), agent).await;
      #[cfg(not(any(target_os = "linux", windows)))]
      let reset = false;
      fence.switch.finish(ReloadComponent::Shell, agent);
      outcomes.push(outcome(
        ReloadOutcomeComponent::Shell,
        None,
        if reset || snapshot.had_resident {
          ReloadStatus::Reset
        } else {
          ReloadStatus::Unchanged
        },
        None,
      ));
    }
    let lsp = async {
      let Some(target) = applied.lsp.take() else {
        return Ok(Vec::new());
      };
      if let Some(retired) = applied.retired_lsp.take() {
        tokio::task::spawn_blocking(move || retired.stop())
          .await
          .map_err(task_failed)?;
      }
      let jobs = runtime
        .lsp
        .accept_selected(Arc::clone(&runtime.registry), target);
      let switch = &fence.switch;
      Ok::<_, ProtocolError>(
        join_all(jobs.into_iter().map(|job| async move {
          let row = job.join().await;
          switch.finish(ReloadComponent::Lsp, Some(&row.server));
          row
        }))
        .await,
      )
    };
    let mcp = async {
      let Some((old, new)) = applied.mcp.take() else {
        return Ok(Vec::new());
      };
      let mut failed = Vec::new();
      let mut names = self.named.clone();
      if full {
        let report = runtime.mcp.begin_close(&old).join().await.ok_or_else(|| {
          ProtocolError::upstream(
            REASON_TASK_FAILED,
            "the previous MCP generation did not report its shutdown",
          )
        })?;
        if !report.complete {
          failed = report
            .servers
            .into_iter()
            .filter(|row| row.error.is_some())
            .collect();
          let mut selected: Vec<String> = new
            .servers
            .iter()
            .chain(&old.servers)
            .map(|entry| entry.name.clone())
            .collect();
          selected.sort_unstable();
          selected.dedup();
          for row in &failed {
            fence.switch.finish(ReloadComponent::Mcp, Some(&row.server));
          }
          selected.retain(|name| !failed.iter().any(|row| row.server == *name));
          names = Some(selected);
        }
      }
      let jobs =
        runtime
          .mcp
          .accept_reload(Arc::clone(&runtime.registry), &old, &new, names.as_deref())?;
      let switch = &fence.switch;
      failed.extend(
        join_all(jobs.into_iter().map(|job| async move {
          let row = job.join().await;
          switch.finish(ReloadComponent::Mcp, Some(&row.server));
          row
        }))
        .await,
      );
      Ok::<_, ProtocolError>(failed)
    };
    let (lsp, mcp) = tokio::join!(lsp, mcp);
    service_outcomes(
      &mut outcomes,
      ReloadOutcomeComponent::Lsp,
      lsp.map(|rows| {
        rows
          .into_iter()
          .map(|row| McpServerState {
            server: row.server,
            status: row.status,
            error: row.error,
          })
          .collect()
      }),
    );
    service_outcomes(&mut outcomes, ReloadOutcomeComponent::Mcp, mcp);
    Ok(ReloadCommitResult {
      registration_id: applied.registration,
      affected: snapshot.preview.affected,
      notify_agents: snapshot.preview.notify_agents,
      outcomes,
    })
  }

  fn install(
    &self,
    runtime: &Runtime,
    fence: &Fence,
    environment: Option<Environment>,
  ) -> Result<Installed, ProtocolError> {
    let registry = &runtime.registry;
    let mut installed = Installed::default();
    let selected = self.named.as_deref();
    let Some(name) = &self.scope else {
      if let Some(reload) = &self.mcp {
        registry.commit_mcp_reload(reload, selected)?;
        installed.mcp = Some((reload.previous.clone(), registry.node_mcp()));
      }
      fence.restrict(self.settling(&installed));
      return Ok(installed);
    };
    let mut bindings = registry.write();
    binding(&bindings, name, self.registration.as_deref())?;
    let current = bindings.get_mut(name).expect("checked above");
    if let Some(environment) = environment {
      installed.retired_lsp = runtime.lsp.detach_workspace(name);
      #[cfg(any(target_os = "linux", windows))]
      current.shell_epochs.reload();
      current.environment = Arc::new(environment);
      let (registration, token) = registry.allocate_registration();
      current.registration = registration;
      installed.registration = Some(token.clone());
      current.registration_token = token;
    }
    if let Some(reload) = &self.mcp {
      current.mcp = merge_servers(&current.mcp, &reload.current.servers, selected);
      installed.mcp = Some((reload.previous.clone(), current.mcp_workspace(name)));
    }
    if let Some(configs) = &self.lsp.configs {
      if let Some([server]) = selected {
        current.lsp.retain(|entry| entry.name != *server);
        current.lsp.extend(
          configs
            .iter()
            .filter(|entry| entry.name == *server)
            .cloned(),
        );
        current.lsp.sort_unstable_by(|a, b| a.name.cmp(&b.name));
      } else {
        current.lsp.clone_from(configs);
      }
      installed.lsp = Some(lsp::ReloadTarget {
        name: name.clone(),
        registration: current.registration,
        root: current.path.clone(),
        environment: Arc::clone(&current.environment),
        entries: self
          .lsp
          .names
          .iter()
          .map(|name| {
            (
              name.clone(),
              current
                .lsp
                .iter()
                .find(|entry| entry.name == *name)
                .cloned(),
            )
          })
          .collect(),
      });
    }
    if let Some(watches) = registry.watches.get() {
      if installed.registration.is_some() {
        watches.remove(name, &current.path);
        watches.subscribe(
          Some(name),
          current.registration,
          current.path.join(".mcp.json"),
          current.environment.source,
        );
      } else if installed.lsp.is_some() || installed.mcp.is_some() {
        watches.changed(Some(name), &current.path);
      }
    }
    // Publish the new registration and its precise service fences together.
    // File work can enter immediately; only retiring the old Shell and starting
    // an individual service keep their own admissions closed.
    fence.restrict(self.settling(&installed));
    Ok(installed)
  }

  fn settling(&self, installed: &Installed) -> Vec<Resource> {
    let mut selection: Vec<_> = self
      .selection
      .iter()
      .filter(|resource| resource.component == ReloadComponent::Shell)
      .cloned()
      .collect();
    if installed.registration.is_some() {
      selection.push(Resource::new(ReloadComponent::Shell, None));
    }
    if let Some((old, new)) = &installed.mcp {
      let names: BTreeSet<_> = old
        .servers
        .iter()
        .chain(&new.servers)
        .filter(|server| {
          self
            .named
            .as_ref()
            .is_none_or(|names| names.contains(&server.name))
        })
        .map(|server| server.name.as_str())
        .collect();
      selection.extend(
        names
          .into_iter()
          .map(|name| Resource::new(ReloadComponent::Mcp, Some(name))),
      );
    }
    selection.extend(
      self
        .lsp
        .names
        .iter()
        .map(|name| Resource::new(ReloadComponent::Lsp, Some(name))),
    );
    selection
  }
}

#[derive(Default)]
struct Installed {
  registration: Option<String>,
  mcp: Option<(McpWorkspace, McpWorkspace)>,
  lsp: Option<lsp::ReloadTarget>,
  retired_lsp: Option<lsp::RetiredWorkspace>,
}

fn binding<'a>(
  bindings: &'a BTreeMap<String, Workspace>,
  name: &str,
  expected: Option<&str>,
) -> Result<&'a Workspace, ProtocolError> {
  let current = bindings.get(name).ok_or_else(|| {
    if expected.is_some() {
      stale_binding(name)
    } else {
      unknown(name, bindings)
    }
  })?;
  if expected.is_some_and(|token| current.registration_token != token) {
    return Err(stale_binding(name));
  }
  if matches!(current.state, WorkspaceState::Closing { .. }) {
    return Err(closing(name));
  }
  Ok(current)
}

#[derive(Default)]
struct Inputs {
  files: Vec<PathBuf>,
  hash: Sha256,
}

impl Inputs {
  fn read(&mut self, file: PathBuf) -> Result<Option<Vec<u8>>, ProtocolError> {
    let contents = observe_file(&file, &mut self.hash)?;
    self.files.push(file);
    Ok(contents)
  }

  fn json(&mut self, file: PathBuf) -> Result<Option<ConfigFile>, ProtocolError> {
    let contents = observe_file(&file, &mut self.hash)?;
    let config = contents
      .as_deref()
      .map(|bytes| ConfigFile::parse(file.clone(), bytes))
      .transpose()?;
    self.files.push(file);
    Ok(config)
  }
}

fn observe_file(file: &Path, hash: &mut Sha256) -> Result<Option<Vec<u8>>, ProtocolError> {
  match read_config_passive(file) {
    Ok(bytes) => {
      hash.update([1]);
      hash_field(hash, &bytes);
      Ok(Some(bytes))
    }
    Err(err) if path::is_missing(&err) => {
      hash.update([0]);
      Ok(None)
    }
    Err(err) => Err(unreadable(file, &err)),
  }
}

fn fingerprint(files: &[PathBuf]) -> Result<[u8; 32], ProtocolError> {
  let mut hash = Sha256::new();
  for file in files {
    observe_file(file, &mut hash)?;
  }
  Ok(hash.finalize().into())
}

pub(super) fn hash_field(hash: &mut Sha256, bytes: &[u8]) {
  hash.update((bytes.len() as u64).to_le_bytes());
  hash.update(bytes);
}

fn service_outcomes(
  outcomes: &mut Vec<ReloadOutcome>,
  component: ReloadOutcomeComponent,
  rows: Result<Vec<McpServerState>, ProtocolError>,
) {
  match rows {
    Err(error) => outcomes.push(outcome(component, None, ReloadStatus::Failed, Some(error))),
    Ok(rows) => outcomes.extend(rows.into_iter().map(|row| {
      let status = match (row.status, &row.error) {
        (WorkspaceStatus::Running, None) => ReloadStatus::Restarted,
        (WorkspaceStatus::Stopped, None) => ReloadStatus::Stopped,
        _ => ReloadStatus::Failed,
      };
      let error = row.error.or_else(|| {
        (status == ReloadStatus::Failed).then(|| {
          ProtocolError::upstream(
            "reload_service_not_ready",
            format!("{} did not return to a running state", row.server),
          )
        })
      });
      outcome(component, Some(row.server), status, error)
    })),
  }
}

fn outcome(
  component: ReloadOutcomeComponent,
  server: Option<String>,
  status: ReloadStatus,
  error: Option<ProtocolError>,
) -> ReloadOutcome {
  ReloadOutcome {
    component,
    server,
    status,
    error,
  }
}

pub(crate) fn revision_changed() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "reload target, configuration or usage changed; preview it again",
  )
  .with_data(json!({"reason": REASON_RELOAD_REVISION_CHANGED}))
}

fn invalid_params(field: &str, message: &str) -> ProtocolError {
  ProtocolError::new(ErrorCode::BadFrame, message)
    .with_data(json!({"reason": REASON_INVALID_PARAMS, "field": field}))
}

fn task_failed(error: tokio::task::JoinError) -> ProtocolError {
  ProtocolError::upstream(REASON_TASK_FAILED, format!("reload worker failed: {error}"))
}

fn encode_failed(error: serde_json::Error) -> ProtocolError {
  ProtocolError::upstream(
    crate::exec::REASON_ENCODE_FAILED,
    format!("cannot encode reload result: {error}"),
  )
}

#[cfg(test)]
mod tests;
