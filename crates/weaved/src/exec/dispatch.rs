use sigil_protocol::rpc::methods::{METHOD_FS_APPLY_PATCH, METHOD_FS_EDIT, METHOD_FS_WRITE};

use super::backend::*;
use super::methods::*;
use super::*;

impl Backend for NodeBackend {
  fn execute(&self, request: &Request, watch: &Watch) -> Terminal {
    let Some(method) = Method::parse(&request.method) else {
      return Terminal::Err(methods::unknown(&request.method));
    };
    let Class::Inline(method) = Class::of(method) else {
      return Terminal::Err(methods::unknown(&request.method));
    };
    match method {
      InlineMethod::NodePing => Terminal::Ok(serde_json::json!({})),
      InlineMethod::FsStat => encode(decode::<FsStatParams>(request).and_then(|mut params| {
        let explicit = params.workspace.clone();
        params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
        let model_root = model_root(&self.workspaces, explicit.as_deref())?;
        let mut result = fs::stat(&params)?;
        result.workspace = associated(explicit, &self.workspaces, &result.path);
        result.path = model_path(model_root.as_deref(), result.path);
        result.path = replayable_path(
          model_root.as_deref(),
          std::path::Path::new(&params.path),
          result.path,
        );
        Ok(result)
      })),
      InlineMethod::FsList => encode(decode::<FsListParams>(request).and_then(|mut params| {
        let explicit = params.workspace.clone();
        params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
        let root = model_root(&self.workspaces, explicit.as_deref())?;
        let mut result = fs::list::list(&params, root.as_deref())?;
        result.path = replayable_path(
          root.as_deref(),
          std::path::Path::new(&params.path),
          result.path,
        );
        Ok(result)
      })),
      InlineMethod::FsRead => {
        let pending = decode::<FsReadParams>(request).and_then(|mut params| {
          let explicit = params.workspace.clone();
          params.path = routed_path(&self.workspaces, &explicit, fs::read_path(&params))?;
          let model_root = model_root(&self.workspaces, explicit.as_deref())?;
          let mut pending = fs::read_pending(&params)?;
          pending.result.workspace = associated(explicit, &self.workspaces, &pending.result.path);
          pending.result.path = model_path(model_root.as_deref(), pending.result.path);
          pending.result.path = replayable_path(
            model_root.as_deref(),
            std::path::Path::new(&params.path),
            pending.result.path,
          );
          Ok(pending)
        });
        let fs::PendingRead { result, proof } = match pending {
          Ok(read) => read,
          Err(error) => return Terminal::Err(error),
        };
        let value = match encode::<sigil_protocol::rpc::fs::FsReadResult>(Ok(result)) {
          Terminal::Ok(value) => value,
          Terminal::Err(error) => return Terminal::Err(error),
        };
        match crate::run::fit_answer(&request.id, value) {
          Ok(crate::run::Fit::Fits(value)) => {
            match read_evidence(&value) {
              ReadEvidence::Ordinary => proof.publish(watch),
              ReadEvidence::Program => proof.publish_program(watch),
              ReadEvidence::None => {}
            }
            Terminal::Ok(value)
          }
          Ok(crate::run::Fit::Refused(error)) => Terminal::Err(error),
          Err(error) => Terminal::Err(
            ProtocolError::new(
              sigil_protocol::error::ErrorCode::UpstreamError,
              format!("cannot encode result: {error}"),
            )
            .with_data(serde_json::json!({
                "reason": crate::exec::REASON_ENCODE_FAILED,
            })),
          ),
        }
      }
      // A write, its language-server sync and its formatter pass are one
      // critical section: the version queued for the server is the version
      // whose bytes this call put on disk, and no later write can slip between
      // them. Neither a receipt nor a formatting outcome can fail a mutation
      // that already landed.
      InlineMethod::FsWrite => encode(decode::<FsWriteParams>(request).and_then(|mut params| {
        let explicit = params.workspace.clone();
        let wants_format = params.format == Some(true);
        let explicit_only = params
          .precondition
          .as_ref()
          .is_some_and(sigil_protocol::rpc::fs::Precondition::explicit_only);
        let budget = Duration::from_millis(request.deadline_ms);
        let ordered = fs::mutate::exclusive();
        let (mut result, model_root) = if matches!(
          params.precondition,
          Some(sigil_protocol::rpc::fs::Precondition::ResourceAbsent { .. })
        ) {
          let root = self.resource_write_root(request, explicit.as_deref())?;
          let result = fs::mutate::create_resource_ordered(
            params,
            root.as_deref(),
            self.agents_root.as_deref(),
            watch,
            &ordered,
          )?;
          (result, root)
        } else {
          params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
          let root = model_root(&self.workspaces, explicit.as_deref())?;
          (fs::mutate::write_ordered(&params, watch, &ordered)?, root)
        };
        result.workspace = associated(explicit, &self.workspaces, &result.path);
        let settled = self.settle(
          result.workspace.as_deref(),
          &result.path,
          &result.after,
          wants_format,
          explicit_only.then_some(result.version.as_str()),
          budget,
          watch,
          &ordered,
        );
        if let Some(version) = settled.version {
          result.version = version;
        }
        result.after = settled.text;
        result.lsp = settled.receipts;
        result.format = settled.format;
        result.path = model_path(model_root.as_deref(), result.path);
        Ok(result)
      })),
      InlineMethod::FsApplyPatch => encode(
        decode::<sigil_protocol::rpc::fs::FsPatchParams>(request).and_then(|params| {
          let root = model_root(&self.workspaces, params.workspace.as_deref())?;
          let ordered = fs::mutate::exclusive();
          fs::patch::apply_patch_ordered(
            &params.input,
            root.as_deref(),
            watch,
            &ordered,
            |path, content| {
              let path = fs::path::display(path);
              let workspace = associated(params.workspace.clone(), &self.workspaces, &path);
              self.synced(workspace.as_deref(), &path, content, &ordered);
            },
          )
        }),
      ),
      InlineMethod::FsEdit => encode(decode::<FsEditParams>(request).and_then(|mut params| {
        let explicit = params.workspace.clone();
        params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
        let model_root = model_root(&self.workspaces, explicit.as_deref())?;
        let wants_format = params.format == Some(true);
        let explicit_only = params
          .precondition
          .as_ref()
          .is_some_and(sigil_protocol::rpc::fs::Precondition::explicit_only);
        let budget = Duration::from_millis(request.deadline_ms);
        let ordered = fs::mutate::exclusive();
        let mut result = fs::mutate::edit_ordered(&params, watch, &ordered)?;
        result.workspace = associated(explicit, &self.workspaces, &result.path);
        let settled = self.settle(
          result.workspace.as_deref(),
          &result.path,
          &result.after,
          wants_format,
          explicit_only.then_some(result.version.as_str()),
          budget,
          watch,
          &ordered,
        );
        if let Some(version) = settled.version {
          result.version = version;
        }
        result.after = settled.text;
        result.lsp = settled.receipts;
        result.format = settled.format;
        result.path = model_path(model_root.as_deref(), result.path);
        Ok(result)
      })),
      InlineMethod::FsDelete | InlineMethod::FsDeleteGuarded => {
        encode(decode::<FsDeleteParams>(request).and_then(|mut params| {
          if (method == InlineMethod::FsDeleteGuarded) != params.guard.is_some() {
            return Err(ProtocolError::new(
              sigil_protocol::error::ErrorCode::BadFrame,
              "fs.delete_guarded requires guard; fs.delete does not take it",
            ));
          }
          let explicit = params.workspace.clone();
          params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
          let model_root = model_root(&self.workspaces, explicit.as_deref())?;
          // The tree is enumerated, refused or removed under the same
          // slot a write holds: no mutation of this process can see it
          // half gone, and none can recreate an entry mid-walk.
          let ordered = fs::mutate::exclusive();
          let mut result =
            fs::delete::delete_ordered(&params, model_root.as_deref(), watch, &ordered)?;
          result.workspace = associated(explicit, &self.workspaces, &result.path);
          result.path = model_path(model_root.as_deref(), result.path);
          for entry in &mut result.deleted {
            let path = std::mem::take(&mut entry.path);
            entry.path = model_path(model_root.as_deref(), path);
          }
          for failure in &mut result.failed {
            let path = std::mem::take(&mut failure.path);
            failure.path = model_path(model_root.as_deref(), path);
          }
          Ok(result)
        }))
      }
      // An open is a lease acquisition, so the caller's agent is part of the
      // request, not of the workspace alias: the same agent's repeat is
      // idempotent and a second agent becomes another holder.
      InlineMethod::WorkspaceOpen => encode(
        decode::<WorkspaceOpenParams>(request)
          .and_then(|params| {
            self.workspaces.open_for(
              crate::workspace::caller_agent(request),
              &params,
              Some(Duration::from_millis(request.deadline_ms)),
            )
          })
          .map(|info| self.decorate(info)),
      ),
      InlineMethod::WorkspaceReload => {
        encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
          let expected = bound_registration(request, &params.name)?;
          let gate = self.workspaces.usage(Some(&params.name))?;
          let _replace = gate.enter(
            workspace::usage::Resource::new(
              sigil_protocol::rpc::reload::ReloadComponent::All,
              None,
            ),
            None,
            workspace::usage::Kind::Mutation,
            None,
          )?;
          let (reloaded, retired) = self.workspaces.reload_for(
            &params,
            Some(Duration::from_millis(request.deadline_ms)),
            expected,
            || self.lsp.detach_workspace(&params.name),
          )?;
          if let Some(retired) = retired {
            retired.stop();
          }
          // A reload is a new generation: the processes started from the
          // configuration it replaced belong to the previous one.
          self.mcp.reloaded(&params.name, reloaded.id);
          Ok(self.decorate(reloaded.info))
        }))
      }
      InlineMethod::WorkspaceStatus => {
        encode(decode::<WorkspaceStatusParams>(request).and_then(|params| {
          let expected = bound_registration(request, &params.name)?;
          self.workspace_status(params, expected)
        }))
      }
      InlineMethod::WorkspaceIdentity => {
        encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
          let expected = bound_registration(request, &params.name)?;
          self.workspaces.observe_identity(&params.name, expected)
        }))
      }
      InlineMethod::WorkspaceList => encode(decode::<WorkspaceListParams>(request).map(|params| {
        self.decorated_list(
          params
            .include_held
            .then(|| crate::workspace::caller_agent(request)),
        )
      })),
      InlineMethod::JobList => {
        encode(decode::<JobListParams>(request).and_then(|params| self.job_list(params)))
      }
      InlineMethod::JobGet => encode(
        decode::<JobGetParams>(request)
          .and_then(|params| self.jobs.get(&params.id))
          .map(|job| job.snapshot()),
      ),
      InlineMethod::JobKill => {
        encode(decode::<JobKillParams>(request).and_then(|params| self.jobs.kill(&params)))
      }
      InlineMethod::ResultRead => self.result_read(request),
      InlineMethod::ResultList => self.result_list(request),
      InlineMethod::ResultRelease => self.result_release(request),
    }
  }

  fn inline_usage(
    &self,
    request: &Request,
    users: &workspace::usage::Consumers,
  ) -> Option<Arc<workspace::usage::Call>> {
    matches!(
      request.method.as_str(),
      METHOD_FS_WRITE | METHOD_FS_EDIT | METHOD_FS_APPLY_PATCH
    )
    .then(|| {
      workspace::usage::Call::new(
        Arc::clone(&self.workspaces),
        workspace::scoped(request),
        Some(users.identify(request.agent.as_deref())),
      )
    })
  }

  fn stream(
    &self,
    task: StreamTask,
    link: shell::LinkContext,
  ) -> Option<BoxFuture<'static, Terminal>> {
    let Some(method) = Method::parse(&task.request.method) else {
      let error = methods::unknown(&task.request.method);
      return Some(Box::pin(async move { Terminal::Err(error) }));
    };
    let Class::Stream(method) = Class::of(method) else {
      return None;
    };
    let service = ((task.request.method.starts_with("lsp.") && method != StreamMethod::LspStatus)
      || task.request.method.starts_with("mcp."))
    .then(|| {
      workspace::usage::Call::new(
        Arc::clone(&self.workspaces),
        workspace::scoped(&task.request),
        Some(link.users.identify(task.request.agent.as_deref())),
      )
    });
    let work = match method {
      StreamMethod::ShellRun => Some(shell::handoff::run(
        Arc::clone(&self.jobs),
        Arc::clone(&self.notices),
        shell::Invocation {
          task,
          link,
          handoff: None,
        },
        Arc::clone(&self.shells),
        Arc::clone(&self.workspaces),
        Arc::clone(&self.streams),
        self.global_shell,
      )),
      // A search streams no events but needs the stop latch and the relative
      // deadline: a tree walk cannot be interrupted from `execute`, which has
      // no way to ask whether the request still matters.
      StreamMethod::SearchGlob => Some(search::glob(
        task,
        Arc::clone(&self.workspaces),
        self.shells.node_cwd().clone(),
      )),
      StreamMethod::SearchGrep => Some(search::grep(
        task,
        Arc::clone(&self.workspaces),
        self.shells.node_cwd().clone(),
      )),
      // Diagnostics stream no events but need the stop latch and the relative
      // deadline: `wait_ms` bounds one server's wait inside a call whose
      // overall budget and cancellation are the request's own.
      StreamMethod::LspDiagnostics => Some(lsp::diagnostics(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      // Navigation asks only the servers that already hold the document; it
      // starts nothing, so it needs no registry write and no version queue.
      StreamMethod::LspDefinition => Some(lsp::definition(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspReferences => Some(lsp::references(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspHover => Some(lsp::hover(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      // Implementation and type definition are navigations: the servers that
      // already hold the document answer, and one that does not is not started.
      StreamMethod::LspImplementation => Some(lsp::implementation(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspTypeDefinition => Some(lsp::type_definition(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      // Symbols, code actions, renames, raw requests, status and capabilities all
      // start the entry they need and need the caller's deadline and stop latch.
      StreamMethod::LspSymbols => Some(lsp::symbols(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspCodeActions => Some(lsp::code_actions(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspRename => Some(lsp::rename(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspRenameFile => Some(lsp::rename_file(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspRequest => Some(lsp::request(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
        Arc::clone(&self.streams),
      )),
      StreamMethod::LspStatus => Some(lsp::status(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      StreamMethod::LspCapabilities => Some(lsp::capabilities(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      // A reload's timeout bounds the caller's wait only; the accepted restart
      // continues and is observed through `lsp.status`.
      StreamMethod::LspReload => Some(lsp::reload(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
      )),
      // A background job is spawned and registered inside this short future;
      // its output is not part of this request, so no events are sent.
      StreamMethod::ShellStart => Some(shell::start_job(
        shell::Invocation {
          task,
          link,
          handoff: None,
        },
        Arc::clone(&self.shells),
        Arc::clone(&self.workspaces),
        Arc::clone(&self.jobs),
        Arc::clone(&self.streams),
        Arc::clone(&self.notices),
        self.global_shell,
      )),
      // A wait sleeps on the job table's own settlement version and answers once
      // the requested mode is satisfied or the budget expires. It needs the stop
      // latch to answer `cancelled`, and it never ends a job it watched.
      StreamMethod::JobWait => Some(crate::job::wait_request(task, Arc::clone(&self.jobs))),
      // The `mcp.*` family talks to a child process and can wait for a
      // handshake, a pagination walk or a tool: every one of them needs the
      // stop latch and the relative deadline, and a dropped call is what makes
      // the SDK send `notifications/cancelled` upstream.
      StreamMethod::McpStart => Some(mcp::start(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpStop => Some(mcp::stop(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpRestart => Some(mcp::restart(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpList => Some(mcp::list(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpDescribe => Some(mcp::describe(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpCall => Some(mcp::call(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
        Arc::clone(&self.streams),
      )),
      // Resource pages and reads are upstream calls like a tool call: bounded
      // by the request's deadline, and dropped when the caller withdraws.
      StreamMethod::McpResources => Some(mcp::resources(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      StreamMethod::McpResource => Some(mcp::resource(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      // A reload's timeout bounds the caller's wait only; the accepted
      // reconcile continues and is observed through `workspace.status`.
      StreamMethod::McpReload => Some(mcp::reload(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
      )),
      // A close drains in-flight work and ends services gracefully, so it is a
      // stream method: it owns its own budget, and the cleanup outlives the
      // caller while the record stays `closing`.
      StreamMethod::WorkspaceClose => Some(workspace::close(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
        Arc::clone(&self.mcp),
      )),
      // Releasing a disposed agent's leases uses the same graceful path; a
      // workspace left with no holder is admitted for close before the caller
      // can be cancelled.
      StreamMethod::WorkspaceRelease => Some(workspace::release(
        task,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.lsp),
        Arc::clone(&self.mcp),
        link.users,
      )),
      StreamMethod::ReloadPreview | StreamMethod::ReloadCommit => Some(workspace::reload::run(
        task,
        link,
        Arc::clone(&self.workspaces),
        Arc::clone(&self.mcp),
        Arc::clone(&self.lsp),
        method == StreamMethod::ReloadCommit,
      )),
      // The image bytes are the events, so this request owns its stream, its
      // stop latch and its deadline.
      StreamMethod::FsImage => Some(fs::image::image(task, Arc::clone(&self.workspaces))),
    }?;
    Some(match service {
      Some(call) => Box::pin(call.run(work)),
      None => work,
    })
  }

  fn admit(&self, request: &Request) -> Result<Option<crate::workspace::WorkGuard>, ProtocolError> {
    // A queued shell is not active workspace work. Its own path acquires
    // the guard and rechecks the bound registration when it can start.
    if request.method == sigil_protocol::rpc::methods::METHOD_SHELL_RUN {
      return Ok(None);
    }
    match crate::workspace::scoped(request) {
      Some(name) => {
        let expected = bound_registration(request, name)?;
        self.workspaces.begin_work_for(name, expected)
      }
      None => Ok(None),
    }
  }

  fn transfer_workspaces(&self) -> Option<Arc<Registry>> {
    crate::arcanegate::SUPPORTED.then(|| Arc::clone(&self.workspaces))
  }

  fn surface(&self) -> Surface {
    let capabilities = CAPABILITIES
      .iter()
      .map(|capability| (*capability).to_string())
      .chain(
        crate::arcanegate::SUPPORTED
          .then(|| sigil_protocol::rpc::transfer::CAPABILITY_TRANSFER.to_string()),
      );
    #[cfg(any(target_os = "linux", windows))]
    let capabilities = capabilities.chain(self.shells.supports_resident().then(|| {
      if cfg!(windows) {
        sigil_protocol::rpc::shell::CAPABILITY_SHELL_SESSION_PWSH
      } else {
        sigil_protocol::rpc::shell::CAPABILITY_SHELL_SESSION_BASH
      }
      .to_string()
    }));
    let limits = self.streams.limits();
    const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
    let shell_limits = limits
      .retain
      .checked_sub(1)
      .filter(|_| limits.discard <= MAX_SAFE_INTEGER)
      .map(|max_output_bytes| sigil_protocol::frame::ShellLimits {
        node_scope_enabled: self.global_shell,
        default_shell: shell::platform_default(),
        max_output_bytes,
        output_ceiling_bytes: limits.discard,
      });
    Surface {
      shells: self.shells.info(),
      default_workdir: self
        .shells
        .node_cwd()
        .resolve_omitted()
        .ok()
        .as_deref()
        .map(fs::path::display),
      shell_limits,
      capabilities: capabilities.collect(),
    }
  }

  fn start_resident(&self) -> BoxFuture<'static, ()> {
    let mcp = Arc::clone(&self.mcp);
    let call = workspace::usage::Call::new(Arc::clone(&self.workspaces), None, None);
    let workspaces = Arc::clone(&self.workspaces);
    Box::pin(call.run(async move {
      let scope = workspaces.node_mcp();
      // A disabled entry is listed but never launched, exactly like a workspace
      // entry; an empty table starts nothing.
      let selected: Vec<&workspace::McpServer> = scope
        .servers
        .iter()
        .filter(|server| server.enabled)
        .collect();
      if selected.is_empty() {
        return;
      }
      match mcp.start(&scope, &selected).await {
        Ok(states) => {
          for state in states {
            if let Some(error) = state.error {
              eprintln!(
                "weaved: node MCP server {} did not start: {}",
                state.server, error.message
              );
            }
          }
        }
        Err(error) => eprintln!(
          "weaved: node-resident MCP servers did not start: {}",
          error.message
        ),
      }
    }))
  }

  fn reclaim_idle(&self, idle: Duration) -> BoxFuture<'static, Vec<IdleStop>> {
    let mcp = Arc::clone(&self.mcp);
    Box::pin(async move { mcp.reclaim(idle).await })
  }

  fn drain_notices(&self) -> Vec<Ready> {
    self.notices.ready(std::time::Instant::now())
  }
}

impl NodeBackend {
  fn resource_write_root(
    &self,
    request: &Request,
    workspace: Option<&str>,
  ) -> Result<Option<std::path::PathBuf>, ProtocolError> {
    let binding = request.binding.as_ref().ok_or_else(|| {
      fs::invalid_param(
        "fs.write",
        "precondition",
        "resource creation requires a bound target",
      )
    })?;
    match workspace {
      Some(name) => {
        let registration = binding
          .registration
          .as_deref()
          .filter(|_| binding.workspace.as_deref() == Some(name))
          .ok_or_else(|| workspace::stale_binding(name))?;
        // Recheck the registration after waiting for the mutation slot, even
        // though normal workspace admission has already guarded against close.
        self.workspaces.result_root(name, Some(registration))
      }
      None if binding.workspace.is_some() || binding.registration.is_some() => {
        Err(fs::invalid_param(
          "fs.write",
          "precondition",
          "node resource creation has a workspace binding",
        ))
      }
      None => Ok(None),
    }
  }
}

/// What a delivered `fs.read` answer may prove to a later mutation.
enum ReadEvidence {
  /// An ordinary paged read: normalized `Observed` or explicit version writes.
  Ordinary,
  /// A complete program read: explicit version only, never `Observed`.
  Program,
  /// A limited, partial, or stripped program read: no write authority.
  None,
}

fn read_evidence(result: &serde_json::Value) -> ReadEvidence {
  match result.get("program") {
    None => ReadEvidence::Ordinary,
    Some(program)
      if program.get("status").and_then(serde_json::Value::as_str) == Some("complete") =>
    {
      ReadEvidence::Program
    }
    Some(_) => ReadEvidence::None,
  }
}
