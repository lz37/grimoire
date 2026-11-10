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
mod tests {
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use futures_util::{SinkExt, StreamExt};
    use sigil_protocol::{
        CLOSE_REPLACED, Cancel, Challenge, EntryKind, Event, FsEditResult, FsImageResult,
        FsReadResult, FsStatResult, FsWriteResult, HEARTBEAT_PING_INTERVAL_MS,
        HEARTBEAT_PONG_TIMEOUT_MS, Heartbeat, ImageMediaType, IncompleteReason, JobInfo,
        JobKillOutcome, JobKillResult, JobListResult, JobStatus, METHOD_FS_EDIT, METHOD_FS_IMAGE,
        METHOD_FS_READ, METHOD_FS_STAT, METHOD_FS_WRITE, METHOD_JOB_GET, METHOD_JOB_KILL,
        METHOD_JOB_LIST, METHOD_NODE_PING, METHOD_RESULT_LIST, METHOD_RESULT_READ,
        METHOD_RESULT_RELEASE, METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, METHOD_SHELL_RUN,
        METHOD_SHELL_START, METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN,
        METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS, NONCE_BYTES, Nonce, PrivateKey,
        REASON_ALREADY_EXISTS, REASON_JOB_UNKNOWN, REASON_STALE_VERSION, ReadResolution, Request,
        ResultListResult, ResultReadResult, ResultReleaseResult, SearchGlobResult,
        SearchGrepResult, ShellKind, ShellRunResult, ShellStartResult, SigilToWeaved, Welcome,
        WorkspaceInfo, WorkspaceListResult, WorkspaceService, WorkspaceStatus, WriteOperation,
    };
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::accept_async;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

    use super::*;
    use crate::config::Config;
    use crate::exec::{StreamTask, Terminal};
    use crate::identity::Identity;
    use crate::shell::Shells;
    use crate::test_support::temp_dir;

    /// The public half is derived from the fixed test secret, so no test depends
    /// on a hard-coded key vector.
    fn matching_config() -> Config {
        let private_key = PrivateKey::parse(
            "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .expect("valid private key");
        let public_key = Identity::from_private_key(&private_key).public_key();
        Config {
            node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
            name: "win-box".to_string(),
            description: "Windows build box".to_string(),
            machine: String::new(),
            global_shell: true,
            environment: crate::config::EnvironmentConfig::default(),
            sigil: "ws://127.0.0.1:9/sigil".to_string(),
            public_key: Some(public_key),
            private_key: Some(private_key),
            shells: crate::config::ShellConfig::default(),
            mcp: crate::config::McpConfig::default(),
            streams: crate::config::StreamsConfig::default(),
        }
    }

    /// The identity the loopback fixtures sign with. It goes through the same
    /// legacy path the first start of an old config takes, so the tests exercise
    /// the identity they hand the loop rather than a parallel constructor.
    fn node_for(config: &Config) -> crate::identity::NodeIdentity {
        let legacy = config
            .legacy_identity()
            .expect("the fixture config carries its identity");
        crate::identity::NodeIdentity::from_legacy(&legacy).expect("identity halves agree")
    }

    /// The node id every loopback fixture uses.
    fn node_id() -> String {
        matching_config()
            .node_id
            .expect("the fixture config carries its node id")
    }

    fn config_for(address: std::net::SocketAddr) -> Config {
        let mut config = matching_config();
        config.sigil = format!("ws://{address}/sigil");
        config
    }

    fn close_frame(code: u16, reason: &str) -> Option<CloseFrame> {
        Some(CloseFrame {
            code: code.into(),
            reason: reason.into(),
        })
    }

    // ---- loopback sigil -------------------------------------------------

    type Server = WebSocketStream<TcpStream>;

    async fn bind() -> (TcpListener, std::net::SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let address = listener.local_addr().expect("local address");
        (listener, address)
    }

    /// Accept one link and take it through challenge/auth/welcome.
    async fn handshake(listener: &TcpListener, node_id: &str) -> Server {
        let (stream, _) = listener.accept().await.expect("connection");
        let mut socket = accept_async(stream).await.expect("websocket handshake");
        assert!(matches!(
            socket.next().await.expect("hello frame"),
            Ok(Message::Text(_))
        ));
        let challenge = SigilToWeaved::Challenge(Challenge {
            nonce: Nonce::from_bytes([7u8; NONCE_BYTES]),
        });
        send(&mut socket, challenge).await;
        assert!(matches!(
            socket.next().await.expect("auth frame"),
            Ok(Message::Text(_))
        ));
        send(
            &mut socket,
            SigilToWeaved::Welcome(Welcome {
                node_id: node_id.to_string(),
                protocol_version: PROTOCOL_VERSION.to_string(),
                heartbeat: Heartbeat {
                    ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
                    pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
                },
            }),
        )
        .await;
        socket
    }

    async fn send(socket: &mut Server, frame: SigilToWeaved) {
        let text = serde_json::to_string(&frame).expect("frame encodes");
        socket.send(Message::text(text)).await.expect("frame sent");
    }

    async fn next_frame(socket: &mut Server) -> WeavedToSigil {
        match socket.next().await.expect("a frame") {
            Ok(Message::Text(text)) => serde_json::from_str(text.as_str()).expect("frame parses"),
            other => panic!("expected a text frame, got {other:?}"),
        }
    }

    /// The next frame with the bytes it arrived as, for tests that care about the
    /// size the sigil's `maxPayload` is measured against.
    async fn next_text(socket: &mut Server) -> (String, WeavedToSigil) {
        match socket.next().await.expect("a frame") {
            Ok(Message::Text(text)) => {
                let frame = serde_json::from_str(text.as_str()).expect("frame parses");
                (text.to_string(), frame)
            }
            other => panic!("expected a text frame, got {other:?}"),
        }
    }

    async fn close(socket: &mut Server) {
        socket
            .close(Some(CloseFrame {
                code: CloseCode::from(CLOSE_REPLACED),
                reason: "done".into(),
            }))
            .await
            .expect("close sent");
    }

    fn request(id: &str, method: &str, params: serde_json::Value, deadline_ms: u64) -> Request {
        Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: Some("agent-7f3".to_string()),
            session: Some("sess-2a1".to_string()),
            deadline_ms,
        }
    }

    /// The backend the real `run` would build from this config, with a result
    /// directory of its own.
    fn backend_for(config: &Config) -> NodeBackend {
        let state = crate::test_support::temp_dir("run-state");
        let streams = crate::stream::store::StreamStore::open(
            config.streams.dir(&state),
            config.streams.limits(),
        )
        .expect("a result directory");
        NodeBackend::from_config(config, streams)
    }

    /// Drive one link against the loopback sigil in the current task, with the
    /// backend the real `run` would build from this config.
    async fn drive(config: &Config) -> LinkEnd {
        let backend: Arc<dyn Backend> = Arc::new(backend_for(config));
        drive_with(config, backend).await
    }

    async fn drive_with(config: &Config, backend: Arc<dyn Backend>) -> LinkEnd {
        drive_within(config, backend, Duration::from_secs(30)).await
    }

    /// The same driver with an explicit budget, for tests that advance a paused
    /// clock past the default: the budget is a deadline on that same clock, so it
    /// must be longer than the virtual time the test expects to pass.
    async fn drive_within(config: &Config, backend: Arc<dyn Backend>, budget: Duration) -> LinkEnd {
        let node = node_for(config);
        tokio::time::timeout(budget, attempt(config, &node, backend))
            .await
            .expect("the link must end, not hang")
            .expect("the link ends without a local error")
    }

    /// A backend whose reads take a while, so the loop's behavior under load is
    /// observable without a genuinely slow filesystem.
    struct SlowReads {
        inner: NodeBackend,
        delay: Duration,
    }

    impl Backend for SlowReads {
        fn execute(&self, request: &Request, _watch: &Watch) -> Terminal {
            if request.method == METHOD_FS_READ {
                std::thread::sleep(self.delay);
            }
            self.inner
                .execute(request, &crate::observe::Watch::default())
        }

        fn stream(
            &self,
            task: StreamTask,
        ) -> Option<futures_util::future::BoxFuture<'static, Terminal>> {
            self.inner.stream(task)
        }

        fn surface(&self) -> crate::session::Surface {
            self.inner.surface()
        }
    }

    fn slow_backend(delay_ms: u64) -> Arc<dyn Backend> {
        Arc::new(SlowReads {
            inner: NodeBackend::new(Arc::new(Shells::detect())),
            delay: Duration::from_millis(delay_ms),
        })
    }

    fn sample_file(label: &str) -> std::path::PathBuf {
        let path = temp_dir(label).join("a.ts");
        std::fs::write(&path, "one\ntwo\nthree\n").expect("write sample");
        path
    }

    /// A backend whose idle scan reports a fixed list of reclaimed servers, so the
    /// link's notice path is observable without an MCP child process.
    struct Reclaims {
        stops: std::sync::Mutex<Vec<IdleStop>>,
        scans: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Backend for Reclaims {
        fn execute(&self, request: &Request, _watch: &Watch) -> Terminal {
            assert_eq!(request.method, METHOD_NODE_PING, "only pings are sent");
            Terminal::Ok(serde_json::json!({}))
        }

        fn reclaim_idle(
            &self,
            _idle: Duration,
        ) -> futures_util::future::BoxFuture<'static, Vec<IdleStop>> {
            self.scans.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // One reclaim per stop the test queued: a second scan finds nothing,
            // which is what makes "exactly one notice" observable.
            let stops = std::mem::take(&mut *self.stops.lock().expect("stops lock"));
            Box::pin(async move { stops })
        }
    }

    fn reclaim_backend(
        stops: Vec<IdleStop>,
    ) -> (Arc<dyn Backend>, Arc<std::sync::atomic::AtomicUsize>) {
        let scans = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let backend: Arc<dyn Backend> = Arc::new(Reclaims {
            stops: std::sync::Mutex::new(stops),
            scans: Arc::clone(&scans),
        });
        (backend, scans)
    }

    fn reclaimed(workspace: &str, server: &str, idle_ms: u64) -> IdleStop {
        IdleStop {
            workspace: workspace.to_string(),
            server: server.to_string(),
            idle_ms,
        }
    }

    /// A backend whose notice drain reports one ready notice, so the link's notice
    /// publisher is observable without an MCP child or a language server.
    struct ReadyNotices {
        notices: std::sync::Mutex<Vec<crate::notices::Ready>>,
    }

    impl Backend for ReadyNotices {
        fn execute(&self, request: &Request, _watch: &Watch) -> Terminal {
            assert_eq!(request.method, METHOD_NODE_PING, "only pings are sent");
            Terminal::Ok(serde_json::json!({}))
        }

        fn drain_notices(&self) -> Vec<crate::notices::Ready> {
            std::mem::take(&mut *self.notices.lock().expect("notices lock"))
        }
    }

    /// A notice the backend is holding is published on the live link as one
    /// `notify`, and it is not an answer: the link still answers the next request.
    #[tokio::test]
    async fn a_ready_notice_is_published_as_one_notify_frame() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let backend: Arc<dyn Backend> = Arc::new(ReadyNotices {
            notices: std::sync::Mutex::new(vec![crate::notices::Ready {
                kind: sigil_protocol::NOTIFY_LSP_EXITED,
                data: serde_json::json!({
                    "workspace": "proj",
                    "server": "rust-analyzer",
                    "reason": "exited",
                }),
            }]),
        });

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            // The publisher ticks on its own clock; the paused clock advances it.
            tokio::time::pause();
            tokio::time::advance(NOTICE_PERIOD * 2).await;

            let (text, frame) = next_text(&mut socket).await;
            let WeavedToSigil::Notify(notify) = frame else {
                panic!("a due notice must be a notify, got {frame:?}");
            };
            assert_eq!(notify.kind, sigil_protocol::NOTIFY_LSP_EXITED);
            assert_eq!(notify.data["workspace"], "proj");
            assert_eq!(notify.data["server"], "rust-analyzer");
            assert_eq!(notify.data["reason"], "exited");
            assert!(!text.contains("\"id\""), "a notice carries no request id");

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "r1",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, .. } = response(next_frame(&mut socket).await) else {
                panic!("the ping must still be answered");
            };
            assert_eq!(id, "r1");
            close(&mut socket).await;
        });

        let end = drive_with(&config_for(address), backend).await;
        assert!(
            !end.reconnects(),
            "a local close is not a transport failure"
        );
        server.await.expect("server task");
    }

    /// A reclaimed server is announced once, on the live link, as a `notify` — and
    /// the notice is not an answer: the next frame the link writes is the response
    /// to a request the sigil sent.
    #[tokio::test]
    async fn an_idle_reclaim_sends_one_notify_frame() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let (backend, scans) = reclaim_backend(vec![reclaimed("proj", "docs", 61_000)]);

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            // Freeze time once the link is up: from here the ticker's interval is
            // what the test advances, not wall-clock time.
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(61)).await;

            let (text, frame) = next_text(&mut socket).await;
            let WeavedToSigil::Notify(notify) = frame else {
                panic!("an idle reclaim must be a notify, got {frame:?}");
            };
            assert_eq!(notify.kind, NOTIFY_MCP_IDLE_STOPPED);
            assert_eq!(
                notify.data,
                serde_json::json!({ "workspace": "proj", "server": "docs", "idle_ms": 61_000 })
            );
            assert!(
                !text.contains("\"id\""),
                "a notice carries no request id: {text}"
            );

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "r1",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, .. } = response(next_frame(&mut socket).await) else {
                panic!("the ping must still be answered");
            };
            assert_eq!(id, "r1");
            assert!(
                scans.load(std::sync::atomic::Ordering::SeqCst) >= 1,
                "the ticker scanned at least once"
            );
            close(&mut socket).await;
        });

        let mut config = config_for(address);
        config.mcp = crate::config::McpConfig { idle_ms: 60_000 };
        let end = drive_within(&config, backend, Duration::from_secs(300)).await;
        assert!(!end.reconnects(), "a replaced link is terminal");
        server.await.expect("server task");
    }

    /// `[mcp] idle_ms = 0` starts no ticker at all: an hour of virtual time passes
    /// and the node never asks its backend to reclaim anything.
    #[tokio::test]
    async fn a_node_with_reclamation_off_never_scans() {
        let (listener, address) = bind().await;
        let node_id = node_id();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            tokio::time::pause();
            // An hour is far past any threshold a wrong implementation would have
            // armed from `idle_ms = 0`.
            tokio::time::advance(Duration::from_secs(3_600)).await;
            tokio::time::sleep(Duration::from_millis(10)).await;
            close(&mut socket).await;
        });

        let (backend, scans) = reclaim_backend(vec![reclaimed("proj", "docs", 61_000)]);
        let end = drive_within(
            &config_for(address),
            backend,
            Duration::from_secs(2 * 3_600),
        )
        .await;
        assert!(!end.reconnects(), "a replaced link is terminal");
        assert_eq!(
            scans.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "reclamation is opt-in"
        );
        server.await.expect("server task");
    }

    #[test]
    fn a_replaced_close_ends_the_process() {
        let end = remote_close(true, close_frame(CLOSE_REPLACED, "replaced"));
        assert_eq!(
            end,
            LinkEnd::Terminal("sigil closed with 4003 (replaced)".to_string())
        );
        assert!(!end.reconnects());
    }

    #[test]
    fn a_shutdown_close_reconnects_after_a_ready_link() {
        let end = remote_close(true, close_frame(4005, "shutdown"));
        assert_eq!(
            end,
            LinkEnd::ReadyLost("sigil closed with 4005 (shutdown)".to_string())
        );
        assert!(end.reconnects());
        assert!(end.reached_ready());
    }

    #[test]
    fn a_shutdown_close_before_ready_still_reconnects() {
        let end = remote_close(false, close_frame(4005, "shutdown"));
        assert!(matches!(end, LinkEnd::EarlyLost(_)));
        assert!(end.reconnects());
        assert!(!end.reached_ready());
    }

    #[test]
    fn a_close_frame_without_a_code_is_transient() {
        let end = remote_close(true, None);
        assert_eq!(
            end,
            LinkEnd::ReadyLost("sigil closed the link without a code".to_string())
        );
    }

    #[test]
    fn a_close_without_reason_text_falls_back_to_the_code_reason() {
        let end = remote_close(false, close_frame(4006, ""));
        assert_eq!(end.describe(), "sigil closed with 4006 (bad_frame)");
        assert!(!end.reconnects());
    }

    #[test]
    fn an_eof_before_ready_is_an_early_loss() {
        let end = lost(false, "sigil dropped the socket without a close frame");
        assert!(matches!(end, LinkEnd::EarlyLost(_)));
        assert!(end.reconnects());
    }

    #[test]
    fn a_local_close_never_reconnects() {
        assert!(!locally_closed(CLOSE_BAD_FRAME).reconnects());
        assert_eq!(
            locally_closed(4002).describe(),
            "closed with 4002 (version_mismatch)"
        );
    }

    #[test]
    fn crypto_provider_install_is_idempotent() {
        install_crypto_provider();
        install_crypto_provider();
    }

    #[test]
    fn close_reasons_are_never_private() {
        for code in [CLOSE_BAD_FRAME, 4001, 4002, 4007] {
            let reason = close_reason(code);
            assert!(!reason.is_empty());
            assert!(!reason.contains("ed25519:"));
        }
    }

    #[test]
    fn the_jitter_sample_is_a_unit_interval_value() {
        for _ in 0..32 {
            let unit = random_unit();
            assert!((0.0..1.0).contains(&unit), "{unit} is not in [0, 1)");
        }
    }

    fn response(frame: WeavedToSigil) -> Response {
        match frame {
            WeavedToSigil::Response(response) => response,
            other => panic!("expected a response, got {other:?}"),
        }
    }

    /// One non-streaming request, answered immediately: every `workspace.*` call
    /// and every `fs.*` call settles in a single frame.
    async fn call(
        socket: &mut Server,
        id: &str,
        method: &str,
        params: serde_json::Value,
    ) -> Response {
        send(
            socket,
            SigilToWeaved::Request(request(id, method, params, 5_000)),
        )
        .await;
        next_response(socket).await
    }

    /// The next answer, skipping the notices a finished job pushes.
    ///
    /// A notice is not an answer and can land between any two frames, so a call
    /// that only wants its response cannot treat one as unexpected.
    async fn next_response(socket: &mut Server) -> Response {
        loop {
            match next_frame(socket).await {
                WeavedToSigil::Notify(_) => continue,
                WeavedToSigil::Response(response) => return response,
                other => panic!("unexpected frame before the answer: {other:?}"),
            }
        }
    }

    /// One `workspace.*` call, decoded into the workspace shape on success.
    async fn workspace_call(
        socket: &mut Server,
        id: &str,
        method: &str,
        params: serde_json::Value,
    ) -> Result<WorkspaceInfo, sigil_protocol::ProtocolError> {
        decoded_call(socket, id, method, params).await
    }

    /// One non-streaming call, decoded into `T` on success and returned as the
    /// error otherwise.
    async fn decoded_call<T: serde::de::DeserializeOwned>(
        socket: &mut Server,
        id: &str,
        method: &str,
        params: serde_json::Value,
    ) -> Result<T, sigil_protocol::ProtocolError> {
        match call(socket, id, method, params).await {
            Response::Ok {
                id: answered,
                result,
            } => {
                assert_eq!(answered, id);
                Ok(serde_json::from_value(result).expect("result shape"))
            }
            Response::Err {
                id: answered,
                error,
            } => {
                assert_eq!(answered, id);
                Err(error)
            }
        }
    }

    /// Two links against a real loopback sigil: the first is dropped without a
    /// close frame, the second is replaced on purpose. The run loop must come
    /// back after the drop and stop after the replacement.
    ///
    /// The one real sleep is the backoff floor; nothing else waits.
    #[tokio::test]
    async fn a_dropped_link_is_retried_and_a_replaced_link_stops() {
        let (listener, address) = bind().await;
        let node_id = node_id();

        let server = tokio::spawn(async move {
            // Link one: authenticate, then vanish without a close frame.
            let socket = handshake(&listener, &node_id).await;
            drop(socket);

            // Link two: same node, replaced by the sigil. Reconnecting now would
            // start a fight, so weaved must exit instead.
            let (stream, _) = listener.accept().await.expect("second connection");
            let mut socket = accept_async(stream).await.expect("websocket handshake");
            assert!(matches!(
                socket.next().await.expect("hello frame"),
                Ok(Message::Text(_))
            ));
            socket
                .close(Some(CloseFrame {
                    code: CloseCode::from(CLOSE_REPLACED),
                    reason: "replaced".into(),
                }))
                .await
                .expect("close sent");
        });

        // Generous bound: the point is that the loop returns, not how fast.
        let config = config_for(address);
        let node = node_for(&config);
        let state = crate::test_support::temp_dir("run-direct");
        tokio::time::timeout(Duration::from_secs(30), run(&config, &node, &state))
            .await
            .expect("a transient loss must reconnect, not hang")
            .expect("a replaced link is a clean stop");
        server.await.expect("server task");
    }

    /// A real file, read and stat'ed over a real socket, both literally and
    /// through the selector fallback.
    #[tokio::test]
    async fn real_files_are_read_over_the_wire() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let path = sample_file("wire-read");
        let served = path.to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "r1",
                    METHOD_FS_READ,
                    serde_json::json!({ "path": served, "offset": 2, "limit": 1 }),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
                panic!("a literal read must succeed");
            };
            assert_eq!(id, "r1");
            let read: FsReadResult = serde_json::from_value(result).expect("read result shape");
            assert_eq!(read.resolved_as, ReadResolution::Literal);
            assert_eq!(read.offset, 2);
            assert_eq!(read.total_lines, 3);
            assert_eq!(read.lines.len(), 1);
            assert_eq!(read.lines[0].number, 2);
            assert_eq!(read.lines[0].text, "two");
            assert!(read.version.starts_with("v1-"));

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "r2",
                    METHOD_FS_READ,
                    serde_json::json!({
                        "path": served,
                        "selectorFallback": ":3-3",
                        "offset": 1,
                        "limit": 2000,
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
                panic!("the selector fallback must resolve");
            };
            assert_eq!(id, "r2");
            let read: FsReadResult = serde_json::from_value(result).expect("read result shape");
            assert_eq!(read.resolved_as, ReadResolution::Lines);
            assert_eq!(read.offset, 3);
            assert_eq!(read.lines.len(), 1);
            assert_eq!(read.lines[0].text, "three");

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "s1",
                    METHOD_FS_STAT,
                    serde_json::json!({ "path": served }),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
                panic!("stat must succeed");
            };
            assert_eq!(id, "s1");
            let stat: FsStatResult = serde_json::from_value(result).expect("stat result shape");
            assert_eq!(stat.kind, EntryKind::File);
            assert_eq!(stat.size, 14);
            assert_eq!(stat.path, served);

            // A missing path is a structured failure, and the link survives it.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "m1",
                    METHOD_FS_READ,
                    serde_json::json!({ "path": format!("{served}.missing"), "offset": 1, "limit": 10 }),
                    5_000,
                )),
            )
            .await;
            let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
                panic!("a missing path must fail");
            };
            assert_eq!(id, "m1");
            assert_eq!(error.code.as_str(), "path_invalid");
            assert_eq!(error.reason(), Some("not_found"));

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects(), "a replaced link is terminal");
        server.await.expect("server task");
    }

    /// A create, an edit and a guarded overwrite over a real socket: the wire
    /// shapes, the version a caller echoes back, and byte fidelity both ways.
    #[tokio::test]
    async fn real_files_are_written_and_edited_over_the_wire() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("wire-write");
        let path = dir.join("a.ts");
        let served = path.to_string_lossy().into_owned();
        let expected = served.clone();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "w1",
                    METHOD_FS_WRITE,
                    serde_json::json!({
                        "path": expected,
                        "content": "one\r\ntwo\r\n",
                        "precondition": { "kind": "absent" },
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
                panic!("a guarded create must succeed");
            };
            assert_eq!(id, "w1");
            let written: FsWriteResult = serde_json::from_value(result).expect("write result");
            assert_eq!(written.operation, WriteOperation::Created);
            assert_eq!(written.before, None);
            assert_eq!(written.after, "one\r\ntwo\r\n");
            assert_eq!(written.path, expected);
            let version = written.version;
            assert!(version.starts_with("v1-"));

            // The same guard must now refuse, and the file keeps its bytes.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "w2",
                    METHOD_FS_WRITE,
                    serde_json::json!({
                        "path": expected,
                        "content": "clobber\r\n",
                        "precondition": { "kind": "absent" },
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
                panic!("a satisfied-elsewhere guard must fail");
            };
            assert_eq!(id, "w2");
            assert_eq!(error.code.as_str(), "precondition_failed");
            assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));

            // The version the write returned is the one the edit presents.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "e1",
                    METHOD_FS_EDIT,
                    serde_json::json!({
                        "path": expected,
                        "old_string": "two",
                        "new_string": "TWO",
                        "replace_all": false,
                        "precondition": { "kind": "version", "version": version.clone() },
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
                panic!("a guarded edit must succeed");
            };
            assert_eq!(id, "e1");
            let edited: FsEditResult = serde_json::from_value(result).expect("edit result");
            assert_eq!(edited.replacements, 1);
            assert_eq!(edited.before, "one\r\ntwo\r\n");
            assert_eq!(edited.after, "one\r\nTWO\r\n");
            assert_ne!(edited.version, version);
            assert_eq!(edited.path, expected);

            // The version the edit consumed is spent.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "e2",
                    METHOD_FS_EDIT,
                    serde_json::json!({
                        "path": expected,
                        "old_string": "TWO",
                        "new_string": "three",
                        "replace_all": false,
                        "precondition": { "kind": "version", "version": version.clone() },
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
                panic!("a spent version must fail");
            };
            assert_eq!(id, "e2");
            assert_eq!(error.code.as_str(), "precondition_failed");
            assert_eq!(error.reason(), Some(REASON_STALE_VERSION));

            // A second occurrence without `replace_all` is its own failure.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "e3",
                    METHOD_FS_EDIT,
                    serde_json::json!({
                        "path": expected,
                        "old_string": "\r\n",
                        "new_string": "\n",
                        "replace_all": false,
                    }),
                    5_000,
                )),
            )
            .await;
            let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
                panic!("an ambiguous edit must fail");
            };
            assert_eq!(id, "e3");
            assert_eq!(error.code.as_str(), "edit_ambiguous");

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects(), "a replaced link is terminal");
        server.await.expect("server task");
        assert_eq!(
            std::fs::read(&path).expect("read file"),
            b"one\r\nTWO\r\n".to_vec(),
            "the refused requests must not have changed the file"
        );
    }

    /// The loop must keep reading (and so keep answering) while a file read is
    /// still running.
    #[tokio::test]
    async fn the_socket_answers_while_a_file_read_is_running() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let served = sample_file("wire-responsive")
            .to_string_lossy()
            .into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "read",
                    METHOD_FS_READ,
                    serde_json::json!({ "path": served, "offset": 1, "limit": 1 }),
                    20_000,
                )),
            )
            .await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "ping",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;

            let first = response(next_frame(&mut socket).await);
            assert_eq!(first.id(), "ping", "the ping must not wait for the read");
            let second = response(next_frame(&mut socket).await);
            assert_eq!(second.id(), "read");
            assert!(second.is_ok());
            close(&mut socket).await;
        });

        let end = drive_with(&config_for(address), slow_backend(300)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A cancel answers once, repeating it is quiet, and the cancelled read never
    /// also reports its own result.
    #[tokio::test]
    async fn a_cancel_settles_the_request_exactly_once() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let served = sample_file("wire-cancel").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "read",
                    METHOD_FS_READ,
                    serde_json::json!({ "path": served, "offset": 1, "limit": 1 }),
                    20_000,
                )),
            )
            .await;
            for _ in 0..2 {
                send(
                    &mut socket,
                    SigilToWeaved::Cancel(Cancel {
                        id: "read".to_string(),
                        reason: "client_cancelled".to_string(),
                    }),
                )
                .await;
            }
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "ping",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;

            let first = response(next_frame(&mut socket).await);
            let Response::Err { id, error } = first else {
                panic!("a cancelled request must fail");
            };
            assert_eq!(id, "read");
            assert_eq!(error.code.as_str(), "cancelled");
            assert_eq!(error.reason(), Some("client_cancelled"));

            let second = response(next_frame(&mut socket).await);
            assert_eq!(second.id(), "ping", "the read must not answer twice");
            assert!(second.is_ok());
            close(&mut socket).await;
        });

        let end = drive_with(&config_for(address), slow_backend(300)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A request whose relative deadline elapses answers `timeout` once, and a
    /// cancel that arrives afterwards is quiet.
    #[tokio::test]
    async fn a_deadline_settles_the_request_exactly_once() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let served = sample_file("wire-deadline").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "read",
                    METHOD_FS_READ,
                    serde_json::json!({ "path": served, "offset": 1, "limit": 1 }),
                    50,
                )),
            )
            .await;

            let first = response(next_frame(&mut socket).await);
            let Response::Err { id, error } = first else {
                panic!("a late request must time out");
            };
            assert_eq!(id, "read");
            assert_eq!(error.code.as_str(), "timeout");

            // The slot is gone: a late cancel must not add a second answer.
            send(
                &mut socket,
                SigilToWeaved::Cancel(Cancel {
                    id: "read".to_string(),
                    reason: "late".to_string(),
                }),
            )
            .await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "ping",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;

            let second = response(next_frame(&mut socket).await);
            assert_eq!(second.id(), "ping", "the read must not answer twice");
            assert!(second.is_ok());
            close(&mut socket).await;
        });

        let end = drive_with(&config_for(address), slow_backend(400)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    // ---- shell.run ------------------------------------------------------

    /// Send one `shell.run` request. `deadline_ms` is the transport budget the
    /// sigil would derive from `timeout_ms + 5000`.
    async fn shell_run(
        socket: &mut Server,
        id: &str,
        shell: &str,
        command: &str,
        workdir: &str,
        timeout_ms: u64,
        deadline_ms: u64,
    ) {
        send(
            socket,
            SigilToWeaved::Request(request(
                id,
                METHOD_SHELL_RUN,
                serde_json::json!({
                    "shell": shell,
                    "command": command,
                    "workdir": workdir,
                    "timeout_ms": timeout_ms,
                }),
                deadline_ms,
            )),
        )
        .await;
    }

    /// The same call bound to a named workspace: `workdir` is relative to that
    /// workspace's root, and the field is present on the wire.
    async fn shell_run_in(
        socket: &mut Server,
        id: &str,
        command: &str,
        workdir: &str,
        workspace: &str,
        timeout_ms: u64,
        deadline_ms: u64,
    ) {
        send(
            socket,
            SigilToWeaved::Request(request(
                id,
                METHOD_SHELL_RUN,
                serde_json::json!({
                    "shell": "bash",
                    "command": command,
                    "workdir": workdir,
                    "workspace": workspace,
                    "timeout_ms": timeout_ms,
                }),
                deadline_ms,
            )),
        )
        .await;
    }

    /// One `result.read` call: the page, or the failure the node answered with.
    async fn read_result(
        socket: &mut Server,
        request_id: &str,
        id: &str,
        selector: serde_json::Value,
        max_bytes: u64,
    ) -> ResultReadResult {
        decoded_call(
            socket,
            request_id,
            METHOD_RESULT_READ,
            serde_json::json!({ "id": id, "selector": selector, "max_bytes": max_bytes }),
        )
        .await
        .expect("result.read")
    }

    /// Read frames until the terminal response for `id`.
    ///
    /// A foreground result is one frame, so the event list a streaming method would
    /// fill is empty here; the helper still asserts that every frame before the
    /// answer names the request it belongs to.
    async fn settle(socket: &mut Server, id: &str) -> (Vec<Event>, Response) {
        let mut events = Vec::new();
        loop {
            match next_frame(socket).await {
                WeavedToSigil::Event(event) => {
                    assert_eq!(event.id, id, "an event must name its request");
                    events.push(event);
                }
                WeavedToSigil::Response(response) => {
                    assert_eq!(response.id(), id, "the terminal must name its request");
                    return (events, response);
                }
                other => panic!("unexpected frame before the terminal: {other:?}"),
            }
        }
    }

    /// Assert nothing else arrives within the quiet window.
    async fn quiet(socket: &mut Server, window_ms: u64) {
        assert!(
            tokio::time::timeout(Duration::from_millis(window_ms), socket.next())
                .await
                .is_err(),
            "the node must not send another frame"
        );
    }

    /// A command that prints on both pipes: one terminal frame carrying both tails
    /// and the facts, and nothing after it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_streams_both_pipes_then_settles_once() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-stream").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh1",
                "bash",
                "printf 'one\\ntwo\\n'; printf 'bad\\n' >&2",
                &workdir,
                30_000,
                35_000,
            )
            .await;

            let (events, response) = settle(&mut socket, "sh1").await;
            assert!(
                events.is_empty(),
                "a foreground result is one frame: its output is the tail"
            );
            let Response::Ok { result, .. } = response else {
                panic!("a finished command is a successful response");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result shape");
            assert_eq!(shell.facts.exit_code, Some(0));
            assert_eq!(shell.facts.signal, None);
            assert!(shell.facts.source_complete);
            // The tail is the rendered suffix: lines joined by a newline, no
            // terminator after the last one.
            assert_eq!(shell.tail.stdout, "one\ntwo");
            assert_eq!(shell.tail.stderr, "bad");
            assert_eq!(shell.facts.total_lines, 3, "two stdout and one stderr line");
            assert!(
                shell.id.is_none(),
                "a result inside its inline budget carries no id"
            );

            // The terminal frame is the last thing this request produces.
            quiet(&mut socket, 200).await;
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// Bytes that are not UTF-8 are replaced and marked lost, on the event and
    /// in the result: the caller must be able to tell text from a mangled stream.
    #[cfg(unix)]
    #[tokio::test]
    async fn undecodable_bytes_are_replaced_and_marked_lost() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-bytes").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh10",
                "bash",
                "printf 'ok'; printf '\\xff\\xfe'",
                &workdir,
                30_000,
                35_000,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh10").await;
            let Response::Ok { result, .. } = response else {
                panic!("invalid bytes are not a protocol failure");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
            // Undecodable bytes are dropped and counted, never turned into text the
            // command did not print, and the result says it is not a faithful copy.
            assert_eq!(shell.tail.stdout, "ok");
            assert_eq!(shell.facts.exit_code, Some(0));
            assert!(!shell.facts.source_complete);
            assert_eq!(
                shell.facts.incomplete_reason,
                Some(IncompleteReason::Decode)
            );
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A non-zero exit is a successful RPC result, not an error.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_nonzero_exit_is_a_result_not_an_error() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-exit").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh2",
                "bash",
                "exit 7",
                &workdir,
                30_000,
                35_000,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh2").await;
            let Response::Ok { result, .. } = response else {
                panic!("exit 7 is not a protocol failure");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
            assert_eq!(shell.facts.exit_code, Some(7));
            assert_eq!(shell.facts.signal, None);
            assert!(shell.facts.source_complete, "exit 7 is a complete result");
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A signal is reported as a null exit code plus the signal name.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_signalled_command_reports_its_signal() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-signal").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh3",
                "bash",
                "kill -TERM $$",
                &workdir,
                30_000,
                35_000,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh3").await;
            let Response::Ok { result, .. } = response else {
                panic!("a signal is not a protocol failure");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
            assert_eq!(shell.facts.exit_code, None);
            assert_eq!(shell.facts.signal.as_deref(), Some("SIGTERM"));
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A request whose params do not match the frozen shape is a broken frame,
    /// not a shell outcome.
    #[cfg(unix)]
    #[tokio::test]
    async fn malformed_shell_params_are_a_bad_frame() {
        let (listener, address) = bind().await;
        let node_id = node_id();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "bad",
                    METHOD_SHELL_RUN,
                    serde_json::json!({ "shell": "bash", "command": "true", "timeout_ms": 1000 }),
                    5_000,
                )),
            )
            .await;
            let (_, response) = settle(&mut socket, "bad").await;
            let Response::Err { error, .. } = response else {
                panic!("a missing workdir must not run a command");
            };
            assert_eq!(error.code.as_str(), "bad_frame");
            assert_eq!(error.reason(), Some("invalid_params"));
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// The command runs in the requested directory and inherits the documented
    /// basics only: a variable the daemon holds for itself never reaches it.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_workdir_and_the_documented_environment_are_all_it_gets() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("shell-env");
        let workdir = dir.to_string_lossy().into_owned();
        let canonical = std::fs::canonicalize(&dir)
            .expect("canonical workdir")
            .to_string_lossy()
            .into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh4",
                "bash",
                "pwd; env",
                &workdir,
                30_000,
                35_000,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh4").await;
            let Response::Ok { result, .. } = response else {
                panic!("pwd and env must succeed");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
            assert_eq!(shell.facts.exit_code, Some(0));

            let mut lines = shell.tail.stdout.lines();
            assert_eq!(
                lines.next(),
                Some(canonical.as_str()),
                "the command runs in workdir"
            );

            // Bash exports a few names of its own; everything else must be one of
            // the documented basics, or the daemon's environment leaked through.
            let shell_owned = ["PWD", "SHLVL", "_", "OLDPWD"];
            let inherited: Vec<String> = lines
                .filter_map(|line| line.split_once('=').map(|(key, _)| key.to_string()))
                .collect();
            for key in &inherited {
                assert!(
                    crate::shell::BASE_ENV.contains(&key.as_str())
                        || shell_owned.contains(&key.as_str()),
                    "{key} was inherited from the daemon's environment"
                );
            }
            for key in ["HOME", "PATH"] {
                if let Ok(expected) = std::env::var(key) {
                    let found = inherited.iter().any(|line| line == key);
                    assert!(found, "{key} must be injected");
                    assert!(
                        shell
                            .tail
                            .stdout
                            .replace("\n↳", "")
                            .contains(&format!("{key}={expected}")),
                        "{key} must carry the daemon's value"
                    );
                }
            }
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A shell the node does not have is refused before anything is spawned, and
    /// the refusal names the shells it does have.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_absent_shell_is_refused_with_the_available_list() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-absent").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh5",
                "pwsh",
                "Write-Output hi",
                &workdir,
                30_000,
                35_000,
            )
            .await;
            let (events, response) = settle(&mut socket, "sh5").await;
            assert!(events.is_empty(), "nothing ran, so nothing streamed");
            let Response::Err { error, .. } = response else {
                panic!("an absent shell must fail");
            };
            assert_eq!(error.code.as_str(), "shell_unavailable");
            let data = error.data.expect("structured data");
            assert_eq!(data["shell"], "pwsh");
            let available: Vec<&str> = data["available"]
                .as_array()
                .expect("available list")
                .iter()
                .map(|name| name.as_str().expect("shell name"))
                .collect();
            assert!(
                available.contains(&"bash"),
                "bash must be advertised: {data}"
            );
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A working directory that is not a usable directory is `path_invalid`, and
    /// nothing is started.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unusable_workdir_is_refused_before_the_command_runs() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("shell-workdir");
        let file = dir.join("a.txt");
        std::fs::write(&file, "not a directory\n").expect("write");
        let as_file = file.to_string_lossy().into_owned();
        let missing = dir.join("absent").to_string_lossy().into_owned();
        let relative = "relative/dir".to_string();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            for (id, workdir, reason) in [
                ("w1", as_file, "not_a_directory"),
                ("w2", missing, "not_found"),
                ("w3", relative, "illegal_on_target"),
            ] {
                shell_run(
                    &mut socket,
                    id,
                    "bash",
                    "touch marker",
                    &workdir,
                    30_000,
                    35_000,
                )
                .await;
                let (_, response) = settle(&mut socket, id).await;
                let Response::Err { error, .. } = response else {
                    panic!("{workdir} must be refused");
                };
                assert_eq!(error.code.as_str(), "path_invalid");
                assert_eq!(error.reason(), Some(reason), "for {workdir}");
            }
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
        assert!(!dir.join("marker").exists(), "no command may have run");
    }

    /// The command budget kills the tree and still reports what was printed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_timeout_keeps_its_output_and_kills_the_tree() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("shell-timeout");
        let workdir = dir.to_string_lossy().into_owned();
        let marker = dir.join("late.txt");

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh6",
                "bash",
                "printf early; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
                &workdir,
                300,
                5_000,
            )
            .await;

            let (_, response) = settle(&mut socket, "sh6").await;
            let Response::Err { error, .. } = response else {
                panic!("a timed-out command must fail");
            };
            assert_eq!(error.code.as_str(), "timeout");
            let data = error.data.expect("structured data");
            assert_eq!(data["reason"], "command_timeout");
            assert_eq!(data["timeout_ms"], 300);
            assert_eq!(data["stdout"], "early");
            assert_eq!(data["facts"]["incomplete_reason"], "disconnect");

            // The background child was in the same process group: if the tree was
            // not killed it writes the marker once its sleep is over.
            tokio::time::sleep(Duration::from_millis(900)).await;
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
        assert!(
            !marker.exists(),
            "the command's process group must not survive the timeout"
        );
    }

    /// A cancel answers once, and the killed tree leaves nothing behind.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancel_settles_a_command_once_and_kills_the_tree() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("shell-cancel");
        let workdir = dir.to_string_lossy().into_owned();
        let marker = dir.join("late.txt");
        let ready = dir.join("ready");

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh7",
                "bash",
                "printf started; touch ready; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
                &workdir,
                60_000,
                65_000,
            )
            .await;

            // Cancel only once the command is demonstrably running. The result has
            // no id while it runs, so the marker is how a caller that is not the
            // node can tell.
            for _ in 0..250 {
                if ready.exists() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(ready.exists(), "the command started before the cancel");
            for _ in 0..2 {
                send(
                    &mut socket,
                    SigilToWeaved::Cancel(Cancel {
                        id: "sh7".to_string(),
                        reason: "client_cancelled".to_string(),
                    }),
                )
                .await;
            }

            let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
                panic!("a cancelled command must fail");
            };
            assert_eq!(id, "sh7");
            assert_eq!(error.code.as_str(), "cancelled");
            assert_eq!(error.reason(), Some("client_cancelled"));

            // A later frame for the same id would be a second terminal.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "ping",
                    METHOD_NODE_PING,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;
            match next_frame(&mut socket).await {
                WeavedToSigil::Response(response) => {
                    assert_eq!(response.id(), "ping", "the command must not answer twice");
                }
                other => panic!("unexpected frame {other:?}"),
            }
            quiet(&mut socket, 300).await;

            tokio::time::sleep(Duration::from_millis(900)).await;
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
        assert!(!marker.exists(), "the cancelled tree must be gone");
    }

    /// The transport deadline is a backstop behind the command budget: it also
    /// kills the tree and reports what the command printed.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_missed_transport_deadline_still_kills_the_command() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-deadline").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh8",
                "bash",
                "printf early; sleep 30",
                &workdir,
                60_000,
                400,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh8").await;
            let Response::Err { error, .. } = response else {
                panic!("a missed deadline must fail");
            };
            assert_eq!(error.code.as_str(), "timeout");
            let data = error.data.expect("structured data");
            assert_eq!(data["reason"], "deadline");
            assert_eq!(data["deadline_ms"], 400);
            assert_eq!(data["stdout"], "early");
            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A result past the inline budget is stored in full: the answer carries an id
    /// and a bounded tail, and `result.read` hands back every byte the command
    /// printed.
    #[cfg(unix)]
    #[tokio::test]
    async fn large_output_is_stored_in_full_and_paged_back() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("shell-large").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh9",
                "bash",
                "head -c 3000000 /dev/zero | tr '\\0' x",
                &workdir,
                60_000,
                65_000,
            )
            .await;
            let (_, response) = settle(&mut socket, "sh9").await;
            let Response::Ok { result, .. } = response else {
                panic!("the pipeline must succeed");
            };
            let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
            assert_eq!(shell.facts.exit_code, Some(0));
            assert_eq!(shell.facts.bytes_seen, 3_000_000);
            assert!(shell.facts.source_complete);
            assert!(!shell.facts.head_dropped);
            let id = shell
                .id
                .clone()
                .expect("a result past its budget has an id");
            assert!(
                shell.tail.stdout.len() <= sigil_protocol::DEFAULT_RESULT_BYTES as usize,
                "the tail is bounded by the inline budget, got {}",
                shell.tail.stdout.len()
            );

            // The output has no newline, so it reaches the file in pieces of at most
            // `GROUP_BYTES`, each its own numbered group. Joining them back gives
            // every byte the command printed, which is what proves the file kept all
            // of it.
            let mut selector = serde_json::json!(["1-", "raw"]);
            let mut joined = String::new();
            for attempt in 0..8 {
                let page = read_result(
                    &mut socket,
                    &format!("rr1-{attempt}"),
                    &id,
                    selector.clone(),
                    1_000_000,
                )
                .await;
                assert!(!page.facts.head_dropped);
                // The output has no newlines of its own, so every line break in the
                // page is a group boundary: removing breaks and markers reassembles
                // exactly what the command printed.
                joined.push_str(&page.text.replace(['\n', '↳'], ""));
                match page.next_selector {
                    Some(next) => selector = serde_json::json!(next),
                    None => break,
                }
            }
            assert_eq!(joined.len(), 3_000_000);
            assert!(joined.bytes().all(|byte| byte == b'x'));

            // A page smaller than the line returns its prefix and offers no selector
            // for the rest of it: a cut never lands inside a line and then pretends
            // the remainder is addressable.
            let prefix =
                read_result(&mut socket, "rr2", &id, serde_json::json!(["1-1"]), 1024).await;
            assert!(prefix.truncated);
            assert_eq!(prefix.text.len(), 1024);
            assert_eq!(
                prefix.next_selector, None,
                "a cut inside a line offers no selector for the rest of it"
            );

            let listed: ResultListResult = decoded_call(
                &mut socket,
                "rl1",
                METHOD_RESULT_LIST,
                serde_json::json!({}),
            )
            .await
            .expect("result.list");
            let listed = listed
                .results
                .iter()
                .find(|result| result.id == id)
                .unwrap_or_else(|| panic!("{id} must be listed: {listed:?}"));
            assert!(listed.lines >= 1);
            assert!(listed.bytes > 3_000_000);

            let released: ResultReleaseResult = decoded_call(
                &mut socket,
                "rd1",
                METHOD_RESULT_RELEASE,
                serde_json::json!({ "id": id }),
            )
            .await
            .expect("result.release");
            assert!(released.released);
            let gone: ResultReleaseResult = decoded_call(
                &mut socket,
                "rd2",
                METHOD_RESULT_RELEASE,
                serde_json::json!({ "id": id }),
            )
            .await
            .expect("releasing twice is not an error");
            assert!(!gone.released);

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A link that dies mid-command must not leave the command running.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_dropped_link_kills_the_running_command() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("shell-abandoned");
        let workdir = dir.to_string_lossy().into_owned();
        let marker = dir.join("late.txt");
        let ready = dir.join("ready");

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            shell_run(
                &mut socket,
                "sh9",
                "bash",
                "printf started; touch ready; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
                &workdir,
                60_000,
                65_000,
            )
            .await;
            // Wait for the command to be demonstrably running, then vanish without a
            // close frame: the link is simply gone.
            for _ in 0..250 {
                if ready.exists() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(ready.exists(), "the command started before the link died");
        });

        let end = drive(&config_for(address)).await;
        assert!(end.reconnects(), "a lost link is not terminal: {end:?}");
        server.await.expect("server task");

        // The aborted request took its whole process group with it.
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert!(
            !marker.exists(),
            "a dropped link must not orphan the command"
        );
    }

    /// `hello` must describe what this node really answers.
    #[tokio::test]
    async fn hello_advertises_the_shells_and_capabilities_that_exist() {
        let (listener, address) = bind().await;

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("connection");
            let mut socket = accept_async(stream).await.expect("websocket handshake");
            let WeavedToSigil::Hello(hello) = next_frame(&mut socket).await else {
                panic!("hello must be the first frame");
            };
            for capability in ["fs", "image", "job", "lsp", "search", "shell", "workspace"] {
                assert!(
                    hello
                        .capabilities
                        .iter()
                        .any(|candidate| candidate == capability),
                    "{capability} must be advertised: {:?}",
                    hello.capabilities
                );
            }
            assert!(
                !hello
                    .capabilities
                    .iter()
                    .any(|capability| capability == "node.ping"),
                "node.ping is baseline behavior, not a capability"
            );
            assert_eq!(
                hello.shells.keys().collect::<Vec<_>>(),
                ["bash", "cmd", "fish", "pwsh", "sh", "zsh"],
                "every shell family is always described"
            );
            #[cfg(unix)]
            {
                assert!(hello.shells["bash"].available);
                assert!(hello.shells["bash"].path.is_some());
                assert!(!hello.shells["pwsh"].available);
                assert!(hello.shells["pwsh"].path.is_none());
            }
            socket
                .close(Some(CloseFrame {
                    code: CloseCode::from(CLOSE_REPLACED),
                    reason: "done".into(),
                }))
                .await
                .expect("close sent");
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// The `workspace.*` family over a real socket: a name derived from the
    /// directory, the two server lists, a conflict with its suggestions, a reload
    /// that changes then fails, and a close that ends the name without taking the
    /// files with it.
    #[tokio::test]
    async fn workspaces_are_opened_listed_reloaded_and_closed_over_the_wire() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let parent = temp_dir("wire-workspace");
        let root = parent.join("proj");
        let other = parent.join("other");
        std::fs::create_dir_all(root.join("src")).expect("create");
        std::fs::create_dir_all(&other).expect("create");
        std::fs::write(root.join("src/a.ts"), "one\ntwo\n").expect("write");

        let canonical = std::fs::canonicalize(&root).expect("canonical root");
        let served = canonical.to_string_lossy().into_owned();
        let expected_name = canonical
            .file_name()
            .expect("basename")
            .to_string_lossy()
            .into_owned();
        let other_path = other.to_string_lossy().into_owned();
        let file = canonical.join("src").join("a.ts");
        let file_path = file.to_string_lossy().into_owned();

        // A command in the configuration is data, never a plan: nothing may run it.
        let marker = canonical.join("started");
        let lsp_config = canonical.join(".lsp.json");
        std::fs::write(
            &lsp_config,
            serde_json::json!({
                "servers": {
                    "tsgo": {
                        "command": "sh",
                        "args": ["-c", format!("touch {}", marker.display())],
                    }
                }
            })
            .to_string(),
        )
        .expect("write lsp config");
        std::fs::write(
            canonical.join(".mcp.json"),
            r#"{"mcpServers":{"filesystem":{"command":"never-run"}}}"#,
        )
        .expect("write mcp config");

        let name = expected_name.clone();
        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;

            let opened = workspace_call(
                &mut socket,
                "o1",
                METHOD_WORKSPACE_OPEN,
                serde_json::json!({ "path": served }),
            )
            .await
            .expect("opening an existing directory must succeed");
            assert_eq!(opened.name, name);
            assert_eq!(opened.path, served);
            assert_eq!(opened.status, WorkspaceStatus::Stopped);
            assert_eq!(
                opened.lsp,
                vec![WorkspaceService {
                    server: "tsgo".to_string(),
                    status: WorkspaceStatus::Stopped,
                }]
            );
            assert_eq!(
                opened.mcp,
                vec![WorkspaceService {
                    server: "filesystem".to_string(),
                    status: WorkspaceStatus::Stopped,
                }]
            );
            std::thread::sleep(Duration::from_millis(100));
            assert!(
                !marker.exists(),
                "opening a workspace must not run the command its configuration names"
            );

            let Response::Ok { result, .. } = call(
                &mut socket,
                "l1",
                METHOD_WORKSPACE_LIST,
                serde_json::json!({}),
            )
            .await
            else {
                panic!("list must succeed");
            };
            let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
            assert_eq!(listed.workspaces, vec![opened.clone()]);

            let status = workspace_call(
                &mut socket,
                "s1",
                METHOD_WORKSPACE_STATUS,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect("status must answer");
            assert_eq!(status, opened);

            // The same name cannot be re-pointed at a second directory, and the
            // refusal carries actionable replacements.
            let error = workspace_call(
                &mut socket,
                "o2",
                METHOD_WORKSPACE_OPEN,
                serde_json::json!({ "path": other_path, "name": name }),
            )
            .await
            .expect_err("a duplicate name must be refused");
            assert_eq!(error.code.as_str(), "ws_name_taken");
            let data = error.data.expect("structured data");
            assert_eq!(data["existing"]["path"], served.as_str());
            assert!(
                data["suggestions"]["basename_hash"]
                    .as_str()
                    .expect("suggestion")
                    .starts_with("other-")
            );

            // A workspace read is relative to the root and reports the association.
            let Response::Ok { result, .. } = call(
                &mut socket,
                "r1",
                METHOD_FS_READ,
                serde_json::json!({ "path": "src/a.ts", "offset": 1, "limit": 10, "workspace": name }),
            )
            .await
            else {
                panic!("a workspace-relative read must succeed");
            };
            let read: FsReadResult = serde_json::from_value(result).expect("read shape");
            assert_eq!(read.path, file_path);
            assert_eq!(read.workspace.as_deref(), Some(name.as_str()));
            assert_eq!(read.lines.len(), 2);

            // An absolute path and a climbing path are both refused in a ws call.
            for (id, raw, reason) in [
                ("r2", "/etc/passwd".to_string(), "illegal_on_target"),
                ("r3", "../a.ts".to_string(), "escapes_workspace"),
            ] {
                let Response::Err { error, .. } = call(
                    &mut socket,
                    id,
                    METHOD_FS_STAT,
                    serde_json::json!({ "path": raw, "workspace": name }),
                )
                .await
                else {
                    panic!("{raw} must be refused");
                };
                assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
                assert_eq!(error.reason(), Some(reason), "{raw}");
            }

            // Reload re-reads the configuration in place.
            std::fs::write(
                &lsp_config,
                r#"{"servers":{"rust-analyzer":{},"off":{"disabled":true}}}"#,
            )
            .expect("rewrite lsp config");
            let reloaded = workspace_call(
                &mut socket,
                "g1",
                METHOD_WORKSPACE_RELOAD,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect("reload must succeed");
            assert_eq!(
                reloaded.lsp,
                vec![WorkspaceService {
                    server: "rust-analyzer".to_string(),
                    status: WorkspaceStatus::Stopped,
                }]
            );
            assert_eq!(reloaded.path, served);

            // A reload that cannot parse changes nothing.
            std::fs::write(&lsp_config, "{ not json").expect("break lsp config");
            let error = workspace_call(
                &mut socket,
                "g2",
                METHOD_WORKSPACE_RELOAD,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect_err("a broken configuration must be reported");
            assert_eq!(error.code.as_str(), "upstream_error");
            assert_eq!(
                error.reason(),
                Some(crate::workspace::REASON_CONFIG_INVALID)
            );
            let status = workspace_call(
                &mut socket,
                "s2",
                METHOD_WORKSPACE_STATUS,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect("status must answer");
            assert_eq!(status, reloaded);

            // Close forgets the name but not the directory.
            let closed = workspace_call(
                &mut socket,
                "c1",
                METHOD_WORKSPACE_CLOSE,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect("close must succeed");
            assert_eq!(closed.name, name);

            let error = workspace_call(
                &mut socket,
                "s3",
                METHOD_WORKSPACE_STATUS,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect_err("a closed workspace is unknown");
            assert_eq!(error.code.as_str(), "ws_unknown");

            let Response::Err { error, .. } = call(
                &mut socket,
                "r4",
                METHOD_FS_READ,
                serde_json::json!({ "path": "src/a.ts", "offset": 1, "limit": 10, "workspace": name }),
            )
            .await
            else {
                panic!("a closed workspace must not resolve a relative path");
            };
            assert_eq!(error.code.as_str(), "ws_unknown");

            let Response::Ok { result, .. } = call(
                &mut socket,
                "r5",
                METHOD_FS_READ,
                serde_json::json!({ "path": file_path, "offset": 1, "limit": 10 }),
            )
            .await
            else {
                panic!("the same file stays reachable by absolute path");
            };
            let read: FsReadResult = serde_json::from_value(result).expect("read shape");
            assert_eq!(read.workspace, None, "a closed workspace is not associated");

            let Response::Ok { result, .. } = call(
                &mut socket,
                "l2",
                METHOD_WORKSPACE_LIST,
                serde_json::json!({}),
            )
            .await
            else {
                panic!("list must succeed");
            };
            let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
            assert!(
                listed.workspaces.is_empty(),
                "a close leaves no workspace behind"
            );

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// A named workspace is a routing context, not a fence: relative reads, writes,
    /// edits and commands are joined to its root, while an absolute path keeps its
    /// M1 behavior and is associated with the deepest registered root, or with none.
    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_relative_files_and_commands_are_routed_over_the_wire() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let parent = temp_dir("wire-workspace-routing");
        let outer = parent.join("proj");
        let inner = outer.join("inner");
        let sibling = parent.join("proj2");
        std::fs::create_dir_all(outer.join("src")).expect("create");
        std::fs::create_dir_all(&inner).expect("create");
        std::fs::create_dir_all(&sibling).expect("create");
        std::fs::write(inner.join("deep.ts"), "deep\n").expect("write");
        std::fs::write(sibling.join("a.ts"), "sibling\n").expect("write");
        let outer_path = std::fs::canonicalize(&outer)
            .expect("canonical outer")
            .to_string_lossy()
            .into_owned();
        let inner_path = std::fs::canonicalize(&inner)
            .expect("canonical inner")
            .to_string_lossy()
            .into_owned();
        let sibling_file = std::fs::canonicalize(&sibling)
            .expect("canonical sibling")
            .join("a.ts")
            .to_string_lossy()
            .into_owned();
        let written = std::path::Path::new(&outer_path).join("src").join("new.ts");
        let written_path = written.to_string_lossy().into_owned();
        let deep = std::path::Path::new(&inner_path)
            .join("deep.ts")
            .to_string_lossy()
            .into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;

            workspace_call(
                &mut socket,
                "o1",
                METHOD_WORKSPACE_OPEN,
                serde_json::json!({ "path": outer_path, "name": "outer" }),
            )
            .await
            .expect("open outer");
            workspace_call(
                &mut socket,
                "o2",
                METHOD_WORKSPACE_OPEN,
                serde_json::json!({ "path": inner_path, "name": "inner" }),
            )
            .await
            .expect("open inner");

            // A create under a workspace lands under its root and says so.
            let Response::Ok { result, .. } = call(
                &mut socket,
                "w1",
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/new.ts",
                    "content": "alpha\n",
                    "precondition": { "kind": "absent" },
                    "workspace": "outer",
                }),
            )
            .await
            else {
                panic!("a workspace create must succeed");
            };
            let write: FsWriteResult = serde_json::from_value(result).expect("write shape");
            assert_eq!(write.operation, WriteOperation::Created);
            assert_eq!(write.path, written_path);
            assert_eq!(write.workspace.as_deref(), Some("outer"));
            assert_eq!(
                std::fs::read_to_string(&written_path).expect("created file"),
                "alpha\n"
            );

            // A replace through the same name rewrites the same file.
            let Response::Ok { result, .. } = call(
                &mut socket,
                "e1",
                METHOD_FS_EDIT,
                serde_json::json!({
                    "path": "src/new.ts",
                    "old_string": "alpha",
                    "new_string": "beta",
                    "replace_all": false,
                    "workspace": "outer",
                }),
            )
            .await
            else {
                panic!("a workspace edit must succeed");
            };
            let edit: FsEditResult = serde_json::from_value(result).expect("edit shape");
            assert_eq!(edit.replacements, 1);
            assert_eq!(edit.workspace.as_deref(), Some("outer"));
            assert_eq!(edit.after, "beta\n");

            // An absolute path is associated with the deepest root that holds it.
            let Response::Ok { result, .. } = call(
                &mut socket,
                "a1",
                METHOD_FS_STAT,
                serde_json::json!({ "path": deep }),
            )
            .await
            else {
                panic!("an absolute stat must still succeed");
            };
            let stat: FsStatResult = serde_json::from_value(result).expect("stat shape");
            assert_eq!(stat.workspace.as_deref(), Some("inner"));

            // A sibling whose name merely starts with a registered root's name is
            // not inside it, and association never registers anything.
            let Response::Ok { result, .. } = call(
                &mut socket,
                "a2",
                METHOD_FS_STAT,
                serde_json::json!({ "path": sibling_file }),
            )
            .await
            else {
                panic!("an unrelated absolute stat must succeed");
            };
            let stat: FsStatResult = serde_json::from_value(result).expect("stat shape");
            assert_eq!(stat.workspace, None, "proj2 is not inside proj");

            let Response::Ok { result, .. } = call(
                &mut socket,
                "l1",
                METHOD_WORKSPACE_LIST,
                serde_json::json!({}),
            )
            .await
            else {
                panic!("list must succeed");
            };
            let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
            assert_eq!(
                listed
                    .workspaces
                    .iter()
                    .map(|workspace| workspace.name.as_str())
                    .collect::<Vec<_>>(),
                ["inner", "outer"],
                "an absolute path never opens a workspace"
            );

            // A command runs in the named workspace, and a named nested workspace
            // is used as asked rather than switching to the deeper root.
            for (id, workspace, expected) in [
                ("sh1", "outer", outer_path.as_str()),
                ("sh2", "inner", inner_path.as_str()),
            ] {
                shell_run_in(&mut socket, id, "pwd", ".", workspace, 30_000, 35_000).await;
                let (_, response) = settle(&mut socket, id).await;
                let Response::Ok { result, .. } = response else {
                    panic!("{workspace}: pwd must succeed");
                };
                let shell: ShellRunResult = serde_json::from_value(result).expect("shell shape");
                assert_eq!(shell.facts.exit_code, Some(0));
                assert_eq!(shell.tail.stdout.trim_end(), expected, "{workspace}");
            }

            // An unknown name is refused, for a file and for a command's workdir.
            let Response::Err { error, .. } = call(
                &mut socket,
                "a3",
                METHOD_FS_STAT,
                serde_json::json!({ "path": "a.ts", "workspace": "absent" }),
            )
            .await
            else {
                panic!("an unknown workspace must be refused");
            };
            assert_eq!(error.code.as_str(), "ws_unknown");

            shell_run_in(&mut socket, "sh3", "pwd", ".", "absent", 5_000, 10_000).await;
            let (events, response) = settle(&mut socket, "sh3").await;
            assert!(events.is_empty(), "a refused command must not run");
            let Response::Err { error, .. } = response else {
                panic!("an unknown workspace workdir must be refused");
            };
            assert_eq!(error.code.as_str(), "ws_unknown");

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// The `search.*` pair over a real socket: an absolute root and a
    /// workspace-relative one, the same filters `fs.*` applies, the basename rule,
    /// truncation, and a closed workspace.
    #[tokio::test]
    async fn searches_walk_a_real_tree_for_both_roots_and_budgets() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let parent = temp_dir("wire-search");
        let root = parent.join("proj");
        let fixtures: [(&str, &[u8]); 7] = [
            ("a.rs", b"fn a() {}\n"),
            ("src/c.rs", b"fn c() {}\n"),
            ("src/deep/d.rs", b"fn d() {}\n"),
            (".hidden/h.rs", b"fn h() {}\n"),
            ("ignored/i.rs", b"fn i() {}\n"),
            ("crlf.txt", b"one\r\nfn two\r\n"),
            ("binary.dat", b"\x00\x00fn bin\n"),
        ];
        for (relative, bytes) in fixtures {
            let path = root.join(relative);
            std::fs::create_dir_all(path.parent().expect("parent")).expect("create dir");
            std::fs::write(&path, bytes).expect("write fixture file");
        }
        std::fs::write(root.join(".gitignore"), "ignored/\n").expect("write ignore file");

        let canonical = std::fs::canonicalize(&root).expect("canonical root");
        let served = canonical.to_string_lossy().into_owned();
        let name = canonical
            .file_name()
            .expect("basename")
            .to_string_lossy()
            .into_owned();
        let crlf = canonical.join("crlf.txt").to_string_lossy().into_owned();
        let src_root = canonical.join("src").to_string_lossy().into_owned();
        let config = config_for(address);

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            let relative = |path: &str| {
                path.strip_prefix(&served)
                    .unwrap_or_else(|| panic!("{path} must be below {served}"))
                    .trim_start_matches('/')
                    .to_string()
            };

            let opened = workspace_call(
                &mut socket,
                "o1",
                METHOD_WORKSPACE_OPEN,
                serde_json::json!({ "path": served }),
            )
            .await
            .expect("opening the tree must succeed");
            assert_eq!(opened.name, name);

            // An absolute root: hidden and ignored entries are pruned, and
            // `*.rs` reaches every depth because it names no directory.
            let glob: SearchGlobResult = decoded_call(
                &mut socket,
                "g1",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 100 }),
            )
            .await
            .expect("an absolute glob must succeed");
            assert_eq!(glob.path, served);
            assert!(!glob.truncated);
            assert_eq!(
                glob.matches
                    .iter()
                    .map(|entry| relative(&entry.path))
                    .collect::<Vec<_>>(),
                ["a.rs", "src/c.rs", "src/deep/d.rs"],
                "hidden and ignored entries must not be visited"
            );
            assert_eq!(
                glob.workspace.as_deref(),
                Some(name.as_str()),
                "an absolute search of an open root is associated with it"
            );

            // The same tree through the workspace, scoped by a directory pattern.
            let scoped: SearchGlobResult = decoded_call(
                &mut socket,
                "g2",
                METHOD_SEARCH_GLOB,
                serde_json::json!({
                    "path": "src",
                    "pattern": "**/*.rs",
                    "workspace": name,
                    "max_results": 100,
                }),
            )
            .await
            .expect("a workspace-relative glob must succeed");
            assert_eq!(
                scoped.path, src_root,
                "the result names the resolved root the walk started at"
            );
            assert_eq!(
                scoped
                    .matches
                    .iter()
                    .map(|entry| relative(&entry.path))
                    .collect::<Vec<_>>(),
                ["src/c.rs", "src/deep/d.rs"]
            );
            assert_eq!(scoped.workspace.as_deref(), Some(name.as_str()));

            // Reaching the budget stops the walk and says so.
            let limited: SearchGlobResult = decoded_call(
                &mut socket,
                "g3",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1 }),
            )
            .await
            .expect("a limited glob must succeed");
            assert_eq!(limited.matches.len(), 1);
            assert!(limited.truncated);

            // Every matching line, ordered by path and line: the CRLF file's `\r`
            // is not part of the text and the binary file is not read at all.
            let grep: SearchGrepResult = decoded_call(
                &mut socket,
                "p1",
                METHOD_SEARCH_GREP,
                serde_json::json!({ "path": served, "pattern": "fn", "max_results": 100 }),
            )
            .await
            .expect("an absolute grep must succeed");
            assert_eq!(grep.path, served);
            assert!(!grep.truncated);
            assert_eq!(
                grep.matches
                    .iter()
                    .map(|hit| (relative(&hit.path), hit.line, hit.text.clone()))
                    .collect::<Vec<_>>(),
                [
                    ("a.rs".to_string(), 1, "fn a() {}".to_string()),
                    ("crlf.txt".to_string(), 2, "fn two".to_string()),
                    ("src/c.rs".to_string(), 1, "fn c() {}".to_string()),
                    ("src/deep/d.rs".to_string(), 1, "fn d() {}".to_string()),
                ]
            );

            // `include` is a positive root-relative glob filter.
            let narrowed: SearchGrepResult = decoded_call(
                &mut socket,
                "p2",
                METHOD_SEARCH_GREP,
                serde_json::json!({
                    "path": ".",
                    "pattern": "fn",
                    "include": "*.txt",
                    "workspace": name,
                    "max_results": 100,
                }),
            )
            .await
            .expect("an include-filtered grep must succeed");
            assert_eq!(
                narrowed
                    .matches
                    .iter()
                    .map(|hit| relative(&hit.path))
                    .collect::<Vec<_>>(),
                ["crlf.txt"]
            );

            // A single file is a root of its own, hidden or not.
            let single: SearchGrepResult = decoded_call(
                &mut socket,
                "p3",
                METHOD_SEARCH_GREP,
                serde_json::json!({ "path": crlf, "pattern": "two", "max_results": 10 }),
            )
            .await
            .expect("a single-file grep must succeed");
            assert_eq!(single.path, crlf);
            assert_eq!(single.matches.len(), 1);
            assert_eq!(single.matches[0].line, 2);
            assert_eq!(single.matches[0].text, "fn two");
            assert_eq!(single.workspace.as_deref(), Some(name.as_str()));

            // A broken request is `bad_frame`, naming the field to fix.
            for (id, method, params, field) in [
                (
                    "e1",
                    METHOD_SEARCH_GLOB,
                    serde_json::json!({ "path": served, "pattern": "", "max_results": 10 }),
                    "pattern",
                ),
                (
                    "e2",
                    METHOD_SEARCH_GLOB,
                    serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 0 }),
                    "max_results",
                ),
                (
                    "e3",
                    METHOD_SEARCH_GLOB,
                    serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1_001 }),
                    "max_results",
                ),
                (
                    "e4",
                    METHOD_SEARCH_GREP,
                    serde_json::json!({ "path": served, "pattern": "(", "max_results": 10 }),
                    "pattern",
                ),
                (
                    "e5",
                    METHOD_SEARCH_GREP,
                    serde_json::json!({
                        "path": served,
                        "pattern": "fn",
                        "include": "!*.rs",
                        "max_results": 10,
                    }),
                    "include",
                ),
            ] {
                let Response::Err { error, .. } = call(&mut socket, id, method, params).await
                else {
                    panic!("{field}: a broken request must be refused");
                };
                assert_eq!(error.code.as_str(), "bad_frame", "{field}");
                assert_eq!(error.data.expect("structured data")["field"], field);
            }

            // A closed workspace no longer resolves a relative root, while the same
            // tree stays searchable by absolute path.
            workspace_call(
                &mut socket,
                "c1",
                METHOD_WORKSPACE_CLOSE,
                serde_json::json!({ "name": name }),
            )
            .await
            .expect("close must succeed");
            let Response::Err { error, .. } = call(
                &mut socket,
                "g4",
                METHOD_SEARCH_GLOB,
                serde_json::json!({
                    "path": "src",
                    "pattern": "*.rs",
                    "workspace": name,
                    "max_results": 10,
                }),
            )
            .await
            else {
                panic!("a closed workspace must not resolve a search root");
            };
            assert_eq!(error.code.as_str(), "ws_unknown");

            let after: SearchGlobResult = decoded_call(
                &mut socket,
                "g5",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 100 }),
            )
            .await
            .expect("the tree stays reachable by absolute path");
            assert_eq!(after.matches.len(), 3);
            assert_eq!(
                after.workspace, None,
                "a closed workspace is not associated"
            );

            close(&mut socket).await;
        });

        let end = drive(&config).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    // ---- shell.start, job.* and fs.image --------------------------------

    /// One background command, from `shell.start` through `result.read` and
    /// `job.kill`, over a real socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_background_job_is_started_listed_read_and_killed() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("job-wire").to_string_lossy().into_owned();
        let canonical = std::fs::canonicalize(&workdir)
            .expect("canonical workdir")
            .to_string_lossy()
            .into_owned();
        let command = "printf 'one\\n'; printf 'bad\\n' >&2; sleep 30";

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "st1",
                    METHOD_SHELL_START,
                    serde_json::json!({
                        "shell": "bash",
                        "command": command,
                        "workdir": workdir,
                    }),
                    5_000,
                )),
            )
            .await;
            let started: ShellStartResult = match next_response(&mut socket).await {
                Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
            };
            // The id is the result: two base-36 numbers, short enough to copy.
            assert!(
                started.id.contains('-') && started.id.len() <= 8,
                "the id names the result, got {}",
                started.id
            );
            assert_eq!(started.workdir, canonical);

            // The job's output is a stored result, so it is readable while the
            // command still runs: both lines arrive without waiting for the job.
            let mut text = String::new();
            for attempt in 0..100 {
                let page = read_result(
                    &mut socket,
                    &format!("rr{attempt}"),
                    &started.id,
                    serde_json::json!(["1-10", "raw"]),
                    65_536,
                )
                .await;
                let closed = page.closed;
                text = page.text;
                if text.contains("one") && text.contains("bad") {
                    assert!(!closed, "the job is still running: {text}");
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(text, "one\nbad", "both pipes, numbered by arrival");

            let listed: JobListResult =
                decoded_call(&mut socket, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
                    .await
                    .expect("job.list");
            assert_eq!(listed.jobs.len(), 1);
            assert_eq!(listed.jobs[0].id, started.id);
            assert_eq!(listed.jobs[0].kind, ShellKind::Bash);
            assert_eq!(
                listed.jobs[0].label, command,
                "the label is the raw command"
            );
            assert_eq!(listed.jobs[0].status, JobStatus::Running);
            assert!(listed.jobs[0].finished_at.is_none());
            assert_eq!(listed.jobs[0].lines, 2, "the listing counts the lines");
            assert!(listed.jobs[0].bytes > 0);

            let one: JobInfo = decoded_call(
                &mut socket,
                "jg1",
                METHOD_JOB_GET,
                serde_json::json!({ "id": started.id }),
            )
            .await
            .expect("job.get");
            assert_eq!(one, listed.jobs[0], "one job, one record");

            let killed: JobKillResult = decoded_call(
                &mut socket,
                "jk1",
                METHOD_JOB_KILL,
                serde_json::json!({ "id": started.id, "reason": "test done" }),
            )
            .await
            .expect("job.kill");
            assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
            assert_eq!(killed.job.status, JobStatus::Stopping);

            // Wait for the supervisor to settle the record, then read the closed
            // result: killing a job never takes its bytes away.
            let mut settled = killed.job;
            for attempt in 0..200 {
                let record: JobInfo = decoded_call(
                    &mut socket,
                    &format!("jg{}", attempt + 2),
                    METHOD_JOB_GET,
                    serde_json::json!({ "id": started.id }),
                )
                .await
                .expect("job.get");
                settled = record;
                if settled.status.is_terminal() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(settled.status, JobStatus::Killed);
            assert_eq!(
                settled.detail.as_deref(),
                Some("killed: test done"),
                "the kill's reason is what the detail reports"
            );
            assert!(settled.finished_at.is_some());

            let page = read_result(
                &mut socket,
                "rr-final",
                &started.id,
                serde_json::json!(["1-10"]),
                65_536,
            )
            .await;
            assert!(page.closed, "the supervisor closed the result");
            assert_eq!(page.text, "1:one\n2:bad");
            assert_eq!(
                page.facts.incomplete_reason,
                Some(IncompleteReason::Disconnect)
            );

            let again: JobKillResult = decoded_call(
                &mut socket,
                "jk2",
                METHOD_JOB_KILL,
                serde_json::json!({ "id": started.id }),
            )
            .await
            .expect("job.kill after settlement");
            assert_eq!(again.outcome, JobKillOutcome::AlreadyFinished);
            assert_eq!(again.job.status, JobStatus::Killed);

            // An id this process never held is `gone`, not a fresh job.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "jg-absent",
                    METHOD_JOB_GET,
                    serde_json::json!({ "id": "1-ffff" }),
                    5_000,
                )),
            )
            .await;
            let Response::Err { error, .. } = response(next_frame(&mut socket).await) else {
                panic!("an unknown job must not be answered with a record");
            };
            assert_eq!(error.code.as_str(), "gone");
            assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));

            close(&mut socket).await;
        });

        let config = config_for(address);
        let end = drive(&config).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// The job table belongs to the node, not to the link: a job started on one link
    /// is still listed, readable and killable on the next one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_job_survives_a_dropped_link_and_is_visible_to_the_next_one() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("job-survives").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut first = handshake(&listener, &node_id).await;
            send(
                &mut first,
                SigilToWeaved::Request(request(
                    "st1",
                    METHOD_SHELL_START,
                    serde_json::json!({
                        "shell": "bash",
                        "command": "printf 'before drop\\n'; sleep 30",
                        "workdir": workdir,
                    }),
                    5_000,
                )),
            )
            .await;
            let started: ShellStartResult = match next_response(&mut first).await {
                Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
            };
            tokio::time::sleep(Duration::from_millis(100)).await;
            // Drop without a close frame: the link is lost, not terminated.
            drop(first);

            let mut second = handshake(&listener, &node_id).await;
            let listed: JobListResult =
                decoded_call(&mut second, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
                    .await
                    .expect("the job table outlives the link");
            let job = listed
                .jobs
                .iter()
                .find(|job| job.id == started.id)
                .unwrap_or_else(|| {
                    panic!("{} must still be listed: {:?}", started.id, listed.jobs)
                });
            assert_eq!(job.status, JobStatus::Running);

            // Output produced before the drop is still stored: the result is a file,
            // not a buffer owned by the link that started the job.
            let mut text = String::new();
            for attempt in 0..50 {
                let page = read_result(
                    &mut second,
                    &format!("rr{attempt}"),
                    &started.id,
                    serde_json::json!(["1-10", "raw"]),
                    65_536,
                )
                .await;
                text = page.text;
                if text.contains("before drop") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(text.replace("\n↳", "").trim_end(), "before drop");

            let killed: JobKillResult = decoded_call(
                &mut second,
                "jk1",
                METHOD_JOB_KILL,
                serde_json::json!({ "id": started.id }),
            )
            .await
            .expect("a job from the previous link is still killable");
            assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);

            let mut status = JobStatus::Stopping;
            for attempt in 0..200 {
                let record: JobInfo = decoded_call(
                    &mut second,
                    &format!("jg{attempt}"),
                    METHOD_JOB_GET,
                    serde_json::json!({ "id": started.id }),
                )
                .await
                .expect("job.get");
                status = record.status;
                if status.is_terminal() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            assert_eq!(status, JobStatus::Killed);

            close(&mut second).await;
        });

        let config = config_for(address);
        let node = node_for(&config);
        let state = crate::test_support::temp_dir("run-direct");
        tokio::time::timeout(Duration::from_secs(30), run(&config, &node, &state))
            .await
            .expect("the reconnect must happen, not hang")
            .expect("the link ends cleanly");
        server.await.expect("server task");
    }

    /// Every success answer leaves through one encoder, so a single record past
    /// the frame limit is refused exactly like an aggregated one. `job.get` and
    /// `job.kill` answer with a `JobInfo`, whose label is the raw command: a label
    /// long enough to pass the frame limit must be refused, not sent truncated.
    #[test]
    fn a_single_answer_past_the_frame_limit_is_refused_not_sent() {
        let refused = frame_text(WeavedToSigil::Response(Response::ok(
            "jg",
            json!({ "id": "bash-0123456789abcdef", "label": "x".repeat(MAX_FRAME_BYTES * 2) }),
        )))
        .expect("the refusal encodes");
        assert!(
            refused.len() <= MAX_FRAME_BYTES,
            "the refusal must fit one frame, got {} bytes",
            refused.len()
        );
        let WeavedToSigil::Response(Response::Err { id, error }) =
            serde_json::from_str(&refused).expect("the refusal parses")
        else {
            panic!("an answer past the frame limit must not be a success frame");
        };
        assert_eq!(
            id, "jg",
            "the refusal answers the request it could not carry"
        );
        assert_eq!(error.code.as_str(), "overloaded");
        assert_eq!(error.reason(), Some(REASON_RESPONSE_TOO_LARGE));
        assert_eq!(
            error.data.expect("structured data")["max_bytes"],
            MAX_FRAME_BYTES as u64
        );

        // An answer that fits is what it always was.
        let fits = frame_text(WeavedToSigil::Response(Response::ok(
            "jg2",
            json!({ "ok": true }),
        )))
        .expect("encodes");
        assert!(matches!(
            serde_json::from_str::<WeavedToSigil>(&fits).expect("parses"),
            WeavedToSigil::Response(Response::Ok { .. })
        ));
    }

    /// A `job.list` whose answer cannot fit one frame is answered `overloaded`
    /// instead of being sent: the sigil drops the link on an oversized message,
    /// which would take the whole job table with it.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_oversized_job_list_is_refused_and_the_link_keeps_answering() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("job-frame-limit").to_string_lossy().into_owned();
        // Twenty-four 100 KiB labels: each command is spawnable, the aggregate
        // snapshot exceeds the frame limit without any single oversized request.
        let command = format!("{}\nsleep 30", "#".repeat(100_000));

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            let mut ids = Vec::new();
            for index in 0..24 {
                send(
                    &mut socket,
                    SigilToWeaved::Request(request(
                        &format!("st{index}"),
                        METHOD_SHELL_START,
                        serde_json::json!({
                            "shell": "bash",
                            "command": &command,
                            "workdir": &workdir,
                        }),
                        5_000,
                    )),
                )
                .await;
                let started: ShellStartResult = match next_response(&mut socket).await {
                    Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                    Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
                };
                ids.push(started.id);
            }

            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "jl",
                    METHOD_JOB_LIST,
                    serde_json::json!({}),
                    5_000,
                )),
            )
            .await;
            let (text, frame) = next_text(&mut socket).await;
            assert!(
                text.len() <= MAX_FRAME_BYTES,
                "the node sent {} bytes; the sigil drops the link on that",
                text.len()
            );
            let WeavedToSigil::Response(Response::Err { id, error }) = frame else {
                panic!("an answer past the frame limit must not be a success frame");
            };
            assert_eq!(
                id, "jl",
                "the refusal answers the request it could not carry"
            );
            assert_eq!(error.code.as_str(), "overloaded");
            assert_eq!(error.reason(), Some(REASON_RESPONSE_TOO_LARGE));
            let data = error.data.expect("structured data");
            assert_eq!(data["max_bytes"], MAX_FRAME_BYTES as u64);
            assert!(
                data["answered_bytes"].as_u64().expect("bytes") > MAX_FRAME_BYTES as u64,
                "the refused answer is what exceeded the limit"
            );

            // The refusal was an answer, not a broken link: one record still fits,
            // and so does the kill that ends it.
            let one: JobInfo = decoded_call(
                &mut socket,
                "jg",
                METHOD_JOB_GET,
                serde_json::json!({ "id": &ids[0] }),
            )
            .await
            .expect("job.get still answers on the same link");
            assert_eq!(one.label, command);
            assert_eq!(one.status, JobStatus::Running);

            let killed: JobKillResult = decoded_call(
                &mut socket,
                "jk",
                METHOD_JOB_KILL,
                serde_json::json!({ "id": &ids[0] }),
            )
            .await
            .expect("job.kill still answers on the same link");
            assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects(), "the link never needed a reconnect");
        server.await.expect("server task");
    }

    /// A job that ends by itself settles with its real exit status, closes its
    /// result, and pushes exactly one notice of its own.
    ///
    /// Two jobs settle inside one coalescing window on purpose: the notices are
    /// keyed per job, so neither may hide the other, and both arrive after their
    /// result's `end` record.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_finished_job_settles_with_its_exit_and_pushes_one_notice() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let workdir = temp_dir("job-settle").to_string_lossy().into_owned();

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            let mut started_ids: Vec<String> = Vec::new();

            for (id, command, expected) in [
                ("ok", "printf 'done\\n'", JobStatus::Completed),
                ("bad", "exit 3", JobStatus::Failed),
            ] {
                send(
                    &mut socket,
                    SigilToWeaved::Request(request(
                        id,
                        METHOD_SHELL_START,
                        serde_json::json!({
                            "shell": "bash",
                            "command": command,
                            "workdir": workdir,
                        }),
                        5_000,
                    )),
                )
                .await;
                let started: ShellStartResult = match next_response(&mut socket).await {
                    Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                    Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
                };
                started_ids.push(started.id.clone());

                let mut record: Option<JobInfo> = None;
                for attempt in 0..200 {
                    let candidate: JobInfo = decoded_call(
                        &mut socket,
                        &format!("get-{id}-{attempt}"),
                        METHOD_JOB_GET,
                        serde_json::json!({ "id": started.id }),
                    )
                    .await
                    .expect("job.get");
                    record = Some(candidate);
                    if record.as_ref().is_some_and(|row| row.status.is_terminal()) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let record = record.expect("the job answered");
                assert_eq!(record.status, expected, "command `{command}`");
                assert!(record.finished_at.is_some());
                match expected {
                    JobStatus::Completed => {
                        assert!(record.detail.is_none());
                        assert_eq!(record.exit_code, Some(0));
                        let page = read_result(
                            &mut socket,
                            &format!("rr-{id}"),
                            &started.id,
                            serde_json::json!(["1-10", "raw"]),
                            65_536,
                        )
                        .await;
                        assert_eq!(page.text, "done");
                        assert!(page.closed, "the supervisor closed the result");
                        assert!(page.facts.source_complete);
                    }
                    _ => {
                        assert_eq!(
                            record.detail.as_deref(),
                            Some("exit code 3"),
                            "the failed detail names the exit code"
                        );
                        assert_eq!(record.exit_code, Some(3));
                    }
                }
            }

            // One notice per finished job, after the `end` record, in settle order.
            let mut notified: Vec<(String, String, Option<i64>)> = Vec::new();
            for _ in 0..200 {
                if notified.len() == started_ids.len() {
                    break;
                }
                let frame =
                    tokio::time::timeout(Duration::from_millis(500), next_frame(&mut socket))
                        .await
                        .expect("a finished job must be announced");
                let WeavedToSigil::Notify(notify) = frame else {
                    panic!("only notices are due now, got {frame:?}");
                };
                assert_eq!(notify.kind, sigil_protocol::NOTIFY_JOB_FINISHED);
                let id = notify.data["id"].as_str().expect("id").to_string();
                let status = notify.data["status"].as_str().expect("status").to_string();
                assert!(notify.data["bytes"].as_u64().expect("bytes") > 0);
                let lines = notify.data["lines"].as_u64().expect("lines");
                assert_eq!(
                    lines,
                    if status == "completed" { 1 } else { 0 },
                    "the notice counts the lines the result holds"
                );
                notified.push((id, status, notify.data["exit_code"].as_i64()));
            }
            assert_eq!(
                notified
                    .iter()
                    .map(|(id, _, _)| id.clone())
                    .collect::<Vec<_>>(),
                started_ids,
                "each job is announced under its own id, in settle order"
            );
            assert_eq!(notified[0].1, "completed");
            assert_eq!(notified[0].2, Some(0));
            assert_eq!(notified[1].1, "failed");
            assert_eq!(notified[1].2, Some(3));

            // Nothing else is pushed: the notices were the last frames.
            quiet(&mut socket, 200).await;

            let listed: JobListResult =
                decoded_call(&mut socket, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
                    .await
                    .expect("job.list");
            assert_eq!(listed.jobs.len(), 2);
            assert_eq!(listed.jobs[0].status, JobStatus::Completed, "oldest first");
            assert_eq!(listed.jobs[1].status, JobStatus::Failed);

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }

    /// `fs.image`: base64 events first, one metadata answer last, and no event at
    /// all when the file is refused.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_image_streams_its_bytes_as_base64_chunks_then_describes_them() {
        let (listener, address) = bind().await;
        let node_id = node_id();
        let dir = temp_dir("image-wire");
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.extend(std::iter::repeat_n(0x5Au8, 300 * 1024));
        let path = dir.join("sample.PNG");
        std::fs::write(&path, &bytes).expect("write image");
        let served = path.to_string_lossy().into_owned();
        let canonical = std::fs::canonicalize(&path)
            .expect("canonical image")
            .to_string_lossy()
            .into_owned();
        let expected = bytes.clone();
        let refused = {
            let text = dir.join("notes.txt");
            std::fs::write(&text, b"plain text").expect("write text");
            text.to_string_lossy().into_owned()
        };

        let server = tokio::spawn(async move {
            let mut socket = handshake(&listener, &node_id).await;
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "im1",
                    METHOD_FS_IMAGE,
                    serde_json::json!({ "path": served }),
                    60_000,
                )),
            )
            .await;
            let (events, image_response) = settle(&mut socket, "im1").await;
            let described: FsImageResult = match image_response {
                Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                Response::Err { error, .. } => panic!("fs.image failed: {error:?}"),
            };
            assert_eq!(described.media_type, ImageMediaType::Png);
            assert_eq!(described.bytes, expected.len() as u64);
            assert_eq!(described.chunks, 2, "300 KiB plus a header is two chunks");
            assert_eq!(described.path, canonical);
            assert_eq!(described.workspace, None);
            assert!(described.version.starts_with("v1-"));
            assert_eq!(events.len(), described.chunks as usize);
            let mut rebuilt = Vec::new();
            for (index, event) in events.iter().enumerate() {
                assert_eq!(event.stream, crate::fs::image::STREAM_IMAGE);
                assert_eq!(event.seq, index as u64, "seq starts at 0 and increases");
                assert!(event.lost.is_none(), "raw base64 is never lossy");
                rebuilt.extend(
                    STANDARD
                        .decode(&event.data)
                        .expect("each frame is standard padded base64"),
                );
            }
            assert_eq!(rebuilt, expected, "the frames reassemble the file");

            // A refused file sends no events: the first frame is the terminal one.
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    "im2",
                    METHOD_FS_IMAGE,
                    serde_json::json!({ "path": refused }),
                    60_000,
                )),
            )
            .await;
            let Response::Err { error, .. } = response(next_frame(&mut socket).await) else {
                panic!("a text file must not stream image bytes");
            };
            assert_eq!(error.code.as_str(), "path_invalid");
            assert_eq!(
                error.data.as_ref().and_then(|data| data["detail"].as_str()),
                Some(sigil_protocol::DETAIL_UNSUPPORTED_IMAGE_TYPE)
            );

            close(&mut socket).await;
        });

        let end = drive(&config_for(address)).await;
        assert!(!end.reconnects());
        server.await.expect("server task");
    }
}
