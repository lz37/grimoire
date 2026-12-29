//! Connecting to one MCP server over owned stdio or a remote endpoint.
//!
//! The protocol is the SDK's, not a hand-rolled one: [`rmcp`] owns the framing, the
//! `server/discover` or `initialize` negotiation, request ids, `tools/list` pagination and the
//! `notifications/cancelled` a dropped request sends upstream. What this module
//! adds is the three things the SDK cannot know on its own:
//!
//! * **How the child is started.** A program and an argument vector with the
//!   workspace root as its directory, no shell, and no inherited stderr — the same
//!   three rules the language-server spawn follows, so a server that logs
//!   generously cannot fill a pipe nobody drains.
//! * **What a dropped connection means.** The child belongs to weaved, not to the
//!   request that started it, so the handle is returned to the caller, which keeps
//!   it for the life of the server and ends it deliberately.
//! * **What the server actually sent.** The pipes are wrapped in [`Tap`] readers and
//!   writers before the SDK sees them, so a `Tool` or a tool result can be answered
//!   with the server's own JSON instead of the SDK's lossy model of it. The SDK
//!   still parses every byte and still decides what a message means; the tap only
//!   keeps a copy of what crossed the pipe.
//!
//! [`CatalogWatcher`] is the client half of the connection. It answers nothing the
//! protocol does not require, and it does the one thing a client must do here: when
//! the upstream says its tool list changed, the catalog this connection published
//! stops being current.

use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use process_wrap::tokio::{ChildWrapper, CommandWrap};
use rmcp::model::{ClientCapabilities, ClientConfig, Implementation, ProtocolVersion};
use rmcp::service::{
  ClientInitializeError, ClientLifecycleMode, ClientServiceExt, MaybeSendFuture,
  NotificationContext, RoleClient, RunningService,
};
use rmcp::transport::IntoTransport;
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::{ClientCacheConfig, ClientHandler, ServiceError};
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use super::catalog::{Catalog, ResourceCapability, Resources};
use super::config::McpServer;
use super::tap::Tap;
use super::{REASON_MCP_START_FAILED, network};
use crate::notices::NoticeContext;
use crate::process::configure_service;
use crate::workspace::{Environment, McpTransport};

/// The client a connection runs: a catalog watcher over the SDK's client service.
pub(crate) type ToolClient = CatalogWatcher;

/// One connection's client half.
///
/// It watches the two catalogs the upstream can invalidate and reports each
/// invalidation as one notice, coalesced by the node. Nothing else about a
/// notification is interpreted: the SDK owns the protocol, and a `list_changed` that
/// arrives with no client listening is the SDK's to drop.
#[derive(Debug, Clone)]
pub(crate) struct CatalogWatcher {
  catalog: Arc<Catalog>,
  resources: Arc<Resources>,
  notice: NoticeContext,
  protocol: ProtocolVersion,
}

impl CatalogWatcher {
  pub(crate) fn new(
    catalog: Arc<Catalog>,
    resources: Arc<Resources>,
    notice: NoticeContext,
  ) -> Self {
    Self {
      catalog,
      resources,
      notice,
      protocol: ProtocolVersion::LATEST_WITH_INITIALIZE,
    }
  }

  /// The resource state this connection declares into.
  pub(crate) fn resources(&self) -> Arc<Resources> {
    Arc::clone(&self.resources)
  }

  /// Report that one of this server's catalogs changed.
  fn changed(&self, tools: bool, resources: bool) {
    let mut fields = serde_json::Map::new();
    fields.insert("tools".to_string(), Value::Bool(tools));
    fields.insert("resources".to_string(), Value::Bool(resources));
    self
      .notice
      .post(sigil_protocol::frame::NOTIFY_MCP_CATALOG_CHANGED, fields);
  }
}

impl ClientHandler for CatalogWatcher {
  /// Drop the snapshot now; the next list or describe will enumerate again.
  fn on_tool_list_changed(
    &self,
    _context: NotificationContext<RoleClient>,
  ) -> impl Future<Output = ()> + MaybeSendFuture + '_ {
    self.catalog.invalidate();
    self.changed(true, false);
    std::future::ready(())
  }

  /// The upstream invalidated its resource catalog. The cached snapshot no
  /// longer describes it, so an old continuation must list again before it can
  /// be read.
  fn on_resource_list_changed(
    &self,
    _context: NotificationContext<RoleClient>,
  ) -> impl Future<Output = ()> + MaybeSendFuture + '_ {
    self.resources.invalidate();
    self.changed(false, true);
    std::future::ready(())
  }

  fn get_info(&self) -> ClientConfig {
    ClientConfig::new(
      ClientCapabilities::default(),
      Implementation::new("weaved", env!("CARGO_PKG_VERSION")),
    )
    .with_protocol_version(self.protocol.clone())
  }
}

/// Which kind of transport a live connection actually uses.
///
/// The full [`McpTransport`] carries endpoint credentials; a live instance and
/// the error path only need this distinction, so they remember the tag instead
/// of cloning a configuration snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TransportKind {
  Stdio,
  Network,
}

impl From<&McpTransport> for TransportKind {
  fn from(transport: &McpTransport) -> Self {
    match transport {
      McpTransport::Stdio => Self::Stdio,
      McpTransport::Network(_) => Self::Network,
    }
  }
}

/// The SDK owns the connection. Only stdio additionally owns a local process.
pub(crate) struct Started {
  pub(crate) service: RunningService<RoleClient, ToolClient>,
  pub(crate) stateful: bool,
  /// `None` for network and in-process peers.
  pub(crate) child: Option<Box<dyn ChildWrapper>>,
  /// The network bridge finishes session teardown after SDK transport EOF.
  pub(crate) bridge: Option<tokio::task::JoinHandle<()>>,
}

/// Keep the entire network startup below rmcp Auto's ten-second discovery
/// timeout. Only a protocol response, never silence, may trigger initialization.
const NETWORK_START_TIMEOUT: Duration = Duration::from_secs(9);

// The direct RPC's usual startup budget also bounds detached stdio starts,
// which no longer have a waiting caller to time out an unanswered initialize.
const STDIO_START_TIMEOUT: Duration = Duration::from_secs(60);

/// Both connection types run the SDK and tap over the same JSON-RPC framing.
pub(crate) async fn connect(
  server: &McpServer,
  root: &Path,
  catalog: Arc<Catalog>,
  resources: Arc<Resources>,
  tap: Arc<Tap>,
  notice: NoticeContext,
  environment: &Environment,
) -> Result<Started, ProtocolError> {
  let mut client = CatalogWatcher::new(catalog, resources, notice);
  if let McpTransport::Network(endpoint) = &server.transport {
    let start = async {
      let (stream, mut bridge) = network::connect(endpoint)
        .await
        .map_err(|detail| start_failure(server, detail))?;
      let (reader, writer) = tokio::io::split(stream);
      client.protocol = if endpoint.legacy_sse {
        ProtocolVersion::V_2024_11_05
      } else {
        ProtocolVersion::LATEST
      };
      let service = match handshake(recorded(reader, writer, tap), client).await {
        Ok(service) => service,
        Err(error) => {
          let detail = bridge
            .startup_failure()
            .unwrap_or_else(|| handshake_failure(&error));
          return Err(start_failure(server, detail));
        }
      };
      // The SDK reports the handshake complete as soon as it writes the
      // initialized notification (or discovers a stateless server). Wait for
      // the bridge to observe the corresponding HTTP exchange under the same
      // startup budget so a rejected or blocked notification is not Running.
      let stateful = bridge
        .ready()
        .await
        .map_err(|detail| start_failure(server, detail))?;
      Ok(Started {
        service,
        stateful,
        child: None,
        bridge: Some(bridge.into_task()),
      })
    };
    return tokio::time::timeout(NETWORK_START_TIMEOUT, start)
      .await
      .map_err(|_| {
        ProtocolError::new(
          ErrorCode::Timeout,
          format!("MCP server {} connection timed out", server.name),
        )
        .with_data(json!({"reason": REASON_MCP_START_FAILED, "server": server.name}))
      })?;
  }
  let directory = server.directory(root);
  #[cfg(windows)]
  let program = crate::process::windows_program(&server.command, &directory)
    .map_err(|error| start_failure(server, error.to_string()))?;
  #[cfg(not(windows))]
  let program = Path::new(&server.command);
  let mut command = CommandWrap::with_new(program.as_os_str(), |process| {
    process
      .args(&server.args)
      .current_dir(&directory)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      // A server that logs generously must not fill a pipe nobody drains.
      .stderr(Stdio::null());
    // The workspace environment first, then the server's own declarations:
    // a server's explicit `env` is the more specific statement.
    for key in &environment.unset {
      process.env_remove(key);
    }
    process.envs(&environment.env).envs(&server.env);
  });
  configure_service(&mut command);
  let child = command.spawn().map_err(|error| {
    start_failure(
      server,
      format!("cannot run the configured program: {error}"),
    )
  })?;
  // KillOnDrop alone can leave descendants when the handshake is cancelled.
  let mut pending = StartingChild(Some(child));
  let child = pending.0.as_mut().expect("newly spawned child");
  let stdin = child
    .stdin()
    .take()
    .ok_or_else(|| start_failure(server, "missing stdin pipe"))?;
  let stdout = child
    .stdout()
    .take()
    .ok_or_else(|| start_failure(server, "missing stdout pipe"))?;
  let service = tokio::time::timeout(
    STDIO_START_TIMEOUT,
    handshake(recorded(stdout, stdin, tap), client),
  )
  .await
  .map_err(|_| {
    ProtocolError::new(
      ErrorCode::Timeout,
      format!("MCP server {} initialization timed out", server.name),
    )
    .with_data(json!({"reason": REASON_MCP_START_FAILED, "server": server.name}))
  })?
  .map_err(|error| start_failure(server, handshake_failure(&error)))?;
  Ok(Started {
    service,
    stateful: true,
    child: pending.0.take(),
    bridge: None,
  })
}

struct StartingChild(Option<Box<dyn ChildWrapper>>);

impl Drop for StartingChild {
  fn drop(&mut self) {
    if let Some(child) = &mut self.0 {
      let _ = child.start_kill();
    }
  }
}

fn recorded<R, W>(
  reader: R,
  writer: W,
  tap: Arc<Tap>,
) -> AsyncRwTransport<RoleClient, RecordedRead<R>, RecordedWrite<W>>
where
  R: AsyncRead + Send + Unpin,
  W: AsyncWrite + Send + Unpin + 'static,
{
  AsyncRwTransport::new(
    RecordedRead::new(reader, Arc::clone(&tap)),
    RecordedWrite::new(writer, tap),
  )
}

/// Complete the SDK handshake over one transport and finish configuring the client.
///
/// The response cache is disabled here rather than left at its default: this client
/// answers with the server's own frames, and a cached `tools/list` reply is an
/// answer with no frame behind it. Every enumeration therefore asks the server, and
/// the recorder always has the pages the answer is built from.
pub(crate) async fn handshake<T, E, A>(
  transport: T,
  client: CatalogWatcher,
) -> Result<RunningService<RoleClient, ToolClient>, Box<ClientInitializeError>>
where
  T: IntoTransport<RoleClient, E, A>,
  E: std::error::Error + Send + Sync + 'static,
{
  // Callers report this error as text next to the servers that did start, so the
  // SDK's own handshake error travels boxed rather than inlined into every
  // result on this path.
  let resources = client.resources();
  let lifecycle = if client.protocol.has_initialize() {
    ClientLifecycleMode::Initialize
  } else {
    ClientLifecycleMode::Auto {
      preferred_versions: ProtocolVersion::KNOWN_VERSIONS
        .iter()
        .rev()
        .cloned()
        .collect(),
      legacy_version: Some(ProtocolVersion::LATEST_WITH_INITIALIZE),
    }
  };
  let service = client
    .serve_with_lifecycle(transport, lifecycle)
    .await
    .map_err(Box::new)?;
  service
    .peer()
    .set_response_cache_config(ClientCacheConfig::disabled())
    .await;
  // What the server said it can do about resources decides whether
  // `mcp.resources` answers a page or `mcp_unsupported`. A server that declared
  // nothing declares no capability: absence is not "empty".
  if let Some(info) = service.peer().peer_info() {
    resources.declare(
      info
        .capabilities
        .resources
        .as_ref()
        .map(|declared| ResourceCapability {
          list_changed: declared.list_changed.unwrap_or(false),
          subscribe: declared.subscribe.unwrap_or(false),
        }),
    );
  }
  Ok(service)
}

/// Let one child exit on its own, then end its tree.
///
/// Closing the transport already sent end-of-input, which is how an MCP server is
/// asked to stop; whatever the server does with that, its tree does not outlive the
/// connection. Whoever takes the child out of the slot reaps it, so an explicit
/// close and the supervision of a connection that ended on its own cannot race for
/// the same process.
pub(crate) async fn end_child(
  child: &std::sync::Mutex<Option<Box<dyn ChildWrapper>>>,
  patience: Duration,
) {
  let Some(child) = child
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
    .take()
  else {
    return;
  };
  reap(child, patience).await;
}

/// Give one owned child its bounded chance to end, then kill its tree.
///
/// End-of-input is how an MCP server is asked to stop, so the leader gets the
/// patience to exit on its own. While this connection still owns the leader's
/// identity, the tree kill then reaches whatever that leader started: the wrapper
/// signals the group (`killpg` on Unix, `TerminateJobObject` on Windows), not just
/// a pid that may no longer exist. An id whose ownership cannot be proven is never
/// signalled. The second wait is bounded so a process that cannot die does not
/// hold the close open.
///
/// On Unix that order is not a detail. A process-group id *is* the leader's pid, and
/// a pid is the kernel's to hand out again the moment it is reaped: waiting the
/// leader to death first and signalling its group afterwards would, in the gap
/// between the two, aim at a group this connection never made. [`wait_leader`]
/// therefore watches the exit without taking it — `WNOWAIT` reports it and leaves
/// the leader a zombie, so its pid, and with it its group id, stays reserved — and
/// the status is only taken by the final wait, once the group has been signalled.
pub(crate) async fn reap(mut child: Box<dyn ChildWrapper>, patience: Duration) {
  #[cfg(unix)]
  let leader = wait_leader(child.id().map(|pid| pid as libc::pid_t), patience).await;
  #[cfg(not(unix))]
  {
    // A job object is a handle rather than a number, so waiting here cannot make
    // the kill below address anything but this child's own tree.
    let _ = tokio::time::timeout(patience, crate::process::wait_leader(&mut *child)).await;
  }
  // The one case with no tree this connection may signal: an id nothing reserves
  // any more, because the leader was reaped elsewhere or was never observed.
  #[cfg(unix)]
  let reserved = matches!(leader, Leader::Reserved | Leader::Running);
  #[cfg(not(unix))]
  let reserved = true;
  if reserved {
    let _ = child.start_kill();
  }
  let _ = tokio::time::timeout(patience, child.wait()).await;
}

/// How long one poll of a leader's exit waits before asking again.
#[cfg(unix)]
const LEADER_POLL: Duration = Duration::from_millis(10);

/// What watching one leader's exit, without reaping it, established.
#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum Leader {
  /// Exited and still unreaped: its pid — and with it its process-group id — is
  /// still reserved for this child, so a group kill is still addressed to it.
  Reserved,
  /// Nothing reserves this numeric id any more: it was reaped elsewhere, or was
  /// never observed, so a signal addressed to it is no longer this child's.
  Unreserved,
  /// Still running when the patience ran out, which is what the kill is for.
  Running,
}

/// Watch `pid` until it exits, without taking its exit status.
///
/// `waitid` with `WNOWAIT` reports the exit and leaves the child waitable, which is
/// the whole point: [`reap`] may only signal the group while the leader's pid keeps
/// the group id reserved. The loop is bounded by `patience`, so a leader that will
/// not exit cannot hold the close open, and a missing id or a `waitid` this host
/// cannot use is answered conservatively rather than retried without end.
#[cfg(unix)]
async fn wait_leader(pid: Option<libc::pid_t>, patience: Duration) -> Leader {
  let Some(pid) = pid else {
    // No id was ever observed, so no id can be shown to still be this child's:
    // no numeric group is signalled, and only the final bounded wait remains.
    return Leader::Unreserved;
  };
  let deadline = tokio::time::Instant::now() + patience;
  loop {
    match unreaped_exit(pid) {
      Ok(true) => return Leader::Reserved,
      // No unreaped child carries this id, so its group id is the kernel's to
      // hand out again: the kill is skipped rather than aimed at a number that
      // may name something else by now. Any other error leaves ownership just
      // as unproven, so it fails closed too instead of becoming a licence to kill.
      Err(_) => return Leader::Unreserved,
      // The leader is still running; keep polling until the bounded deadline.
      Ok(false) => {}
    }
    let left = deadline.saturating_duration_since(tokio::time::Instant::now());
    if left.is_zero() {
      return Leader::Running;
    }
    tokio::time::sleep(left.min(LEADER_POLL)).await;
  }
}

/// Whether `pid` has exited and is still waitable, asked without reaping it.
///
/// `WNOWAIT` is the "without reaping it" half: the exit is reported and the child
/// stays a zombie, so its pid — the process-group id [`reap`] is about to signal —
/// stays reserved until a real wait takes the status.
#[cfg(unix)]
fn unreaped_exit(pid: libc::pid_t) -> std::io::Result<bool> {
  loop {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
    // SAFETY: `info` is a zeroed, correctly aligned `siginfo_t` that `waitid`
    // fills before it returns success; the flags ask for a report that consumes
    // no exit status, so the later `wait` still sees this child.
    let result = unsafe {
      libc::waitid(
        libc::P_PID,
        pid as libc::id_t,
        info.as_mut_ptr(),
        libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
      )
    };
    if result == 0 {
      // SAFETY: a successful `waitid` initialized `info`. Under `WNOHANG` a
      // zero `si_pid` is the report that nothing has exited yet.
      return Ok(unsafe { info.assume_init_ref().si_pid() } != 0);
    }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() != Some(libc::EINTR) {
      return Err(error);
    }
  }
}

/// `degraded` for a server whose process or handshake did not come up.
fn start_failure(server: &McpServer, detail: impl std::fmt::Display) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnavailable,
    format!("MCP server {} cannot be started: {detail}", server.name),
  )
  .with_data(json!({ "reason": REASON_MCP_START_FAILED, "server": server.name }))
}

fn http_status(error: &rmcp::model::ErrorData) -> Option<u64> {
  error
    .data
    .as_ref()?
    .get("http_status")?
    .as_u64()
    .filter(|code| (400..600).contains(code))
}

fn http_failure(status: u64) -> String {
  match status {
    401 | 403 => format!("authentication failed (HTTP {status})"),
    _ => format!("request rejected (HTTP {status})"),
  }
}

// SDK errors can contain untrusted response bodies. Keep only codes and
// categories, including an HTTP failure surfaced by the discovery probe.
fn handshake_failure(error: &ClientInitializeError) -> String {
  match error {
    ClientInitializeError::LegacyFallbackFailed { discover, fallback } => {
      if let ClientInitializeError::JsonRpcError(rpc) = discover.as_ref()
        && let Some(status) = http_status(rpc)
      {
        return http_failure(status);
      }
      handshake_failure(fallback)
    }
    ClientInitializeError::JsonRpcError(rpc) => http_status(rpc)
      .map(http_failure)
      .unwrap_or_else(|| format!("handshake rejected (JSON-RPC {})", rpc.code.0)),
    ClientInitializeError::ConnectionClosed(_) | ClientInitializeError::TransportError { .. } => {
      "connection closed during handshake".to_string()
    }
    ClientInitializeError::NoCompatibleProtocolVersion { .. } => {
      "no compatible protocol version".to_string()
    }
    _ => "invalid MCP handshake".to_string(),
  }
}

/// One failed protocol operation, described in this crate's terms.
///
/// A transport that cannot send and a transport that closed are the same fact:
/// the connection this catalog and these calls belong to is gone, so both are
/// `mcp_unavailable`. Everything else is the upstream's own answer or failure, and
/// is reported as such: a server that rejects a tool call is not a broken link.
pub(crate) fn service_failure(
  reason: &str,
  server: &str,
  transport: TransportKind,
  error: &ServiceError,
) -> ProtocolError {
  let mut data = json!({ "reason": reason, "server": server });
  let (code, message) = match error {
    ServiceError::TransportClosed | ServiceError::TransportSend(_) => (
      ErrorCode::McpUnavailable,
      format!("MCP server {server} is no longer connected"),
    ),
    ServiceError::McpError(error) if transport == TransportKind::Network => {
      // An upstream error can echo request headers, URL credentials or body.
      data["upstream"] = json!({"code": error.code});
      let detail = match http_status(error) {
        Some(status) => {
          data["upstream"]["http_status"] = json!(status);
          http_failure(status)
        }
        None => format!("JSON-RPC error {}", error.code.0),
      };
      (
        ErrorCode::UpstreamError,
        format!("MCP server {server}: {detail}"),
      )
    }
    ServiceError::McpError(error) => {
      data["upstream"] = json!({
          "code": error.code,
          "message": error.message,
          "data": error.data,
      });
      (
        ErrorCode::UpstreamError,
        format!(
          "MCP server {server} answered with an error: {}",
          error.message
        ),
      )
    }
    ServiceError::Timeout { .. } => (ErrorCode::Timeout, format!("MCP server {server} timed out")),
    ServiceError::Cancelled { .. } => (
      ErrorCode::Cancelled,
      format!("MCP request to {server} was cancelled"),
    ),
    _ => (
      ErrorCode::UpstreamError,
      format!("MCP server {server} returned an invalid response"),
    ),
  };
  ProtocolError::new(code, message).with_data(data)
}

/// A reader that records what it read before handing it to the SDK.
pub(crate) struct RecordedRead<R> {
  inner: R,
  tap: Arc<Tap>,
}

impl<R> RecordedRead<R> {
  pub(crate) fn new(inner: R, tap: Arc<Tap>) -> Self {
    Self { inner, tap }
  }
}

impl<R: AsyncRead + Unpin> AsyncRead for RecordedRead<R> {
  fn poll_read(
    self: Pin<&mut Self>,
    context: &mut Context<'_>,
    buffer: &mut ReadBuf<'_>,
  ) -> Poll<std::io::Result<()>> {
    let this = self.get_mut();
    let before = buffer.filled().len();
    let polled = Pin::new(&mut this.inner).poll_read(context, buffer);
    match &polled {
      // End of stream: the peer is gone, so whatever supervises this
      // connection must finish.
      Poll::Ready(Ok(())) => {
        let filled = buffer.filled();
        if filled.len() > before {
          this.tap.observe_inbound(&filled[before..]);
        } else {
          this.tap.halt();
        }
      }
      Poll::Ready(Err(_)) => this.tap.halt(),
      Poll::Pending => {}
    }
    polled
  }
}

/// A writer that records what it is about to write.
pub(crate) struct RecordedWrite<W> {
  inner: W,
  tap: Arc<Tap>,
}

impl<W> RecordedWrite<W> {
  pub(crate) fn new(inner: W, tap: Arc<Tap>) -> Self {
    Self { inner, tap }
  }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for RecordedWrite<W> {
  fn poll_write(
    self: Pin<&mut Self>,
    context: &mut Context<'_>,
    buffer: &[u8],
  ) -> Poll<std::io::Result<usize>> {
    let this = self.get_mut();
    let polled = Pin::new(&mut this.inner).poll_write(context, buffer);
    if let Poll::Ready(Ok(written)) = &polled {
      this.tap.observe_outbound(&buffer[..*written]);
    }
    polled
  }

  fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
    Pin::new(&mut self.get_mut().inner).poll_flush(context)
  }

  fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<std::io::Result<()>> {
    Pin::new(&mut self.get_mut().inner).poll_shutdown(context)
  }

  fn poll_write_vectored(
    self: Pin<&mut Self>,
    context: &mut Context<'_>,
    buffers: &[std::io::IoSlice<'_>],
  ) -> Poll<std::io::Result<usize>> {
    let this = self.get_mut();
    let polled = Pin::new(&mut this.inner).poll_write_vectored(context, buffers);
    if let Poll::Ready(Ok(written)) = &polled {
      let mut remaining = *written;
      for buffer in buffers {
        if remaining == 0 {
          break;
        }
        let taken = remaining.min(buffer.len());
        this.tap.observe_outbound(&buffer[..taken]);
        remaining -= taken;
      }
    }
    polled
  }

  fn is_write_vectored(&self) -> bool {
    self.inner.is_write_vectored()
  }
}

#[cfg(test)]
mod tests;
