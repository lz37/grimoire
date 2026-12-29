use std::collections::BTreeMap;

use sigil_protocol::rpc::result::{MAX_RESULT_SUBMISSIONS, valid_result_submission};

use super::*;

/// The single terminal outcome of one request.
#[derive(Debug, Clone)]
pub enum Terminal {
  Ok(Value),
  Err(ProtocolError),
}

/// What can answer a request. Blocking by design: the dispatcher runs it on the
/// blocking pool, so an implementation may do real filesystem work.
pub trait Backend: Send + Sync {
  /// Answer one request inline. `watch` is this connection's record of what it
  /// has read, which is what an `Observed` precondition is compared against.
  fn execute(&self, request: &Request, watch: &Watch) -> Terminal;

  /// Admit one request against the workspace its parameters name.
  ///
  /// `Ok(None)` means the request is not workspace-scoped (or names no
  /// registered workspace, whose own lookup answers `ws_unknown`). An error is
  /// the admission refusal, answered before the request runs: a workspace that
  /// is closing accepts no new work. The returned guard is held for the whole
  /// request, which is what a graceful close drains.
  fn admit(&self, request: &Request) -> Result<Option<crate::workspace::WorkGuard>, ProtocolError> {
    let _ = request;
    Ok(None)
  }

  /// Long-running methods that stream `event` frames and control their own
  /// cleanup. `None` means [`Backend::execute`] owns the request.
  fn stream(
    &self,
    task: StreamTask,
    _link: shell::LinkContext,
  ) -> Option<BoxFuture<'static, Terminal>> {
    let _ = task;
    None
  }

  /// Start whatever this node keeps running for its own lifetime.
  ///
  /// Node-resident MCP servers start here, before any workspace exists and
  /// independently of every link. A server that does not start is recorded in
  /// the runtime — its failure is what `mcp.list`/`mcp.reload` report — and never
  /// stops the node or the other servers.
  fn start_resident(&self) -> BoxFuture<'static, ()> {
    Box::pin(async {})
  }

  /// End every MCP server that has gone `idle` without an operation, and report
  /// each one so the serving path can announce it.
  ///
  /// The reclamation policy is the node's (`[mcp] idle_ms`), so the threshold is
  /// passed in rather than baked into the backend. A backend with no MCP services
  /// reclaims nothing, which is the default: the serving path can ask any
  /// backend without knowing what it implements.
  fn reclaim_idle(&self, idle: Duration) -> BoxFuture<'static, Vec<IdleStop>> {
    let _ = idle;
    Box::pin(async { Vec::new() })
  }

  /// Take every notice whose coalescing window has elapsed.
  ///
  /// The serving path polls this on its own clock and sends one `notify` frame
  /// per entry. A backend that produces no notices never answers with one, which
  /// is the default: the loop can poll any backend without knowing what it
  /// implements.
  fn drain_notices(&self) -> Vec<Ready> {
    Vec::new()
  }

  /// Registry for link-owned transfer requests; a backend need not offer them.
  fn transfer_workspaces(&self) -> Option<Arc<Registry>> {
    None
  }

  /// What `hello` advertises beyond the node identity.
  fn surface(&self) -> Surface {
    Surface::default()
  }
}

/// One streaming request handed to a [`Backend`].
pub struct StreamTask {
  /// The request as it arrived; the future reads `params`, `id` and the
  /// relative deadline from it.
  pub request: Request,
  /// Where `event` frames go. The terminal frame is the dispatcher's job.
  pub out: mpsc::Sender<WeavedToSigil>,
  /// Set when the loop cancelled the request or the link is gone.
  pub stop: StopSignal,
  /// What this connection has read, so a read that streams also feeds the
  /// predicates a later write relies on.
  pub watch: Arc<Watch>,
}

/// One request's stop signal.
///
/// It is a latch, not a message: a cancellation that lands before the task
/// starts polling is still observed, and setting it twice is harmless.
#[derive(Debug, Clone)]
pub struct StopSignal {
  stop: Arc<watch::Sender<bool>>,
  promotion: Arc<std::sync::OnceLock<(Option<String>, tokio::sync::Notify)>>,
}

impl StopSignal {
  pub fn new() -> Self {
    Self {
      stop: Arc::new(watch::channel(false).0),
      promotion: Arc::default(),
    }
  }

  pub(crate) fn enable_handoff(&self, owner: Option<String>) -> &tokio::sync::Notify {
    &self
      .promotion
      .get_or_init(|| (owner, tokio::sync::Notify::new()))
      .1
  }

  pub(super) fn promote(&self, agent: Option<&str>) -> bool {
    if let Some((owner, ready)) = self.promotion.get()
      && owner.as_deref() == agent
      && !self.is_stopped()
    {
      ready.notify_one();
      return true;
    }
    false
  }

  /// Latch the signal. Later callers have nothing left to do.
  pub fn stop(&self) {
    self.stop.send_replace(true);
  }

  /// Resolve when the signal is latched, or when the dispatcher is gone.
  pub async fn stopped(&self) {
    let mut state = self.stop.subscribe();
    loop {
      if *state.borrow_and_update() {
        return;
      }
      if state.changed().await.is_err() {
        // Nobody can signal any more: the link that owned this request
        // is gone, which stops the work just as surely.
        return;
      }
    }
  }

  /// True when the signal is already latched.
  ///
  /// A blocking worker cannot await [`StopSignal::stopped`], so a traversal asks
  /// this between entries and between read chunks: a cancel or the caller's
  /// deadline ends the work instead of running it to completion for an answer
  /// nobody will read.
  pub fn is_stopped(&self) -> bool {
    *self.stop.borrow()
  }
}

impl Default for StopSignal {
  fn default() -> Self {
    Self::new()
  }
}

/// The M1 backend plus the workspace registry, its language-server and MCP
/// services and the process-wide job table: `node.ping`, `fs.*`, `shell.run`,
/// `shell.start`, `job.*`, `workspace.*`, `lsp.diagnostics` and the `mcp.*` family.
#[derive(Debug)]
pub struct NodeBackend {
  /// Every result this process wrote, one JSONL file each.
  pub(super) streams: Arc<StreamStore>,
  pub(super) shells: Arc<Shells>,
  pub(super) agents_root: Option<std::path::PathBuf>,
  /// One job table for the whole process. A new link reuses it, so a job started
  /// before a reconnect is still listed, readable and killable afterwards.
  pub(super) jobs: Arc<JobManager>,
  /// One registry for the whole process. A new link reuses it, so a workspace
  /// opened before a reconnect is still there afterwards.
  pub(super) workspaces: Arc<Registry>,
  /// The language servers those workspaces have started, one per workspace,
  /// shared by every agent and every link. They belong to the process, so a link
  /// that drops does not stop them.
  pub(super) lsp: Arc<LspRuntime>,
  /// The MCP servers those workspaces have started, shared the same way and
  /// ending with the process.
  pub(super) mcp: Arc<McpRuntime>,
  /// Whether `shell.*` may run outside every open workspace.
  pub(super) global_shell: bool,
  /// Every notice this process is holding, shared with the runtimes that post.
  pub(super) notices: Arc<Notices>,
}

/// The node-resident MCP servers a backend starts with itself.
#[derive(Debug, Default)]
pub(crate) struct NodeMcpConfig {
  /// The config file the table came from, so a reload re-reads the right file.
  pub(crate) source: Option<std::path::PathBuf>,
  pub(crate) servers: Vec<crate::workspace::McpServer>,
}

/// What one landed mutation settles to, once its bytes and its servers agree.
pub(super) struct Settled {
  /// The bytes the file holds now: what was written, or the formatter's result.
  pub(super) text: String,
  /// The file version of the final bytes, when a second write replaced them.
  pub(super) version: Option<String>,
  /// Receipts that describe exactly [`Settled::text`].
  pub(super) receipts: Vec<LspSync>,
  /// The formatting pass that produced those bytes, when one ran.
  pub(super) format: Option<LspFormat>,
}

impl NodeBackend {
  /// A backend for tests: no direnv, no shell outside a workspace, no
  /// node-resident MCP servers, and a result directory of its own.
  #[cfg(test)]
  pub fn new(shells: Arc<Shells>) -> Self {
    let streams = crate::stream::open_store(
      crate::test_support::temp_dir("backend-streams"),
      result_core::Limits::default(),
    )
    .expect("a result directory");
    Self::with_config(
      shells,
      EnvironmentConfig::default(),
      false,
      streams,
      NodeMcpConfig::default(),
    )
  }

  /// A backend for tests whose node-resident MCP scope is configured directly.
  #[cfg(test)]
  pub fn with_node_mcp(
    shells: Arc<Shells>,
    source: Option<std::path::PathBuf>,
    servers: Vec<crate::workspace::McpServer>,
  ) -> Self {
    let streams = crate::stream::open_store(
      crate::test_support::temp_dir("backend-node-streams"),
      result_core::Limits::default(),
    )
    .expect("a result directory");
    Self::with_config(
      shells,
      EnvironmentConfig::default(),
      false,
      streams,
      NodeMcpConfig { source, servers },
    )
  }

  pub(super) fn with_config(
    shells: Arc<Shells>,
    environment: EnvironmentConfig,
    global_shell: bool,
    streams: Arc<StreamStore>,
    node_mcp: NodeMcpConfig,
  ) -> Self {
    let notices = Notices::new();
    let workspaces = Arc::new(Registry::with_node_mcp(
      environment,
      node_mcp.source,
      node_mcp.servers,
    ));
    workspaces.watch(Arc::clone(&notices));
    Self {
      streams,
      shells,
      agents_root: crate::paths::agents_root(),
      jobs: Arc::new(JobManager::new()),
      workspaces,
      lsp: Arc::new(LspRuntime::with_notices(Arc::clone(&notices))),
      mcp: Arc::new(McpRuntime::with_notices(Arc::clone(&notices))),
      global_shell,
      notices,
    }
  }

  /// The backend a config resolves to: its shells, its environment, its shell
  /// scope, its node-resident MCP servers, and the result store the serving path
  /// opened.
  pub fn from_config(config: &crate::config::Config, streams: Arc<StreamStore>) -> Self {
    let shells = Arc::new(Shells::resolve(&config.shells));
    let source = (!config.source.as_os_str().is_empty()).then(|| config.source.clone());
    Self::with_config(
      shells,
      config.environment.clone(),
      config.global_shell,
      streams,
      NodeMcpConfig {
        source,
        servers: config.node_mcp.clone(),
      },
    )
  }

  /// Queue one written document for every language server that handles it.
  ///
  /// `ordered` is the mutation slot the caller still holds, which is what makes the
  /// queue order the disk order. Every receipt names the same document version: the
  /// bytes reached the disk once, and each server was handed that one revision.
  ///
  /// Nothing here can fail the write it describes: a path outside every workspace, a
  /// file type no server handles, a workspace without a startable entry, or a program
  /// that cannot be started all answer an empty list, and the caller then sends no
  /// receipt at all.
  pub(super) fn synced(
    &self,
    workspace: Option<&str>,
    path: &str,
    text: &str,
    ordered: &fs::mutate::Exclusive,
  ) -> Vec<LspSync> {
    let Some(workspace) = workspace else {
      return Vec::new();
    };
    let Ok(root) = self.workspaces.root(workspace) else {
      return Vec::new();
    };
    let Ok(servers) = self.workspaces.lsp_servers(workspace) else {
      return Vec::new();
    };
    let Ok(environment) = self.workspaces.environment(workspace) else {
      return Vec::new();
    };
    self.lsp.synced(
      workspace,
      &root,
      &servers,
      &environment,
      std::path::Path::new(path),
      text,
      ordered,
    )
  }

  /// Bring one landed mutation to its final state inside the caller's slot.
  ///
  /// The order is fixed by the contract: the bytes the caller wrote are queued for
  /// the workspace's servers, then — only when the caller asked for formatting and
  /// a workspace was associated — one formatter is asked about exactly those bytes,
  /// its result is written over the file, and that final version is queued again.
  /// Holding the mutation slot across all four steps is what makes every version a
  /// server sees describe the bytes that were on disk when it was queued.
  ///
  /// A formatter that is absent, unsupported, slow or broken changes nothing that
  /// already succeeded: the original bytes stay on disk, the original receipts stay
  /// valid for them, and the failure travels in the returned report. A final write
  /// that fails for a filesystem reason is treated the same way — the mutation
  /// already happened, and rewriting the file again is a second operation whose
  /// failure is not the first one's.
  #[allow(clippy::too_many_arguments)]
  pub(super) fn settle(
    &self,
    workspace: Option<&str>,
    display: &str,
    text: &str,
    wants_format: bool,
    explicit_version: Option<&str>,
    budget: Duration,
    watch: &Watch,
    ordered: &fs::mutate::Exclusive,
  ) -> Settled {
    let mut settled = Settled {
      text: text.to_string(),
      version: None,
      receipts: self.synced(workspace, display, text, ordered),
      format: None,
    };
    if !wants_format {
      return settled;
    }
    let Some(workspace) = workspace else {
      return settled;
    };
    let Ok(root) = self.workspaces.root(workspace) else {
      return settled;
    };
    let Ok(servers) = self.workspaces.lsp_servers(workspace) else {
      return settled;
    };
    let Ok(environment) = self.workspaces.environment(workspace) else {
      return settled;
    };
    let path = std::path::Path::new(display);
    let outcome = self.lsp.formatted(
      workspace,
      &root,
      &servers,
      &environment,
      lsp::FormatSource { path, text },
      budget,
      ordered,
    );
    if outcome.text == settled.text {
      settled.format = outcome.format;
      return settled;
    }
    let format = outcome.format;
    let written = {
      let params = FsWriteParams {
        path: display.to_string(),
        content: outcome.text,
        precondition: explicit_version.map(|version| {
          sigil_protocol::rpc::fs::Precondition::ExplicitVersion {
            version: version.to_string(),
          }
        }),
        workspace: None,
        format: None,
      };
      fs::mutate::write_ordered(&params, watch, ordered)
    };
    match written {
      Ok(rewritten) => {
        // The formatter's result is the document's final revision, so the
        // receipts are re-queued against it rather than carried over from the
        // version that only ever existed mid-pass.
        settled.receipts = self.synced(Some(workspace), display, &rewritten.after, ordered);
        settled.text = rewritten.after;
        settled.version = Some(rewritten.version);
        settled.format = format;
      }
      Err(error) => {
        settled.format = format.map(|report| LspFormat {
          status: FormatStatus::Failed,
          error: Some(error),
          ..report
        });
      }
    }
    settled
  }

  /// Layer the live service statuses over one workspace record.
  ///
  /// The registry reports what was configured; a server that has been started
  /// since is `running`, one that failed or exited is `degraded`, and the workspace
  /// status is the worst of them. An MCP status is only asked of the registration
  /// this record belongs to: a runtime entry left over from a closed or reloaded
  /// generation describes a workspace that no longer exists.
  pub(super) fn decorate(&self, info: WorkspaceInfo) -> WorkspaceInfo {
    let registration = self.workspaces.identity(&info.name);
    self.decorate_at(info, registration)
  }

  fn decorate_at(&self, mut info: WorkspaceInfo, registration: Option<u64>) -> WorkspaceInfo {
    for service in &mut info.lsp {
      service.status = self.lsp.service_status(&info.name, &service.server);
    }
    if let Some(registration) = registration {
      for service in &mut info.mcp {
        service.status = self.mcp.status(&info.name, registration, &service.server);
      }
    }
    info.status = workspace::aggregate(&info.lsp, &info.mcp);
    info
  }

  pub(super) fn workspace_status(
    &self,
    params: WorkspaceStatusParams,
    expected_registration: Option<&str>,
  ) -> Result<WorkspaceStatusResult, ProtocolError> {
    let (registration, pending_config) = self.workspaces.status_snapshot_for(
      &params.name,
      params
        .view
        .map(|_| sigil_protocol::rpc::workspace::ConfigChangeFamily::Lsp),
      expected_registration,
    )?;
    let info = self.decorate_at(registration.info, Some(registration.id));
    let page = match (params.view, params.selector) {
      (Some(WorkspaceStatusView::Lsp), tokens) => Some(
        vfs_render::lsp::read_servers(&info.lsp, tokens.as_deref().unwrap_or_default(), LSP_LIST)
          .map(Into::into)
          .map_err(|error| error.protocol(&LSP_LIST.action))?,
      ),
      (None, Some(tokens)) => Some(
        vfs_render::workspace::read_status(&info, &tokens)
          .map_err(|error| error.protocol(&WORKSPACE_STATUS.action))?,
      ),
      (None, None) => None,
    };
    Ok(WorkspaceStatusResult {
      info,
      page,
      pending_config,
    })
  }

  pub(super) fn job_list(&self, params: JobListParams) -> Result<JobListResult, ProtocolError> {
    let jobs = self.jobs.list();
    let total = jobs.len() as u32;
    let Some(view) = params.view else {
      return Ok(JobListResult {
        jobs,
        total,
        page: None,
      });
    };
    let rendered = vfs_render::jobs::read_jobs(
      jobs.iter().map(|job| vfs_render::jobs::JobRow {
        target: &view.target,
        node: "",
        job: job.into(),
      }),
      [],
      &view.selector,
      JOB_LIST,
    )
    .map_err(|error| error.protocol(&JOB_LIST.action))?;
    let mut jobs: Vec<_> = jobs.into_iter().map(Some).collect();
    Ok(JobListResult {
      jobs: rendered
        .job_indices
        .into_iter()
        .filter_map(|index| jobs[index].take())
        .collect(),
      total,
      page: Some(rendered.page.into()),
    })
  }

  /// Every workspace, with the same overlay `workspace.status` applies.
  ///
  /// The internal RPC carries complete neutral facts: the host merges them and
  /// lays out the model's page, so this call neither slices nor truncates.
  pub(super) fn decorated_list(&self, caller: Option<&str>) -> WorkspaceListResult {
    let WorkspaceListResult { workspaces, held } = self.workspaces.list_for(caller);
    WorkspaceListResult {
      workspaces: workspaces
        .into_iter()
        .map(|info| self.decorate(info))
        .collect(),
      held,
    }
  }
}

impl NodeBackend {
  /// Resolve the durable owner of one stored-result request.
  ///
  /// A bound registration is checked under the same registry lock that
  /// resolves the workspace root, so a stale or absent registration is refused
  /// before any result is read, listed or released. An unbound call keeps the
  /// alias-only lookup: a missing name has no owner.
  fn result_owner(
    &self,
    request: &Request,
    workspace: Option<&str>,
  ) -> Result<Option<crate::stream::ResultOwner>, ProtocolError> {
    let expected = check_result_binding(request, workspace)?;
    match workspace {
      Some(name) => match self.workspaces.result_root(name, expected)? {
        Some(root) => Ok(Some(crate::stream::ResultOwner::workspace(
          request.agent.as_deref(),
          name,
          &root,
        ))),
        None => Ok(None),
      },
      None => Ok(Some(crate::stream::ResultOwner::node(
        request.agent.as_deref(),
      ))),
    }
  }

  /// `result.read`: one page of one stored result.
  ///
  /// The page is rendered by the result core ([`result_core::Page`]), so the
  /// caller never parses a selector, never slices bytes and never learns where the
  /// file is. A read also slides the result's idle clock: the results someone keeps
  /// reading are the ones that survive the janitor.
  pub(super) fn result_read(&self, request: &Request) -> Terminal {
    let params: ResultReadParams = match decode(request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    let owner = match self.result_owner(request, params.workspace.as_deref()) {
      Ok(owner) => owner,
      Err(error) => return Terminal::Err(error),
    };
    let Some(owner) = owner else {
      return Terminal::Err(result_unavailable(&params.id));
    };
    let key = match self.streams.resolve(Some(&owner.key()), &params.id) {
      Ok(key) => key,
      Err(error) => return Terminal::Err(result_read_error(&params.id, &error)),
    };
    let selector = params.selector.unwrap_or_default();
    if let Err(error) = Selector::parse(selector.iter().map(String::as_str), RESULT_READ) {
      return Terminal::Err(error.protocol(&RESULT_READ.action));
    }
    match self.streams.page(&key, &selector) {
      Ok(page) => {
        self.streams.touch(&key);
        Terminal::Ok(serde_json::json!(ResultReadResult {
          facts: page.facts(),
          text: page.text,
          first_line: page.first_line,
          last_line: page.last_line,
          total_lines: page.total_lines,
          next_selector: page.next_selector,
          truncated: page.truncated,
          closed: page.closed,
        }))
      }
      Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => Terminal::Err(
        ProtocolError::new(ErrorCode::BadFrame, error.to_string())
          .with_data(serde_json::json!({ "reason": REASON_INVALID_PARAMS, "field": "selector" })),
      ),
      Err(error) => Terminal::Err(result_read_error(&params.id, &error)),
    }
  }

  /// `result.list`: the results this caller still has on this node.
  pub(super) fn result_list(&self, request: &Request) -> Terminal {
    let params: ResultListParams = match decode(request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    let requested = params.submissions.as_deref().unwrap_or_default();
    if !requested.is_empty()
      && (requested.len() > MAX_RESULT_SUBMISSIONS
        || requested.iter().any(|id| !valid_result_submission(id))
        || !has_submission_owner(request, params.workspace.as_deref()))
    {
      return Terminal::Err(ProtocolError::new(
        ErrorCode::BadFrame,
        "result submissions require bounded identifiers and a bound Agent",
      ));
    }
    let owner = match self.result_owner(request, params.workspace.as_deref()) {
      Ok(owner) => owner,
      Err(error) => return Terminal::Err(error),
    };
    let results = match owner {
      Some(owner) => match self.streams.list(Some(&owner.key())) {
        Ok(results) => results,
        Err(error) => {
          return Terminal::Err(ProtocolError::new(
            ErrorCode::UpstreamError,
            format!("cannot list stored results: {error}"),
          ));
        }
      },
      None => Vec::new(),
    };
    let mut submissions = BTreeMap::new();
    let items = results
      .into_iter()
      .map(|file| {
        let item = ResultInfo {
          id: file.id,
          bytes: file.bytes,
          lines: file.lines,
          created_s: file.created_s,
          last_read_s: file.modified_ms / 1000,
          closed: file.closed,
        };
        if let Some(submission) = file.submission
          && requested.contains(&submission)
        {
          submissions.insert(submission, item.clone());
        }
        item
      })
      .collect();
    encode(
      vfs_render::results::read_results(items, params.selector.as_deref().unwrap_or_default())
        .map(|mut page| {
          page.submissions = (!submissions.is_empty()).then_some(submissions);
          page
        })
        .map_err(|error| error.protocol(&RESULT_LIST.action)),
    )
  }

  /// `result.release`: delete one result. Releasing twice is not an error.
  pub(super) fn result_release(&self, request: &Request) -> Terminal {
    let params: ResultReleaseParams = match decode(request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    let owner = match self.result_owner(request, params.workspace.as_deref()) {
      Ok(owner) => owner,
      Err(error) => return Terminal::Err(error),
    };
    let Some(owner) = owner else {
      return Terminal::Ok(serde_json::json!(ResultReleaseResult { released: false }));
    };
    let Ok(key) = self.streams.resolve(Some(&owner.key()), &params.id) else {
      return Terminal::Ok(serde_json::json!(ResultReleaseResult { released: false }));
    };
    match self.streams.remove(&key) {
      Ok(_) => encode(Ok(ResultReleaseResult { released: true })),
      Err(error) => Terminal::Err(
        ProtocolError::new(
          ErrorCode::UpstreamError,
          format!("cannot release result {}: {error}", params.id),
        )
        .with_data(serde_json::json!({ "reason": REASON_RESULT_UNAVAILABLE, "id": params.id })),
      ),
    }
  }
}

// Only a missing result retires its logical address. Never forward local I/O details.
fn result_read_error(id: &str, error: &std::io::Error) -> ProtocolError {
  match error.kind() {
    std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidInput => result_unavailable(id),
    _ => ProtocolError::new(
      ErrorCode::UpstreamError,
      "result storage temporarily unavailable",
    ),
  }
}

/// `result_unavailable`: the id does not name a result this caller holds.
///
/// It names neither the node nor the agent: an id is only unique inside one agent's
/// results, so "wrong agent" and "expired" must look the same from outside.
pub(crate) fn result_unavailable(id: &str) -> ProtocolError {
  ProtocolError::new(ErrorCode::Gone, format!("no result {id} on this node"))
    .with_data(serde_json::json!({ "reason": REASON_RESULT_UNAVAILABLE, "id": id }))
}

/// The target-native path a `fs.*` request names.
///
/// A `workspace` makes `raw` relative to that registered root; without one the
/// M1 absolute-path semantics apply unchanged, which is why the string is handed
/// back untouched rather than validated twice.
pub(crate) fn routed_path(
  registry: &Registry,
  workspace: &Option<String>,
  raw: &str,
) -> Result<String, ProtocolError> {
  match workspace {
    Some(name) => registry
      .resolve(name, raw)
      .map(|path| fs::path::display(&path)),
    None => Ok(raw.to_string()),
  }
}

/// The registered root a call that named a workspace projects its paths against.
///
/// `None` is a bare node call, which keeps the target's own absolute spelling. The
/// root is looked up before the operation runs, so a workspace that closed between
/// routing and the answer fails here instead of half-projecting a result. An
/// inferred association is not a routing decision and never supplies this root.
pub(crate) fn model_root(
  registry: &Registry,
  workspace: Option<&str>,
) -> Result<Option<std::path::PathBuf>, ProtocolError> {
  workspace.map(|name| registry.root(name)).transpose()
}

/// One result path in the spelling the call that produced it accepts back.
///
/// A workspace call is answered relative to that root; a node call keeps the
/// native absolute string it already has, without a second allocation for a
/// projection that would return it unchanged.
pub(crate) fn model_path(root: Option<&std::path::Path>, path: String) -> String {
  match root {
    Some(root) => fs::path::model(std::path::Path::new(&path), Some(root)),
    None => path,
  }
}

/// Keep a read result's model path only when the same workspace accepts it back.
///
/// `accepted` is the path this node routed the request through, before the
/// operation canonicalized it. A link can resolve a canonical path beside the
/// workspace root; the root cannot name that path, so the answer keeps the
/// spelling the node already accepted. Access, canonical identity and versions
/// still describe the canonical target; only the displayed path falls back.
pub(crate) fn replayable_path(
  root: Option<&std::path::Path>,
  accepted: &std::path::Path,
  shown: String,
) -> String {
  match root {
    Some(root) if std::path::Path::new(&shown).is_absolute() => {
      fs::path::model(accepted, Some(root))
    }
    _ => shown,
  }
}

/// Which workspace a successful result belongs to.
///
/// An explicit name wins and is never re-derived: `ws/` does not switch to a
/// deeper nested workspace. An absolute request is associated with the deepest
/// registered root that contains the path the operation actually produced, or
/// with none — association observes, it never registers.
pub(crate) fn associated(
  explicit: Option<String>,
  registry: &Registry,
  path: &str,
) -> Option<String> {
  explicit.or_else(|| registry.attribute(path))
}

/// Serialize a result for the wire. A shape that cannot be encoded is a local
/// bug, and it must not take the link down.
pub(crate) fn encode<T: serde::Serialize>(result: Result<T, ProtocolError>) -> Terminal {
  match result {
    Ok(value) => match serde_json::to_value(value) {
      Ok(value) => Terminal::Ok(value),
      Err(error) => Terminal::Err(
        ProtocolError::new(
          ErrorCode::UpstreamError,
          format!("cannot encode result: {error}"),
        )
        .with_data(serde_json::json!({ "reason": REASON_ENCODE_FAILED })),
      ),
    },
    Err(error) => Terminal::Err(error),
  }
}

/// Decode `params` into the frozen shape. A wire-shape mismatch is a broken
/// request, not an operation outcome.
pub(crate) fn decode<T: DeserializeOwned>(request: &Request) -> Result<T, ProtocolError> {
  T::deserialize(&request.params).map_err(|error| {
    ProtocolError::new(
      ErrorCode::BadFrame,
      format!("invalid params for {}: {error}", request.method),
    )
    .with_data(serde_json::json!({ "reason": REASON_INVALID_PARAMS, "field": "params" }))
  })
}
