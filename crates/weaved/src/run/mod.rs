//! The connection loop: connect, handshake, answer requests, and open a new
//! link whenever the previous one ends for a reason that is not terminal.
//!
//! Exactly one live link exists at a time. A new link builds a new `Session`
//! and a new `Dispatcher`, so a request that was in flight when the old link
//! died is dropped rather than replayed: the sigil may already have executed it.
//!
//! Requests run off this loop: the loop keeps reading (and therefore keeps
//! answering heartbeats) while a file is scanned or a command streams, and every
//! frame comes back through one channel. A lost link aborts the tasks instead of
//! waiting for them; an aborted command kills its process group on the way out.
//!
//! Heartbeats need no application code here. The sigil pings every advertised
//! interval and drops the link when pongs stop; tungstenite queues a pong for
//! every inbound ping and flushes it on the next read, so weaved only has to
//! keep reading. Being dropped that way looks exactly like any other lost link,
//! and the reconnect below is weaved's answer to it.

use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use sigil_protocol::{
    CLOSE_BAD_FRAME, ErrorCode, MAX_FRAME_BYTES, NOTIFY_MCP_IDLE_STOPPED, Notify, PROTOCOL_VERSION,
    ProtocolError, Response, WeavedToSigil, close_reason,
};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::{WebSocketStream, connect_async};

use crate::config::Config;
use crate::exec::{Backend, Dispatcher, NodeBackend, cancelled};
use crate::identity::NodeIdentity;
use crate::observe::Watch;
use crate::reconnect::{
    LinkEnd, Reconnector, Retry, is_permanent_connect_error, is_terminal_close,
};
use crate::session::{Action, Phase, Session};
use crate::stream::store::StreamStore;
use crate::workspace::IdleStop;

/// Terminal frames buffered between request tasks and the socket.
///
/// Large enough that a burst of short requests never waits on the loop, small
/// enough that a stalled socket applies backpressure instead of growing memory.
const OUTBOUND_CAPACITY: usize = 64;

/// `data.reason` for an answer the node could not fit into one frame.
pub(crate) const REASON_RESPONSE_TOO_LARGE: &str = "response_too_large";

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    /// The config names an endpoint that no retry can ever reach.
    #[error("cannot connect to {url}: {source}")]
    BadEndpoint {
        url: String,
        #[source]
        source: Box<tokio_tungstenite::tungstenite::Error>,
    },
    #[error("cannot encode frame: {0}")]
    Encode(#[from] serde_json::Error),
    /// The result directory could not be prepared, so nothing could be run.
    #[error("cannot prepare the result directory: {0}")]
    Streams(std::io::Error),
}

/// Connect until the sigil says not to, or the config can never work.
///
/// The identity is loaded before this is called: it lives in the state directory,
/// not in the config, so nothing here can derive or repair one.
pub async fn run(
    config: &Config,
    node: &NodeIdentity,
    state_dir: &std::path::Path,
) -> Result<(), RunError> {
    install_crypto_provider();

    // The result store belongs to the process, not to a link: a job keeps writing
    // while no sigil is connected, and the janitor keeps sweeping.
    let streams = match StreamStore::open(config.streams.dir(state_dir), config.streams.limits()) {
        Ok(streams) => streams,
        Err(error) => return Err(RunError::Streams(error)),
    };
    let backend: Arc<dyn Backend> =
        Arc::new(NodeBackend::from_config(config, Arc::clone(&streams)));
    let _janitor = crate::stream::janitor::arm(Arc::clone(&streams));
    let surface = backend.surface();
    eprintln!(
        "weaved: connecting to {} as node {} ({}), public key {}",
        config.sigil,
        node.node_id(),
        config.name,
        node.public_key()
    );
    eprintln!(
        "weaved: advertising {}; shells: {}",
        surface.capabilities.join(", "),
        surface
            .shells
            .iter()
            .map(|(name, shell)| match &shell.path {
                Some(path) => format!("{name}={path}"),
                None => format!("{name}=unavailable"),
            })
            .collect::<Vec<_>>()
            .join(" ")
    );
    let mut reconnector = Reconnector::new();
    loop {
        let end = attempt(config, node, Arc::clone(&backend)).await?;
        eprintln!("weaved: {}", end.describe());
        match reconnector.step(&end, random_unit()) {
            Retry::Stop => return Ok(()),
            Retry::After(delay) => {
                eprintln!("weaved: reconnecting in {} ms", delay.as_millis());
                tokio::time::sleep(delay).await;
            }
        }
    }
}

/// One link, from the TCP attempt to the frame that ends it. Returns how it
/// ended; the caller decides whether to come back.
async fn attempt(
    config: &Config,
    node: &NodeIdentity,
    backend: Arc<dyn Backend>,
) -> Result<LinkEnd, RunError> {
    let (mut socket, _response) = match connect_async(config.sigil.as_str()).await {
        Ok(connected) => connected,
        // A URL that does not parse cannot start working after a retry, so it is
        // a config error and stops the process instead of backing off forever.
        Err(error) if is_permanent_connect_error(&error) => {
            return Err(RunError::BadEndpoint {
                url: config.sigil.clone(),
                source: Box::new(error),
            });
        }
        Err(error) => {
            return Ok(LinkEnd::EarlyLost(format!(
                "cannot connect to {}: {error}",
                config.sigil
            )));
        }
    };

    let mut session = Session::new(
        node.identity().clone(),
        node.node_id().to_string(),
        config.name.clone(),
        config.description.clone(),
        config.machine.clone(),
        backend.surface(),
    );
    let (out, mut outbound) = mpsc::channel(OUTBOUND_CAPACITY);
    // The outbound channel is the link's single write path, so the idle ticker
    // queues its notices there instead of writing the socket itself: a notice can
    // never overtake an answer, and it stops as soon as the link does.
    let notices = out.clone();
    // One watch per link: a reconnect is a new `attempt`, so nothing observed on the
    // previous connection survives it.
    let mut dispatcher = Dispatcher::new(out, Arc::clone(&backend), Watch::new());

    if let Some(end) = deliver(send_frame(&mut socket, session.start()).await, false)? {
        return Ok(end);
    }
    eprintln!("weaved: hello sent (protocol {})", PROTOCOL_VERSION);

    let mut ready = false;
    let mut reclaimer = Reclaimer::new(config.mcp.idle_ms);
    let mut notifier = Notifier::default();
    loop {
        // `biased` keeps answers and cancellations ahead of new work: a pending
        // terminal frame is never delayed by more reading.
        let action = tokio::select! {
            biased;
            Some(frame) = outbound.recv() => {
                if let Some(end) = deliver(send_frame(&mut socket, frame).await, ready)? {
                    return Ok(end);
                }
                continue;
            }
            message = socket.next() => {
                let message = match message {
                    None => {
                        return Ok(lost(ready, "sigil dropped the socket without a close frame"));
                    }
                    Some(Err(error)) => {
                        return Ok(lost(ready, format!("websocket error: {error}")));
                    }
                    Some(Ok(message)) => message,
                };
                match message {
                    Message::Text(text) => session.on_text(text.as_str()),
                    Message::Binary(_) => Action::Close {
                        code: CLOSE_BAD_FRAME,
                    },
                    // tungstenite queues the matching pong for every ping it reads.
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Close(frame) => return Ok(remote_close(ready, frame)),
                    Message::Frame(_) => continue,
                }
            }
        };

        match action {
            Action::Idle => {}
            Action::Send(frame) => {
                if let Some(end) = deliver(send_frame(&mut socket, *frame).await, ready)? {
                    return Ok(end);
                }
            }
            Action::Close { code } => {
                close_socket(&mut socket, code).await;
                return Ok(locally_closed(code));
            }
            Action::Request(request) => dispatcher.spawn(*request),
            Action::Cancel(cancel) => {
                // Taking the slot is what makes this cancel the one that answers:
                // a task that lost its slot stays silent, so the request settles
                // exactly once whether the cancel or the work got there first.
                if let Some(stop) = dispatcher.cancel(&cancel.id) {
                    let response = WeavedToSigil::Response(Response::err(
                        cancel.id.clone(),
                        cancelled(&cancel.reason),
                    ));
                    if let Some(end) = deliver(send_frame(&mut socket, response).await, ready)? {
                        return Ok(end);
                    }
                    // The answer is out; now stop the work. A command kills its
                    // whole process group on this signal and a file read returns
                    // at its next await point.
                    stop.stop();
                }
            }
        }

        if !ready && session.phase() == Phase::Ready {
            ready = true;
            let heartbeat = session.heartbeat();
            eprintln!(
                "weaved: authenticated; heartbeat ping {} ms / pong timeout {} ms",
                heartbeat.ping_interval_ms, heartbeat.pong_timeout_ms
            );
            // Reclamation is opt-in and, like the notice it produces, only runs on
            // an authenticated link: a `notify` before the welcome would be a frame
            // the sigil has no phase for.
            reclaimer.arm(Arc::clone(&backend), notices.clone());
            // Notices are coalesced in the backend rather than per event, so a crash
            // loop or a catalog that changes on every request is one frame per
            // window. The publisher runs for the whole ready phase of this link.
            notifier.arm(Arc::clone(&backend), notices.clone());
            if let Some(idle) = reclaimer.threshold() {
                eprintln!(
                    "weaved: reclaiming MCP servers idle for {} ms, checking every {} ms",
                    idle.as_millis(),
                    reclaim_period(idle).as_millis()
                );
            }
        }
    }
}

/// Shortest and longest interval the idle ticker may sleep between scans.
///
/// It scans a quarter of the threshold, so a server is ended within a quarter of
/// it past due; the bounds keep a day-long threshold from sleeping for six hours
/// and a tiny one from spinning.
const RECLAIM_PERIOD_MIN: Duration = Duration::from_millis(50);
const RECLAIM_PERIOD_MAX: Duration = Duration::from_secs(60);

/// How often the idle ticker scans, for one threshold.
fn reclaim_period(idle: Duration) -> Duration {
    (idle / 4).clamp(RECLAIM_PERIOD_MIN, RECLAIM_PERIOD_MAX)
}

/// The one frame a reclaim produces: a notice, never a response.
///
/// It carries no request id, so a sigil can never mistake it for the answer to a
/// call it made; the payload names exactly which server of which workspace ended
/// and how long it sat unused.
fn idle_stopped_notice(stop: &IdleStop) -> WeavedToSigil {
    WeavedToSigil::Notify(Notify {
        kind: NOTIFY_MCP_IDLE_STOPPED.to_string(),
        data: json!({
            "workspace": stop.workspace,
            "server": stop.server,
            "idle_ms": stop.idle_ms,
        }),
    })
}

/// The idle reclamation policy of one link.
///
/// It exists for the whole link so the threshold can be logged once, but it spawns
/// its task only when a ready link arms it: a `notify` is meaningless before the
/// welcome, and the notice belongs to the link that produced it. `[mcp] idle_ms = 0`
/// arms nothing at all, so an opted-out node never even looks at the clock.
struct Reclaimer {
    /// The threshold, or `None` when this node does not reclaim.
    idle: Option<Duration>,
    /// The ticker, once armed; aborted when the link ends.
    task: Option<JoinHandle<()>>,
}

impl Reclaimer {
    /// Read the threshold; no task yet.
    fn new(idle_ms: u64) -> Self {
        Self {
            idle: (idle_ms > 0).then(|| Duration::from_millis(idle_ms)),
            task: None,
        }
    }

    /// The threshold this link reclaims at, or `None` when it does not.
    fn threshold(&self) -> Option<Duration> {
        self.idle
    }

    /// Start the ticker for this link. Arming twice is a no-op.
    fn arm(&mut self, backend: Arc<dyn Backend>, out: mpsc::Sender<WeavedToSigil>) {
        let Some(idle) = self.idle else {
            return;
        };
        if self.task.is_some() {
            return;
        }
        let period = reclaim_period(idle);
        self.task = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(period).await;
                for stop in backend.reclaim_idle(idle).await {
                    eprintln!(
                        "weaved: MCP server {} in workspace {:?} stopped after {} ms idle",
                        stop.server, stop.workspace, stop.idle_ms
                    );
                    // One notice per reclaimed server, queued behind whatever this
                    // link is already writing. A closed channel means the link is
                    // gone, and there is nobody left to tell.
                    if out.send(idle_stopped_notice(&stop)).await.is_err() {
                        return;
                    }
                }
            }
        }));
    }
}

impl Drop for Reclaimer {
    fn drop(&mut self) {
        if let Some(handle) = self.task.take() {
            handle.abort();
        }
    }
}

/// How often the notice publisher asks the backend what is due.
///
/// The coalescing window is a second, so this only has to be short enough that a
/// mature notice does not wait much longer than its window; it is not a work
/// interval and costs one mutex acquisition when nothing is pending.
const NOTICE_PERIOD: Duration = Duration::from_millis(100);

/// The per-link publisher of coalesced notices.
///
/// A notice answers no request, so it has no reply to ride on: this ticker is the
/// only thing that turns the backend's due entries into frames. It runs for the
/// ready phase of one link, and the backend keeps what it produced while no link
/// existed, so a reconnect does not lose a notice that is still inside its window.
#[derive(Default)]
struct Notifier {
    task: Option<JoinHandle<()>>,
}

impl Notifier {
    /// Start the publisher for this link. Arming twice is a no-op.
    fn arm(&mut self, backend: Arc<dyn Backend>, out: mpsc::Sender<WeavedToSigil>) {
        if self.task.is_some() {
            return;
        }
        self.task = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(NOTICE_PERIOD).await;
                for ready in backend.drain_notices() {
                    eprintln!(
                        "weaved: notice {} for workspace {:?} server {:?}",
                        ready.kind,
                        ready.data.get("workspace").and_then(|value| value.as_str()),
                        ready.data.get("server").and_then(|value| value.as_str()),
                    );
                    let frame = WeavedToSigil::Notify(Notify {
                        kind: ready.kind.to_string(),
                        data: ready.data,
                    });
                    // A closed channel means the link is gone; there is nobody left
                    // to tell, and the next link starts its own publisher.
                    if out.send(frame).await.is_err() {
                        return;
                    }
                }
            }
        }));
    }
}

impl Drop for Notifier {
    fn drop(&mut self) {
        if let Some(handle) = self.task.take() {
            handle.abort();
        }
    }
}

/// The sigil closed the link: its code decides whether the process comes back.
fn remote_close(ready: bool, frame: Option<CloseFrame>) -> LinkEnd {
    let (code, remote_reason) = match frame {
        Some(frame) => (
            Some(u16::from(frame.code)),
            frame.reason.as_str().to_string(),
        ),
        None => (None, String::new()),
    };
    let reason = match code {
        Some(code) if remote_reason.is_empty() => {
            format!("sigil closed with {code} ({})", close_reason(code))
        }
        Some(code) => format!("sigil closed with {code} ({remote_reason})"),
        None => "sigil closed the link without a code".to_string(),
    };
    match code {
        Some(code) if is_terminal_close(code) => LinkEnd::Terminal(reason),
        _ => lost(ready, reason),
    }
}

/// This end closed the link. The session only closes for terminal reasons, so a
/// local close always stops the process instead of starting a reconnect loop.
fn locally_closed(code: u16) -> LinkEnd {
    debug_assert!(
        is_terminal_close(code),
        "{code} is not a local close reason"
    );
    LinkEnd::Terminal(format!("closed with {code} ({})", close_reason(code)))
}

fn lost(ready: bool, reason: impl Into<String>) -> LinkEnd {
    let reason = reason.into();
    if ready {
        LinkEnd::ReadyLost(reason)
    } else {
        LinkEnd::EarlyLost(reason)
    }
}

/// Why a write did not reach the socket.
#[derive(Debug, thiserror::Error)]
enum SendError {
    /// A local bug: the frame cannot be represented at all.
    #[error("cannot encode frame: {0}")]
    Encode(#[from] serde_json::Error),
    /// The link is gone; the next attempt is the reconnect's business.
    #[error("websocket write failed: {0}")]
    Write(tokio_tungstenite::tungstenite::Error),
}

/// What a write means for the link: `None` to keep going, or the end of it.
fn deliver(result: Result<(), SendError>, ready: bool) -> Result<Option<LinkEnd>, RunError> {
    match result {
        Ok(()) => Ok(None),
        Err(SendError::Encode(error)) => Err(RunError::Encode(error)),
        Err(error @ SendError::Write(_)) => Ok(Some(lost(ready, error.to_string()))),
    }
}

/// Encode and send one frame. A write failure ends the link; the caller decides
/// whether that is terminal.
async fn send_frame<S>(
    socket: &mut WebSocketStream<S>,
    frame: WeavedToSigil,
) -> Result<(), SendError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let text = frame_text(frame)?;
    socket
        .send(Message::text(text))
        .await
        .map_err(SendError::Write)
}

/// The text of one frame, with a success answer that cannot fit replaced by a
/// small error the sigil can read.
///
/// `job.list` is what makes this reachable: a node keeps up to
/// [`sigil_protocol::MAX_RETAINED_JOBS`] jobs and every label is the whole command
/// line, so the answer can pass the sigil's payload limit without anything in the
/// node being unbounded. Truncating it would misreport what the node holds and
/// splitting it has no protocol, so the request is answered `overloaded` instead:
/// the sigil closes the link on an oversized message, which would cost every job
/// and workspace the node keeps — including this answer's own subject.
fn frame_text(frame: WeavedToSigil) -> Result<String, serde_json::Error> {
    let text = serde_json::to_string(&frame)?;
    if text.len() <= MAX_FRAME_BYTES {
        return Ok(text);
    }
    let WeavedToSigil::Response(Response::Ok { id, .. }) = frame else {
        // An error frame is small by construction, and every other frame is a
        // bounded payload; there is nothing smaller to say about it.
        return Ok(text);
    };
    let refused = ProtocolError::new(
        ErrorCode::Overloaded,
        format!("the answer to {id} exceeds the {MAX_FRAME_BYTES}-byte frame limit"),
    )
    .with_data(json!({
        "reason": REASON_RESPONSE_TOO_LARGE,
        "max_bytes": MAX_FRAME_BYTES,
        "answered_bytes": text.len(),
    }));
    eprintln!(
        "weaved: answer to {id} is {} bytes, past the {MAX_FRAME_BYTES}-byte frame limit; answering {REASON_RESPONSE_TOO_LARGE}",
        text.len()
    );
    serde_json::to_string(&WeavedToSigil::Response(Response::err(id, refused)))
}

/// This end closes the link. A failed close still ends the session: dropping the
/// socket is enough.
async fn close_socket<S>(socket: &mut WebSocketStream<S>, code: u16)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let frame = CloseFrame {
        code: code.into(),
        reason: close_reason(code).into(),
    };
    eprintln!("weaved: closing with {code} ({})", close_reason(code));
    let _ = socket.send(Message::Close(Some(frame))).await;
}

/// Uniform sample in `[0, 1)` for the backoff jitter. Entropy failure falls back
/// to the middle of the range: a retry must not fail over its own jitter.
fn random_unit() -> f64 {
    let mut bytes = [0u8; 8];
    match getrandom::fill(&mut bytes) {
        Ok(()) => (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64,
        Err(_) => 0.5,
    }
}

/// rustls needs a process-level crypto provider before the first `wss://`
/// connection; this crate enables the `ring` provider (see Cargo.toml).
fn install_crypto_provider() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests;
