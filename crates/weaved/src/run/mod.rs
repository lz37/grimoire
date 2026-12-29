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
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::{
  NOTIFY_MCP_IDLE_STOPPED, Notify, Response, ResultRetention, WeavedToSigil,
};
use sigil_protocol::rpc::command::CAPABILITY_COMMAND_BRIDGE;
use sigil_protocol::version::{CLOSE_BAD_FRAME, MAX_FRAME_BYTES, PROTOCOL_VERSION, close_reason};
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
  // The result store belongs to the process, not to a link: a job keeps writing
  // while no sigil is connected, and the janitor keeps sweeping.
  let (streams, store_id) = crate::stream::native::open_for_node(
    config.streams.dir(state_dir),
    config.streams.limits(),
    node.node_id(),
  )
  .map_err(RunError::Streams)?;
  let backend: Arc<dyn Backend> = Arc::new(NodeBackend::from_config(config, Arc::clone(&streams)));
  // Node-resident MCP servers start with the node, before any link or
  // workspace. The attempt is detached: a slow or failing handshake must not
  // delay the connection or the servers that do start.
  tokio::spawn(backend.start_resident());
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
    let end = attempt(config, node, Arc::clone(&backend), Some(&store_id)).await?;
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
  store_id: Option<&str>,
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

  let limits = config.streams.limits();
  let mut surface = backend.surface();
  surface.capabilities.push(
    if cfg!(windows) {
      "path.windows"
    } else {
      "path.posix"
    }
    .to_owned(),
  );
  surface.capabilities.push("environment.native".to_owned());
  match config.environment.source() {
    Ok(crate::config::EnvironmentSource::Direnv) => surface
      .capabilities
      .push("environment.configured.direnv".to_owned()),
    Ok(crate::config::EnvironmentSource::Mise) => surface
      .capabilities
      .push("environment.configured.mise".to_owned()),
    _ => {}
  }
  for (name, info) in &surface.shells {
    if info.available {
      surface.capabilities.push(format!("shell.available.{name}"));
    }
  }
  if config.global_shell {
    surface.capabilities.push("shell.node".to_owned());
  }
  if magehand::supported() {
    surface
      .capabilities
      .push(CAPABILITY_COMMAND_BRIDGE.to_string());
  }
  let mut session = Session::new(
    node.identity().clone(),
    node.node_id().to_string(),
    config.name.clone(),
    config.description.clone(),
    config.machine.clone(),
    ResultRetention {
      store_id: store_id.map(str::to_owned),
      idle_ttl_ms: limits.idle_ttl_ms,
      max_lifetime_ms: limits.max_lifetime_ms,
    },
    surface,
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
          // Withdrawal is authoritative before the socket write; its backpressure
          // must not let a queued shell start or a foreground command continue.
          stop.stop();
          let response =
            WeavedToSigil::Response(Response::err(cancel.id.clone(), cancelled(&cancel.reason)));
          if let Some(end) = deliver(send_frame(&mut socket, response).await, ready)? {
            return Ok(end);
          }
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

/// `ProgramData.reason` when a trusted optional program value had to be dropped
/// so the answer around it still fits one frame.
pub(crate) const REASON_PROGRAM_FRAME_BYTES: &str = "frame_bytes";

/// The outcome of fitting one success answer to the frame limit.
pub(crate) enum Fit {
  Fits(serde_json::Value),
  Refused(ProtocolError),
}

#[derive(serde::Serialize)]
struct ResponseFrameRef<'a> {
  #[serde(rename = "type")]
  kind: &'static str,
  id: &'a str,
  ok: bool,
  result: &'a serde_json::Value,
}

struct BoundedWriter {
  buf: Vec<u8>,
  capture: bool,
  total: u64,
  overflow: bool,
}

impl BoundedWriter {
  fn new(capture: bool) -> Self {
    Self {
      buf: Vec::new(),
      capture,
      total: 0,
      overflow: false,
    }
  }
}

impl std::io::Write for BoundedWriter {
  fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
    if self.overflow {
      return Err(std::io::Error::new(
        std::io::ErrorKind::WriteZero,
        "frame limit exceeded",
      ));
    }
    self.total = self.total.saturating_add(bytes.len() as u64);
    if self.total > MAX_FRAME_BYTES as u64 {
      self.overflow = true;
      self.buf = Vec::new();
      return Err(std::io::Error::new(
        std::io::ErrorKind::WriteZero,
        "frame limit exceeded",
      ));
    }
    if self.capture {
      self.buf.extend_from_slice(bytes);
    }
    Ok(bytes.len())
  }

  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

enum FitCheck {
  Fits,
  Overflow(u64),
}

enum Rendered {
  Text(String),
  Overflow(u64),
}

fn check_answer(id: &str, result: &serde_json::Value) -> Result<FitCheck, serde_json::Error> {
  let view = ResponseFrameRef {
    kind: "response",
    id,
    ok: true,
    result,
  };
  let mut writer = BoundedWriter::new(false);
  match serde_json::to_writer(&mut writer, &view) {
    Ok(()) => Ok(FitCheck::Fits),
    Err(_) if writer.overflow => Ok(FitCheck::Overflow(writer.total)),
    Err(error) => Err(error),
  }
}

fn render_answer(id: &str, result: &serde_json::Value) -> Result<Rendered, serde_json::Error> {
  let view = ResponseFrameRef {
    kind: "response",
    id,
    ok: true,
    result,
  };
  let mut writer = BoundedWriter::new(true);
  match serde_json::to_writer(&mut writer, &view) {
    Ok(()) => Ok(Rendered::Text(
      String::from_utf8(writer.buf).expect("serde_json writes UTF-8"),
    )),
    Err(_) if writer.overflow => Ok(Rendered::Overflow(writer.total)),
    Err(error) => Err(error),
  }
}

/// Upper bound on the serialized answer, without constructing any JSON text.
///
/// A normal small answer skips the exact framing pass in dispatch; the bound is
/// deliberately generous (six bytes per input byte, 64 per number, extra
/// structural bytes), so `true` always means the frame really fits.
fn fits_frame_conservatively(id: &str, result: &serde_json::Value) -> bool {
  fn bound(value: &serde_json::Value) -> u64 {
    match value {
      serde_json::Value::Null => 4,
      serde_json::Value::Bool(true) => 4,
      serde_json::Value::Bool(false) => 5,
      serde_json::Value::Number(_) => 64,
      serde_json::Value::String(text) => (text.len() as u64).saturating_mul(6).saturating_add(2),
      serde_json::Value::Array(items) => items.iter().fold(2u64, |total, item| {
        total.saturating_add(bound(item)).saturating_add(1)
      }),
      serde_json::Value::Object(entries) => entries.iter().fold(2u64, |total, (key, value)| {
        total
          .saturating_add((key.len() as u64).saturating_mul(6))
          .saturating_add(2)
          .saturating_add(1)
          .saturating_add(bound(value))
          .saturating_add(1)
      }),
    }
  }
  let envelope = 256u64.saturating_add((id.len() as u64).saturating_mul(6));
  bound(result).saturating_add(envelope) <= MAX_FRAME_BYTES as u64
}

/// Drop only the trusted top-level `program` value; nested business data is
/// never inspected or rewritten.
fn strip_program_value(result: &mut serde_json::Value) -> bool {
  let Some(object) = result.as_object_mut() else {
    return false;
  };
  let Some(program) = object.get_mut("program") else {
    return false;
  };
  let disposable = program.as_object().is_some_and(|entry| {
    matches!(
      entry.get("status").and_then(serde_json::Value::as_str),
      Some("complete" | "partial" | "limit")
    ) && entry.contains_key("value")
  });
  if !disposable {
    return false;
  }
  *program = json!({
      "status": "limit",
      "reason": REASON_PROGRAM_FRAME_BYTES,
  });
  true
}

fn response_too_large(id: &str, answered: u64) -> ProtocolError {
  eprintln!(
    "weaved: answer to {id} is {answered} bytes, past the {MAX_FRAME_BYTES}-byte frame limit; answering {REASON_RESPONSE_TOO_LARGE}"
  );
  ProtocolError::new(
    ErrorCode::Overloaded,
    format!("the answer to {id} exceeds the {MAX_FRAME_BYTES}-byte frame limit"),
  )
  .with_data(json!({
      "reason": REASON_RESPONSE_TOO_LARGE,
      "max_bytes": MAX_FRAME_BYTES,
      "answered_bytes": answered,
  }))
}

/// Fit one success answer to the wire limit before any observation proof is
/// published. Trusted optional program data is dropped first; an answer that is
/// still too large is refused exactly like before.
pub(crate) fn fit_answer(
  id: &str,
  mut result: serde_json::Value,
) -> Result<Fit, serde_json::Error> {
  if fits_frame_conservatively(id, &result) {
    return Ok(Fit::Fits(result));
  }
  let answered = match check_answer(id, &result)? {
    FitCheck::Fits => return Ok(Fit::Fits(result)),
    FitCheck::Overflow(bytes) => bytes,
  };
  if strip_program_value(&mut result) && matches!(check_answer(id, &result)?, FitCheck::Fits) {
    return Ok(Fit::Fits(result));
  }
  Ok(Fit::Refused(response_too_large(id, answered)))
}

/// The text of one frame, with a success answer fitted to the wire limit.
///
/// A normal success serializes once into the returned text. If its trusted
/// optional program value is what made it too large, that value is dropped and
/// the answer still goes out with its receipt, facts and version; only an answer
/// whose display alone cannot fit becomes `overloaded`, because the sigil
/// closes the link on an oversized message.
fn frame_text(frame: WeavedToSigil) -> Result<String, serde_json::Error> {
  match frame {
    WeavedToSigil::Response(Response::Ok { id, mut result }) => {
      let answered = match render_answer(&id, &result)? {
        Rendered::Text(text) => return Ok(text),
        Rendered::Overflow(bytes) => bytes,
      };
      if strip_program_value(&mut result) {
        match render_answer(&id, &result)? {
          Rendered::Text(text) => return Ok(text),
          Rendered::Overflow(_) => {}
        }
      }
      let refused = response_too_large(&id, answered);
      serde_json::to_string(&WeavedToSigil::Response(Response::err(id, refused)))
    }
    other => {
      // An error frame is small by construction, and every other frame is a
      // bounded payload; there is nothing smaller to say about it.
      serde_json::to_string(&other)
    }
  }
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

#[cfg(test)]
mod tests;
