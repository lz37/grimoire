//! One language-server process: the session that owns its wire, the documents it
//! has been told about, and the answers it publishes.
//!
//! A workspace has one of these per configured server that may run, created the
//! first time something needs it and shared by every agent that writes there
//! afterwards. The transport is [`async_lsp`]: its [`MainLoop`] frames the messages,
//! matches every answer to the request that asked, answers what the server asks back
//! and keeps exactly one writer on the pipe. What stays here is what a library
//! cannot decide for us — when a document may be sent (never before the handshake),
//! what a published snapshot means for [`Docs`], and how a session ends:
//!
//! * **Ordered enqueue.** Writers hand one document version to one mutex while they
//!   hold the filesystem mutation slot, so the order of events is the order their
//!   bytes landed in. The gate never reorders them, and every server of one
//!   workspace is handed the same version.
//! * **Non-blocking for writers.** Queueing is a `send` into the loop's own queue: a
//!   write neither waits for the server to initialise nor for a diagnosis. Only an
//!   explicit `lsp.diagnostics` waits, and it waits on a version, never on a clock.
//! * **Answers, always.** A server that asks the client something — registration,
//!   progress, workspace configuration — gets an answer immediately. A session that
//!   ignored one would stall behind its own request and never publish again.
//! * **One end of life.** A crash, a close, a dropped weaved and a formatting request
//!   that timed out all take the same path: the process group is killed, the child
//!   reaped, the session ended, and every waiter of *this* server answered
//!   `lsp_unavailable` instead of hanging; another server's waiters are untouched.
//!   A timed-out request is ended here because the main loop would otherwise hold it
//!   until a response that is never coming.
//!
//! The façade is synchronous because its callers are: the filesystem side queues a
//! version while holding the mutation slot, so nothing on that path may await. Each
//! server therefore owns one runtime and one thread for its main loop, and the
//! façade waits on plain channels — every call that returns is bounded by its own
//! budget, and none of them needs a runtime.

mod exchange;

use std::collections::{HashSet, VecDeque};
use std::future::ready;
use std::io;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use async_lsp::router::Router;
use async_lsp::{
  AnyNotification, AnyRequest, MainLoop, ResponseError, ServerSocket, lsp_types as lsp,
};
use futures_util::io::{AsyncRead, AsyncWrite, BufReader, BufWriter};
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use tokio::runtime::{Builder as RuntimeBuilder, Handle};
use tokio::sync::Notify;

pub(crate) use self::exchange::Direct;
use self::exchange::{DirectCall, FormatCall, NavigationCall};
use super::config::LspServer;
use super::docs::Docs;
use super::frame::Guarded;
use super::{
  REASON_LSP_EXITED, REASON_LSP_NAVIGATION_FAILED, REASON_LSP_NAVIGATION_TIMEOUT,
  REASON_LSP_NOT_TRACKING, REASON_LSP_SESSION_EXITED, REASON_LSP_SESSION_FAILED,
  REASON_LSP_SESSION_STOPPED, process,
};

/// How long a server may take to answer `initialize` before it is given up on.
const INIT_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a server may take to answer `shutdown` before it is killed, and how long
/// the session is given to end after `exit` inside the same budget.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Slack for handing an answer back over a channel, on top of a request's own budget.
const HANDOVER: Duration = Duration::from_secs(1);

// The three requests and six notifications this client sends. Their parameters stay
// JSON objects rather than `lsp-types` structs on purpose: a document version is a
// `u64` here and `lsp-types` would truncate it to an `i32`, and the handshake has to
// keep carrying the `rootUri` that `lsp-types` deprecates. The capability tree, which
// is the part worth typing, is [`lsp::ClientCapabilities`]. The empty enums are the
// marker types these traits are implemented on; nothing is ever constructed.

/// This client's `initialize`.
enum Initialize {}
impl lsp::request::Request for Initialize {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "initialize";
}

/// This client's `textDocument/formatting`; the edits stay raw for the caller to
/// parse, so a server's unusual answer is reported by this node's own parser.
enum Formatting {}
impl lsp::request::Request for Formatting {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/formatting";
}

/// This client's `textDocument/definition`; the answer stays raw, because a
/// server may spell it `Location`, `LocationLink`, an array of either, or `null`,
/// and this crate is the only place that decides what a caller sees.
enum Definition {}
impl lsp::request::Request for Definition {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/definition";
}

/// This client's `textDocument/references`, raw for the same reason.
enum References {}
impl lsp::request::Request for References {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/references";
}

/// This client's `textDocument/hover`, raw for the same reason.
enum Hover {}
impl lsp::request::Request for Hover {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/hover";
}

/// This client's `textDocument/implementation`, raw for the same reason.
enum Implementation {}
impl lsp::request::Request for Implementation {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/implementation";
}

/// This client's `textDocument/typeDefinition`.
enum TypeDefinition {}
impl lsp::request::Request for TypeDefinition {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/typeDefinition";
}

/// This client's `textDocument/documentSymbol`.
enum DocumentSymbol {}
impl lsp::request::Request for DocumentSymbol {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/documentSymbol";
}

/// This client's `workspace/symbol`.
enum WorkspaceSymbol {}
impl lsp::request::Request for WorkspaceSymbol {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "workspace/symbol";
}

/// This client's `textDocument/codeAction`.
enum CodeAction {}
impl lsp::request::Request for CodeAction {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/codeAction";
}

/// This client's `textDocument/rename`.
enum RenameRequest {}
impl lsp::request::Request for RenameRequest {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "textDocument/rename";
}

/// This client's `workspace/willRenameFiles`.
enum WillRenameFiles {}
impl lsp::request::Request for WillRenameFiles {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "workspace/willRenameFiles";
}

/// This client's `workspace/executeCommand`.
enum ExecuteCommand {}
impl lsp::request::Request for ExecuteCommand {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "workspace/executeCommand";
}

/// The one method name that never reaches a server.
///
/// A raw request is asked with this marker, so the request travels through the
/// same request/response matching as every other call, and [`RawLane`] rewrites
/// the method out of the frame it framed. Nothing else in this crate can name a
/// method at run time: the transport matches answers by a request type's
/// `METHOD`, so a name chosen by the caller needs exactly one seam, and this is
/// it.
pub(crate) const RAW_METHOD: &str = "$/weaved/raw";

/// The marker whose frames [`RawLane`] rewrites into the caller's method.
enum RawMethod {}
impl lsp::request::Request for RawMethod {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = RAW_METHOD;
}

/// Which navigation a caller is asking one server for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Navigation {
  Definition,
  References,
  Hover,
  Implementation,
  TypeDefinition,
}

/// The `$/progress` windows one server has open.
///
/// A window starts with `begin`, may be updated by `report` and ends with `end`;
/// only open windows are reported, because "what is this server doing now" is the
/// question `lsp.stat` answers. The map is keyed by the token's JSON spelling, so a
/// string token and a numeric token never collide, and iteration is ordered by that
/// key, which makes one status answer deterministic.
#[derive(Debug, Default)]
pub(crate) struct Progress {
  windows: Mutex<std::collections::BTreeMap<String, sigil_protocol::rpc::lsp::LspProgress>>,
}

impl Progress {
  fn new() -> Self {
    Self::default()
  }

  /// Record one `$/progress` payload as sent.
  ///
  /// A `report` for a token this node never saw `begin` keeps the report: a server
  /// that begins a window before the notification arrives still has work in
  /// progress, and dropping the update would report it as doing nothing.
  fn record(&self, params: &Value) {
    use sigil_protocol::rpc::lsp::{LspProgress, LspProgressKind};

    let Some(token) = params.get("token").filter(|token| !token.is_null()) else {
      return;
    };
    let Some(value) = params.get("value") else {
      return;
    };
    let kind = match value.get("kind").and_then(Value::as_str) {
      Some("begin") => LspProgressKind::Begin,
      Some("report") => LspProgressKind::Report,
      Some("end") => LspProgressKind::End,
      _ => return,
    };
    let key = token.to_string();
    let mut windows = self
      .windows
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner());
    if kind == LspProgressKind::End {
      windows.remove(&key);
      return;
    }
    let entry = windows.entry(key).or_insert_with(|| LspProgress {
      token: token.clone(),
      kind,
      title: None,
      message: None,
      percentage: None,
    });
    entry.kind = kind;
    if let Some(title) = value.get("title").and_then(Value::as_str) {
      entry.title = Some(title.to_string());
    }
    if let Some(message) = value.get("message").and_then(Value::as_str) {
      entry.message = Some(message.to_string());
    }
    if let Some(percentage) = value.get("percentage").and_then(Value::as_u64) {
      entry.percentage = u32::try_from(percentage).ok();
    }
  }

  /// Every window still open, in token order.
  fn snapshot(&self) -> Vec<sigil_protocol::rpc::lsp::LspProgress> {
    self
      .windows
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
      .values()
      .cloned()
      .collect()
  }
}

/// What one server's session looks like right now, for `lsp.stat`.
#[derive(Debug, Clone)]
pub(crate) struct ServerState {
  /// The handshake finished, so the server has capabilities.
  pub initialized: bool,
  /// Progress windows it has not ended.
  pub indexing: Vec<sigil_protocol::rpc::lsp::LspProgress>,
}

/// The polite stop.
enum Shutdown {}
impl lsp::request::Request for Shutdown {
  type Params = Value;
  type Result = Value;
  const METHOD: &'static str = "shutdown";
}

enum Initialized {}
impl lsp::notification::Notification for Initialized {
  type Params = Value;
  const METHOD: &'static str = "initialized";
}

enum DidOpenTextDocument {}
impl lsp::notification::Notification for DidOpenTextDocument {
  type Params = Value;
  const METHOD: &'static str = "textDocument/didOpen";
}

enum DidChangeTextDocument {}
impl lsp::notification::Notification for DidChangeTextDocument {
  type Params = Value;
  const METHOD: &'static str = "textDocument/didChange";
}

enum DidSaveTextDocument {}
impl lsp::notification::Notification for DidSaveTextDocument {
  type Params = Value;
  const METHOD: &'static str = "textDocument/didSave";
}

enum DidChangeConfiguration {}
impl lsp::notification::Notification for DidChangeConfiguration {
  type Params = Value;
  const METHOD: &'static str = "workspace/didChangeConfiguration";
}

/// `textDocument/publishDiagnostics`, whose parameters stay raw JSON on purpose.
///
/// `lsp-types`' own `PublishDiagnosticsParams` types `version` as `Option<i32>`, and a
/// document version here is a `u64`: decoding through it would reject a version above
/// `i32::MAX` — and a decode failure inside the router ends the session — while a
/// version that survived as a signed number would read back as "no version", which
/// attaches one write's diagnostics to another. Typing the payload would also make a
/// server's unexpected diagnostic shape a session-ending error, where this client has
/// always dropped what it does not understand. [`Client::publish`] is therefore the
/// only decoder: it reads `uri` and `version` (as `u64`) and hands the diagnostics
/// through unchanged.
enum PublishDiagnostics {}
impl lsp::notification::Notification for PublishDiagnostics {
  type Params = Value;
  const METHOD: &'static str = "textDocument/publishDiagnostics";
}

enum Exit {}
impl lsp::notification::Notification for Exit {
  type Params = Value;
  const METHOD: &'static str = "exit";
}

/// `$/progress`, whose payload stays raw: `token` is a string or a number and the
/// `value` is a `begin`/`report`/`end` window this client records for `lsp.stat`.
enum WorkDoneProgress {}
impl lsp::notification::Notification for WorkDoneProgress {
  type Params = Value;
  const METHOD: &'static str = "$/progress";
}

/// What one formatting round trip came to.
///
/// `Unsupported` is not a failure: it is a server that did not advertise
/// `documentFormattingProvider`, and the caller may ask the next one. Every `Err`
/// means this server was the one that would have formatted the document and did
/// not, so the selection stops there.
pub(crate) enum FormatAnswer {
  Unsupported,
  /// The server's `textDocument/formatting` result: `null`, or an array of edits.
  Edits(Value),
}

/// A running (or starting) language server for one workspace.
pub(crate) struct Server {
  pub(crate) id: u64,
  pub(crate) dependents: crate::workspace::usage::Dependents,
  name: String,
  /// Where this session's requests and notifications go; queuing into it never
  /// waits for the wire.
  socket: ServerSocket,
  /// The runtime the main loop runs on, for the work that has to happen there.
  handle: Handle,
  /// The handshake gate: what may be sent, and what is queued until then.
  gate: Arc<Gate>,
  /// The child, when this server is a real process rather than a test peer.
  process: Option<Arc<process::Process>>,
  docs: Arc<Docs>,
  /// The `$/progress` windows this server opened and has not ended.
  progress: Arc<Progress>,
  /// Cleared when the session ends, so a status read needs no lock on the wire.
  alive: Arc<AtomicBool>,
  /// Ends the main loop without waiting for the child to speak again.
  stop: Arc<Notify>,
  thread: Mutex<Option<JoinHandle<()>>>,
  /// Signalled once, when the session ended and its child was reaped.
  finished: Mutex<Receiver<()>>,
}

/// Where a session's two pipes come from.
///
/// A child's pipes are registered with a reactor, so they can only be created
/// inside the session's own runtime — never on the thread that asks for a server,
/// which may be a plain blocking caller with no runtime at all.
enum Pipes {
  /// The configured program, started by the session itself.
  Spawn {
    command: String,
    args: Vec<String>,
    root: PathBuf,
    environment: crate::workspace::Environment,
  },
  /// Two ends a test already holds.
  #[cfg(test)]
  Given {
    reader: Box<dyn AsyncRead + Send + Unpin>,
    writer: Box<dyn AsyncWrite + Send + Unpin>,
  },
}

/// A session's open ends: the child when there is one, its stdout and its stdin.
type Ends = (
  Option<Arc<process::Process>>,
  Box<dyn AsyncRead + Send + Unpin>,
  Box<dyn AsyncWrite + Send + Unpin>,
);

/// The one seam that lets a caller name an LSP method at run time.
///
/// The transport matches every answer to the request type that asked, and a
/// request type carries its method as a compile-time constant, so a method chosen
/// by a caller cannot be sent through it directly. This writer sits between the
/// transport and the pipe: it frames the bytes the transport produced, finds the
/// one message whose method is [`RAW_METHOD`], and rewrites that message into the
/// method and parameters the caller asked for. Everything else — the length header
/// included — is passed through unchanged, and a buffer that stops looking like
/// framed messages is passed through whole from then on.
///
/// Rewriting happens here rather than in the transport because the id the
/// transport assigned must survive: the answer to the rewritten request is
/// matched by that id, which is what makes a raw call an ordinary call in every
/// other respect.
pub(crate) struct RawLane<W> {
  inner: W,
  /// Bytes the transport wrote that have not been framed yet.
  pending: Vec<u8>,
  /// Rewritten frames waiting for the real writer.
  ready: Vec<u8>,
  /// How much of `ready` the real writer already took.
  sent: usize,
  /// Set once the buffered bytes stopped being frames: pass everything through.
  opaque: bool,
}

/// What the buffered bytes are, as far as framing them goes.
enum Frame {
  /// The header block is not complete yet.
  NeedMore,
  /// No `Content-Length` this writer can honor: stop framing, pass through.
  Opaque,
  /// One complete message.
  Complete { body_start: usize, body_len: usize },
}

impl<W> RawLane<W> {
  pub(crate) fn new(inner: W) -> Self {
    Self {
      inner,
      pending: Vec::new(),
      ready: Vec::new(),
      sent: 0,
      opaque: false,
    }
  }

  /// Turn every complete message in `pending` into ready bytes.
  fn rewrite(&mut self) {
    if self.opaque {
      self.ready.extend_from_slice(&self.pending);
      self.pending.clear();
      return;
    }
    loop {
      let (body_start, body_len) = match frame(&self.pending) {
        Frame::NeedMore => return,
        Frame::Opaque => {
          self.opaque = true;
          self.ready.extend_from_slice(&self.pending);
          self.pending.clear();
          return;
        }
        Frame::Complete {
          body_start,
          body_len,
        } => (body_start, body_len),
      };
      if self.pending.len() < body_start + body_len {
        return;
      }
      let body = &self.pending[body_start..body_start + body_len];
      match rewrite_body(body) {
        Some(rewritten) => {
          self
            .ready
            .extend_from_slice(format!("Content-Length: {}\r\n\r\n", rewritten.len()).as_bytes());
          self.ready.extend_from_slice(&rewritten);
        }
        // The message is not this writer's business: its own bytes, header and
        // all, are what the server must see.
        None => self
          .ready
          .extend_from_slice(&self.pending[..body_start + body_len]),
      }
      self.pending.drain(..body_start + body_len);
    }
  }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for RawLane<W> {
  fn poll_write(
    mut self: std::pin::Pin<&mut Self>,
    _cx: &mut std::task::Context<'_>,
    buf: &[u8],
  ) -> std::task::Poll<io::Result<usize>> {
    self.pending.extend_from_slice(buf);
    std::task::Poll::Ready(Ok(buf.len()))
  }

  fn poll_flush(
    mut self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<io::Result<()>> {
    self.rewrite();
    let this = self.get_mut();
    while this.sent < this.ready.len() {
      match std::pin::Pin::new(&mut this.inner).poll_write(cx, &this.ready[this.sent..]) {
        std::task::Poll::Ready(Ok(0)) => {
          return std::task::Poll::Ready(Err(io::Error::from(io::ErrorKind::WriteZero)));
        }
        std::task::Poll::Ready(Ok(taken)) => this.sent += taken,
        std::task::Poll::Ready(Err(error)) => return std::task::Poll::Ready(Err(error)),
        std::task::Poll::Pending => return std::task::Poll::Pending,
      }
    }
    this.ready.clear();
    this.sent = 0;
    std::pin::Pin::new(&mut this.inner).poll_flush(cx)
  }

  fn poll_close(
    mut self: std::pin::Pin<&mut Self>,
    cx: &mut std::task::Context<'_>,
  ) -> std::task::Poll<io::Result<()>> {
    match self.as_mut().poll_flush(cx) {
      std::task::Poll::Ready(Ok(())) => {}
      other => return other,
    }
    std::pin::Pin::new(&mut self.get_mut().inner).poll_close(cx)
  }
}

/// One message's body offset and length in `buffer`, or what stopped the framing.
fn frame(buffer: &[u8]) -> Frame {
  let Some(end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") else {
    return Frame::NeedMore;
  };
  let Ok(header) = std::str::from_utf8(&buffer[..end]) else {
    return Frame::Opaque;
  };
  let mut length = None;
  for line in header.split("\r\n") {
    let Some((name, value)) = line.split_once(": ") else {
      return Frame::Opaque;
    };
    if name.eq_ignore_ascii_case("Content-Length") {
      let Ok(parsed) = value.trim().parse::<usize>() else {
        return Frame::Opaque;
      };
      length = Some(parsed);
    }
  }
  match length {
    Some(body_len) => Frame::Complete {
      body_start: end + 4,
      body_len,
    },
    None => Frame::Opaque,
  }
}

/// A framed request whose method is [`RAW_METHOD`], rewritten into the caller's
/// own method and parameters. `None` is every other message.
fn rewrite_body(body: &[u8]) -> Option<Vec<u8>> {
  let message: Value = serde_json::from_slice(body).ok()?;
  if message.get("method").and_then(Value::as_str) != Some(RAW_METHOD) {
    return None;
  }
  let params = message.get("params")?;
  let method = params.get("method")?.as_str()?.to_string();
  let mut rewritten = serde_json::Map::new();
  rewritten.insert(
    "jsonrpc".to_string(),
    message
      .get("jsonrpc")
      .cloned()
      .unwrap_or_else(|| Value::String("2.0".to_string())),
  );
  if let Some(id) = message.get("id") {
    rewritten.insert("id".to_string(), id.clone());
  }
  rewritten.insert("method".to_string(), Value::String(method));
  match params.get("params") {
    // A method whose parameters are omitted is sent without the member, which is
    // what a request with no parameters looks like on the wire. An explicit `null`
    // is not that: the caller named the parameters, and they are the JSON value
    // `null`, so it is sent as `params: null` rather than dropped — a server that
    // takes no parameters and one handed `null` are allowed to answer differently.
    None => {}
    Some(payload) => {
      rewritten.insert("params".to_string(), payload.clone());
    }
  }
  serde_json::to_vec(&Value::Object(rewritten)).ok()
}

#[cfg(test)]
mod payload_tests {
  use futures_util::AsyncWriteExt;
  use serde_json::{Value, json};

  use super::exchange::Call;
  use super::{DirectCall, RAW_METHOD, RawLane};

  /// The message a server sees for one raw call, after [`RawLane`] framed and
  /// rewrote it.
  ///
  /// `inner` is the envelope's own parameters — the object the transport writes
  /// under [`RAW_METHOD`] — so every assertion below is about the bytes this real
  /// lane sends, not about a second copy of its rewrite rule.
  async fn rewritten(inner: Value) -> Value {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": RAW_METHOD,
        "params": inner,
    })
    .to_string();
    let framed = format!("Content-Length: {}\r\n\r\n{body}", body.len());
    let mut out: Vec<u8> = Vec::new();
    {
      let mut lane = RawLane::new(&mut out);
      lane
        .write_all(framed.as_bytes())
        .await
        .expect("the lane takes the frame");
      lane.flush().await.expect("the lane rewrites the frame");
    }
    let split = out
      .windows(4)
      .position(|window| window == b"\r\n\r\n")
      .expect("the lane frames its answer");
    serde_json::from_slice(&out[split + 4..]).expect("the rewritten body is one message")
  }

  /// The envelope a raw call with `params` builds, which is the one the transport
  /// hands to [`RawLane`].
  fn envelope(params: Value) -> Value {
    DirectCall {
      method: super::Direct::Raw,
      wire: "workspace/symbol".to_string(),
      uri: None,
      params,
      timeout: std::time::Duration::from_secs(1),
      server: "rust-analyzer",
    }
    .params()
  }

  /// An explicit `null` payload is the caller's parameters as they stand, so the
  /// server receives `params: null` — not a request with no `params` member, which
  /// is a different question.
  #[tokio::test]
  async fn an_explicit_null_payload_reaches_the_server_as_null_params() {
    let message = rewritten(envelope(Value::Null)).await;
    assert_eq!(message["method"], json!("workspace/symbol"));
    assert_eq!(
      message.get("params"),
      Some(&Value::Null),
      "a caller's null is sent, not dropped: {message}"
    );
  }

  /// A missing payload is the one case that leaves the member out.
  #[tokio::test]
  async fn an_absent_payload_leaves_the_frame_without_params() {
    let message = rewritten(json!({ "method": "workspace/symbol" })).await;
    assert_eq!(message["method"], json!("workspace/symbol"));
    assert!(
      message.get("params").is_none(),
      "absent stays absent: {message}"
    );
  }
}

impl Pipes {
  /// Open the session's ends, in the session's runtime.
  fn open(self) -> io::Result<Ends> {
    match self {
      Pipes::Spawn {
        command,
        args,
        root,
        environment,
      } => {
        let (process, writer, reader) = process::start(&command, &args, &root, &environment)?;
        Ok((Some(Arc::new(process)), reader, writer))
      }
      #[cfg(test)]
      Pipes::Given { reader, writer } => Ok((None, reader, writer)),
    }
  }
}

/// What the session thread hands back once the pipes it owns are open.
struct Started {
  handle: Handle,
  process: Option<Arc<process::Process>>,
}

impl Server {
  /// Start the configured program for one workspace.
  ///
  /// The program is spawned by the session's own runtime, so a caller needs no
  /// runtime of its own, and a program that cannot be started is this call's error
  /// rather than a later write's.
  pub fn spawn(
    name: &str,
    root: &Path,
    config: &LspServer,
    docs: Arc<Docs>,
    access: &crate::workspace::Environment,
    notice: crate::notices::NoticeContext,
  ) -> io::Result<Arc<Self>> {
    Self::build(
      name,
      root,
      config,
      docs,
      notice,
      Pipes::Spawn {
        command: config.program().to_string(),
        args: config.args.clone(),
        root: root.to_path_buf(),
        environment: access.clone(),
      },
    )
  }

  /// Start driving `reader`/`writer` instead of a child process.
  ///
  /// This is the seam the tests use: the wire protocol is exercised end to end
  /// with a controlled peer, and the real spawn path is only responsible for
  /// handing over the same two pipes.
  #[cfg(test)]
  pub fn attach(
    name: &str,
    root: &Path,
    config: &LspServer,
    docs: Arc<Docs>,
    reader: Box<dyn AsyncRead + Send + Unpin>,
    writer: Box<dyn AsyncWrite + Send + Unpin>,
    notice: crate::notices::NoticeContext,
  ) -> io::Result<Arc<Self>> {
    Self::build(
      name,
      root,
      config,
      docs,
      notice,
      Pipes::Given { reader, writer },
    )
  }

  fn build(
    name: &str,
    root: &Path,
    config: &LspServer,
    docs: Arc<Docs>,
    notice: crate::notices::NoticeContext,
    pipes: Pipes,
  ) -> io::Result<Arc<Self>> {
    let root_uri = super::file_uri(root).unwrap_or_default();
    let folder = root
      .file_name()
      .map(|name| name.to_string_lossy().into_owned())
      .unwrap_or_else(|| config.name.clone());
    let gate = Arc::new(Gate::new());
    let alive = Arc::new(AtomicBool::new(true));
    let stop = Arc::new(Notify::new());
    let progress = Arc::new(Progress::new());
    let (main_loop, socket) = client_loop(
      name,
      &root_uri,
      &folder,
      config,
      Arc::clone(&docs),
      Arc::clone(&progress),
    );

    let (finished, ended) = mpsc::channel();
    let (started, handle) = mpsc::channel();
    let session = Session {
      name: name.to_string(),
      notice: notice.clone(),
      root_uri: root_uri.clone(),
      folder: folder.clone(),
      init_options: config.init_options.clone().unwrap_or(Value::Null),
      settings: config.settings.clone(),
      docs: Arc::clone(&docs),
      socket: socket.clone(),
      gate: Arc::clone(&gate),
      alive: Arc::clone(&alive),
      stop: Arc::clone(&stop),
      pipes: Some(pipes),
      process: None,
      finished,
    };
    let thread = thread::Builder::new()
      .name(format!("lsp-{name}"))
      .spawn(move || session.serve(main_loop, started))?;
    // A program that cannot be started is reported by `spawn`, not by a session
    // that would fail later on the write that needed it.
    let Started { handle, process } = match handle.recv() {
      Ok(Ok(started)) => started,
      Ok(Err(error)) => {
        let _ = thread.join();
        return Err(error);
      }
      Err(_) => {
        let _ = thread.join();
        return Err(io::Error::other(format!(
          "language server {name} ended before it started"
        )));
      }
    };
    Ok(Arc::new(Self {
      id: crate::workspace::usage::instance_id(),
      dependents: Default::default(),
      name: name.to_string(),
      socket,
      handle,
      gate,
      process,
      docs,
      progress,
      alive,
      stop,
      thread: Mutex::new(Some(thread)),
      finished: Mutex::new(ended),
    }))
  }

  /// Whether the session is still driving the process.
  pub fn is_alive(&self) -> bool {
    self.alive.load(Ordering::SeqCst)
  }

  /// Queue one document version. `false` means nothing was queued, so no
  /// receipt may be reported for it. `text` is shared with every other server
  /// queued for the same version and any snapshot the caller keeps for it.
  pub fn enqueue(&self, uri: String, text: Arc<str>, version: u64, language_id: String) -> bool {
    let queued = self.gate.enqueue(
      &self.socket,
      Document {
        uri,
        text,
        version,
        language_id,
      },
    );
    if queued && let Some(caller) = crate::workspace::usage::Call::get() {
      self.dependents.retain(caller.agent.as_ref());
    }
    queued
  }

  /// Whether this session is up and was handed `uri`.
  ///
  /// A navigation asks only servers for which this is true: a query never starts
  /// a process, so a document no write has queued yet has no server to ask.
  pub fn tracks(&self, uri: &str) -> bool {
    self.is_alive() && self.ready() && self.gate.opened(uri)
  }

  /// Ask this server one navigation question about a document it already holds.
  ///
  /// `position` is the LSP position object (UTF-16, 0-based), `extra` is merged
  /// into the request's parameters (`references` carries its `context` there),
  /// and the raw result is handed back for this crate to project.
  ///
  /// Nothing is sent to a server that is not ready or does not hold the document:
  /// the answer is `lsp_unavailable` with `reason: "not_tracking"` instead, so a
  /// caller can tell "nothing is running" from "nothing was found". A request that
  /// is not answered inside `timeout` costs the session — the main loop keeps
  /// every sent request until its response arrives — so the timeout ends it here,
  /// exactly as a timed-out formatting pass does.
  pub fn navigate(
    &self,
    navigation: Navigation,
    uri: &str,
    position: Value,
    extra: Value,
    timeout: Duration,
  ) -> Result<Value, ProtocolError> {
    self.exchange(
      NavigationCall {
        navigation,
        uri,
        position,
        extra,
        timeout,
        server: &self.name,
      },
      timeout,
    )
  }

  /// What this session is doing right now, without waiting for it.
  pub fn state(&self) -> ServerState {
    ServerState {
      initialized: self.ready(),
      indexing: self.progress.snapshot(),
    }
  }

  /// The `initialize` answer this server gave, waiting for the handshake to finish
  /// inside `deadline`.
  ///
  /// `None` is a session that ended or did not finish its handshake in time; the
  /// caller reports `initialized: false` rather than inventing capabilities.
  pub fn capabilities(&self, deadline: Instant) -> Option<Value> {
    match self.gate.settle(deadline) {
      Some(Some(capabilities)) => Some(capabilities),
      _ => None,
    }
  }

  /// Ask this server one method this crate names itself, on a document it holds.
  ///
  /// `uri` is `None` for a workspace-wide request (`workspace/symbol`), which is
  /// the one call that addresses no document and must not be gated on a sync.
  pub fn direct(
    &self,
    method: Direct,
    uri: Option<String>,
    params: Value,
    timeout: Duration,
  ) -> Result<Value, ProtocolError> {
    self.exchange(
      DirectCall {
        method,
        wire: method.wire().to_string(),
        uri,
        params,
        timeout,
        server: &self.name,
      },
      timeout,
    )
  }

  /// Ask this server one method the *caller* named, with the caller's own
  /// parameters.
  ///
  /// The request travels as [`RAW_METHOD`] and [`RawLane`] rewrites it before it
  /// reaches the server, so an extension method this crate has never heard of is
  /// an ordinary request with an ordinary answer and an ordinary error.
  pub fn raw(
    &self,
    wire: &str,
    uri: Option<String>,
    params: Value,
    timeout: Duration,
  ) -> Result<Value, ProtocolError> {
    self.exchange(
      DirectCall {
        method: Direct::Raw,
        wire: wire.to_string(),
        uri,
        params,
        timeout,
        server: &self.name,
      },
      timeout,
    )
  }

  /// Ask this server to format one document it already holds.
  ///
  /// The caller holds the mutation slot and has just queued the exact version it
  /// wants formatted, so the request is answered by the same session that received
  /// it. `timeout` bounds the whole round trip, handshake included: a formatter
  /// that does not answer is this call's `timeout`, never an open wait.
  /// `Ok(FormatAnswer::Unsupported)` means the server never claimed it could format
  /// and nothing was sent.
  ///
  /// A timed-out request costs the session: the main loop keeps every request it
  /// sent until its response arrives, so a request this call abandoned would sit in
  /// that map for as long as the session lived. The timeout therefore ends the
  /// session here — killing its child when there is one — while the caller only ever
  /// sees [`format_timeout`], and a later call starts a fresh server lazily.
  pub fn format(
    &self,
    uri: String,
    options: Value,
    timeout: Duration,
  ) -> Result<FormatAnswer, ProtocolError> {
    self.exchange(
      FormatCall {
        uri,
        options,
        timeout,
        server: &self.name,
      },
      timeout,
    )
  }

  /// Answer every waiter and stop the process, then wait for the session.
  ///
  /// A server that finished its handshake is asked to shut down, then told to
  /// exit; one that is still starting has nothing to answer politely, so it is
  /// killed at once instead of holding up the close, the reload or the reconnect
  /// that asked for it. Waiting here is bounded by [`SHUTDOWN_TIMEOUT`].
  pub fn shutdown(&self) {
    if !self.ready() {
      self.end_now();
      self.join();
      return;
    }
    let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
    self.stop_politely(deadline);
    if !self.ended(deadline) {
      self.end_now();
    }
    self.join();
  }

  /// Whether the session got through its handshake.
  fn ready(&self) -> bool {
    matches!(&self.gate.lock().state, WireState::Ready { .. })
  }

  /// Ask the server to shut down, then tell it to exit, inside `deadline`.
  ///
  /// The child still ends itself: `exit` is what makes it close its stdout, and
  /// that end of stream is what ends the main loop.
  fn stop_politely(&self, deadline: Instant) {
    let (asked, answered) = mpsc::channel();
    let socket = self.socket.clone();
    let budget = deadline.saturating_duration_since(Instant::now());
    self.handle.spawn(async move {
      let answered = tokio::time::timeout(budget, socket.request::<Shutdown>(Value::Null));
      if matches!(answered.await, Ok(Ok(_))) {
        let _ = socket.notify::<Exit>(Value::Null);
      }
      let _ = asked.send(());
    });
    let _ = answered.recv_timeout(deadline.saturating_duration_since(Instant::now()) + HANDOVER);
  }

  /// Wait, until `deadline`, for the session to end on its own.
  fn ended(&self, deadline: Instant) -> bool {
    self
      .finished
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
      .recv_timeout(deadline.saturating_duration_since(Instant::now()))
      .is_ok()
  }

  /// End the session now: kill the tree and wake the main loop.
  fn end_now(&self) {
    if let Some(process) = &self.process {
      process.kill();
    }
    self.stop.notify_one();
  }

  fn join(&self) {
    let thread = self
      .thread
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
      .take();
    if let Some(thread) = thread {
      let _ = thread.join();
    }
  }
}

impl Drop for Server {
  fn drop(&mut self) {
    // Kill first: a session blocked writing into a pipe that nobody reads is
    // released by the peer's death, not by a closed channel.
    self.end_now();
    self.join();
    // Anything still waiting on this server will never be published for.
    self
      .docs
      .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
  }
}

/// Build the main loop and the socket its client service is reached through.
fn client_loop(
  name: &str,
  root_uri: &str,
  folder: &str,
  config: &LspServer,
  docs: Arc<Docs>,
  progress: Arc<Progress>,
) -> (MainLoop<Router<Client>>, ServerSocket) {
  let client = Client {
    name: name.to_string(),
    root_uri: root_uri.to_string(),
    folder: folder.to_string(),
    settings: config.settings.clone(),
    docs,
    progress,
  };
  let mut router = Router::new(client);
  router.notification::<PublishDiagnostics>(|client, params| {
    client.publish(&params);
    ControlFlow::Continue(())
  });
  // A server's own progress windows are what `lsp.stat` reports as indexing:
  // they are read here, at the far end of the wire, because this client is the
  // only thing that sees them.
  router.notification::<WorkDoneProgress>(|client, params| {
    client.progress(&params);
    ControlFlow::Continue(())
  });
  // Everything a server may ask is answered: a client that ignored a request would
  // stall the session behind it and never see another publish.
  router.unhandled_request(|client, request: AnyRequest| {
    let result = answer(
      &request.method,
      &request.params,
      &client.root_uri,
      &client.folder,
      client.settings.as_ref(),
    );
    ready(Ok(result))
  });
  // A notification this client does not act on — logs, progress, `$/` traffic — is
  // read and dropped rather than treated as a broken session.
  router.unhandled_notification(|_, _: AnyNotification| ControlFlow::Continue(()));
  // Nothing here emits a loopback event, so this only keeps a stray one from
  // ending the session.
  router.unhandled_event(|_, _| ControlFlow::Continue(()));
  MainLoop::new_client(|_server| router)
}

/// One session's whole life: the handshake, the main loop, and its end.
struct Session {
  name: String,
  notice: crate::notices::NoticeContext,
  root_uri: String,
  folder: String,
  init_options: Value,
  settings: Option<Value>,
  docs: Arc<Docs>,
  socket: ServerSocket,
  gate: Arc<Gate>,
  alive: Arc<AtomicBool>,
  stop: Arc<Notify>,
  /// Where this session's two pipes come from, opened inside its own runtime.
  pipes: Option<Pipes>,
  process: Option<Arc<process::Process>>,
  finished: Sender<()>,
}

impl Session {
  /// Run this session on its own runtime, on its own thread.
  fn serve(self, main_loop: MainLoop<Router<Client>>, started: Sender<io::Result<Started>>) {
    let runtime = match RuntimeBuilder::new_multi_thread()
      .worker_threads(1)
      .enable_all()
      .thread_name(format!("lsp-{}", self.name))
      .build()
    {
      Ok(runtime) => runtime,
      Err(error) => {
        let _ = started.send(Err(io::Error::new(
          error.kind(),
          format!("cannot start a runtime for {}: {error}", self.name),
        )));
        // There is no loop to reap with: the tree is ended here and the
        // kill-on-drop wrapper takes the handle with it.
        self.abandon();
        return;
      }
    };
    let handle = runtime.handle().clone();
    runtime.block_on(self.drive(main_loop, started, handle));
  }

  /// Drive the transport and the handshake together, then end the session.
  async fn drive(
    mut self,
    main_loop: MainLoop<Router<Client>>,
    started: Sender<io::Result<Started>>,
    handle: Handle,
  ) {
    let pipes = self
      .pipes
      .take()
      .expect("a session's pipes are opened once");
    let (process, reader, writer) = match pipes.open() {
      Ok(open) => open,
      Err(error) => {
        // The program could not be started at all: the caller is told before
        // any document is queued for it.
        let _ = started.send(Err(error));
        self.abandon();
        return;
      }
    };
    self.process = process;
    // A caller that is already gone waits for nothing; the session still runs to
    // its own end, which kills and reaps the child.
    let _ = started.send(Ok(Started {
      handle,
      process: self.process.clone(),
    }));
    let handshake = Handshake {
      socket: self.socket.clone(),
      gate: Arc::clone(&self.gate),
      stop: Arc::clone(&self.stop),
      root_uri: self.root_uri.clone(),
      folder: self.folder.clone(),
      init_options: self.init_options.clone(),
      settings: self.settings.clone(),
    };
    let handshaking = tokio::spawn(handshake.run());
    let reason = {
      let running = main_loop.run(
        Guarded::new(BufReader::new(reader)),
        BufWriter::new(RawLane::new(writer)),
      );
      tokio::pin!(running);
      let stopping = self.stop.notified();
      tokio::pin!(stopping);
      // The loop ends when the child's stdout ends; a stop ends it without
      // waiting for a peer that no longer speaks. Which of the two happened is
      // what the notice reports: a session that ended on its own is a fact a
      // caller wants, and one we ended is the same fact with a reason.
      tokio::select! {
          _ = &mut running => REASON_LSP_SESSION_EXITED,
          () = &mut stopping => REASON_LSP_SESSION_STOPPED,
      }
    };
    // The handshake must not promote a session this end of life has ended.
    handshaking.abort();
    let _ = handshaking.await;
    self.end(reason).await;
  }

  /// End of life for every exit: no waiter may outlive the server that answers it,
  /// no child process may outlive this session, and the link is told that this
  /// server no longer answers.
  async fn end(self, reason: &'static str) {
    if let Some(process) = &self.process
      && let Some(mut child) = process.take()
    {
      // `start_kill` is ignored so a group that already died still reaches
      // `wait`, which is what reaps the whole tree.
      let _ = child.start_kill();
      let _ = child.wait().await;
    }
    self.gate.end();
    // Only this server's waiters end: another server in the same workspace is
    // still free to answer its own.
    self
      .docs
      .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
    self.alive.store(false, Ordering::SeqCst);
    self
      .notice
      .post(sigil_protocol::frame::NOTIFY_LSP_EXITED, exited(reason));
    let _ = self.finished.send(());
  }

  /// End a session that never got a runtime to run on.
  fn abandon(self) {
    if let Some(process) = &self.process {
      process.kill();
    }
    self.gate.end();
    self
      .docs
      .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
    self.alive.store(false, Ordering::SeqCst);
    self.notice.post(
      sigil_protocol::frame::NOTIFY_LSP_EXITED,
      exited(REASON_LSP_SESSION_FAILED),
    );
    let _ = self.finished.send(());
  }
}

/// The handshake: one `initialize`, then what a server expects after it.
struct Handshake {
  socket: ServerSocket,
  gate: Arc<Gate>,
  stop: Arc<Notify>,
  root_uri: String,
  folder: String,
  init_options: Value,
  settings: Option<Value>,
}

impl Handshake {
  /// `initialize`, `initialized`, and the workspace's declaration; afterwards the
  /// documents that were queued meanwhile go out in order.
  async fn run(self) {
    let params = json!({
        "processId": null,
        "clientInfo": { "name": "weaved", "version": env!("CARGO_PKG_VERSION") },
        "rootUri": self.root_uri,
        "workspaceFolders": [{ "uri": self.root_uri, "name": self.folder }],
        "capabilities": serde_json::to_value(capabilities())
            .expect("the client capabilities are serializable"),
        "initializationOptions": self.init_options,
    });
    let answer =
      tokio::time::timeout(INIT_TIMEOUT, self.socket.request::<Initialize>(params)).await;
    let Ok(Ok(result)) = answer else {
      return self.give_up();
    };
    // What this server says it can do decides whether a format-on-write has a
    // formatter at all.
    let capabilities = result.get("capabilities").cloned().unwrap_or(Value::Null);
    if self.socket.notify::<Initialized>(json!({})).is_err() {
      return self.give_up();
    }
    // The workspace's declaration reaches a server that pulls configuration and
    // one that waits to be pushed through the same object.
    if let Some(settings) = &self.settings
      && self
        .socket
        .notify::<DidChangeConfiguration>(json!({ "settings": settings }))
        .is_err()
    {
      return self.give_up();
    }
    self.gate.ready(&self.socket, capabilities);
  }

  /// End a session whose handshake never completed.
  ///
  /// A server that refused, stopped answering or closed its stream has no session
  /// to serve, and one still starting cannot be stopped politely: the loop is told
  /// to end and the session's own end of life kills and reaps the child.
  fn give_up(self) {
    self.stop.notify_one();
  }
}

/// What may be sent, and when.
///
/// A language server must not see a document before its `initialized`, so documents
/// queued during the handshake wait here. Everything the façade needs is decided
/// under this one lock, which is what keeps the order of what was queued the order of
/// what is sent.
struct Gate {
  wire: Mutex<Wire>,
  /// Wakes a caller waiting for the handshake to settle.
  settled: Condvar,
}

struct Wire {
  state: WireState,
  /// Documents queued while the handshake was still running.
  pending: VecDeque<Document>,
  /// Documents this process has been told about.
  opened: HashSet<String>,
}

enum WireState {
  /// The handshake is still running: nothing but the handshake may be sent.
  Starting,
  /// It completed, and this is the `capabilities` the server answered with.
  Ready { capabilities: Value },
  /// The session ended.
  Ended,
}

/// One document version that is already on disk.
struct Document {
  uri: String,
  /// The exact bytes queued for this version, shared across servers and the
  /// query's snapshot rather than copied per destination.
  text: Arc<str>,
  version: u64,
  /// Language id this document is opened with; the id follows the file, so it
  /// travels with the document rather than with the server.
  language_id: String,
}

impl Gate {
  fn new() -> Self {
    Self {
      wire: Mutex::new(Wire {
        state: WireState::Starting,
        pending: VecDeque::new(),
        opened: HashSet::new(),
      }),
      settled: Condvar::new(),
    }
  }

  fn lock(&self) -> MutexGuard<'_, Wire> {
    self
      .wire
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  /// Queue one document version, or send it when the handshake is already done.
  fn enqueue(&self, socket: &ServerSocket, document: Document) -> bool {
    let mut wire = self.lock();
    match wire.state {
      WireState::Starting => {
        wire.pending.push_back(document);
        true
      }
      WireState::Ready { .. } => send_document(socket, &mut wire, &document),
      WireState::Ended => false,
    }
  }

  /// Whether this server was given this document.
  fn opened(&self, uri: &str) -> bool {
    self.lock().opened.contains(uri)
  }

  /// The handshake completed: what was queued goes out now, in order.
  fn ready(&self, socket: &ServerSocket, capabilities: Value) {
    let mut wire = self.lock();
    if matches!(wire.state, WireState::Ended) {
      // The session ended while its handshake was finishing.
      return;
    }
    wire.state = WireState::Ready { capabilities };
    while let Some(document) = wire.pending.pop_front() {
      if !send_document(socket, &mut wire, &document) {
        wire.state = WireState::Ended;
        wire.pending.clear();
        break;
      }
    }
    drop(wire);
    self.settled.notify_all();
  }

  /// Wait for the handshake to settle, bounded by `deadline`.
  ///
  /// `None` is a handshake that has not finished by then; `Some(None)` is a session
  /// that ended instead of answering; `Some(Some(..))` carries the server's
  /// `capabilities`.
  fn settle(&self, deadline: Instant) -> Option<Option<Value>> {
    let mut wire = self.lock();
    loop {
      match &wire.state {
        WireState::Starting => {
          let left = deadline.saturating_duration_since(Instant::now());
          if left.is_zero() {
            return None;
          }
          wire = self
            .settled
            .wait_timeout(wire, left)
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .0;
        }
        WireState::Ready { capabilities } => return Some(Some(capabilities.clone())),
        WireState::Ended => return Some(None),
      }
    }
  }

  /// End the gate: nothing else will be sent, and every wait ends.
  fn end(&self) {
    let mut wire = self.lock();
    wire.state = WireState::Ended;
    wire.pending.clear();
    drop(wire);
    self.settled.notify_all();
  }
}

/// Queue one document version: `didOpen` the first time this process sees it,
/// `didChange` with the whole text afterwards, then `didSave`.
fn send_document(socket: &ServerSocket, wire: &mut Wire, document: &Document) -> bool {
  let uri = document.uri.as_str();
  let text: &str = document.text.as_ref();
  let first = wire.opened.insert(document.uri.clone());
  let opened = if first {
    socket.notify::<DidOpenTextDocument>(json!({
        "textDocument": {
            "uri": uri,
            "languageId": document.language_id,
            "version": document.version,
            "text": text,
        }
    }))
  } else {
    socket.notify::<DidChangeTextDocument>(json!({
        "textDocument": { "uri": uri, "version": document.version },
        // Full sync: one change carrying the whole document.
        "contentChanges": [{ "text": text }],
    }))
  };
  if opened.is_err() {
    return false;
  }
  socket
    .notify::<DidSaveTextDocument>(json!({ "textDocument": { "uri": uri } }))
    .is_ok()
}

/// Everything a server may ask this client, at the wire's far end.
struct Client {
  name: String,
  root_uri: String,
  folder: String,
  settings: Option<Value>,
  docs: Arc<Docs>,
  progress: Arc<Progress>,
}

impl Client {
  /// Record one `$/progress` window update.
  fn progress(&self, params: &Value) {
    self.progress.record(params);
  }

  /// Record one published snapshot, per document version.
  ///
  /// `version` is read as a `u64` from the raw payload, so a version above
  /// `i32::MAX` is filed under exactly the number the server named; `as_u64` is
  /// `None` only for a payload that names no version at all, which is then held and
  /// settled as the guess it is. The diagnostics travel to the caller untouched.
  fn publish(&self, params: &Value) {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
      return;
    };
    let version = params.get("version").and_then(Value::as_u64);
    let Some(diagnostics) = params.get("diagnostics").and_then(Value::as_array) else {
      return;
    };
    self
      .docs
      .publish(uri, &self.name, version, diagnostics.clone());
  }
}

/// The answer to one request the server sent.
///
/// Everything a common server asks for is answered with the least it will accept:
/// progress and registration are acknowledged with `null`, a configuration query is
/// answered with the workspace's own `settings` object (or one `null` per item when
/// it declared none, so the server's defaults then apply), and an edit application is
/// refused, because a language server never rewrites files this node owns.
fn answer(
  method: &str,
  params: &Value,
  root_uri: &str,
  folder: &str,
  settings: Option<&Value>,
) -> Value {
  match method {
    "workspace/configuration" => {
      let items = params
        .get("items")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
      match settings {
        // One declaration configures every section the server asks about:
        // the file names a server, not the server's internal section tree.
        Some(settings) => Value::Array(vec![settings.clone(); items]),
        None => Value::Array(vec![Value::Null; items]),
      }
    }
    "workspace/workspaceFolders" => json!([{ "uri": root_uri, "name": folder }]),
    "workspace/applyEdit" => json!({ "applied": false }),
    _ => Value::Null,
  }
}

/// What this client tells a server it can do.
///
/// `versionSupport` is the load-bearing entry: it is what makes a server put the
/// document version into `publishDiagnostics`, and a diagnosis is only attached to
/// a version because of it. Full synchronisation is declared as the static
/// behaviour this session performs.
fn capabilities() -> lsp::ClientCapabilities {
  lsp::ClientCapabilities {
    general: Some(lsp::GeneralClientCapabilities {
      position_encodings: Some(vec![lsp::PositionEncodingKind::UTF16]),
      ..Default::default()
    }),
    workspace: Some(lsp::WorkspaceClientCapabilities {
      workspace_folders: Some(true),
      ..Default::default()
    }),
    window: Some(lsp::WindowClientCapabilities {
      work_done_progress: Some(true),
      ..Default::default()
    }),
    text_document: Some(lsp::TextDocumentClientCapabilities {
      synchronization: Some(lsp::TextDocumentSyncClientCapabilities {
        dynamic_registration: Some(false),
        did_save: Some(true),
        will_save: Some(false),
        ..Default::default()
      }),
      // Formatting is requested per mutation, never registered dynamically;
      // saying so is what makes a server include it in its capabilities.
      formatting: Some(lsp::DocumentFormattingClientCapabilities {
        dynamic_registration: Some(false),
      }),
      publish_diagnostics: Some(lsp::PublishDiagnosticsClientCapabilities {
        related_information: Some(true),
        tag_support: Some(lsp::TagSupport {
          value_set: vec![
            lsp::DiagnosticTag::UNNECESSARY,
            lsp::DiagnosticTag::DEPRECATED,
          ],
        }),
        version_support: Some(true),
        code_description_support: Some(true),
        data_support: Some(true),
      }),
      ..Default::default()
    }),
    ..Default::default()
  }
}

/// The `lsp_exited` notice payload: why this server no longer answers.
fn exited(reason: &'static str) -> serde_json::Map<String, Value> {
  serde_json::Map::from_iter([("reason".to_string(), Value::String(reason.to_string()))])
}

/// `lsp_unavailable` for a server that is gone.
pub(crate) fn unavailable(server: &str, reason: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::LspUnavailable,
    format!("language server {server} is not available"),
  )
  .with_data(json!({ "reason": reason, "server": server }))
}

/// `timeout` for a formatter that did not answer inside the budget it was given.
///
/// The write itself already landed, so this error travels in the result's `format`
/// field, never as the call's failure.
pub(crate) fn format_timeout(server: &str, timeout: Duration) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    format!(
      "language server {server} did not answer textDocument/formatting within {} ms",
      timeout.as_millis()
    ),
  )
  .with_data(json!({
      "reason": super::format::REASON_LSP_FORMAT_FAILED,
      "server": server,
      "timeout_ms": timeout.as_millis() as u64,
  }))
}

/// `upstream_error` for a formatter that answered with an error object.
pub(crate) fn format_error(server: &str, error: &ResponseError) -> ProtocolError {
  let mut failed = ProtocolError::new(
    ErrorCode::UpstreamError,
    format!(
      "language server {server} could not format this document: {}",
      error.message
    ),
  );
  let data = json!({
      "reason": super::format::REASON_LSP_FORMAT_FAILED,
      "server": server,
      "code": error.code,
  });
  failed.data = Some(data);
  failed
}

/// `timeout` for a navigation a server did not answer in its budget.
fn navigation_timeout(server: &str, navigation: Navigation, timeout: Duration) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    format!(
      "language server {server} did not answer {} within {} ms",
      navigation.method(),
      timeout.as_millis()
    ),
  )
  .with_data(json!({
      "reason": REASON_LSP_NAVIGATION_TIMEOUT,
      "server": server,
      "method": navigation.method(),
      "timeout_ms": timeout.as_millis() as u64,
  }))
}

/// `upstream_error` for a navigation a server answered with an error object.
fn navigation_error(server: &str, navigation: Navigation, error: &ResponseError) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!(
      "language server {server} refused {}: {}",
      navigation.method(),
      error.message
    ),
  )
  .with_data(json!({
      "reason": REASON_LSP_NAVIGATION_FAILED,
      "server": server,
      "method": navigation.method(),
      "code": error.code,
  }))
}

/// `data.reason` for a request a server answered with an error object.
pub(crate) const REASON_LSP_REQUEST_FAILED: &str = "lsp_request_failed";
/// `data.reason` for a request a server did not answer inside its budget.
pub(crate) const REASON_LSP_REQUEST_TIMEOUT: &str = "lsp_request_timeout";

/// `lsp_unavailable` for a server that was never handed this document.
fn not_tracking(server: &str, uri: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::LspUnavailable,
    format!("language server {server} does not hold this document"),
  )
  .with_data(json!({
      "reason": REASON_LSP_NOT_TRACKING,
      "server": server,
      "uri": uri,
  }))
}

#[cfg(test)]
mod tests;
