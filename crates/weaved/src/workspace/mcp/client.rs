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

use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::task::{Context, Poll};

use rmcp::model::{ClientCapabilities, ClientConfig, Implementation};
use rmcp::service::{
    ClientInitializeError, MaybeSendFuture, NotificationContext, RoleClient, RunningService,
};
use rmcp::transport::IntoTransport;
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::{ClientCacheConfig, ClientHandler, ServiceError, ServiceExt};
use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::process::Child;

use crate::fs::path;

use super::REASON_MCP_START_FAILED;
use super::catalog::Catalog;
use super::config::McpServer;
use super::tap::Tap;

/// The client a connection runs: a catalog watcher over the SDK's client service.
pub(crate) type ToolClient = CatalogWatcher;

/// One connection's client half.
#[derive(Debug, Clone)]
pub(crate) struct CatalogWatcher {
    catalog: Arc<Catalog>,
}

impl CatalogWatcher {
    pub(crate) fn new(catalog: Arc<Catalog>) -> Self {
        Self { catalog }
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
    pub(crate) child: Option<Child>,
}

/// Start `server` in `root` and complete the `initialize` handshake.
///
/// A failure here is one server's failure and carries the reason it could not be
/// started, because the caller reports it next to the servers that did start. A
/// future dropped mid-handshake drops the child with it: `kill_on_drop` is the
/// guarantee that an abandoned start leaves no process behind.
pub(crate) async fn connect(
    server: &McpServer,
    root: &Path,
    catalog: Arc<Catalog>,
    tap: Arc<Tap>,
) -> Result<Started, ProtocolError> {
    let mut command = tokio::process::Command::new(&server.command);
    command
        .args(&server.args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // A server that logs generously must not fill a pipe nobody drains.
        .stderr(Stdio::null())
        // An abandoned handshake leaves no process behind.
        .kill_on_drop(true);
    for (key, value) in &server.env {
        command.env(key.as_str(), value.as_str());
    }
    let mut child = command.spawn().map_err(|error| {
        start_failure(
            server,
            root,
            format!("cannot run {}: {error}", server.command),
        )
    })?;
    let Some(stdin) = child.stdin.take() else {
        return Err(start_failure(
            server,
            root,
            format!("{} has no stdin pipe", server.command),
        ));
    };
    let Some(stdout) = child.stdout.take() else {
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
    let service = handshake(transport, catalog)
        .await
        .map_err(|error| start_failure(server, root, format!("initialize failed: {error}")))?;
    Ok(Started {
        service,
        child: Some(child),
    })
}

/// Complete the SDK handshake over one transport and finish configuring the client.
///
/// The response cache is disabled here rather than left at its default: this client
/// answers with the server's own frames, and a cached `tools/list` reply is an
/// answer with no frame behind it. Every enumeration therefore asks the server, and
/// the recorder always has the pages the answer is built from.
pub(crate) async fn handshake<T, E, A>(
    transport: T,
    catalog: Arc<Catalog>,
) -> Result<RunningService<RoleClient, ToolClient>, Box<ClientInitializeError>>
where
    T: IntoTransport<RoleClient, E, A>,
    E: std::error::Error + Send + Sync + 'static,
{
    // Callers report this error as text next to the servers that did start, so the
    // SDK's own handshake error travels boxed rather than inlined into every
    // result on this path.
    let service = CatalogWatcher::new(catalog)
        .serve(transport)
        .await
        .map_err(Box::new)?;
    service
        .peer()
        .set_response_cache_config(ClientCacheConfig::disabled())
        .await;
    Ok(service)
}

/// Let one child exit on its own, then end it if it did not.
///
/// Closing the transport already sent end-of-input, which is how an MCP server is
/// asked to stop; a child that ignores it is killed rather than leaked. Whoever
/// takes the child out of the slot reaps it, so an explicit close and the
/// supervision of a connection that ended on its own cannot race for the same
/// process.
pub(crate) async fn end_child(child: &std::sync::Mutex<Option<Child>>, patience: Duration) {
    let Some(child) = child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
    else {
        return;
    };
    reap(child, patience).await;
}

/// Give one owned child the same bounded chance to exit, then kill it.
pub(crate) async fn reap(mut child: Child, patience: Duration) {
    if tokio::time::timeout(patience, child.wait()).await.is_err() {
        let _ = child.kill().await;
        let _ = child.wait().await;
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

    /// One child, started the way a real server is and left to the slot the
    /// manager hands the supervisor.
    async fn orphan(script: &str) -> (u32, Arc<std::sync::Mutex<Option<Child>>>) {
        let child = tokio::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            // `exec` keeps the pid this test watches the only process involved.
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start a stand-in child");
        let pid = child.id().expect("a child has a pid");
        (pid, Arc::new(std::sync::Mutex::new(Some(child))))
    }

    #[tokio::test]
    async fn a_connection_that_ends_on_its_own_reaps_its_child_exactly_once() {
        use crate::workspace::mcp::test_server::eventually;

        let (pid, slot) = orphan("exec sleep 30").await;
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
        let (_pid, slot) = orphan("exec true").await;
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
}
