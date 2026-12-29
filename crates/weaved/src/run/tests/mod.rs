use std::time::Duration;

#[cfg(unix)]
use base64::Engine;
#[cfg(unix)]
use base64::engine::general_purpose::STANDARD;
use futures_util::{SinkExt, StreamExt};
use sigil_protocol::error::{REASON_ALREADY_EXISTS, REASON_STALE_VERSION};
use sigil_protocol::frame::{Cancel, Challenge, Heartbeat, Request, SigilToWeaved, Welcome};
use sigil_protocol::keys::PrivateKey;
use sigil_protocol::nonce::{NONCE_BYTES, Nonce};
use sigil_protocol::rpc::fs::{
  EntryKind, FsEditResult, FsReadResult, FsStatResult, FsWriteResult, ReadResolution,
  WriteOperation,
};
#[cfg(unix)]
use sigil_protocol::rpc::fs::{FsDeleteResult, FsImageResult, ImageMediaType};
#[cfg(unix)]
use sigil_protocol::rpc::job::{
  JobInfo, JobKillOutcome, JobKillResult, JobListResult, JobStatus, JobWaitResult,
};
#[cfg(unix)]
use sigil_protocol::rpc::methods::{
  METHOD_FS_DELETE, METHOD_FS_IMAGE, METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST,
  METHOD_JOB_WAIT, METHOD_RESULT_LIST, METHOD_RESULT_READ, METHOD_RESULT_RELEASE, METHOD_SHELL_RUN,
  METHOD_SHELL_START,
};
use sigil_protocol::rpc::methods::{
  METHOD_FS_EDIT, METHOD_FS_READ, METHOD_FS_STAT, METHOD_FS_WRITE, METHOD_MCP_LIST,
  METHOD_MCP_RELOAD, METHOD_NODE_PING, METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP,
  METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_IDENTITY, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN,
  METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS,
};
#[cfg(unix)]
use sigil_protocol::rpc::result::{
  IncompleteReason, ResultListResult, ResultReadResult, ResultReleaseResult,
};
use sigil_protocol::rpc::search::{SearchGlobResult, SearchGrepResult};
#[cfg(unix)]
use sigil_protocol::rpc::shared::{CONTINUATION_MARK, REASON_JOB_UNKNOWN};
#[cfg(unix)]
use sigil_protocol::rpc::shell::{ShellKind, ShellRunResult, ShellStartResult};
use sigil_protocol::rpc::workspace::{
  RequestBinding, WorkspaceIdentityResult, WorkspaceInfo, WorkspaceListResult, WorkspaceService,
  WorkspaceStatus,
};
use sigil_protocol::version::{
  CLOSE_REPLACED, HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use super::*;
use crate::config::Config;
use crate::exec::{StreamTask, Terminal};
use crate::identity::Identity;
use crate::shell::Shells;
use crate::test_support::{response, temp_dir};

mod fs;
mod hello;
#[cfg(unix)]
mod jobs;
mod link;
mod node_mcp;
mod reclaim;
mod requests;
mod search;
#[cfg(unix)]
mod shell;
#[cfg(any(target_os = "linux", windows))]
mod transfer;
mod workspace;

/// The public half is derived from the fixed test secret, so no test depends
/// on a hard-coded key vector.
fn matching_config() -> Config {
  let private_key =
    PrivateKey::parse("ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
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
    source: std::path::PathBuf::new(),
    node_mcp: Vec::new(),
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
    binding: None,
    deadline_ms,
  }
}

/// The backend the real `run` would build from this config, with a result
/// directory of its own.
fn backend_for(config: &Config) -> NodeBackend {
  let state = crate::test_support::temp_dir("run-state");
  let streams = crate::stream::open_store(config.streams.dir(&state), config.streams.limits())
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
  tokio::time::timeout(budget, attempt(config, &node, backend, None))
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
    self
      .inner
      .execute(request, &crate::observe::Watch::default())
  }

  fn stream(
    &self,
    task: StreamTask,
    link: crate::shell::LinkContext,
  ) -> Option<futures_util::future::BoxFuture<'static, Terminal>> {
    self.inner.stream(task, link)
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

/// One non-streaming request, answered immediately: every `workspace.*` call
/// and every `fs.*` call settles in a single frame.
async fn call(socket: &mut Server, id: &str, method: &str, params: serde_json::Value) -> Response {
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

/// The next answer plus any notices that arrived before it.
#[cfg(unix)]
async fn next_response_with_notices(
  socket: &mut Server,
) -> (Response, Vec<sigil_protocol::frame::Notify>) {
  let mut notices = Vec::new();
  loop {
    match next_frame(socket).await {
      WeavedToSigil::Notify(notify) => notices.push(notify),
      WeavedToSigil::Response(response) => return (response, notices),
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
) -> Result<WorkspaceInfo, sigil_protocol::error::ProtocolError> {
  decoded_call(socket, id, method, params).await
}

/// One non-streaming call, decoded into `T` on success and returned as the
/// error otherwise.
async fn decoded_call<T: serde::de::DeserializeOwned>(
  socket: &mut Server,
  id: &str,
  method: &str,
  params: serde_json::Value,
) -> Result<T, sigil_protocol::error::ProtocolError> {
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

// ---- shell.run ------------------------------------------------------

/// Send one `shell.run` request. `deadline_ms` is the transport budget the
/// sigil would derive from `timeout_ms + 5000`.
#[cfg(unix)]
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

#[cfg(unix)]
const SHELL_SUBMISSION: &str = "0123456789abcdef0123456789abcdef";

#[cfg(unix)]
async fn submitted_shell_run(
  socket: &mut Server,
  node_id: &str,
  id: &str,
  command: &str,
  workdir: &str,
  fresh: bool,
) {
  let mut request = request(
    id,
    METHOD_SHELL_RUN,
    serde_json::json!({
        "shell": "bash",
        "command": command,
        "workdir": workdir,
        "timeout_ms": 60_000,
        "fresh": fresh,
        "result_submission": SHELL_SUBMISSION,
    }),
    65_000,
  );
  request.binding = Some(RequestBinding {
    node_id: node_id.to_string(),
    workspace: None,
    registration: None,
  });
  send(socket, SigilToWeaved::Request(request)).await;
}

/// Exact matches do not depend on whether the result is in the selected page.
#[cfg(unix)]
async fn submitted_result(
  socket: &mut Server,
  node_id: &str,
  id: &str,
  agent: &str,
) -> Option<sigil_protocol::rpc::result::ResultInfo> {
  let mut request = request(
    id,
    METHOD_RESULT_LIST,
    serde_json::json!({ "selector": ["1-1"], "submissions": [SHELL_SUBMISSION] }),
    5_000,
  );
  request.agent = Some(agent.to_string());
  request.binding = Some(RequestBinding {
    node_id: node_id.to_string(),
    workspace: None,
    registration: None,
  });
  send(socket, SigilToWeaved::Request(request)).await;
  match next_response(socket).await {
    Response::Ok {
      id: answered,
      result,
    } => {
      assert_eq!(answered, id);
      let listed: ResultListResult = serde_json::from_value(result).expect("result list");
      listed.submissions?.remove(SHELL_SUBMISSION)
    }
    Response::Err { error, .. } => panic!("submission lookup failed: {error:?}"),
  }
}

#[cfg(unix)]
async fn retained_shell_output(socket: &mut Server, node_id: &str) -> ResultReadResult {
  for attempt in 0..100 {
    if let Some(retained) =
      submitted_result(socket, node_id, &format!("result-{attempt}"), "agent-7f3").await
    {
      return read_result(socket, "output", &retained.id, serde_json::json!(["raw"])).await;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  panic!("the interrupted writer did not seal the submitted result");
}

/// The same call bound to a named workspace: `workdir` is relative to that
/// workspace's root, and the field is present on the wire.
#[cfg(unix)]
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
#[cfg(unix)]
async fn read_result(
  socket: &mut Server,
  request_id: &str,
  id: &str,
  selector: serde_json::Value,
) -> ResultReadResult {
  decoded_call(
    socket,
    request_id,
    METHOD_RESULT_READ,
    serde_json::json!({ "id": id, "selector": selector }),
  )
  .await
  .expect("result.read")
}

/// Read frames until the terminal response for `id`.
///
/// A foreground result is one frame, so the event list a streaming method would
/// fill is empty here; the helper still asserts that every frame before the
/// answer names the request it belongs to.
#[cfg(unix)]
async fn settle(socket: &mut Server, id: &str) -> (Vec<sigil_protocol::frame::Event>, Response) {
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
#[cfg(unix)]
async fn quiet(socket: &mut Server, window_ms: u64) {
  assert!(
    tokio::time::timeout(Duration::from_millis(window_ms), socket.next())
      .await
      .is_err(),
    "the node must not send another frame"
  );
}
