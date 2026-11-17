//! One request out to the language server, whatever that request is.
//!
//! Every call this node makes after the handshake has the same life: wait for the
//! gate, ask the call whether it may be sent at all, check that the document was
//! handed to this session, hand the request to the session's runtime and wait on
//! this thread for its answer. What a wait can come to — an answer, a refusal, a
//! request that outlived its budget, a session that ended meanwhile — behaves
//! differently enough that the four arms stay here and nowhere else. What differs
//! between call kinds is a policy: [`Call`], implemented once per kind, and for the
//! three navigation methods one row of [`NAVIGATION`].

use std::sync::mpsc;
use std::time::{Duration, Instant};

use async_lsp::{Error as LspError, ResponseError, ServerSocket, lsp_types as lsp};
use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use tokio::time::timeout;

use super::{
  CodeAction, Definition, DocumentSymbol, ExecuteCommand, FormatAnswer, Formatting, HANDOVER,
  Hover, Implementation, Navigation, RAW_METHOD, REASON_LSP_EXITED, RawMethod, References,
  RenameRequest, Server, TypeDefinition, WillRenameFiles, WorkspaceSymbol, format_error,
  format_timeout, navigation_error, navigation_timeout, not_tracking, unavailable,
};

/// How one request's four possible outcomes become this call's answer.
///
/// One implementor per call kind; [`Server::exchange`] calls exactly one method per
/// arm, so an outcome is projected in one place for every request this client sends.
pub(super) trait Call {
  /// What the server answers, before projection. It travels back from the session's
  /// runtime over a channel, so it is `Send` and `'static` like any spawn result.
  type Wire: DeserializeOwned + Send + 'static;
  /// What this call returns to its own caller.
  type Answer;

  /// Per-call admission after nothing has been sent: capability checks live here,
  /// so `exchange` never learns what "formatting" means.
  fn admit(&self, capabilities: &Value) -> Admission<Self::Answer>;

  /// The document this call is about; `None` is a request that addresses no
  /// document, which `exchange` then sends without the "was it opened" check
  /// (`workspace/symbol` is the one such request today).
  fn uri(&self) -> Option<&str>;

  fn params(&self) -> Value;

  /// Hand the request to the session's runtime.
  ///
  /// The wire request lives in the implementation, not on this trait: three
  /// navigation methods answer the same shape through three different request
  /// types, and one boxed future is cheaper than a fourth dispatch layer. The
  /// future must be `'static`, because it is handed to the session's runtime, so it
  /// owns a cloned [`ServerSocket`] — one clone and one box per cross-process round
  /// trip is noise next to the round trip.
  fn send(
    &self,
    socket: &ServerSocket,
    params: Value,
  ) -> BoxFuture<'static, Result<Self::Wire, LspError>>;

  /// Per-call work that must run before the handshake wait. Only navigation answers
  /// here: a caller with no budget left is refused without touching the session.
  fn precheck(&self, _timeout: Duration) -> Option<ProtocolError> {
    None
  }

  fn answered(&self, wire: Self::Wire) -> Result<Self::Answer, ProtocolError>;
  fn refused(&self, error: &ResponseError) -> ProtocolError;
  fn timed_out(&self) -> ProtocolError;

  /// The "server never got this document" error. It is per call, not shared:
  /// navigation and formatting answer different `data.reason` today and both shapes
  /// are frozen.
  fn not_opened(&self) -> ProtocolError;
}

/// The only two shapes an admission can take.
pub(super) enum Admission<A> {
  /// Nothing was sent yet; the request may go out.
  Send,
  /// Answer without sending: `Ok(Unsupported)` or a per-call refusal.
  Early(Result<A, ProtocolError>),
}

/// The only place the handover is matched, for every call kind.
enum Reply<T> {
  /// The wire answered.
  Answered(T),
  /// The wire answered with an error object.
  Refused(ResponseError),
  /// The request is still in the session's map: the session must end.
  Silent,
  /// The session ended on its own while the request was out.
  Detached,
}

impl Server {
  /// One round trip: settle, admit, open-check, send, await, project.
  ///
  /// The four-arm `match` below is the single dispatch point this crate allows for
  /// request outcomes — the arms have different side effects, so they cannot be
  /// data. Any second copy of this match is a contract violation.
  pub(super) fn exchange<C: Call>(
    &self,
    call: C,
    timeout: Duration,
  ) -> Result<C::Answer, ProtocolError> {
    // A call with its own precondition is refused before the session is touched, so
    // a caller with no budget left is never charged a session.
    if let Some(refusal) = call.precheck(timeout) {
      return Err(refusal);
    }
    let deadline = Instant::now() + timeout;
    match self.gate.settle(deadline) {
      None => return Err(call.timed_out()),
      Some(None) => return Err(unavailable(&self.name, REASON_LSP_EXITED)),
      Some(Some(capabilities)) => match call.admit(&capabilities) {
        Admission::Early(answer) => return answer,
        Admission::Send => {}
      },
    }
    if let Some(uri) = call.uri()
      && !self.gate.opened(uri)
    {
      return Err(call.not_opened());
    }
    // The request's window is what is left of `deadline`: the time `settle` and
    // `admit` spent is charged to the same budget.
    let budget = deadline.saturating_duration_since(Instant::now());
    let reply = self.hand_over(call.send(&self.socket, call.params()), budget);
    match reply {
      Reply::Answered(wire) => call.answered(wire),
      Reply::Refused(error) => Err(call.refused(&error)),
      Reply::Silent => {
        self.end_now();
        Err(call.timed_out())
      }
      Reply::Detached => Err(unavailable(&self.name, REASON_LSP_EXITED)),
    }
  }

  /// Send one request on the session's runtime and wait for the answer on this
  /// thread. [`HANDOVER`] stays here, so no call kind can forget it.
  fn hand_over<T: Send + 'static>(
    &self,
    request: BoxFuture<'static, Result<T, LspError>>,
    budget: Duration,
  ) -> Reply<T> {
    let (reply, answer) = mpsc::channel();
    self.handle.spawn(async move {
      let outcome = timeout(budget, request).await;
      let _ = reply.send(outcome);
    });
    match answer.recv_timeout(budget + HANDOVER) {
      Ok(Ok(Ok(wire))) => Reply::Answered(wire),
      Ok(Ok(Err(LspError::Response(error)))) => Reply::Refused(error),
      // The request is still unanswered, either because its own budget expired or
      // because the task that carried it never reported back. The session's loop
      // would keep it, so this end of life takes the request with it.
      Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Timeout) => Reply::Silent,
      // A session that stopped between the request and its answer, or a request
      // task dropped with its runtime without answering.
      Ok(Ok(Err(_))) | Err(mpsc::RecvTimeoutError::Disconnected) => Reply::Detached,
    }
  }
}

/// One navigation method: its wire spelling and how one request of it is sent.
type Dispatch = fn(&ServerSocket, Value) -> BoxFuture<'static, Result<Value, LspError>>;

struct NavRow {
  wire: &'static str,
  /// `references` carries `context`; the others take no extra parameters.
  extra: bool,
  send: Dispatch,
}

static NAVIGATION: [NavRow; 5] = [
  NavRow {
    wire: <Definition as lsp::request::Request>::METHOD,
    extra: false,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<Definition>(params).await })
    },
  },
  NavRow {
    wire: <References as lsp::request::Request>::METHOD,
    extra: true,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<References>(params).await })
    },
  },
  NavRow {
    wire: <Hover as lsp::request::Request>::METHOD,
    extra: false,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<Hover>(params).await })
    },
  },
  NavRow {
    wire: <Implementation as lsp::request::Request>::METHOD,
    extra: false,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<Implementation>(params).await })
    },
  },
  NavRow {
    wire: <TypeDefinition as lsp::request::Request>::METHOD,
    extra: false,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<TypeDefinition>(params).await })
    },
  },
];

// `Navigation::row` indexes the table by the enum's discriminant, so the declaration
// order of `Navigation` is this table's order. Reordering either side fails here.
const _: () = {
  assert!(Navigation::Definition as usize == 0);
  assert!(Navigation::References as usize == 1);
  assert!(Navigation::Hover as usize == 2);
  assert!(Navigation::Implementation as usize == 3);
  assert!(Navigation::TypeDefinition as usize == 4);
};

impl Navigation {
  fn row(self) -> &'static NavRow {
    &NAVIGATION[self as usize]
  }

  /// The LSP method name, taken from the request type so it is spelled once.
  pub(crate) fn method(self) -> &'static str {
    self.row().wire
  }
}

/// The [`Call`] for all three navigation methods: everything that differs is a table
/// row, so this implementation has no branch on the navigation kind.
pub(super) struct NavigationCall<'a> {
  pub(super) navigation: Navigation,
  pub(super) uri: &'a str,
  /// The position object (UTF-16, 0-based), as the caller spelled it.
  pub(super) position: Value,
  /// Merged into the request's parameters only where the row says so.
  pub(super) extra: Value,
  pub(super) timeout: Duration,
  /// The server's name, for the errors this call answers itself.
  pub(super) server: &'a str,
}

impl Call for NavigationCall<'_> {
  type Wire = Value;
  type Answer = Value;

  /// Navigation needs no capability beyond the handshake.
  fn admit(&self, _capabilities: &Value) -> Admission<Value> {
    Admission::Send
  }

  fn uri(&self) -> Option<&str> {
    Some(self.uri)
  }

  fn params(&self) -> Value {
    let mut params = json!({
        "textDocument": { "uri": self.uri },
        "position": self.position,
    });
    // `references` carries its `context` here; the other methods take no extra.
    if self.navigation.row().extra
      && let (Value::Object(params), Value::Object(extra)) = (&mut params, &self.extra)
    {
      for (key, value) in extra {
        params.insert(key.clone(), value.clone());
      }
    }
    params
  }

  fn send(
    &self,
    socket: &ServerSocket,
    params: Value,
  ) -> BoxFuture<'static, Result<Value, LspError>> {
    (self.navigation.row().send)(socket, params)
  }

  /// A caller with no budget left must not be charged a session: the request would
  /// be sent and abandoned, and this end of life would take the server down for a
  /// deadline that had already expired.
  fn precheck(&self, timeout: Duration) -> Option<ProtocolError> {
    timeout.is_zero().then(|| self.timed_out())
  }

  fn answered(&self, wire: Value) -> Result<Value, ProtocolError> {
    Ok(wire)
  }

  fn refused(&self, error: &ResponseError) -> ProtocolError {
    navigation_error(self.server, self.navigation, error)
  }

  fn timed_out(&self) -> ProtocolError {
    navigation_timeout(self.server, self.navigation, self.timeout)
  }

  fn not_opened(&self) -> ProtocolError {
    not_tracking(self.server, self.uri)
  }
}

/// The [`Call`] for one formatting pass over a document the caller just queued.
pub(super) struct FormatCall<'a> {
  pub(super) uri: String,
  pub(super) options: Value,
  pub(super) timeout: Duration,
  /// The server's name, for the errors this call answers itself.
  pub(super) server: &'a str,
}

impl Call for FormatCall<'_> {
  type Wire = Value;
  type Answer = FormatAnswer;

  /// Nothing may be sent to a server that never claimed it could format; it is not
  /// a failure, and the caller may ask the next one.
  fn admit(&self, capabilities: &Value) -> Admission<FormatAnswer> {
    if supports_formatting(capabilities) {
      Admission::Send
    } else {
      Admission::Early(Ok(FormatAnswer::Unsupported))
    }
  }

  fn uri(&self) -> Option<&str> {
    Some(&self.uri)
  }

  fn params(&self) -> Value {
    json!({ "textDocument": { "uri": self.uri }, "options": self.options })
  }

  fn send(
    &self,
    socket: &ServerSocket,
    params: Value,
  ) -> BoxFuture<'static, Result<Value, LspError>> {
    let socket = socket.clone();
    Box::pin(async move { socket.request::<Formatting>(params).await })
  }

  fn answered(&self, wire: Value) -> Result<FormatAnswer, ProtocolError> {
    Ok(FormatAnswer::Edits(wire))
  }

  fn refused(&self, error: &ResponseError) -> ProtocolError {
    format_error(self.server, error)
  }

  fn timed_out(&self) -> ProtocolError {
    format_timeout(self.server, self.timeout)
  }

  /// A session that was never handed this document answers with the same
  /// `lsp_unavailable` a stopped one does, spelled for a formatter.
  fn not_opened(&self) -> ProtocolError {
    ProtocolError::new(
      ErrorCode::LspUnavailable,
      format!(
        "language server {} has not been given this document",
        self.server
      ),
    )
    .with_data(json!({
        "reason": REASON_LSP_EXITED,
        "server": self.server,
        "uri": self.uri,
    }))
  }
}

/// Whether a server's answer advertised a document formatter.
///
/// `documentFormattingProvider` is either a boolean or an options object; either is
/// a yes. Anything else — including a server that never answered a handshake — is a
/// no, and the caller moves on to the next entry rather than asking.
fn supports_formatting(capabilities: &Value) -> bool {
  matches!(
    capabilities.get("documentFormattingProvider"),
    Some(Value::Bool(true)) | Some(Value::Object(_))
  )
}

/// One request whose method this crate names itself, or the caller's own method.
///
/// The rows are a table for the same reason the navigation rows are: sending one
/// request is one line, and a second `match` over request kinds would be a second
/// place to keep the wire spellings right. [`Direct::Raw`] is the one row whose
/// wire spelling is not a constant — [`RawCall`] carries the caller's name for
/// errors, and [`RawLane`] puts it into the frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Direct {
  Implementation,
  TypeDefinition,
  DocumentSymbol,
  WorkspaceSymbol,
  CodeAction,
  Rename,
  WillRenameFiles,
  ExecuteCommand,
  Raw,
}

type DirectDispatch = fn(&ServerSocket, Value) -> BoxFuture<'static, Result<Value, LspError>>;

struct DirectRow {
  wire: &'static str,
  send: DirectDispatch,
}

static DIRECT: [DirectRow; 9] = [
  DirectRow {
    wire: <Implementation as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<Implementation>(params).await })
    },
  },
  DirectRow {
    wire: <TypeDefinition as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<TypeDefinition>(params).await })
    },
  },
  DirectRow {
    wire: <DocumentSymbol as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<DocumentSymbol>(params).await })
    },
  },
  DirectRow {
    wire: <WorkspaceSymbol as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<WorkspaceSymbol>(params).await })
    },
  },
  DirectRow {
    wire: <CodeAction as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<CodeAction>(params).await })
    },
  },
  DirectRow {
    wire: <RenameRequest as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<RenameRequest>(params).await })
    },
  },
  DirectRow {
    wire: <WillRenameFiles as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<WillRenameFiles>(params).await })
    },
  },
  DirectRow {
    wire: <ExecuteCommand as lsp::request::Request>::METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<ExecuteCommand>(params).await })
    },
  },
  DirectRow {
    wire: RAW_METHOD,
    send: |socket, params| {
      let socket = socket.clone();
      Box::pin(async move { socket.request::<RawMethod>(params).await })
    },
  },
];

// The same invariant the navigation table keeps: `Direct::row` indexes by
// discriminant, so the declaration order and the table order must agree.
const _: () = {
  assert!(Direct::Implementation as usize == 0);
  assert!(Direct::TypeDefinition as usize == 1);
  assert!(Direct::DocumentSymbol as usize == 2);
  assert!(Direct::WorkspaceSymbol as usize == 3);
  assert!(Direct::CodeAction as usize == 4);
  assert!(Direct::Rename as usize == 5);
  assert!(Direct::WillRenameFiles as usize == 6);
  assert!(Direct::ExecuteCommand as usize == 7);
  assert!(Direct::Raw as usize == 8);
};

impl Direct {
  fn row(self) -> &'static DirectRow {
    &DIRECT[self as usize]
  }

  /// The method this row sends, for a caller that keeps the name it asked for.
  pub(super) fn wire(self) -> &'static str {
    self.row().wire
  }
}

/// The [`Call`] for every request that is not a navigation or a formatting pass.
pub(super) struct DirectCall<'a> {
  pub(super) method: Direct,
  /// The method name reported in errors: the row's own, or the caller's for a raw
  /// request.
  pub(super) wire: String,
  /// The document this request is about, or `None` for a workspace-wide one.
  pub(super) uri: Option<String>,
  pub(super) params: Value,
  pub(super) timeout: Duration,
  pub(super) server: &'a str,
}

impl Call for DirectCall<'_> {
  type Wire = Value;
  type Answer = Value;

  /// No capability gate: a server that does not implement a method answers with
  /// its own error, and reporting that as this server's entry is more honest than
  /// this client pretending to know what every extension advertises.
  fn admit(&self, _capabilities: &Value) -> Admission<Value> {
    Admission::Send
  }

  fn uri(&self) -> Option<&str> {
    self.uri.as_deref()
  }

  /// The parameters this request puts on the wire.
  ///
  /// A raw request is the one call whose method name is decided at run time, so it
  /// travels as [`RAW_METHOD`] with the name and the caller's own parameters in one
  /// envelope; [`RawLane`] turns that envelope into the frame the server sees. Every
  /// other call sends its parameters as they are. A raw payload of `null` is the
  /// caller's parameters as they stand: the lane keeps it as `params: null`, while a
  /// caller that gave no payload has had parameters built for it before reaching
  /// this point.
  fn params(&self) -> Value {
    match self.method {
      Direct::Raw => json!({ "method": self.wire, "params": self.params }),
      _ => self.params.clone(),
    }
  }

  fn send(
    &self,
    socket: &ServerSocket,
    params: Value,
  ) -> BoxFuture<'static, Result<Value, LspError>> {
    (self.method.row().send)(socket, params)
  }

  fn precheck(&self, timeout: Duration) -> Option<ProtocolError> {
    timeout.is_zero().then(|| self.timed_out())
  }

  fn answered(&self, wire: Value) -> Result<Value, ProtocolError> {
    Ok(wire)
  }

  fn refused(&self, error: &ResponseError) -> ProtocolError {
    ProtocolError::new(
      ErrorCode::UpstreamError,
      format!(
        "language server {} refused {}: {}",
        self.server, self.wire, error.message
      ),
    )
    .with_data(json!({
        "reason": super::REASON_LSP_REQUEST_FAILED,
        "server": self.server,
        "method": self.wire,
        "code": error.code,
    }))
  }

  fn timed_out(&self) -> ProtocolError {
    ProtocolError::new(
      ErrorCode::Timeout,
      format!(
        "language server {} did not answer {} within {} ms",
        self.server,
        self.wire,
        self.timeout.as_millis()
      ),
    )
    .with_data(json!({
        "reason": super::REASON_LSP_REQUEST_TIMEOUT,
        "server": self.server,
        "method": self.wire,
        "timeout_ms": self.timeout.as_millis() as u64,
    }))
  }

  fn not_opened(&self) -> ProtocolError {
    match &self.uri {
      Some(uri) => not_tracking(self.server, uri),
      None => unavailable(self.server, REASON_LSP_EXITED),
    }
  }
}
