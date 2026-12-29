//! The streaming side of the flat LSP operations.
//!
//! Every one of them is answered by a task that needs the two controls only a
//! stream receives: the request's relative `deadline_ms`, which bounds the whole
//! call, and the `stop` latch, which ends it when the caller withdraws. What the
//! method then does is [`super::queries`]' business; what stays here is decoding,
//! the budget every blocking wait is given, and the one place each answer is
//! encoded.
//!
//! `lsp.reload` is the exception that proves the rule: its `timeout_ms` wait
//! budget bounds only the caller's wait, never the reload it accepted, so it gets
//! its own wait and its own `lsp_reload_in_progress` answer. That wait is
//! measured from the call's entry, so the configuration acceptance it needs
//! spends the same budget instead of buying a second one. The request's
//! `deadline_ms` is the transport budget that carries headroom past `timeout_ms`;
//! absent `timeout_ms` falls back to `deadline_ms`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  LspCapabilitiesParams, LspCodeActionsParams, LspReloadParams, LspReloadResult,
  LspRenameFileParams, LspRenameParams, LspRequestParams, LspRequestResult, LspStatusParams,
  LspSymbolsParams,
};

use super::queries::REASON_LSP_NO_SERVER;
use super::reload::{Accepted, REASON_LSP_RELOAD_IN_PROGRESS, ReloadJob};
use super::{LspRuntime, REASON_LSP_UNCONFIGURED, target, task_failed};
use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::stream::StreamStore;
use crate::workspace::Registry;

/// One request: decode it, bound it by the caller's budget, answer it.
fn bounded<P, F>(task: StreamTask, work: F) -> BoxFuture<'static, Terminal>
where
  P: DeserializeOwned + Send + 'static,
  F: FnOnce(P, Duration) -> BoxFuture<'static, Result<Value, ProtocolError>> + Send + 'static,
{
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    let params: P = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    let budget = Duration::from_millis(request.deadline_ms.max(1));
    tokio::select! {
        biased;
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        () = tokio::time::sleep(budget) => Terminal::Err(deadline_error(budget)),
        outcome = work(params, budget) => match outcome {
            Ok(value) => Terminal::Ok(value),
            Err(error) => Terminal::Err(error),
        },
    }
  })
}

/// One `lsp.status` request.
pub fn status(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  bounded::<LspStatusParams, _>(task, move |params, _budget| {
    Box::pin(async move {
      tokio::task::spawn_blocking(move || {
        let name = &params.workspace;
        let (servers, pending) = registry.lsp_snapshot(name)?;
        super::encode_navigation(services.status(
          name,
          &servers,
          params.selector.as_deref().unwrap_or_default(),
          pending,
        )?)
      })
      .await
      .map_err(task_failed)?
    })
  })
}

/// One `lsp.capabilities` request.
///
/// The call starts the selected servers, so its answer describes what they really
/// advertised: a server that cannot start is reported `initialized: false` instead
/// of failing the whole call.
pub fn capabilities(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  bounded::<LspCapabilitiesParams, _>(task, move |params, budget| {
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      let selected = match &params.path {
        Some(path) => {
          let document = resolve(&registry, &params.workspace, path).await?;
          servers
            .into_iter()
            .filter(|config| config.handles(&document))
            .collect()
        }
        None => servers,
      };
      let result = services.capabilities(
        &params.workspace,
        &root,
        &selected,
        &access,
        params.selector.as_deref().unwrap_or_default(),
        Instant::now() + budget,
      )?;
      super::encode_navigation(result)
    })
  })
}

/// One `lsp.symbols` request.
pub fn symbols(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  bounded::<LspSymbolsParams, _>(task, move |params, budget| {
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      let document = if params.path == "*" {
        None
      } else {
        Some(resolve(&registry, &params.workspace, &params.path).await?)
      };
      let result = services
        .symbols(
          &params.workspace,
          &root,
          &servers,
          &access,
          &params,
          document.as_deref(),
          budget,
        )
        .await?;
      super::encode_navigation(result)
    })
  })
}

/// One `lsp.code_actions` request.
pub fn code_actions(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  let watch = Arc::clone(&task.watch);
  bounded::<LspCodeActionsParams, _>(task, move |params, budget| {
    let watch = Arc::clone(&watch);
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      let document = resolve(&registry, &params.workspace, &params.path).await?;
      let result = services
        .code_actions(
          &params.workspace,
          &root,
          &servers,
          &access,
          &params,
          &document,
          watch,
          budget,
        )
        .await?;
      super::encode_navigation(result)
    })
  })
}

/// One `lsp.rename` request.
pub fn rename(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  let watch = Arc::clone(&task.watch);
  bounded::<LspRenameParams, _>(task, move |params, budget| {
    let watch = Arc::clone(&watch);
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      let document = resolve(&registry, &params.workspace, &params.path).await?;
      let result = services
        .rename(
          &params.workspace,
          &root,
          &servers,
          &access,
          &params,
          &document,
          watch,
          budget,
        )
        .await?;
      super::encode_navigation(result)
    })
  })
}

/// One `lsp.rename_file` request.
pub fn rename_file(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  let watch = Arc::clone(&task.watch);
  bounded::<LspRenameFileParams, _>(task, move |params, budget| {
    let watch = Arc::clone(&watch);
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      let from = resolve(&registry, &params.workspace, &params.path).await?;
      let to = resolve_destination(&registry, &params.workspace, &params.new_name).await?;
      let result = services
        .rename_file(
          &params.workspace,
          &root,
          &servers,
          &access,
          &params,
          &from,
          &to,
          watch,
          budget,
        )
        .await?;
      super::encode_navigation(result)
    })
  })
}

/// One `lsp.request` request.
///
/// The method runs once. Its reply is laid out as one document and handed to the
/// caller's result store before it is paged, so a reply too long for the inline
/// budget is sealed and every later page reads that copy rather than replaying the
/// method.
pub fn request(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
  streams: Arc<StreamStore>,
) -> BoxFuture<'static, Terminal> {
  let agent = task.request.agent.clone();
  let stop = task.stop.clone();
  bounded::<LspRequestParams, _>(task, move |params, budget| {
    let deadline = Instant::now() + budget;
    Box::pin(async move {
      let servers = configured(&registry, &params.workspace).await?;
      let (root, access) = roots(&registry, &params.workspace).await?;
      // Capture ownership at the original target resolution: the reply may
      // outlive this request, but never moves with a later reopen of the alias.
      let owner = crate::stream::ResultOwner::workspace(agent.as_deref(), &params.workspace, &root);
      let document = match &params.path {
        Some(path) => Some(resolve(&registry, &params.workspace, path).await?),
        None => None,
      };
      let position = params
        .line
        .map(|line| (line, params.column, params.symbol.clone()));
      let reply = services
        .request(
          &params.workspace,
          &root,
          &servers,
          &access,
          &params,
          document.as_deref(),
          position,
          budget,
        )
        .await?;
      // The deadline can expire while the filesystem is writing a result. A
      // dropped task output discards the still-unpublished capture.
      let (value, pending) = tokio::task::spawn_blocking(move || {
        if Instant::now() >= deadline {
          return Err(deadline_error(budget));
        }
        let document = vfs_render::lsp::reply_document(&reply.result);
        let (page, pending) = super::page::sealed(&streams, owner, &document)?;
        let result_id = pending.id();
        let (result_bytes, result_lines) = if result_id.is_some() {
          (Some(pending.bytes_kept()), Some(pending.total_lines()))
        } else {
          (None, None)
        };
        let result_created_s = pending.created_s();
        let value = super::encode_navigation(LspRequestResult {
          workspace: reply.workspace,
          server: reply.server,
          method: reply.method,
          result: reply.result,
          page,
          result_id,
          result_bytes,
          result_lines,
          result_created_s,
        })?;
        Ok((value, pending))
      })
      .await
      .map_err(task_failed)??;
      if stop.is_stopped() {
        return Err(cancelled("cancelled"));
      }
      if Instant::now() >= deadline {
        return Err(deadline_error(budget));
      }
      pending.publish();
      Ok(value)
    })
  })
}

/// One `lsp.reload` request.
///
/// The accepted reload outlives this task: the caller's wait budget ends its
/// wait and answers `lsp_reload_in_progress`, while every selected server is
/// still being reconciled. The budget is the request's `timeout_ms` when it
/// carries one and its `deadline_ms` otherwise: a caller may give the transport
/// more time than its own wait, so this answer can still cross the link. The
/// budget starts at entry, so a slow configuration accept spends it rather than
/// granting a second, fresh wait afterwards.
pub fn reload(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    // The budget starts at entry, so the configuration read spends it rather
    // than granting a second, fresh wait afterwards.
    let started = Instant::now();
    let params: LspReloadParams = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    // The wait is the caller's own budget when it sent one: the transport
    // deadline that carried this request is deliberately larger, so answering
    // `timeout` is this side's job rather than the link's.
    let budget = Duration::from_millis(params.timeout_ms.unwrap_or(request.deadline_ms).max(1));
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    let caller = crate::workspace::usage::Call::get();
    if let Some(caller) = &caller {
      use sigil_protocol::rpc::reload::ReloadComponent::Lsp;

      use crate::workspace::usage::{Kind, Resource};
      let selected = params.server.as_deref().filter(|name| *name != "*");
      if let Err(error) = caller.claim(
        Some(&params.workspace),
        Resource::new(Lsp, selected),
        Kind::Mutation,
      ) {
        return Terminal::Err(error);
      }
    }
    // Acceptance is detached rather than cancelled at the deadline: a slow
    // registry read may finish after this caller left, and the reload it accepts
    // still belongs to the workspace.
    let accepting = tokio::task::spawn({
      let params = params.clone();
      async move {
        let jobs = accept(params, Arc::clone(&registry), Arc::clone(&services)).await?;
        if let Some(caller) = caller {
          let settling = jobs.clone();
          tokio::spawn(async move {
            let _caller = caller;
            for job in settling {
              job.join().await;
            }
          });
        }
        Ok::<_, ProtocolError>(jobs)
      }
    });
    tokio::pin!(accepting);
    let jobs = tokio::select! {
        biased;
        () = stop.stopped() => return Terminal::Err(cancelled("cancelled")),
        outcome = &mut accepting => match outcome {
            Ok(Ok(jobs)) => jobs,
            Ok(Err(error)) => return Terminal::Err(error),
            Err(error) => return Terminal::Err(task_failed(error)),
        },
        () = tokio::time::sleep(budget.saturating_sub(started.elapsed())) => {
            return Terminal::Err(reload_in_progress(&params, budget));
        }
    };
    let waiting = async move {
      let mut rows = Vec::with_capacity(jobs.len());
      for job in jobs {
        let left = budget.saturating_sub(started.elapsed());
        match job.wait(left).await {
          Some(row) => rows.push(row),
          None => return None,
        }
      }
      Some(rows)
    };
    tokio::pin!(waiting);
    tokio::select! {
        biased;
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        outcome = &mut waiting => match outcome {
            Some(servers) => encode(Ok::<_, ProtocolError>(LspReloadResult {
                workspace: params.workspace.clone(),
                servers,
            })),
            None => Terminal::Err(reload_in_progress(&params, budget)),
        },
    }
  })
}

/// Re-read the configuration and accept one reload per selected server.
///
/// The configuration, the root and the environment are read here, on the caller's
/// budget, and travel with each job: what the reload applies is exactly what the
/// acceptance saw, and the job re-reads no file of its own. The registration the
/// read belongs to is captured first and carried too, so a close that lands while
/// the accept runs leaves the job with an identity the workspace no longer has.
async fn accept(
  params: LspReloadParams,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> Result<Vec<Arc<ReloadJob>>, ProtocolError> {
  let LspReloadParams {
    workspace,
    server: requested,
    ..
  } = params;
  let identity = registry.identity(&workspace);
  tokio::task::spawn_blocking(move || {
    let root = registry.root(&workspace)?;
    let servers = crate::workspace::lsp::discover(&root)?;
    let mut running = services.running(&workspace);
    let mut guard = registry.write();
    let Some(binding) = guard.get_mut(&workspace) else {
      return Err(crate::workspace::unknown(&workspace, &guard));
    };
    if Some(binding.registration) != identity {
      return Err(ProtocolError::new(ErrorCode::WsUnknown, format!("workspace {workspace:?} was reopened during LSP reload"))
        .with_data(serde_json::json!({"workspace":workspace,"reason":crate::workspace::REASON_UNKNOWN_WORKSPACE})));
    }
    if matches!(
      binding.state,
      crate::workspace::WorkspaceState::Closing { .. }
    ) {
      return Err(crate::workspace::closing(&workspace));
    }
    // Even an unstarted entry can be removed or disabled. Validate against
    // both sides of the change before installing anything in the registry.
    running.extend(binding.lsp.iter().map(|config| config.name.clone()));
    let configured: Vec<String> = servers.iter().map(|config| config.name.clone()).collect();
    let selected: Vec<String> = match requested.as_deref() {
      Some("*") | None => {
        let mut names = configured;
        for name in running {
          if !names.contains(&name) {
            names.push(name);
          }
        }
        names
      }
      Some(name) => {
        if !configured.iter().any(|configured| configured == name)
          && !running.iter().any(|running| running == name)
        {
          return Err(
            ProtocolError::new(
              ErrorCode::LspUnavailable,
              format!("workspace {workspace:?} configures no language server named {name}"),
            )
            .with_data(serde_json::json!({
                "reason": REASON_LSP_UNCONFIGURED,
                "server": name,
                "workspace": workspace,
                "configured": configured,
            })),
          );
        }
        vec![name.to_string()]
      }
    };
    if selected.is_empty() {
      return Err(
        ProtocolError::new(
          ErrorCode::LspUnavailable,
          format!("workspace {workspace:?} configures no language server to reload"),
        )
        .with_data(serde_json::json!({
            "reason": REASON_LSP_NO_SERVER,
            "workspace": workspace,
        })),
      );
    }
    let access = binding.environment.as_ref();
    if let Some(name) = requested.as_deref().filter(|name| *name != "*") {
      binding.lsp.retain(|entry| entry.name != name);
      if let Some(entry) = servers.iter().find(|entry| entry.name == name) {
        binding.lsp.push(entry.clone());
        binding.lsp.sort_unstable_by(|a, b| a.name.cmp(&b.name));
      }
    } else {
      binding.lsp = servers;
    }
    if let Some(watches) = registry.watches.get() {
      watches.changed(Some(&workspace), &root);
    }
    // One lifetime for the whole acceptance: every server of this call is bound to
    // the same registration, and so is a second caller that joins any of the jobs.
    let lease = services.lease(&workspace);
    Ok(
      selected
        .into_iter()
        .map(|name| {
          let config = binding
            .lsp
            .iter()
            .find(|config| config.name == name)
            .cloned();
          services.begin_reload(
            Arc::clone(&registry),
            &name,
            Accepted {
              workspace: workspace.clone(),
              identity: binding.registration,
              root: root.clone(),
              access: access.clone(),
              config,
              lease: Arc::clone(&lease),
              confirm_ready: false,
            },
          )
        })
        .collect(),
    )
  })
  .await
  .map_err(task_failed)?
}

/// `timeout` for a caller whose wait expired while the reload continues.
fn reload_in_progress(params: &LspReloadParams, budget: Duration) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    format!(
      "the reload of {:?} is still running after {} ms; it continues, so observe it with lsp.stat",
      params.server.as_deref().unwrap_or("*"),
      budget.as_millis()
    ),
  )
  .with_data(serde_json::json!({
      "reason": REASON_LSP_RELOAD_IN_PROGRESS,
      "workspace": params.workspace,
      "server": params.server,
      "timeout_ms": budget.as_millis() as u64,
  }))
}

/// The workspace's configured servers, read off the blocking pool.
async fn configured(
  registry: &Arc<Registry>,
  workspace: &str,
) -> Result<Vec<super::LspServer>, ProtocolError> {
  let registry = Arc::clone(registry);
  let workspace = workspace.to_string();
  tokio::task::spawn_blocking(move || registry.lsp_servers(&workspace))
    .await
    .map_err(task_failed)?
}

/// One workspace's root and environment, read off the blocking pool.
async fn roots(
  registry: &Arc<Registry>,
  workspace: &str,
) -> Result<(std::path::PathBuf, crate::workspace::Environment), ProtocolError> {
  let registry = Arc::clone(registry);
  let workspace = workspace.to_string();
  tokio::task::spawn_blocking(move || {
    let root = registry.root(&workspace)?;
    let environment = registry.environment(&workspace)?;
    Ok((root, environment))
  })
  .await
  .map_err(task_failed)?
}

/// The target-native path one workspace-relative path names.
async fn resolve(
  registry: &Arc<Registry>,
  workspace: &str,
  raw: &str,
) -> Result<std::path::PathBuf, ProtocolError> {
  let registry = Arc::clone(registry);
  let workspace = workspace.to_string();
  let raw = raw.to_string();
  tokio::task::spawn_blocking(move || {
    target(Some(&workspace), &raw, &registry).map(|(_, path)| path)
  })
  .await
  .map_err(task_failed)?
}

/// The target-native path one move's destination names.
///
/// A move creates its destination, so the path is resolved against the parent
/// directory that has to exist instead of the file that does not yet.
async fn resolve_destination(
  registry: &Arc<Registry>,
  workspace: &str,
  raw: &str,
) -> Result<std::path::PathBuf, ProtocolError> {
  let registry = Arc::clone(registry);
  let workspace = workspace.to_string();
  let raw = raw.to_string();
  tokio::task::spawn_blocking(move || {
    super::destination(&workspace, &raw, &registry).map(|(_, path)| path)
  })
  .await
  .map_err(task_failed)?
}
