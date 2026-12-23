//! The process-wide language-server services, one actor per (workspace, server),
//! and the two operations other code has on them: queue a written version, and
//! answer an explicit query.
//!
//! A workspace may configure several servers, and several of them may analyse the
//! same file — `typescript`, `eslint` and `oxlint` over a `.ts`. The shape is
//! therefore a workspace manager over one actor per server, never one server per
//! workspace:
//!
//! * **One version, many servers.** A write assigns the document's next version once
//!   and queues it for every server whose entry handles the file, so all of them
//!   describe the same bytes. Versions are per `(workspace, path)`; publishes are
//!   per `(server, version)`.
//! * **Independent answers.** A server that cannot start, or that publishes nothing,
//!   ends its own entry with `error` and no diagnostics. One failing server never
//!   clears another's answer, and never fails the whole call.
//! * **Queue order is disk order.** [`LspRuntime::synced`] is called with the
//!   filesystem mutation slot still held, so no other write can land between this
//!   document's bytes and the versions queued for it.
//! * **A query waits on a version, never on a clock.** A versionless query reads the
//!   file, queues it as a new version and waits for exactly that version on every
//!   server; an exact query waits for the version a receipt named without queueing
//!   anything. `wait_ms` only bounds the wait, and an entry whose wait expires carries
//!   `timeout` rather than another version's diagnostics. The clocks that do bound the
//!   call belong to the request, not to a server: its relative deadline answers
//!   `timeout` at the deadline whatever `wait_ms` said, and a withdrawn request stops
//!   waiting at once instead of running its waits out for nobody.
//!
//! Which servers may execute is decided by the configuration module: every enabled
//! entry with a `command` whose file types match. An entry with neither is listed and
//! never run.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::Value;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  FormatStatus, LspDiagnosticFacts, LspDiagnosticsParams, LspDiagnosticsResult, LspFormat,
  LspHoverResult, LspLocation, LspLocationsResult, LspPositionParams, LspRange, LspServerHover,
  LspServerLocations, LspSync,
};
use sigil_protocol::rpc::shared::{DETAIL_NOT_UTF8, REASON_INVALID_PARAMS, REASON_TASK_FAILED};
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use vfs_core::{
  LSP_DEFINITION, LSP_DIAGNOSTICS, LSP_HOVER, LSP_IMPLEMENTATION, LSP_REFERENCES,
  LSP_TYPE_DEFINITION,
};
use vfs_render::lsp::{ServerHover, ServerLocations, read_hover, read_locations};

use super::config::LspServer;
use super::docs::{Docs, VersionState, Wait};
use super::file_uri;
use super::server::{self, Navigation, Server};
use crate::exec::{
  REASON_ENCODE_FAILED, StreamTask, Terminal, cancelled, deadline_error, decode, encode,
};
use crate::fs::mutate::Exclusive;
use crate::fs::path;
use crate::notices::{NoticeContext, Notices};
use crate::workspace::{Environment, REASON_UNKNOWN_WORKSPACE, Registry};

mod page;
mod queries;
mod reload;
mod stream;

pub(crate) use self::stream::{
  capabilities, code_actions, reload, rename, rename_file, request, status, symbols,
};

/// How long a query waits for a publish when it names no `wait_ms`.
pub const DEFAULT_WAIT_MS: u64 = 1_000;

/// The longest a query may ask to wait. Beyond this the caller's own deadline is
/// the honest bound, not a number in a request body.
pub const MAX_WAIT_MS: u64 = 30_000;

/// `data.reason` for a server that exited while something was waiting on it.
pub const REASON_LSP_EXITED: &str = "lsp_exited";

/// `data.reason` for a query whose wait expired with nothing published.
pub const REASON_LSP_WAIT_EXPIRED: &str = "lsp_wait_expired";

/// `reason` in an `lsp_exited` notice when the peer ended its own session.
pub const REASON_LSP_SESSION_EXITED: &str = "exited";
/// `reason` in an `lsp_exited` notice when this node ended the session: a close, a
/// reload, a stop.
pub const REASON_LSP_SESSION_STOPPED: &str = "stopped";
/// `reason` in an `lsp_exited` notice when the session never came up at all.
pub const REASON_LSP_SESSION_FAILED: &str = "failed";
/// `data.reason` for a navigation a server was asked about a document it does not
/// hold. Nothing is started for a query, so this is the honest answer instead.
pub const REASON_LSP_NOT_TRACKING: &str = "not_tracking";
/// `data.reason` for a navigation a server did not answer inside its budget.
pub const REASON_LSP_NAVIGATION_TIMEOUT: &str = "lsp_navigation_timeout";
/// `data.reason` for a navigation a server answered with an error object.
pub const REASON_LSP_NAVIGATION_FAILED: &str = "lsp_navigation_failed";

/// `data.reason` for a workspace this node holds no startable server for.
pub const REASON_LSP_UNCONFIGURED: &str = "lsp_unconfigured";

/// `data.reason` for a server that does not handle the queried file type.
pub const REASON_LSP_FILE_TYPE: &str = "lsp_file_type";

/// One server's navigation answer, before this crate projects it.
///
/// `value` is the server's own result — `null`, a `Location`, a `LocationLink`, an
/// array of either, or a hover object. `error` is set instead when this server
/// could not answer, so one failed server leaves the others intact.
#[derive(Debug, Clone)]
pub struct ServerNavigation {
  pub server: String,
  pub value: Option<Value>,
  pub error: Option<ProtocolError>,
}

/// One document version and every server's answer for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
  /// Version every entry describes.
  pub version: u64,
  /// One entry per server that was asked, in the workspace's declared order.
  pub servers: Vec<ServerAnswer>,
  /// Exact queued bytes for projecting UTF-16 positions. Pinned reads queue nothing.
  snapshot: Option<Arc<str>>,
}

/// One server's answer: diagnostics, or the reason it has none.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerAnswer {
  pub server: String,
  pub diagnostics: Vec<Value>,
  pub error: Option<ProtocolError>,
}

/// What one format-on-write pass produced.
///
/// `text` is the bytes the file should hold after the pass: the input when no server
/// could format it, otherwise the formatter's result. `format` is the report the wire
/// carries, and it is `None` exactly when no server advertised a formatter — a
/// workspace with no formatter has no pass to describe.
#[derive(Debug, Clone, PartialEq)]
pub struct Formatted {
  pub text: String,
  pub format: Option<LspFormat>,
}

/// The path and bytes one formatter pass is asked about.
#[derive(Debug, Clone, Copy)]
pub struct FormatSource<'a> {
  pub path: &'a Path,
  pub text: &'a str,
}

/// Every workspace's language-server services, keyed by workspace name.
///
/// Two mutexes describe one workspace's runtime: the entry map, and the lifetime
/// of the registration the entry belongs to. A close or a workspace reload takes
/// the lifetime first and the entry second, and a start that belongs to an
/// accepted reload reads them in the same order, so the lifetime always says
/// whether the entry a caller is about to start is still the one it was accepted
/// against.
pub struct LspRuntime {
  workspaces: Mutex<BTreeMap<String, Arc<WorkspaceLsp>>>,
  /// Where a session's end-of-life notice goes.
  notices: Arc<Notices>,
  /// The reloads this process has accepted, one per workspace and server.
  reloads: Mutex<BTreeMap<(String, String), Arc<reload::ReloadJob>>>,
  /// The lifetime of each workspace's current registration. A close and a
  /// workspace reload replace it, which is how accepted work learns that the
  /// registration it describes is gone.
  leases: Mutex<BTreeMap<String, Arc<Lease>>>,
}

/// The lifetime of one workspace registration's runtime state.
///
/// It is only ever held by name: whoever wants to start something revalidates it
/// against the map under the same lock, and a close that replaced it makes the
/// token useless. A server started by an accepted reload must never resurrect a
/// registration that is gone, and this token is what says "gone".
pub(crate) struct Lease;

impl Default for LspRuntime {
  fn default() -> Self {
    Self::new()
  }
}

impl std::fmt::Debug for LspRuntime {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("LspRuntime")
      .field("workspaces", &self.lock().keys().collect::<Vec<_>>())
      .finish()
  }
}

impl LspRuntime {
  /// A process with no server started, reporting into a hub nobody reads.
  pub fn new() -> Self {
    Self::with_notices(Notices::new())
  }

  /// A process whose servers report their end of life into `notices`.
  pub fn with_notices(notices: Arc<Notices>) -> Self {
    Self {
      workspaces: Mutex::new(BTreeMap::new()),
      notices,
      reloads: Mutex::new(BTreeMap::new()),
      leases: Mutex::new(BTreeMap::new()),
    }
  }

  /// The live service of one workspace, if this process has ever started anything
  /// for it.
  fn live(&self, name: &str) -> Option<Arc<WorkspaceLsp>> {
    self.lock().get(name).map(Arc::clone)
  }

  /// The lifetime of the workspace's current registration, created on first use.
  ///
  /// A close and a workspace reload replace it. Work that was accepted against
  /// the previous one revalidates it before it touches the runtime, which is what
  /// keeps an accepted reload from starting a server in a workspace that is gone.
  fn lease(&self, workspace: &str) -> Arc<Lease> {
    let mut leases = self.leases();
    Arc::clone(
      leases
        .entry(workspace.to_string())
        .or_insert_with(|| Arc::new(Lease)),
    )
  }

  /// Whether `lease` is still the lifetime of the workspace's registration.
  fn leased(&self, workspace: &str, lease: &Arc<Lease>) -> bool {
    self
      .leases()
      .get(workspace)
      .is_some_and(|current| Arc::ptr_eq(current, lease))
  }

  /// Stop one configured server, but only while `lease` still describes the
  /// workspace.
  ///
  /// The entry is read under the lifetime lock, so the process this ends belongs
  /// to the registration the caller was accepted against — never to a newer
  /// registration that reused the name. `false` means the lease was replaced and
  /// nothing was touched.
  ///
  /// The configuration stays in the registry: this is what a reload does before it
  /// starts the entry again. The workspace's other servers are untouched.
  fn fenced_stop(&self, workspace: &str, lease: &Arc<Lease>, server: &str) -> bool {
    let service = {
      let leases = self.leases();
      if !leases
        .get(workspace)
        .is_some_and(|current| Arc::ptr_eq(current, lease))
      {
        return false;
      }
      self.live(workspace)
    };
    if let Some(service) = service {
      service.stop_server(server);
    }
    true
  }

  /// Start one configured entry, but only while `lease` still describes the
  /// workspace.
  ///
  /// Creating the entry happens under the lifetime lock, so a close cannot
  /// interleave between "the lease is current" and "the workspace has an entry":
  /// a closed workspace is never given one again. A close that lands while the
  /// process is starting is answered by ending that process again, so stale
  /// accepted work leaves neither an entry nor a process behind.
  fn fenced_start(
    &self,
    workspace: &str,
    root: &Path,
    access: &Environment,
    lease: &Arc<Lease>,
    config: &LspServer,
  ) -> Result<WorkspaceStatus, ProtocolError> {
    let service = {
      let leases = self.leases();
      if !leases
        .get(workspace)
        .is_some_and(|current| Arc::ptr_eq(current, lease))
      {
        return Ok(WorkspaceStatus::Stopped);
      }
      self.workspace(workspace, root, access)
    };
    let started = service.ensure(config);
    if !self.leased(workspace, lease) {
      // The workspace closed or was reloaded while this process was starting: it
      // is not that registration's server, so it does not outlive the race.
      service.stop_server(&config.name);
      return Ok(WorkspaceStatus::Stopped);
    }
    started.map(|_| WorkspaceStatus::Running)
  }

  /// Queue `text`, which is already on disk at `path`, for every server that
  /// handles it.
  ///
  /// `_ordered` is the mutation slot the caller still holds: holding it is what
  /// makes the queue order the disk order. One version is assigned for the whole
  /// fan-out, so every receipt names the same revision. An empty answer means
  /// nothing was queued — no entry handles the path, or no process could be started
  /// — and the caller then sends no receipt: the write itself already succeeded and
  /// must not fail because a language server did not.
  #[allow(clippy::too_many_arguments)]
  pub fn synced(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    path: &Path,
    text: &str,
    _ordered: &Exclusive,
  ) -> Vec<LspSync> {
    let matching: Vec<&LspServer> = servers
      .iter()
      .filter(|server| server.is_startable() && server.handles(path))
      .collect();
    if matching.is_empty() {
      return Vec::new();
    }
    let Ok(uri) = file_uri(path) else {
      return Vec::new();
    };
    let service = self.workspace(workspace, root, access);
    let mut live = Vec::with_capacity(matching.len());
    for config in matching {
      // A server that cannot start queues nothing; the others still do.
      if let Ok(server) = service.ensure(config) {
        live.push((config, server));
      }
    }
    if live.is_empty() {
      return Vec::new();
    }
    let display = path::display(path);
    let version = service.docs.begin(&uri, &display);
    let text: Arc<str> = Arc::from(text);
    let mut receipts = Vec::with_capacity(live.len());
    for (config, server) in live {
      let language_id = config.language_id(path);
      if server.enqueue(uri.clone(), Arc::clone(&text), version, language_id) {
        receipts.push(LspSync {
          server: config.name.clone(),
          version,
        });
      }
    }
    receipts
  }

  /// Format `text`, which the caller has just put on disk and queued for `servers`.
  ///
  /// The pass happens inside the caller's mutation slot: the version the formatter
  /// sees is the bytes that just landed, and no other write can slip between the
  /// request, the final write and the final queue. Exactly one server performs it —
  /// the first entry, in declared order, that handles the path and advertised
  /// `documentFormattingProvider`. A server that does not advertise it is skipped,
  /// because asking would only buy an error; the first server that does advertise it
  /// owns the outcome, so a workspace never has two formatters fighting over one
  /// file.
  ///
  /// Nothing here can fail the mutation. The returned `text` is what the file
  /// should hold — the input unchanged when no server could format it — and the
  /// returned report is present only when a server actually performed a pass.
  #[allow(clippy::too_many_arguments)]
  pub fn formatted(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    source: FormatSource<'_>,
    budget: Duration,
    _ordered: &Exclusive,
  ) -> Formatted {
    let FormatSource { path, text } = source;
    let unchanged = |text: &str| Formatted {
      text: text.to_string(),
      format: None,
    };
    let matching: Vec<&LspServer> = servers
      .iter()
      .filter(|server| server.is_startable() && server.handles(path))
      .collect();
    if matching.is_empty() {
      return unchanged(text);
    }
    let Ok(uri) = file_uri(path) else {
      return unchanged(text);
    };
    let service = self.workspace(workspace, root, access);
    let options = super::format::options_for(root, path, text).to_json();
    let deadline = Instant::now() + budget;
    for config in matching {
      // A server that cannot start is not this document's formatter; the next
      // entry still may be.
      let Ok(server) = service.ensure(config) else {
        continue;
      };
      let remaining = deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() {
        return Formatted {
          text: text.to_string(),
          format: Some(LspFormat {
            server: config.name.clone(),
            status: FormatStatus::Failed,
            error: Some(server::format_timeout(&config.name, budget)),
          }),
        };
      }
      let failure = |error: ProtocolError| Formatted {
        text: text.to_string(),
        format: Some(LspFormat {
          server: config.name.clone(),
          status: FormatStatus::Failed,
          error: Some(error),
        }),
      };
      match server.format(uri.clone(), options.clone(), remaining) {
        Ok(server::FormatAnswer::Unsupported) => continue,
        Ok(server::FormatAnswer::Edits(result)) => {
          let edits = match super::format::parse_edits(&config.name, &result) {
            Ok(edits) => edits,
            Err(error) => return failure(error),
          };
          let formatted = match super::format::apply_edits(&config.name, text, &edits) {
            Ok(formatted) => formatted,
            Err(error) => return failure(error),
          };
          let status = if formatted == text {
            FormatStatus::Unchanged
          } else {
            FormatStatus::Formatted
          };
          return Formatted {
            text: formatted,
            format: Some(LspFormat {
              server: config.name.clone(),
              status,
              error: None,
            }),
          };
        }
        Err(error) => return failure(error),
      }
    }
    unchanged(text)
  }

  /// Stop every server of this workspace.
  ///
  /// Called by a close and by a workspace reload: the configuration a running
  /// process was started from no longer describes the workspace. The next
  /// matching operation starts fresh processes lazily.
  ///
  /// The lifetime goes first: an accepted reload that is still running holds the
  /// old one, and revalidating it tells that job to finish without starting
  /// anything — a closed workspace is never brought back to life by work it
  /// accepted before it closed.
  pub fn stop_workspace(&self, workspace: &str) {
    {
      let mut leases = self.leases();
      leases.remove(workspace);
    }
    if let Some(service) = self.take(workspace) {
      service.stop();
    }
  }

  /// The live status of one configured server, for the workspace wire shape.
  ///
  /// A server this runtime has never started is `stopped`; one whose process is
  /// still driving documents is `running`; one that failed to start or exited on
  /// its own is `degraded`.
  pub fn service_status(&self, workspace: &str, server: &str) -> WorkspaceStatus {
    let service = {
      let services = self.lock();
      services.get(workspace).map(Arc::clone)
    };
    match service {
      Some(service) => service.status(server),
      None => WorkspaceStatus::Stopped,
    }
  }

  /// Answer one explicit query, one entry per matching server.
  ///
  /// `servers` are the workspace's configured entries, in declared order; the ones
  /// that may run and that handle the path are asked. A versionless query assigns
  /// the document's next version once and queues it for all of them; an exact query
  /// waits for the version a receipt named without queueing anything. Only two
  /// things fail the whole call: no server may serve the path (`lsp_unavailable`),
  /// and a version that was superseded or never queued (`gone`).
  #[allow(clippy::too_many_arguments)]
  pub async fn diagnostics(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    path: &Path,
    version: Option<u64>,
    wait: Duration,
  ) -> Result<Answer, ProtocolError> {
    let matching: Vec<LspServer> = servers
      .iter()
      .filter(|server| server.is_startable() && server.handles(path))
      .cloned()
      .collect();
    if matching.is_empty() {
      return Err(unavailable_for(workspace, servers, path, None));
    }
    let uri = file_uri(path)?;
    let display = path::display(path);
    let service = self.workspace(workspace, root, access);

    // Start what can start, and queue one version for all of them.
    let prepared = {
      let service = Arc::clone(&service);
      let uri = uri.clone();
      let display = display.clone();
      let path = path.to_path_buf();
      tokio::task::spawn_blocking(move || {
        service.prepare(&matching, &uri, &display, &path, version)
      })
      .await
      .map_err(task_failed)?
    };
    let prepared = prepared?;

    let Prepared {
      version,
      entries,
      snapshot,
    } = prepared;

    // Every server then answers on its own, on the same version.
    let waits: Vec<_> = entries
      .into_iter()
      .map(|entry| {
        let service = Arc::clone(&service);
        let uri = uri.clone();
        let display = display.clone();
        async move { service.ask(&entry, &uri, &display, version, wait).await }
      })
      .collect();
    let mut answers = Vec::with_capacity(waits.len());
    for outcome in join_all(waits).await {
      // The only whole-call failure left: the version stopped being current
      // while this call was starting.
      answers.push(outcome?);
    }
    Ok(Answer {
      version,
      servers: answers,
      snapshot,
    })
  }

  /// Ask every server that already tracks the document one navigation question.
  ///
  /// `servers` are the workspace's entries that may serve the path, in declared
  /// order; the ones with a live session holding the document are asked, the rest
  /// are silent. Nothing is started and no version is queued: a navigation is a
  /// question about what a server already knows. Each answer is that server's own
  /// result, and one server's failure is reported next to the others' answers
  /// rather than failing the call.
  #[allow(clippy::too_many_arguments)]
  pub async fn navigation(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    uri: &str,
    position: Value,
    navigation: Navigation,
    extra: Value,
    budget: Duration,
  ) -> Result<Vec<ServerNavigation>, ProtocolError> {
    let service = self.workspace(workspace, root, access);
    let tracked = service.tracked(servers, uri);
    if tracked.is_empty() {
      return Ok(Vec::new());
    }
    let deadline = Instant::now() + budget;
    let waits: Vec<_> = tracked
      .into_iter()
      .map(|(config, server)| {
        let uri = uri.to_string();
        let position = position.clone();
        let extra = extra.clone();
        let remaining = deadline.saturating_duration_since(Instant::now());
        let name = config.name;
        async move {
          let outcome = tokio::task::spawn_blocking(move || {
            server.navigate(navigation, &uri, position, extra, remaining)
          })
          .await
          .map_err(task_failed)?;
          Ok(match outcome {
            Ok(value) => ServerNavigation {
              server: name,
              value: Some(value),
              error: None,
            },
            Err(error) => ServerNavigation {
              server: name,
              value: None,
              error: Some(error),
            },
          })
        }
      })
      .collect();
    let mut answers = Vec::with_capacity(waits.len());
    for outcome in join_all(waits).await {
      answers.push(outcome?);
    }
    Ok(answers)
  }

  fn workspace(&self, name: &str, root: &Path, access: &Environment) -> Arc<WorkspaceLsp> {
    let mut services = self.lock();
    Arc::clone(services.entry(name.to_string()).or_insert_with(|| {
      Arc::new(WorkspaceLsp::new(
        name,
        root,
        access.clone(),
        Arc::clone(&self.notices),
      ))
    }))
  }

  fn take(&self, name: &str) -> Option<Arc<WorkspaceLsp>> {
    self.lock().remove(name)
  }

  fn lock(&self) -> MutexGuard<'_, BTreeMap<String, Arc<WorkspaceLsp>>> {
    self
      .workspaces
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  /// The workspace lifetimes.
  ///
  /// Taken before [`LspRuntime::lock`], never after: a close invalidates the
  /// lifetime and then ends the entry, and a fenced start reads the entry while
  /// it holds the lifetime.
  fn leases(&self) -> MutexGuard<'_, BTreeMap<String, Arc<Lease>>> {
    self
      .leases
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

impl Drop for LspRuntime {
  fn drop(&mut self) {
    let services = std::mem::take(&mut *self.lock());
    for (_, service) in services {
      service.stop();
    }
  }
}

/// One workspace's servers and documents.
struct WorkspaceLsp {
  name: String,
  root: PathBuf,
  environment: Environment,
  /// Where this workspace's servers report their end of life.
  notices: Arc<Notices>,
  docs: Arc<Docs>,
  servers: Mutex<BTreeMap<String, Slot>>,
}

/// One configured server in one workspace.
#[derive(Default)]
struct Slot {
  server: Option<Arc<Server>>,
  /// Why the last start failed, cleared by the next attempt that works.
  failure: Option<String>,
}

/// One configured server and whether it may answer.
struct Entry {
  config: LspServer,
  /// The live actor, or why there is none.
  server: Result<Arc<Server>, ProtocolError>,
}

/// Everything a query needs before it can wait: the document version it is about,
/// and one entry per server that was asked.
struct Prepared {
  version: u64,
  entries: Vec<Entry>,
  /// The exact snapshot queued for a versionless query, shared with every server
  /// that received it. The public projection converts that version's diagnostics
  /// against these bytes instead of rereading a file that may have changed; `None`
  /// for a pinned query or when no server could be queued.
  snapshot: Option<Arc<str>>,
}

impl WorkspaceLsp {
  fn new(name: &str, root: &Path, environment: Environment, notices: Arc<Notices>) -> Self {
    Self {
      name: name.to_string(),
      root: root.to_path_buf(),
      environment,
      notices,
      docs: Arc::new(Docs::new()),
      servers: Mutex::new(BTreeMap::new()),
    }
  }

  fn status(&self, server: &str) -> WorkspaceStatus {
    let servers = self.lock();
    let Some(slot) = servers.get(server) else {
      return WorkspaceStatus::Stopped;
    };
    match &slot.server {
      Some(server) if server.is_alive() => WorkspaceStatus::Running,
      // A process that exited on its own is degraded until something asks for
      // it again and a fresh one starts.
      Some(_) => WorkspaceStatus::Degraded,
      None if slot.failure.is_some() => WorkspaceStatus::Degraded,
      None => WorkspaceStatus::Stopped,
    }
  }

  /// The live server for one configured entry, started on first use.
  ///
  /// A server that died is replaced here, which is why a later operation after a
  /// crash — or after a missing binary was installed — works again without any
  /// explicit start.
  fn ensure(&self, config: &LspServer) -> Result<Arc<Server>, ProtocolError> {
    let mut servers = self.lock();
    let slot = servers.entry(config.name.clone()).or_default();
    if let Some(server) = &slot.server
      && server.is_alive()
    {
      return Ok(Arc::clone(server));
    }
    slot.server = None;
    // The actor carries the *server's* name, not the workspace's: publishes,
    // waiter failures and error bodies are all keyed by it.
    match Server::spawn(
      &config.name,
      &self.root,
      config,
      Arc::clone(&self.docs),
      &self.environment,
      NoticeContext::new(&self.name, &config.name, Arc::clone(&self.notices)),
    ) {
      Ok(server) => {
        slot.failure = None;
        slot.server = Some(Arc::clone(&server));
        Ok(server)
      }
      Err(error) => {
        let detail = error.to_string();
        slot.failure = Some(detail.clone());
        Err(
          ProtocolError::new(
            ErrorCode::LspUnavailable,
            format!(
              "language server {} cannot be started: {detail}",
              config.name
            ),
          )
          .with_data(serde_json::json!({
              "reason": REASON_LSP_UNCONFIGURED,
              "server": config.name,
              "command": config.program(),
              "root": path::display(&self.root),
          })),
        )
      }
    }
  }

  /// Start one configured entry and make sure it holds `uri`.
  ///
  /// This is what a document-addressed call that is not a navigation needs: it
  /// starts the server the way a write would, reads the bytes on disk, and queues
  /// one version for it, so the request describes the file the model can read.
  /// `None` means the entry could not be started; the caller reports that entry's
  /// failure rather than the call's.
  fn open(
    &self,
    config: &LspServer,
    path: &Path,
    display: &str,
    uri: &str,
  ) -> Result<Option<(Arc<Server>, u64)>, ProtocolError> {
    let server = match self.ensure(config) {
      Ok(server) => server,
      Err(_) => return Ok(None),
    };
    // The version this query waits for has to describe the bytes on disk, and no
    // write may slip between the read and the queue.
    let ordered = crate::fs::mutate::exclusive();
    let text = read_text(path, display)?;
    let version = self.docs.begin(uri, display);
    let language_id = config.language_id(path);
    server.enqueue(uri.to_string(), Arc::from(text), version, language_id);
    drop(ordered);
    Ok(Some((server, version)))
  }

  /// One row per configured entry: its lifecycle and what it is doing.
  fn states(&self, configs: &[LspServer]) -> Vec<sigil_protocol::rpc::lsp::LspServerStatus> {
    let servers = self.lock();
    configs
      .iter()
      .map(|config| {
        let slot = servers.get(&config.name);
        let status = match slot {
          Some(slot) => match &slot.server {
            Some(server) if server.is_alive() => WorkspaceStatus::Running,
            Some(_) => WorkspaceStatus::Degraded,
            None if slot.failure.is_some() => WorkspaceStatus::Degraded,
            None => WorkspaceStatus::Stopped,
          },
          None => WorkspaceStatus::Stopped,
        };
        let state = slot
          .and_then(|slot| slot.server.as_ref())
          .map(|server| server.state())
          .unwrap_or(super::server::ServerState {
            initialized: false,
            indexing: Vec::new(),
          });
        sigil_protocol::rpc::lsp::LspServerStatus {
          server: config.name.clone(),
          status,
          initialized: state.initialized,
          indexing: state.indexing,
        }
      })
      .collect()
  }

  /// Start every configured entry and collect the capabilities each answered with.
  fn capabilities(
    &self,
    configs: &[LspServer],
    deadline: Instant,
  ) -> Vec<(String, Option<serde_json::Value>)> {
    configs
      .iter()
      .map(|config| {
        let capabilities = match self.ensure(config) {
          Ok(server) => server.capabilities(deadline),
          Err(_) => None,
        };
        (config.name.clone(), capabilities)
      })
      .collect()
  }

  /// The servers this workspace has a live session for, in name order.
  fn running(&self) -> Vec<String> {
    let servers = self.lock();
    servers
      .iter()
      .filter(|(_, slot)| slot.server.as_ref().is_some_and(|server| server.is_alive()))
      .map(|(name, _)| name.clone())
      .collect()
  }

  /// Stop one server's process and forget why it failed, keeping its slot.
  fn stop_server(&self, server: &str) {
    let slot = {
      let mut servers = self.lock();
      servers.remove(server)
    };
    if let Some(slot) = slot
      && let Some(server) = slot.server
    {
      server.shutdown();
    }
  }

  /// The servers of this workspace that already hold `uri`.
  ///
  /// A navigation never starts a process, so this is the whole selection: an
  /// entry with no live session, or one that was never handed the document, is
  /// simply not asked.
  fn tracked(&self, configs: &[LspServer], uri: &str) -> Vec<(LspServer, Arc<Server>)> {
    let servers = self.lock();
    configs
      .iter()
      .filter_map(|config| {
        let server = servers.get(&config.name)?.server.as_ref()?;
        server
          .tracks(uri)
          .then(|| (config.clone(), Arc::clone(server)))
      })
      .collect()
  }

  /// Start the servers that may answer and, for a versionless query, queue the
  /// document as its next version for all of them.
  fn prepare(
    &self,
    configs: &[LspServer],
    uri: &str,
    display: &str,
    path: &Path,
    version: Option<u64>,
  ) -> Result<Prepared, ProtocolError> {
    let entries: Vec<Entry> = configs
      .iter()
      .map(|config| Entry {
        config: config.clone(),
        server: self.ensure(config),
      })
      .collect();
    let Some(version) = version else {
      if entries.iter().all(|entry| entry.server.is_err()) {
        // Nothing can be asked, so nothing is queued; the answer still names
        // the version the document is at, so a caller can see what was asked
        // about.
        return Ok(Prepared {
          version: self.docs.current(uri).unwrap_or(0),
          entries,
          snapshot: None,
        });
      }
      // Read and queue under the mutation slot: the version this query waits for
      // has to describe the bytes on disk, and no write may slip between the read
      // and the queue.
      let ordered = crate::fs::mutate::exclusive();
      let text: Arc<str> = Arc::from(read_text(path, display)?);
      let version = self.docs.begin(uri, display);
      for entry in &entries {
        if let Ok(server) = &entry.server {
          let language_id = entry.config.language_id(path);
          server.enqueue(uri.to_string(), Arc::clone(&text), version, language_id);
        }
      }
      drop(ordered);
      return Ok(Prepared {
        version,
        entries,
        snapshot: Some(text),
      });
    };
    match self.docs.state(uri, version) {
      VersionState::Current => Ok(Prepared {
        version,
        entries,
        snapshot: None,
      }),
      VersionState::Superseded { current } => {
        Err(super::docs::stale(None, display, version, current))
      }
      VersionState::Unknown => Err(unknown_version(None, display, version)),
    }
  }

  /// Ask one server for one version.
  ///
  /// A server that cannot start, or whose wait expires, answers with `error` and no
  /// diagnostics: an absent answer from one server is not a reason to fail the
  /// others. Only a document version that moved on is a whole-call `gone`.
  async fn ask(
    &self,
    entry: &Entry,
    uri: &str,
    display: &str,
    version: u64,
    wait: Duration,
  ) -> Result<ServerAnswer, ProtocolError> {
    let name = &entry.config.name;
    if let Err(error) = &entry.server {
      // A server that could not start has nothing to wait for; it is reported
      // as that one entry's failure.
      return Ok(ServerAnswer {
        server: name.clone(),
        diagnostics: Vec::new(),
        error: Some(error.clone()),
      });
    }
    let diagnostics = match self.docs.wait(uri, name, version) {
      Wait::Ready { diagnostics, .. } => Ok((*diagnostics).clone()),
      // A server that never names a version answers through a settled publish.
      // It is the best this node can know and the entry carries no error, but it
      // is not proof that the diagnostics describe this version: see the `docs`
      // module for what only a versioning server can establish.
      Wait::Settled { diagnostics } => Ok((*diagnostics).clone()),
      Wait::Pending { receiver, .. } => match tokio::time::timeout(wait, receiver).await {
        Ok(Ok(Ok(diagnostics))) => Ok((*diagnostics).clone()),
        Ok(Ok(Err(error))) => Err(error),
        Ok(Err(_)) => Err(server::unavailable(name, REASON_LSP_EXITED)),
        Err(_) => Err(
          ProtocolError::new(
            ErrorCode::Timeout,
            format!(
              "no diagnostics for {display} arrived within {} ms",
              wait.as_millis()
            ),
          )
          .with_data(serde_json::json!({
              "reason": REASON_LSP_WAIT_EXPIRED,
              "server": name,
              "path": display,
              "version": version,
              "wait_ms": wait.as_millis() as u64,
          })),
        ),
      },
      Wait::Stale { current } => {
        return Err(super::docs::stale(None, display, version, current));
      }
      Wait::Unknown => return Err(unknown_version(None, display, version)),
    };
    match diagnostics {
      Ok(diagnostics) => Ok(ServerAnswer {
        server: name.clone(),
        diagnostics,
        error: None,
      }),
      Err(error) => Ok(ServerAnswer {
        server: name.clone(),
        diagnostics: Vec::new(),
        error: Some(error),
      }),
    }
  }

  /// Stop every server, answer every waiter, and forget the failures.
  fn stop(&self) {
    let slots: Vec<Slot> = {
      let mut servers = self.lock();
      std::mem::take(&mut *servers).into_values().collect()
    };
    for slot in slots {
      if let Some(server) = slot.server {
        server.shutdown();
      }
    }
    self.docs.fail_all(
      &ProtocolError::new(
        ErrorCode::LspUnavailable,
        format!("workspace {:?} stopped its language servers", self.name),
      )
      .with_data(serde_json::json!({ "reason": REASON_LSP_EXITED })),
    );
  }

  fn lock(&self) -> MutexGuard<'_, BTreeMap<String, Slot>> {
    self
      .servers
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  /// Install a controlled peer as one server's process.
  #[cfg(test)]
  fn attach(
    &self,
    config: &LspServer,
    reader: Box<dyn futures_util::io::AsyncRead + Send + Unpin>,
    writer: Box<dyn futures_util::io::AsyncWrite + Send + Unpin>,
  ) -> std::io::Result<()> {
    let server = Server::attach(
      &config.name,
      &self.root,
      config,
      Arc::clone(&self.docs),
      reader,
      writer,
      NoticeContext::new(&self.name, &config.name, Arc::clone(&self.notices)),
    )?;
    self.lock().entry(config.name.clone()).or_default().server = Some(server);
    Ok(())
  }
}

/// A blocking task that could not even run is an upstream failure, not a diagnosis.
fn task_failed(error: tokio::task::JoinError) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("the language-server query task failed: {error}"),
  )
  .with_data(serde_json::json!({ "reason": REASON_TASK_FAILED }))
}

/// One `lsp.diagnostics` request, answered without events.
///
/// It lives on the streaming side because it needs the two controls only a stream
/// receives: the request's relative `deadline_ms`, which bounds the whole call — the
/// cold start, the version queue and every server's wait — and the `stop` latch,
/// which ends the call when the sigil withdraws it. `wait_ms` only bounds one
/// server's wait *inside* that budget, so a caller that asked for a long wait under
/// a short deadline is answered `timeout` at the deadline rather than held until the
/// wait expires.
pub fn diagnostics(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(async move { answer(task, &registry, &services).await })
}

async fn answer(task: StreamTask, registry: &Registry, services: &LspRuntime) -> Terminal {
  let StreamTask {
    request,
    out: _out,
    stop,
    ..
  } = task;
  let params: LspDiagnosticsParams = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  // A request withdrawn before this task started must not start a server or
  // queue a document version: the loop that withdrew it already answered
  // `cancelled`, and a version queued for nobody would only age a receipt.
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }
  let deadline = Duration::from_millis(request.deadline_ms);
  tokio::select! {
      biased;
      // The loop already answered `cancelled`; this task only drops its waiters.
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      // The answer is decided at the deadline: the waits that were still pending
      // are dropped with the future, so no receiver outlives this call.
      () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
      outcome = query(&params, registry, services) => match outcome {
          Ok(result) => encode(Ok::<_, ProtocolError>(result)),
          Err(error) => Terminal::Err(error),
      },
  }
}

async fn query(
  params: &LspDiagnosticsParams,
  registry: &Registry,
  services: &LspRuntime,
) -> Result<LspDiagnosticsResult, ProtocolError> {
  let wait = Duration::from_millis(params.wait_ms.unwrap_or(DEFAULT_WAIT_MS).min(MAX_WAIT_MS));
  let (workspace, path) = target(params.workspace.as_deref(), &params.path, registry)?;
  let root = registry.root(&workspace)?;
  let servers = configured(registry, &workspace, &path, params.server.as_deref())?;
  let environment = registry.environment(&workspace)?;
  let pinned = params.version.is_some();
  let want_facts = params.facts.unwrap_or(false) && !pinned;
  let mut answer = services
    .diagnostics(
      &workspace,
      &root,
      &servers,
      &environment,
      &path,
      params.version,
      wait,
    )
    .await?;
  // A version-pinned answer is a mutation's own raw advisory and keeps its exact
  // payload. A public read projects each diagnostic to the bounded fields its
  // page displays, converting start positions from UTF-16 units to 1-based
  // character columns against the exact snapshot queued for this version. The
  // renderer adds one to the zero-based values it reads, so the projected range
  // stores the converted zero-based character offset.
  if !pinned {
    let mut starts = Vec::new();
    for (server, section) in answer.servers.iter_mut().enumerate() {
      for (diagnostic, value) in section.diagnostics.iter_mut().enumerate() {
        if let Some((line, character)) = diagnostic_start(value) {
          starts.push(DiagnosticStart {
            server,
            diagnostic,
            line,
            character,
            column: character.saturating_add(1),
          });
        } else {
          *value = project_diagnostic(value, None);
        }
      }
    }
    convert_starts(answer.snapshot.take().as_deref(), &mut starts);
    for start in starts {
      let value = &answer.servers[start.server].diagnostics[start.diagnostic];
      let projected = project_diagnostic(value, Some((start.line, start.column)));
      answer.servers[start.server].diagnostics[start.diagnostic] = projected;
    }
  }
  let selector = params.selector.as_deref().unwrap_or_default();
  // Pinned diagnostic facts identify the document; public reads name the copyable path.
  let display = if pinned {
    path::display(&path)
  } else {
    path::model(&path, params.workspace.as_deref().map(|_| root.as_path()))
  };
  // Every server keeps a section, and one that failed states its own error
  // there: the document is the answer, so no server's answer is dropped and
  // none is paged a second time.
  let rows: Vec<vfs_render::lsp::ServerDiagnostics<'_>> = answer
    .servers
    .iter()
    .map(|server| vfs_render::lsp::ServerDiagnostics {
      server: &server.server,
      error: server.error.as_ref(),
      diagnostics: &server.diagnostics,
    })
    .collect();
  let capability = LSP_DIAGNOSTICS;
  let selected = vfs_render::lsp::read_diagnostics(&rows, selector, capability.clone(), want_facts)
    .map_err(|error| error.protocol(&capability.action))?;
  let selected_servers = if want_facts {
    answer
      .servers
      .iter()
      .zip(&selected.sections)
      .filter_map(|(server, section)| {
        let diagnostics = section
          .rows
          .iter()
          .filter_map(|&row| server.diagnostics.get(row).map(diagnostic_fact))
          .collect::<Vec<_>>();
        let error = if section.error {
          server.error.clone()
        } else {
          None
        };
        if diagnostics.is_empty() && error.is_none() {
          return None;
        }
        Some(LspDiagnosticFacts {
          server: server.server.clone(),
          diagnostics,
          error,
        })
      })
      .collect()
  } else {
    Vec::new()
  };
  let page = page::read(Ok(selected.page), capability.action.as_ref())?;
  // A caller that pinned a version asked about one write's bytes — a mutation's
  // own receipts — so it also gets every server's raw answer as facts. Otherwise
  // `facts: true` carries only the converted bounded rows and failure lines this
  // page completely served; the public read without either carries the page
  // alone.
  let servers = if pinned {
    Some(
      answer
        .servers
        .into_iter()
        .map(|server| LspDiagnosticFacts {
          server: server.server,
          diagnostics: server.diagnostics,
          error: server.error,
        })
        .collect(),
    )
  } else if want_facts {
    Some(selected_servers)
  } else {
    None
  };
  Ok(LspDiagnosticsResult {
    workspace,
    path: display,
    version: answer.version,
    page,
    servers,
  })
}

/// One `lsp.definition` request.
pub fn definition(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::Definition))
}

/// One `lsp.references` request.
pub fn references(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::References))
}

/// One `lsp.implementation` request.
pub fn implementation(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(
    task,
    registry,
    services,
    Navigation::Implementation,
  ))
}

/// One `lsp.type_definition` request.
pub fn type_definition(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(
    task,
    registry,
    services,
    Navigation::TypeDefinition,
  ))
}

/// One `lsp.hover` request.
pub fn hover(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::Hover))
}

/// One navigation request: decode, bound it by the caller's deadline, answer.
///
/// It lives on the streaming side for the same reason `lsp.diagnostics` does — the
/// relative deadline and the stop latch — and answers without events.
pub async fn navigation(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
  which: Navigation,
) -> Terminal {
  let StreamTask {
    request,
    out: _out,
    stop,
    ..
  } = task;
  let params: LspPositionParams = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }
  let budget = Duration::from_millis(request.deadline_ms.max(1));
  tokio::select! {
      biased;
      // The loop already answered `cancelled`; this task only stops.
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      () = tokio::time::sleep(budget) => Terminal::Err(deadline_error(budget)),
      outcome = asked(&params, &registry, &services, which, budget) => match outcome {
          Ok(result) => encode(Ok::<_, ProtocolError>(result)),
          Err(error) => Terminal::Err(error),
      },
  }
}

/// Resolve the document, convert the position, and project every answer.
async fn asked(
  params: &LspPositionParams,
  registry: &Registry,
  services: &LspRuntime,
  which: Navigation,
  budget: Duration,
) -> Result<serde_json::Value, ProtocolError> {
  let (workspace, path) = target(Some(&params.workspace), &params.path, registry)?;
  let root = registry.root(&workspace)?;
  let environment = registry.environment(&workspace)?;
  // No server configured for the file is the same `lsp_unavailable` a query
  // answers; servers that are merely not running are a silent empty answer.
  let servers = configured(registry, &workspace, &path, params.server.as_deref())?;
  let uri = file_uri(&path)?;
  // The caller counts characters and may name the token by symbol; the server
  // counts UTF-16 code units at a position. The document is the only thing that
  // knows how both differ.
  let column =
    super::position::resolve_column(&path, params.line, params.column, params.symbol.as_deref())?;
  let position = super::position::to_utf16(&path, params.line, column)?;
  let extra = match which {
    Navigation::References => serde_json::json!({
        "context": { "includeDeclaration": params.include_declaration.unwrap_or(true) },
    }),
    Navigation::Definition
    | Navigation::Hover
    | Navigation::Implementation
    | Navigation::TypeDefinition => serde_json::json!({}),
  };
  let answers = services
    .navigation(
      &workspace,
      &root,
      &servers,
      &environment,
      &uri,
      position,
      which,
      extra,
      budget,
    )
    .await?;
  // Every navigation call names a workspace, so the document and every location
  // it points at are spelled relative to that root; a path beside the root keeps
  // its absolute spelling. The canonical paths are what positions are converted
  // against and what the server was asked about.
  let model = path::model(&path, Some(&root));
  let mut files = super::position::Files::new();
  let selector = params.selector.as_deref().unwrap_or_default();
  let value = match which {
    Navigation::Definition
    | Navigation::References
    | Navigation::Implementation
    | Navigation::TypeDefinition => {
      let capability = match which {
        Navigation::Definition => LSP_DEFINITION,
        Navigation::References => LSP_REFERENCES,
        Navigation::Implementation => LSP_IMPLEMENTATION,
        Navigation::TypeDefinition => LSP_TYPE_DEFINITION,
        Navigation::Hover => unreachable!("hover is not a location answer"),
      };
      // Each server's locations are projected once and lent to the document, so
      // the renderer reads the same facts the answer holds.
      let projected: Vec<Vec<LspLocation>> = answers
        .iter()
        .map(|answer| {
          answer
            .value
            .as_ref()
            .map(|value| locations(&mut files, &root, value))
            .unwrap_or_default()
        })
        .collect();
      let rows: Vec<ServerLocations<'_>> = answers
        .iter()
        .zip(&projected)
        .map(|(answer, locations)| ServerLocations {
          server: &answer.server,
          error: answer.error.as_ref(),
          locations,
        })
        .collect();
      let selected = read_locations(
        &rows,
        selector,
        capability.clone(),
        params.facts.unwrap_or(false),
      )
      .map_err(|error| error.protocol(&capability.action))?;
      let servers = params.facts.unwrap_or(false).then(|| {
        answers
          .iter()
          .zip(&projected)
          .zip(&selected.sections)
          .filter_map(|((answer, locations), section)| {
            let locations = section
              .rows
              .iter()
              .filter_map(|&row| locations.get(row).cloned())
              .collect::<Vec<_>>();
            let error = if section.error {
              answer.error.clone()
            } else {
              None
            };
            if locations.is_empty() && error.is_none() {
              return None;
            }
            Some(LspServerLocations {
              server: answer.server.clone(),
              locations,
              error,
            })
          })
          .collect()
      });
      encode_navigation(LspLocationsResult {
        workspace,
        path: model,
        page: page::read(Ok(selected.page), capability.action.as_ref())?,
        servers,
      })?
    }
    Navigation::Hover => {
      // Hover text is the server's own prose or Markdown: it is supplied line
      // for line, with the span the server attributed it to.
      let projected: Vec<(String, Option<LspRange>)> = answers
        .iter()
        .map(|answer| match &answer.value {
          Some(value) => hovered(&mut files, &path, value),
          None => (String::new(), None),
        })
        .collect();
      let rows: Vec<ServerHover<'_>> = answers
        .iter()
        .zip(&projected)
        .map(|(answer, (contents, range))| ServerHover {
          server: &answer.server,
          error: answer.error.as_ref(),
          contents,
          range: *range,
        })
        .collect();
      let capability = LSP_HOVER;
      let selected = read_hover(
        &rows,
        &model,
        selector,
        capability.clone(),
        params.facts.unwrap_or(false),
      )
      .map_err(|error| error.protocol(&capability.action))?;
      let servers = params.facts.unwrap_or(false).then(|| {
        answers
          .iter()
          .zip(&projected)
          .zip(&selected.sections)
          .filter_map(|((answer, (contents, range)), section)| {
            let error = if section.error {
              answer.error.clone()
            } else {
              None
            };
            if !section.whole && error.is_none() {
              return None;
            }
            Some(LspServerHover {
              server: answer.server.clone(),
              contents: if section.whole {
                contents.clone()
              } else {
                String::new()
              },
              range: if section.whole { *range } else { None },
              error,
            })
          })
          .collect()
      });
      encode_navigation(LspHoverResult {
        workspace,
        path: model,
        page: page::read(Ok(selected.page), capability.action.as_ref())?,
        servers,
      })?
    }
  };
  Ok(value)
}

/// One server's definition or references answer, projected into field triples.
///
/// A server may answer `null`, one `Location`, one `LocationLink`, or an array of
/// either. A location that is not a `file:` URI has no path to report and is
/// dropped: this protocol reports files, not opaque addresses. Each path is
/// projected against the workspace root the call was made through, so a hit
/// inside the workspace is the spelling that same target's `read` takes; a target
/// beside the root keeps its absolute spelling. Positions are converted against
/// the canonical path, never against the spelling the answer shows.
fn locations(files: &mut super::position::Files, root: &Path, value: &Value) -> Vec<LspLocation> {
  let entries: Vec<&Value> = match value {
    Value::Null => Vec::new(),
    Value::Array(items) => items.iter().collect(),
    other => vec![other],
  };
  let mut out = Vec::with_capacity(entries.len());
  for entry in entries {
    // `Location` names `uri`; `LocationLink` names `targetUri` and gives the
    // selection inside the target, which is the position a caller jumps to.
    let (uri, range) = if let Some(uri) = entry.get("uri") {
      (uri, entry.get("range"))
    } else if let Some(uri) = entry.get("targetUri") {
      (
        uri,
        entry
          .get("targetSelectionRange")
          .or_else(|| entry.get("targetRange")),
      )
    } else {
      continue;
    };
    let Some(uri) = uri.as_str() else { continue };
    let Some(target) = file_path(uri) else {
      continue;
    };
    let Some(start) = range.and_then(|range| range.get("start")) else {
      continue;
    };
    let (Some(line), Some(character)) = (
      start.get("line").and_then(Value::as_u64),
      start.get("character").and_then(Value::as_u64),
    ) else {
      continue;
    };
    let point = files.point(&target, line as u32 + 1, character as u32);
    out.push(LspLocation {
      path: path::model(&target, Some(root)),
      line: point.line,
      column: point.column,
    });
  }
  out
}

/// The diagnostic start offset one unpinned diagnostic names, clamped to `u32`.
fn diagnostic_start(diagnostic: &Value) -> Option<(u32, u32)> {
  let start = diagnostic.get("range")?.get("start")?;
  let line = u32::try_from(start.get("line")?.as_u64()?).unwrap_or(u32::MAX);
  let character = u32::try_from(start.get("character")?.as_u64()?).unwrap_or(u32::MAX);
  Some((line, character))
}

/// One unpinned diagnostic's requested start offset, indexed back into its answer.
struct DiagnosticStart {
  server: usize,
  diagnostic: usize,
  line: u32,
  character: u32,
  /// The converted 1-based character column, or the server offset fallback.
  column: u32,
}

/// The zero-based snapshot line a diagnostic line addresses.
fn snapshot_line(line: u32) -> usize {
  usize::try_from(line.saturating_add(1).saturating_sub(1)).unwrap_or(usize::MAX)
}

/// Convert every requested start against one exact snapshot in sorted order.
///
/// Starts are grouped by line and walked once per line, so a long line is not
/// rescanned for each diagnostic and no line vector is allocated for the whole
/// snapshot. A line the snapshot lacks keeps the server's own offset as its
/// column, matching the old bounded-reader fallback.
fn convert_starts(snapshot: Option<&str>, starts: &mut [DiagnosticStart]) {
  let Some(snapshot) = snapshot else {
    return;
  };
  if starts.is_empty() {
    return;
  }
  starts.sort_unstable_by_key(|start| (snapshot_line(start.line), start.character));
  let mut lines = snapshot.split('\n').enumerate();
  let mut line = lines.next();
  let mut cursor = 0;
  while cursor < starts.len() {
    let index = snapshot_line(starts[cursor].line);
    while let Some((number, _)) = line {
      if number >= index {
        break;
      }
      line = lines.next();
    }
    let Some((number, text)) = line else {
      break;
    };
    if number != index {
      cursor += 1;
      continue;
    }
    let end = starts[cursor..]
      .iter()
      .position(|start| snapshot_line(start.line) != index)
      .map_or(starts.len(), |offset| cursor + offset);
    let trimmed = text.trim_end_matches(['\n', '\r']);
    let mut chars = trimmed.chars();
    let mut next = chars.next();
    let mut units = 0u32;
    let mut characters = 0u32;
    for start in &mut starts[cursor..end] {
      while let Some(one) = next {
        if units >= start.character {
          break;
        }
        units += one.len_utf16() as u32;
        characters += 1;
        next = chars.next();
      }
      start.column = characters + 1;
    }
    cursor = end;
  }
}

/// One unpinned diagnostic projected to the fields the page displays.
///
/// The converted start position is stored in the zero-based shape the renderer
/// adds one to (line unchanged, character the converted zero-based column).
/// Opaque payloads such as `data` and `relatedInformation` are not retained;
/// the pinned mutation path keeps its raw server objects separately.
fn project_diagnostic(diagnostic: &Value, start: Option<(u32, u32)>) -> Value {
  let mut out = serde_json::Map::new();
  if let Some((line, column)) = start {
    out.insert(
      "range".to_string(),
      serde_json::json!({
          "start": {
              "line": line,
              "character": column.saturating_sub(1),
          },
      }),
    );
  }
  if let Some(severity) = diagnostic.get("severity").filter(|value| value.is_number()) {
    out.insert("severity".to_string(), severity.clone());
  }
  if let Some(source) = diagnostic.get("source").and_then(Value::as_str) {
    out.insert("source".to_string(), Value::String(source.to_string()));
  }
  if let Some(code) = diagnostic.get("code").filter(|value| !value.is_null()) {
    let code = match code {
      Value::String(text) => Value::String(text.clone()),
      Value::Number(number) => Value::Number(number.clone()),
      other => Value::String(other.to_string()),
    };
    out.insert("code".to_string(), code);
  }
  if let Some(message) = diagnostic.get("message").and_then(Value::as_str) {
    out.insert("message".to_string(), Value::String(message.to_string()));
  }
  Value::Object(out)
}

/// One selected unpinned diagnostic as a one-based character fact.
fn diagnostic_fact(diagnostic: &Value) -> Value {
  let mut out = serde_json::Map::new();
  let (line, column) = diagnostic
    .get("range")
    .and_then(|range| range.get("start"))
    .and_then(|start| {
      Some((
        start.get("line")?.as_u64()?.saturating_add(1),
        start.get("character")?.as_u64()?.saturating_add(1),
      ))
    })
    .unwrap_or((0, 0));
  out.insert("line".to_string(), serde_json::json!(line));
  out.insert("column".to_string(), serde_json::json!(column));
  for key in ["severity", "source", "code", "message"] {
    if let Some(value) = diagnostic.get(key) {
      out.insert(key.to_string(), value.clone());
    }
  }
  Value::Object(out)
}

/// One server's hover answer: its text, flattened, and the range it names.
///
/// `contents` may be a string, a `MarkupContent`/`MarkedString` object (both carry
/// `value`), or an array of those; the parts are joined with a blank line. An empty
/// result means the server found nothing at the position.
fn hovered(
  files: &mut super::position::Files,
  path: &Path,
  value: &Value,
) -> (String, Option<LspRange>) {
  let contents = value.get("contents").and_then(text_of).unwrap_or_default();
  let range = value.get("range").and_then(|range| {
    let start = range.get("start")?;
    let end = range.get("end")?;
    Some(LspRange {
      start: files.point(
        path,
        start.get("line")?.as_u64()? as u32 + 1,
        start.get("character")?.as_u64()? as u32,
      ),
      end: files.point(
        path,
        end.get("line")?.as_u64()? as u32 + 1,
        end.get("character")?.as_u64()? as u32,
      ),
    })
  });
  (contents, range)
}

/// The plain text of one `MarkedString`/`MarkupContent`/string hover part.
fn text_of(value: &Value) -> Option<String> {
  match value {
    Value::String(text) => Some(text.clone()),
    Value::Array(items) => {
      let parts: Vec<String> = items.iter().filter_map(text_of).collect();
      (!parts.is_empty()).then(|| parts.join("\n\n"))
    }
    Value::Object(map) => map.get("value")?.as_str().map(str::to_string),
    _ => None,
  }
}

/// The target-native path a `file:` URI names, or `None` for any other scheme.
fn file_path(uri: &str) -> Option<PathBuf> {
  url::Url::parse(uri).ok()?.to_file_path().ok()
}

/// Encode one of this module's own answers.
fn encode_navigation<T: serde::Serialize>(value: T) -> Result<serde_json::Value, ProtocolError> {
  serde_json::to_value(value).map_err(|error| {
    ProtocolError::new(
      ErrorCode::UpstreamError,
      format!("cannot encode the navigation answer: {error}"),
    )
    .with_data(serde_json::json!({ "reason": REASON_ENCODE_FAILED }))
  })
}

/// The workspace and the canonical file a query names.
///
/// A named workspace makes `path` relative to its root; a bare path must be absolute
/// and is associated with the deepest open root that contains it. Either way the file
/// must exist.
fn target(
  workspace: Option<&str>,
  raw: &str,
  registry: &Registry,
) -> Result<(String, PathBuf), ProtocolError> {
  let joined = match workspace {
    Some(name) => registry.resolve(name, raw)?,
    None => {
      path::validate(raw)?;
      PathBuf::from(raw)
    }
  };
  let canonical =
    std::fs::canonicalize(&joined).map_err(|error| path::from_io(raw, "resolve", &error))?;
  let workspace = match workspace {
    Some(name) => name.to_string(),
    None => registry
      .attribute(&path::display(&canonical))
      .ok_or_else(|| unassociated(raw, registry))?,
  };
  Ok((workspace, canonical))
}

/// The workspace and the target-native path a move's destination names.
///
/// Unlike [`target`], the destination need not exist yet: it is what the move is
/// about to create. The parent directory must exist, so that is what is
/// canonicalized, and the file name is appended to it. The answer therefore names
/// the file the move will produce, not a path beside the directory it lands in.
fn destination(
  workspace: &str,
  raw: &str,
  registry: &Registry,
) -> Result<(String, PathBuf), ProtocolError> {
  let joined = registry.resolve(workspace, raw)?;
  let (parent, name) = match (joined.parent(), joined.file_name()) {
    (Some(parent), Some(name)) => (parent, name),
    _ => {
      return Err(
        ProtocolError::new(
          ErrorCode::BadFrame,
          format!("{raw} names no file a move can create"),
        )
        .with_data(serde_json::json!({
            "reason": REASON_INVALID_PARAMS,
            "field": "new_name",
            "path": path::display(&joined),
        })),
      );
    }
  };
  let parent =
    std::fs::canonicalize(parent).map_err(|error| path::from_io(raw, "resolve", &error))?;
  Ok((workspace.to_string(), parent.join(name)))
}

/// The servers that may answer for `path` in `workspace`, in declared order.
///
/// A named server narrows the answer to that entry alone; an unnamed query takes
/// every entry. The returned list keeps the configuration's order so an aggregate can
/// be compared with what the workspace declares. Nothing here starts a process or
/// drops an entry: an entry that may not run is reported by
/// [`LspRuntime::diagnostics`].
fn configured(
  registry: &Registry,
  workspace: &str,
  path: &Path,
  requested: Option<&str>,
) -> Result<Vec<LspServer>, ProtocolError> {
  let servers = registry.lsp_servers(workspace)?;
  if servers.is_empty() {
    return Err(unavailable_for(workspace, &servers, path, requested));
  }
  match requested {
    Some(name) => {
      if !servers.iter().any(|server| server.name == name) {
        return Err(unavailable_for(workspace, &servers, path, requested));
      }
      Ok(
        servers
          .into_iter()
          .filter(|server| server.name == name)
          .collect(),
      )
    }
    None => Ok(servers),
  }
}

/// `lsp_unavailable` for a workspace that configures nothing this node can ask.
fn unavailable_for(
  workspace: &str,
  servers: &[LspServer],
  path: &Path,
  requested: Option<&str>,
) -> ProtocolError {
  // A workspace that declares a server this node runs, but for other file types,
  // is a file-type answer; one that declares none is a configuration answer.
  let reason = if servers.iter().any(LspServer::is_startable) {
    REASON_LSP_FILE_TYPE
  } else {
    REASON_LSP_UNCONFIGURED
  };
  ProtocolError::new(
    ErrorCode::LspUnavailable,
    format!(
      "workspace {workspace:?} configures no language server this node can ask about {}",
      path::display(path)
    ),
  )
  .with_data(serde_json::json!({
      "reason": reason,
      "workspace": workspace,
      "path": path::display(path),
      "server": requested,
      "configured": servers
          .iter()
          .map(|server| server.name.as_str())
          .collect::<Vec<_>>(),
  }))
}

/// `ws_unknown` for an absolute path no open workspace contains.
fn unassociated(raw: &str, registry: &Registry) -> ProtocolError {
  let known: Vec<String> = registry
    .list()
    .workspaces
    .into_iter()
    .map(|workspace| workspace.name)
    .collect();
  ProtocolError::new(
    ErrorCode::WsUnknown,
    format!("no open workspace on this node contains {raw}"),
  )
  .with_data(serde_json::json!({
      "reason": REASON_UNKNOWN_WORKSPACE,
      "path": raw,
      "known": known,
  }))
}

/// The whole file a version is built from, or why it cannot be one.
fn read_text(path: &Path, display: &str) -> Result<String, ProtocolError> {
  let bytes = std::fs::read(path).map_err(|error| path::from_io(display, "read", &error))?;
  String::from_utf8(bytes).map_err(|error| {
    path::invalid(
      format!("{display} is not UTF-8 text"),
      serde_json::json!({
          "reason": path::REASON_ILLEGAL_ON_TARGET,
          "detail": DETAIL_NOT_UTF8,
          "path": display,
          "byte_offset": error.utf8_error().valid_up_to(),
      }),
    )
  })
}

/// `gone`/`stale_lsp_version` for a version this node never queued.
pub(crate) fn unknown_version(server: Option<&str>, display: &str, version: u64) -> ProtocolError {
  let mut data = serde_json::json!({
      "reason": super::REASON_STALE_LSP_VERSION,
      "path": display,
      "version": version,
  });
  if let Some(server) = server {
    data["server"] = serde_json::Value::from(server);
  }
  ProtocolError::new(
    ErrorCode::Gone,
    format!("version {version} of {display} was never queued on this node"),
  )
  .with_data(data)
}

#[cfg(test)]
mod tests;
