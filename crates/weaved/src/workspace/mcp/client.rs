//! Starting one MCP server process and speaking the protocol to it.
//!
//! The protocol is the SDK's, not a hand-rolled one: [`rmcp`] owns the framing, the
//! `initialize` handshake, request ids, `tools/list` pagination and the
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

use std::collections::BTreeMap;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};

#[cfg(windows)]
use process_wrap::tokio::JobObject;
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use rmcp::model::{ClientCapabilities, ClientConfig, Implementation};
use rmcp::service::{
    ClientInitializeError, MaybeSendFuture, NotificationContext, RoleClient, RunningService,
};
use rmcp::transport::IntoTransport;
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::{ClientCacheConfig, ClientHandler, ServiceError, ServiceExt};
use serde_json::{Value, json};
use sigil_protocol::{ErrorCode, ProtocolError};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use crate::fs::path;

use super::REASON_MCP_START_FAILED;
use crate::notices::NoticeContext;

use super::catalog::{Catalog, ResourceCapability, Resources};
use super::config::McpServer;
use super::tap::Tap;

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
        self.notice
            .post(sigil_protocol::NOTIFY_MCP_CATALOG_CHANGED, fields);
    }
}

impl ClientHandler for CatalogWatcher {
    /// The upstream invalidated its own catalog. The previous enumeration no
    /// longer describes it, so `mcp.describe` must answer `mcp_unavailable` until
    /// a `mcp.list` enumerates again.
    fn on_tool_list_changed(
        &self,
        _context: NotificationContext<RoleClient>,
    ) -> impl Future<Output = ()> + MaybeSendFuture + '_ {
        self.catalog.invalidate();
        self.changed(true, false);
        std::future::ready(())
    }

    /// The upstream invalidated its resource catalog. This client keeps no cached
    /// resource page, so the only state to move is the generation; the notice is
    /// what a caller acts on.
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
    }
}

/// A started connection: the SDK service that owns the protocol, and the child it
/// speaks to.
pub(crate) struct Started {
    pub(crate) service: RunningService<RoleClient, ToolClient>,
    /// `None` when the peer is in-process (the tests' fixture), which has no child
    /// to end.
    pub(crate) child: Option<Box<dyn ChildWrapper>>,
}

/// Start `server` in `root` and complete the `initialize` handshake.
///
/// A failure here is one server's failure and carries the reason it could not be
/// started, because the caller reports it next to the servers that did start. A
/// future dropped mid-handshake drops the child with it: `KillOnDrop` is the
/// guarantee that an abandoned start leaves no process behind, and the wrappers
/// make the child the root of its own tree so that "no process" means the tree too.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn connect(
    server: &McpServer,
    root: &Path,
    catalog: Arc<Catalog>,
    resources: Arc<Resources>,
    tap: Arc<Tap>,
    notice: NoticeContext,
    base_env: &BTreeMap<String, String>,
) -> Result<Started, ProtocolError> {
    let program = Path::new(&server.command).to_path_buf();
    let args = server.args.clone();
    let mut command = CommandWrap::with_new(&program, |process| {
        process
            .args(&args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // A server that logs generously must not fill a pipe nobody drains.
            .stderr(Stdio::null());
        // The workspace environment first, then the server's own declarations:
        // a server's explicit `env` is the more specific statement.
        for (key, value) in base_env {
            process.env(key.as_str(), value.as_str());
        }
        for (key, value) in &server.env {
            process.env(key.as_str(), value.as_str());
        }
    });
    command.wrap(KillOnDrop);
    configure_tree(&mut command);
    let mut child = command.spawn().map_err(|error| {
        start_failure(
            server,
            root,
            format!("cannot run {}: {error}", server.command),
        )
    })?;
    let Some(stdin) = child.stdin().take() else {
        // A server nobody can talk to is ended here rather than left to the drop of
        // a child that may already have started a tree of its own.
        let _ = child.start_kill();
        return Err(start_failure(
            server,
            root,
            format!("{} has no stdin pipe", server.command),
        ));
    };
    let Some(stdout) = child.stdout().take() else {
        let _ = child.start_kill();
        return Err(start_failure(
            server,
            root,
            format!("{} has no stdout pipe", server.command),
        ));
    };
    let transport = AsyncRwTransport::new(
        RecordedRead::new(stdout, Arc::clone(&tap)),
        RecordedWrite::new(stdin, tap),
    );
    let service = match handshake(transport, CatalogWatcher::new(catalog, resources, notice)).await
    {
        Ok(service) => service,
        // A start that never completed ends its tree here: the future that owned it
        // is about to return an error, and the drop that follows only reaches the
        // leader.
        Err(error) => {
            let _ = child.start_kill();
            return Err(start_failure(
                server,
                root,
                format!("initialize failed: {error}"),
            ));
        }
    };
    Ok(Started {
        service,
        child: Some(child),
    })
}

/// Make the server the root of the tree this connection owns: the leader of its
/// own process group on Unix, the root of its own job object on Windows.
fn configure_tree(command: &mut CommandWrap) {
    #[cfg(unix)]
    command.wrap(ProcessGroup::leader());
    #[cfg(windows)]
    command.wrap(JobObject);
    #[cfg(not(any(unix, windows)))]
    let _ = command;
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
    let service = client.serve(transport).await.map_err(Box::new)?;
    service
        .peer()
        .set_response_cache_config(ClientCacheConfig::disabled())
        .await;
    // What the server said it can do about resources decides whether
    // `mcp.resources` answers a page or `mcp_unsupported`. A server that declared
    // nothing declares no capability: absence is not "empty".
    if let Some(info) = service.peer().peer_info() {
        resources.declare(info.capabilities.resources.as_ref().map(|declared| {
            ResourceCapability {
                list_changed: declared.list_changed.unwrap_or(false),
                subscribe: declared.subscribe.unwrap_or(false),
            }
        }));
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
        let _ = tokio::time::timeout(patience, child.wait()).await;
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
fn start_failure(server: &McpServer, root: &Path, detail: String) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::McpUnavailable,
        format!("MCP server {} cannot be started: {detail}", server.name),
    )
    .with_data(json!({
        "reason": REASON_MCP_START_FAILED,
        "server": server.name,
        "command": server.command,
        "root": path::display(root),
    }))
}

/// One failed protocol operation, described in this crate's terms.
///
/// A transport that cannot send and a transport that closed are the same fact:
/// the connection this catalog and these calls belong to is gone, so both are
/// `mcp_unavailable`. Everything else is the upstream's own answer or failure, and
/// is reported as such: a server that rejects a tool call is not a broken link.
pub(crate) fn service_failure(reason: &str, server: &str, error: &ServiceError) -> ProtocolError {
    let mut data = json!({ "reason": reason, "server": server });
    let (code, message) = match error {
        ServiceError::TransportClosed | ServiceError::TransportSend(_) => (
            ErrorCode::McpUnavailable,
            format!("MCP server {server} is no longer connected"),
        ),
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
        other => (
            ErrorCode::UpstreamError,
            format!("MCP server {server} failed: {other}"),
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
mod tests {
    use super::*;

    use std::any::TypeId;

    use rmcp::model::{ErrorCode as RpcCode, ErrorData};
    use rmcp::transport::DynamicTransportError;

    fn unsent(detail: &'static str) -> ServiceError {
        ServiceError::TransportSend(DynamicTransportError::from_parts(
            "test-transport",
            TypeId::of::<u8>(),
            Box::new(std::io::Error::other(detail)),
        ))
    }

    #[test]
    fn a_transport_that_cannot_send_is_the_same_as_a_closed_one() {
        for error in [ServiceError::TransportClosed, unsent("the pipe is gone")] {
            let mapped = service_failure("mcp_call_failed", "alpha", &error);
            assert_eq!(
                mapped.code.as_str(),
                "mcp_unavailable",
                "{error} means the connection is gone, not that the upstream failed"
            );
            assert_eq!(
                mapped.data.as_ref().expect("structured data")["reason"],
                "mcp_call_failed"
            );
        }
    }

    #[test]
    fn an_upstream_error_stays_an_upstream_error() {
        let error = ServiceError::McpError(ErrorData::new(
            RpcCode::INVALID_PARAMS,
            "the tool rejected its arguments",
            None,
        ));
        let mapped = service_failure("mcp_call_failed", "alpha", &error);
        assert_eq!(mapped.code.as_str(), "upstream_error");
        let data = mapped.data.expect("structured data");
        assert_eq!(
            data["upstream"]["message"],
            "the tool rejected its arguments"
        );
        assert_eq!(data["upstream"]["code"], -32602);
    }

    type ChildSlot = Arc<std::sync::Mutex<Option<Box<dyn ChildWrapper>>>>;

    /// One child, started the way a real server is — wrapped in its own tree, with
    /// kill-on-drop — and left to the slot the manager hands the supervisor.
    fn orphan(script: &str) -> (u32, ChildSlot) {
        let mut command = CommandWrap::with_new("sh", |process| {
            process
                .arg("-c")
                .arg(script)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
        });
        command.wrap(KillOnDrop);
        configure_tree(&mut command);
        let child = command.spawn().expect("start a stand-in child");
        let pid = child.id().expect("a child has a pid");
        (pid, Arc::new(std::sync::Mutex::new(Some(child))))
    }

    /// Whether a pid of this user's still exists. Signal 0 checks without touching
    /// the process, which is the only portable question here.
    #[cfg(unix)]
    fn alive(pid: i32) -> bool {
        // SAFETY: kill(2) with signal 0 delivers nothing and touches no memory.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// The pid a stand-in wrote, once the file exists.
    #[cfg(unix)]
    async fn read_pid(path: &std::path::Path) -> i32 {
        for _ in 0..250 {
            if let Ok(text) = std::fs::read_to_string(path)
                && let Ok(pid) = text.trim().parse::<i32>()
            {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the stand-in never wrote its pid");
    }

    #[tokio::test]
    async fn a_connection_that_ends_on_its_own_reaps_its_child_exactly_once() {
        use crate::workspace::mcp::test_server::eventually;

        let (pid, slot) = orphan("exec sleep 30");
        let tap = Arc::new(Tap::new());
        // The supervision the manager arms when it installs an instance.
        let supervising = Arc::clone(&slot);
        let watched = Arc::clone(&tap);
        let supervisor = tokio::spawn(async move {
            watched.ended().await;
            end_child(&supervising, Duration::from_millis(150)).await;
        });
        // The connection ends on its own, and an explicit close runs at the same
        // time: exactly one of them may take the child, and both must leave no
        // process behind.
        tap.halt();
        end_child(&slot, Duration::from_millis(150)).await;
        supervisor.await.expect("the supervisor task");
        assert!(
            slot.lock().expect("the child slot").is_none(),
            "the child is taken exactly once"
        );
        eventually("the process to be gone", || {
            !std::path::Path::new(&format!("/proc/{pid}")).exists()
        })
        .await;
    }

    #[tokio::test]
    async fn a_child_that_already_exited_is_reaped_without_waiting_for_the_bound() {
        let (_pid, slot) = orphan("exec true");
        tokio::time::sleep(Duration::from_millis(50)).await;
        let started = std::time::Instant::now();
        end_child(&slot, Duration::from_secs(10)).await;
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "an exited child is reaped at once, not after the patience it never needed"
        );
        assert!(slot.lock().expect("the child slot").is_none());
        // A second reaper finds nothing: a close that loses the race does nothing.
        end_child(&slot, Duration::from_millis(50)).await;
    }

    /// A server can exit first thing and leave a helper behind. Close must end the
    /// tree, not only the leader it will find already reaped.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_close_kills_what_the_leader_left_behind() {
        use crate::workspace::mcp::test_server::eventually;

        let dir = crate::test_support::temp_dir("mcp-orphan-tree");
        let pidfile = dir.join("helper");
        // The leader starts a helper that keeps the group alive and exits at once,
        // so the pid this test watches belongs to a process its parent is no longer
        // there to end.
        let (_leader, slot) = orphan(&format!(
            "sleep 30 & printf '%s' \"$!\" > '{}'; exit 0",
            pidfile.display()
        ));
        let helper = read_pid(&pidfile).await;
        assert!(
            alive(helper),
            "the helper outlives the leader that started it"
        );

        end_child(&slot, Duration::from_millis(150)).await;

        eventually("the helper to be killed with its group", || !alive(helper)).await;
        assert!(slot.lock().expect("the child slot").is_none());
    }

    /// Close must learn that the leader exited without taking its exit status: only a
    /// status still waiting to be taken keeps the pid — and with it the process-group
    /// id — reserved for this child, which is the one thing that makes the group kill
    /// that follows address this tree rather than an unrelated group that reused the
    /// number.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_exited_leader_is_observed_without_taking_its_status() {
        use crate::workspace::mcp::test_server::eventually;

        let dir = crate::test_support::temp_dir("mcp-unreaped-leader");
        let pidfile = dir.join("helper");
        let (leader, slot) = orphan(&format!(
            "sleep 30 & printf '%s' \"$!\" > '{}'; exit 0",
            pidfile.display()
        ));
        let leader = i32::try_from(leader).expect("a pid fits");
        let helper = read_pid(&pidfile).await;

        eventually("the leader to become a zombie", || {
            matches!(unreaped_exit(leader), Ok(true))
        })
        .await;
        let started = std::time::Instant::now();
        assert_eq!(
            wait_leader(Some(leader), Duration::from_secs(10)).await,
            Leader::Reserved,
            "an exited leader is reported at once, not after the patience it never needed"
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(
            matches!(unreaped_exit(leader), Ok(true)),
            "observing the exit left the status for the wait that follows"
        );

        end_child(&slot, Duration::from_millis(150)).await;

        eventually("the helper to be killed with its group", || !alive(helper)).await;
        // `ECHILD` is the proof that the final wait, not the observation, took the
        // status: only then does the id stop naming a child of this process.
        assert!(
            unreaped_exit(leader).is_err(),
            "the final wait takes the leader's status"
        );
        assert!(slot.lock().expect("the child slot").is_none());
    }

    /// Without an id nothing can be shown to reserve a group, so no grace wait or
    /// numeric group signal is attempted; only the caller's bounded reaping remains.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_leader_with_no_id_is_not_waited_for() {
        let started = std::time::Instant::now();
        assert_eq!(
            wait_leader(None, Duration::from_secs(30)).await,
            Leader::Unreserved
        );
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
