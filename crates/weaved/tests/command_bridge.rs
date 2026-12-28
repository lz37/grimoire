#![cfg(unix)]

use std::fs;
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sigil_protocol::error::ErrorCode;
use sigil_protocol::frame::{
  Challenge, Heartbeat, NOTIFY_COMMAND_CANCELLED, NOTIFY_COMMAND_CHANNEL_CLOSED,
  NOTIFY_COMMAND_REQUEST, Request, Response, SigilToWeaved, WeavedToSigil, Welcome,
};
use sigil_protocol::nonce::{NONCE_BYTES, Nonce};
use sigil_protocol::rpc::command::{
  CAPABILITY_COMMAND_BRIDGE, CommandCancelled, CommandChannelClosed, CommandReplyParams,
  CommandRequest,
};
use sigil_protocol::rpc::methods::{
  METHOD_COMMAND_REPLY, METHOD_COMMAND_REVOKE, METHOD_JOB_KILL, METHOD_SHELL_RUN,
  METHOD_SHELL_START,
};
use sigil_protocol::rpc::shell::ShellRunResult;
use sigil_protocol::version::{CLOSE_REPLACED, PROTOCOL_VERSION};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::{WebSocketStream, accept_async};

const WEAVED: &str = env!("CARGO_BIN_EXE_weaved");
const DEADLINE: Duration = Duration::from_secs(5);
const SOCKET_ENV: &str = "TARGETCALL_SOCKET";
const ALIAS: &str = "\u{5de5}\u{5177}";

#[tokio::test]
async fn killing_a_live_job_closes_its_command_channel_without_a_reply() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  peer
    .request(
      "start",
      METHOD_SHELL_START,
      json!({
        "shell": "bash", "workdir": node.root.0,
        "command": "weaved_c1_test_lookup --help; exit $?",
        "commands": { "channel": "kill-on-this-link", "names": ["weaved_c1_test_lookup"] },
      }),
    )
    .await;
  let job = peer.ok("start").await["id"].as_str().unwrap().to_string();
  let command: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  peer
    .request("kill", METHOD_JOB_KILL, json!({ "id": job }))
    .await;
  assert_eq!(peer.ok("kill").await["outcome"], "cancellation-requested");
  let closed: CommandChannelClosed = peer.notice(NOTIFY_COMMAND_CHANNEL_CLOSED).await;
  assert_eq!(closed.channel, command.channel);
  let late = peer.reply("late", &command, "not delivered", "", 0).await;
  assert!(matches!(late, Response::Err { error, .. } if error.code == ErrorCode::Gone));
  node.stop(peer).await;
}

struct Root(PathBuf);

impl Drop for Root {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}

struct Node {
  child: Child,
  listener: TcpListener,
  root: Root,
}

impl Node {
  async fn spawn() -> Self {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = Root(std::env::temp_dir().join(format!("c1-{}", uuid::Uuid::new_v4().simple())));
    fs::create_dir(&root.0).unwrap();
    let settings = root.0.join("weaved.toml");
    fs::write(
      &settings,
      format!(
        "name = 'bridge'\nglobal_shell = true\nsigil = 'ws://{}/sigil'\n",
        listener.local_addr().unwrap(),
      ),
    )
    .unwrap();
    let long_temp = root.0.join("long".repeat(25));
    fs::create_dir(&long_temp).unwrap();
    let bin = root.0.join("bin");
    fs::create_dir(&bin).unwrap();
    let system = bin.join("targetcall");
    fs::write(&system, "printf 'system-targetcall\\n'\n").unwrap();
    fs::set_permissions(system, fs::Permissions::from_mode(0o700)).unwrap();
    symlink(WEAVED, bin.join("weaved-dev")).unwrap();
    // Keep unrelated executables, including any legacy CLI, off the test PATH.
    let path = std::env::var_os("PATH").unwrap_or_default();
    for name in ["bash", "cat", "mkfifo", "sleep"] {
      let executable = std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|candidate| {
          fs::metadata(candidate)
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        })
        .unwrap_or_else(|| panic!("{name} must be on the test PATH"));
      symlink(fs::canonicalize(executable).unwrap(), bin.join(name)).unwrap();
    }
    let child = Command::new(WEAVED)
      .arg("--config")
      .arg(settings)
      .arg("--state-dir")
      .arg(root.0.join("state"))
      .env("PATH", bin)
      .env("TMPDIR", long_temp)
      .env("COMMAND_TEST_SECRET", "not-for-the-shell")
      .stdin(Stdio::null())
      .kill_on_drop(true)
      .spawn()
      .unwrap();
    Self {
      child,
      listener,
      root,
    }
  }

  async fn link(&self) -> Peer {
    let (tcp, _) = timeout(DEADLINE, self.listener.accept())
      .await
      .unwrap()
      .unwrap();
    let mut peer = Peer {
      socket: accept_async(tcp).await.unwrap(),
      backlog: Vec::new(),
    };
    let WeavedToSigil::Hello(hello) = peer.next(|_| true).await else {
      panic!("missing hello")
    };
    assert!(
      hello
        .capabilities
        .iter()
        .any(|capability| capability == CAPABILITY_COMMAND_BRIDGE)
    );
    peer
      .send(SigilToWeaved::Challenge(Challenge {
        nonce: Nonce::from_bytes([3; NONCE_BYTES]),
      }))
      .await;
    assert!(matches!(peer.next(|_| true).await, WeavedToSigil::Auth(_)));
    peer
      .send(SigilToWeaved::Welcome(Welcome {
        node_id: hello.node_id,
        protocol_version: PROTOCOL_VERSION.to_string(),
        heartbeat: Heartbeat {
          ping_interval_ms: 20_000,
          pong_timeout_ms: 45_000,
        },
      }))
      .await;
    peer
  }

  async fn stop(mut self, mut peer: Peer) {
    peer
      .socket
      .close(Some(CloseFrame {
        code: CLOSE_REPLACED.into(),
        reason: "test done".into(),
      }))
      .await
      .unwrap();
    assert!(
      timeout(DEADLINE, self.child.wait())
        .await
        .unwrap()
        .unwrap()
        .success()
    );
  }
}

struct Peer {
  socket: WebSocketStream<TcpStream>,
  backlog: Vec<WeavedToSigil>,
}

impl Peer {
  async fn send(&mut self, frame: SigilToWeaved) {
    self
      .socket
      .send(Message::text(serde_json::to_string(&frame).unwrap()))
      .await
      .unwrap();
  }

  async fn request(&mut self, id: &str, method: &str, params: Value) {
    self
      .send(SigilToWeaved::Request(Request {
        id: id.to_string(),
        method: method.to_string(),
        params,
        deadline_ms: 10_000,
        agent: Some("shell-owner".to_string()),
        session: None,
        binding: None,
      }))
      .await;
  }

  async fn next(&mut self, matches: impl Fn(&WeavedToSigil) -> bool) -> WeavedToSigil {
    if let Some(index) = self.backlog.iter().position(&matches) {
      return self.backlog.remove(index);
    }
    timeout(DEADLINE, async {
      loop {
        let frame: WeavedToSigil = serde_json::from_str(
          &self
            .socket
            .next()
            .await
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
        )
        .unwrap();
        if matches(&frame) {
          return frame;
        }
        self.backlog.push(frame);
      }
    })
    .await
    .expect("matching wire frame")
  }

  async fn notice<T: serde::de::DeserializeOwned>(&mut self, kind: &str) -> T {
    let WeavedToSigil::Notify(notice) = self
      .next(|frame| matches!(frame, WeavedToSigil::Notify(notice) if notice.kind == kind))
      .await
    else {
      unreachable!()
    };
    serde_json::from_value(notice.data).unwrap()
  }

  async fn response(&mut self, id: &str) -> Response {
    let WeavedToSigil::Response(response) = self
      .next(|frame| matches!(frame, WeavedToSigil::Response(response) if response.id() == id))
      .await
    else {
      unreachable!()
    };
    response
  }

  async fn ok(&mut self, id: &str) -> Value {
    match self.response(id).await {
      Response::Ok { result, .. } => result,
      failure => panic!("{id}: {failure:?}"),
    }
  }

  async fn reply(
    &mut self,
    id: &str,
    invocation: &CommandRequest,
    stdout: &str,
    stderr: &str,
    exit_code: u8,
  ) -> Response {
    self
      .request(
        id,
        METHOD_COMMAND_REPLY,
        serde_json::to_value(CommandReplyParams {
          channel: invocation.channel.clone(),
          id: invocation.id.clone(),
          stdout: stdout.to_string(),
          stderr: stderr.to_string(),
          exit_code,
        })
        .unwrap(),
      )
      .await;
    self.response(id).await
  }
}

#[tokio::test]
async fn routes_parallel_cli_inputs_without_shadowing_system_targetcall() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  fs::write(node.root.0.join("request.json"), "{\"file\":true}\n").unwrap();
  let command = format!(
    r#"
    targetcall
    test -z "${{COMMAND_TEST_SECRET+x}}" || exit 90
    test -z "${{TOOLCALL_BIN+x}}" || exit 93
    test -z "${{TOOLCALL_SOCKET+x}}" || exit 94
    weaved-dev --version >/dev/null || exit 91
    if command -v grim >/dev/null; then exit 92; fi
    printf '%s' "$TARGETCALL_SOCKET" > endpoint
    "$TARGETCALL_BIN" lsp request --json @request.json > first &
    a=$!
    printf '%s' '{{"pipe":true}}' | {ALIAS} --json -j - > second &
    b=$!
    wait "$a"; code_a=$?
    wait "$b"; code_b=$?
    PATH="${{TARGETCALL_BIN%/*}}" targetcall lsp request --path @literal
    "$TARGETCALL_BIN" --json mcp global server @tool --help
    cat first second
    printf '%s:%s\n' "$code_a" "$code_b"
  "#
  );
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "command": command, "timeout_ms": 6000,
        "program_bytes": 4096,
        "commands": { "channel": "opaque-foreground", "names": [ALIAS] },
      }),
    )
    .await;
  let one: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  let two: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(one.id, "0");
  assert_eq!(two.id, "1");
  let (file, stdin) = if one.command == "targetcall" {
    (&one, &two)
  } else {
    (&two, &one)
  };
  assert_eq!(file.command, "targetcall");
  assert_eq!(
    file.args,
    ["lsp", "request", "--json", "-j", "{\"file\":true}\n"]
  );
  assert_eq!(stdin.command, ALIAS);
  assert_eq!(stdin.args, ["--json", "-j", "{\"pipe\":true}"]);
  let socket = fs::read_to_string(node.root.0.join("endpoint")).unwrap();
  assert!(!socket.contains("opaque-foreground"));
  let applet = std::path::Path::new(&socket)
    .parent()
    .unwrap()
    .join("bin/targetcall");
  let foreign = timeout(
    DEADLINE,
    Command::new(applet)
      .arg("--help")
      .env(SOCKET_ENV, &socket)
      .kill_on_drop(true)
      .output(),
  )
  .await
  .unwrap()
  .unwrap();
  assert!(
    !foreign.status.success(),
    "an unrelated process cannot borrow the socket"
  );

  for (request, id, text, stderr, status) in [
    (
      &two,
      "second",
      if two.command == "targetcall" {
        "file\n"
      } else {
        "pipe\n"
      },
      "",
      if two.command == "targetcall" { 0 } else { 7 },
    ),
    (
      &one,
      "first",
      if one.command == "targetcall" {
        "file\n"
      } else {
        "pipe\n"
      },
      "",
      if one.command == "targetcall" { 0 } else { 7 },
    ),
  ] {
    assert!(
      matches!(peer.reply(id, request, text, stderr, status).await, Response::Ok { result, .. } if result == json!({}))
    );
  }
  let duplicate = peer.reply("duplicate", &two, "duplicate!", "", 0).await;
  assert!(matches!(duplicate, Response::Err { error, .. } if error.code == ErrorCode::Gone));
  let literal: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(literal.args, ["lsp", "request", "--path", "@literal"]);
  assert!(matches!(
    peer
      .reply("literal", &literal, "literal\n", "diagnostic\n", 0)
      .await,
    Response::Ok { .. }
  ));
  let original: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(
    original.args,
    ["--json", "mcp", "global", "server", "@tool", "--help"]
  );
  assert!(matches!(
    peer.reply("help", &original, "", "", 0).await,
    Response::Ok { .. }
  ));
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  let data = result.program.unwrap().value.unwrap();
  assert_eq!(
    data["stdout"],
    "system-targetcall\nliteral\nfile\npipe\n0:7\n"
  );
  assert_eq!(data["stderr"], "diagnostic\n");
  let close: CommandChannelClosed = peer.notice(NOTIFY_COMMAND_CHANNEL_CLOSED).await;
  assert_eq!(close.channel, one.channel);
  timeout(DEADLINE, async {
    while std::path::Path::new(&socket).exists() {
      sleep(Duration::from_millis(5)).await;
    }
  })
  .await
  .unwrap();
  node.stop(peer).await;
}

#[tokio::test]
async fn delayed_inputs_do_not_occupy_the_slots_their_producer_needs() {
  const CONSUMERS: usize = 16;
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  let command = format!(
    r#"
    for ((i=0; i<{CONSUMERS}; i++)); do
      mkfifo "input-$i" || exit 90
      weaved_c1_test_lookup "@input-$i" &
    done
    while [ ! -e release ]; do sleep .01; done
    weaved_c1_test_lookup --producer || exit 91
    wait
  "#
  );
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "command": command, "timeout_ms": 4000,
        "program_bytes": 4096,
        "commands": { "channel": "input-order", "names": ["weaved_c1_test_lookup"] },
      }),
    )
    .await;
  // A successful nonblocking write-open witnesses a reader waiting on each
  // FIFO. Until its writer closes, none of the consumers can finish parsing.
  let writers = timeout(DEADLINE, async {
    let mut writers = Vec::with_capacity(CONSUMERS);
    for index in 0..CONSUMERS {
      let path = node.root.0.join(format!("input-{index}"));
      loop {
        match fs::OpenOptions::new()
          .write(true)
          .custom_flags(libc::O_NONBLOCK)
          .open(&path)
        {
          Ok(file) => {
            writers.push(file);
            break;
          }
          Err(error)
            if error.kind() == ErrorKind::NotFound || error.raw_os_error() == Some(libc::ENXIO) =>
          {
            sleep(Duration::from_millis(5)).await;
          }
          Err(error) => panic!("cannot open consumer FIFO: {error}"),
        }
      }
    }
    writers
  })
  .await
  .expect("every input consumer reached its FIFO");
  fs::write(node.root.0.join("release"), "").unwrap();
  let producer: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(producer.args, ["--producer"]);
  assert!(matches!(
    peer.reply("producer", &producer, "", "", 0).await,
    Response::Ok { .. }
  ));
  for mut file in writers {
    file.write_all(b"{}").unwrap();
  }
  for index in 0..CONSUMERS {
    let consumer: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
    assert_eq!(consumer.args, ["-j", "{}"]);
    assert!(matches!(
      peer
        .reply(&format!("consumer-{index}"), &consumer, "ok\n", "", 0)
        .await,
      Response::Ok { .. }
    ));
  }
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(
    result.program.unwrap().value.unwrap()["stdout"],
    "ok\n".repeat(CONSUMERS)
  );
  node.stop(peer).await;
}

#[tokio::test]
async fn local_cli_disconnect_cancels_only_its_own_invocation() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  peer.request("shell", METHOD_SHELL_RUN, json!({
    "shell": "bash", "workdir": node.root.0, "timeout_ms": 6000,
    "command": "weaved_c1_test_lookup --help & cli=$!; while [ ! -e release ]; do sleep .01; done; kill \"$cli\"; wait \"$cli\"; weaved_c1_test_lookup --help",
    "program_bytes": 4096,
    "commands": { "channel": "cancel-one-client", "names": ["weaved_c1_test_lookup"] },
  })).await;
  let first: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  fs::write(node.root.0.join("release"), "").unwrap();
  let cancel: CommandCancelled = peer.notice(NOTIFY_COMMAND_CANCELLED).await;
  assert_eq!(cancel.id, first.id);
  assert_eq!(cancel.channel, first.channel);
  let second: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_ne!(second.id, first.id);
  assert!(matches!(
    peer.reply("good", &second, "done\n", "", 0).await,
    Response::Ok { .. }
  ));
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(result.program.unwrap().value.unwrap()["stdout"], "done\n");
  node.stop(peer).await;
}

#[tokio::test]
async fn authenticated_revoke_stops_command_calls_but_not_the_background_shell() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  peer
    .request(
      "start",
      METHOD_SHELL_START,
      json!({
        "shell": "bash", "workdir": node.root.0,
        "command": "weaved_c1_test_lookup --help; a=$?; weaved_c1_test_lookup --help; b=$?; printf '%s:%s' \"$a\" \"$b\" > done",
        "commands": { "channel": "revocable", "names": ["weaved_c1_test_lookup"] },
      }),
    )
    .await;
  peer.ok("start").await;
  let invocation: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  peer
    .request(
      "revoke",
      METHOD_COMMAND_REVOKE,
      json!({ "channel": invocation.channel }),
    )
    .await;
  assert_eq!(peer.ok("revoke").await, json!({}));
  let closed: CommandChannelClosed = peer.notice(NOTIFY_COMMAND_CHANNEL_CLOSED).await;
  assert_eq!(closed.channel, invocation.channel);
  timeout(DEADLINE, async {
    let path = node.root.0.join("done");
    loop {
      if let Ok(data) = fs::read_to_string(&path)
        && data.len() >= 3
      {
        assert!(matches!(data.as_str(), "1:1" | "1:127"));
        break;
      }
      sleep(Duration::from_millis(5)).await;
    }
  })
  .await
  .expect("the job continues after its pending and future CLI calls fail");
  node.stop(peer).await;
}

#[tokio::test]
async fn revoking_a_background_channel_before_use_keeps_the_job_running() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  peer.request("start", METHOD_SHELL_START, json!({
    "shell": "bash", "workdir": node.root.0,
    "command": "for ((i=0; i<400; i++)); do [ -e release ] && break; sleep .01; done; [ -e release ] || exit 90; weaved_c1_test_lookup --help; test \"$?\" -ne 0 && printf expired > done",
    "commands": { "channel": "never-used", "names": ["weaved_c1_test_lookup"] },
  })).await;
  // Do not wait for the start response: revocation must also fence a start
  // whose registered job id has not reached the host yet.
  peer
    .request(
      "revoke",
      METHOD_COMMAND_REVOKE,
      json!({ "channel": "never-used" }),
    )
    .await;
  assert_eq!(peer.ok("revoke").await, json!({}));
  peer.ok("start").await;
  let closed: CommandChannelClosed = peer.notice(NOTIFY_COMMAND_CHANNEL_CLOSED).await;
  assert_eq!(closed.channel, "never-used");
  fs::write(node.root.0.join("release"), "").unwrap();
  timeout(DEADLINE, async {
    let path = node.root.0.join("done");
    while !fs::read(&path).is_ok_and(|data| data == b"expired") {
      sleep(Duration::from_millis(5)).await;
    }
  })
  .await
  .expect("the revoked channel is never reactivated, and the job continues");
  node.stop(peer).await;
}

#[tokio::test]
async fn reconnect_does_not_resume_a_background_commands_channel() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  peer
    .request(
      "start",
      METHOD_SHELL_START,
      json!({
        "shell": "bash", "workdir": node.root.0,
        "command": "weaved_c1_test_lookup --help; printf '%s' \"$?\" > expired; sleep 5",
        "commands": { "channel": "opaque-background", "names": ["weaved_c1_test_lookup"] },
      }),
    )
    .await;
  let job = peer.ok("start").await["id"].as_str().unwrap().to_string();
  let invocation: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(invocation.command, "weaved_c1_test_lookup");
  drop(peer);

  let mut peer = node.link().await;
  let result = peer
    .reply("late", &invocation, "must not be delivered", "", 0)
    .await;
  assert!(matches!(result, Response::Err { error, .. } if error.code == ErrorCode::Gone));
  let expired = node.root.0.join("expired");
  timeout(DEADLINE, async {
    loop {
      if fs::read(&expired).is_ok_and(|data| data == b"1") {
        break;
      }
      sleep(Duration::from_millis(5)).await;
    }
  })
  .await
  .expect("the background shell continued after its command failed closed");
  peer
    .request("kill", METHOD_JOB_KILL, json!({ "id": job }))
    .await;
  assert_eq!(peer.ok("kill").await["outcome"], "cancellation-requested");
  node.stop(peer).await;
}

fn write_shadow(node: &Node, name: &str, output: &str) {
  let path = node.root.0.join("bin").join(name);
  fs::write(&path, format!("printf '{output}\\n'\n")).unwrap();
  fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

async fn answer_request(peer: &mut Peer, id: &str, command: &str, path: &str, stdout: &str) {
  let request: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
  assert_eq!(request.command, command);
  assert_eq!(request.args, ["lsp", "request", "--path", path]);
  assert!(matches!(
    peer.reply(id, &request, stdout, "", 0).await,
    Response::Ok { .. }
  ));
}

#[tokio::test]
async fn fixed_aliases_and_absolute_path_each_route_one_request() {
  let node = Node::spawn().await;
  fs::remove_file(node.root.0.join("bin/targetcall")).unwrap();
  let mut peer = node.link().await;
  let command = r#"
    targetcall lsp request --path one
    __targetcall lsp request --path two
    tgtcl lsp request --path three
    "$TARGETCALL_BIN" lsp request --path four
    __targetcall lsp request --path fail; printf 'fail:%s\n' "$?"
  "#;
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "command": command, "timeout_ms": 6000,
        "program_bytes": 4096,
        "commands": { "channel": "fixed-entries", "names": [] },
      }),
    )
    .await;
  for (command, path, status) in [
    ("targetcall", "one", 0),
    ("__targetcall", "two", 0),
    ("tgtcl", "three", 0),
    ("targetcall", "four", 0),
    ("__targetcall", "fail", 7),
  ] {
    let request: CommandRequest = peer.notice(NOTIFY_COMMAND_REQUEST).await;
    assert_eq!(request.command, command);
    assert_eq!(request.args, ["lsp", "request", "--path", path]);
    let stdout = if status == 0 {
      format!("{path}\n")
    } else {
      String::new()
    };
    let stderr = if status == 0 { "" } else { "failure\n" };
    assert!(matches!(
      peer
        .reply(&format!("reply-{path}"), &request, &stdout, stderr, status)
        .await,
      Response::Ok { .. }
    ));
  }
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  let data = result.program.unwrap().value.unwrap();
  assert_eq!(data["stdout"], "one\ntwo\nthree\nfour\nfail:7\n");
  assert_eq!(data["stderr"], "failure\n");
  node.stop(peer).await;
}

#[tokio::test]
async fn fixed_entries_follow_path_precedence_and_absolute_path_bypasses_shadows() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;

  // Only the main name is shadowed; the two aliases and absolute path work.
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "timeout_ms": 6000,
        "command": r#"
          printf 'main:'; targetcall
          printf 'alias:'; __targetcall lsp request --path one
          printf 'short:'; tgtcl lsp request --path two
          printf 'bin:'; "$TARGETCALL_BIN" lsp request --path three
        "#,
        "program_bytes": 4096,
        "commands": { "channel": "conflict-main", "names": [] },
      }),
    )
    .await;
  answer_request(&mut peer, "c1-a", "__targetcall", "one", "one\n").await;
  answer_request(&mut peer, "c1-b", "tgtcl", "two", "two\n").await;
  answer_request(&mut peer, "c1-c", "targetcall", "three", "three\n").await;
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(
    result.program.unwrap().value.unwrap()["stdout"],
    "main:system-targetcall\nalias:one\nshort:two\nbin:three\n"
  );

  // Main and one alias are shadowed; the remaining alias and absolute path work.
  write_shadow(&node, "tgtcl", "system-tgtcl");
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "timeout_ms": 6000,
        "command": r#"
          printf 'main:'; targetcall
          printf 'short:'; tgtcl
          printf 'alias:'; __targetcall lsp request --path four
          printf 'bin:'; "$TARGETCALL_BIN" lsp request --path five
        "#,
        "program_bytes": 4096,
        "commands": { "channel": "conflict-two", "names": [] },
      }),
    )
    .await;
  answer_request(&mut peer, "c2-a", "__targetcall", "four", "four\n").await;
  answer_request(&mut peer, "c2-b", "targetcall", "five", "five\n").await;
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(
    result.program.unwrap().value.unwrap()["stdout"],
    "main:system-targetcall\nshort:system-tgtcl\nalias:four\nbin:five\n"
  );

  // All three names are shadowed; the absolute path still reaches the bridge.
  write_shadow(&node, "__targetcall", "system-alias");
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "timeout_ms": 6000,
        "command": r#"
          printf 'main:'; targetcall
          printf 'alias:'; __targetcall
          printf 'short:'; tgtcl
          printf 'bin:'; "$TARGETCALL_BIN" lsp request --path six
        "#,
        "program_bytes": 4096,
        "commands": { "channel": "conflict-all", "names": [] },
      }),
    )
    .await;
  answer_request(&mut peer, "c3-a", "targetcall", "six", "six\n").await;
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(
    result.program.unwrap().value.unwrap()["stdout"],
    "main:system-targetcall\nalias:system-alias\nshort:system-tgtcl\nbin:six\n"
  );
  node.stop(peer).await;
}

#[tokio::test]
async fn shell_function_path_and_cwd_changes_do_not_replace_fixed_entries() {
  let node = Node::spawn().await;
  let mut peer = node.link().await;
  let command = r#"
    targetcall() { printf 'function:%s\n' "$*"; }
    mkdir -p sub
    cd sub
    printf 'fn:'; targetcall lsp request --path fn
    printf 'bin:'; "$TARGETCALL_BIN" lsp request --path cwd
    unset -f targetcall
    PATH="${TARGETCALL_BIN%/*}:$PATH"
    printf 'path:'; targetcall lsp request --path rebuilt
  "#;
  peer
    .request(
      "shell",
      METHOD_SHELL_RUN,
      json!({
        "shell": "bash", "workdir": node.root.0, "command": command, "timeout_ms": 6000,
        "program_bytes": 4096,
        "commands": { "channel": "later-round", "names": [] },
      }),
    )
    .await;
  answer_request(&mut peer, "later-cwd", "targetcall", "cwd", "cwd\n").await;
  answer_request(
    &mut peer,
    "later-path",
    "targetcall",
    "rebuilt",
    "rebuilt\n",
  )
  .await;
  let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
  assert_eq!(
    result.program.unwrap().value.unwrap()["stdout"],
    "fn:function:lsp request --path fn\nbin:cwd\npath:rebuilt\n"
  );
  node.stop(peer).await;
}

#[tokio::test]
async fn each_foreground_call_gets_a_fresh_injection() {
  let node = Node::spawn().await;
  fs::remove_file(node.root.0.join("bin/targetcall")).unwrap();
  let mut peer = node.link().await;
  for (channel, marker, path) in [
    ("fresh-one", "first-socket", "one"),
    ("fresh-two", "second-socket", "two"),
  ] {
    peer
      .request(
        "shell",
        METHOD_SHELL_RUN,
        json!({
          "shell": "bash", "workdir": node.root.0, "timeout_ms": 6000,
          "command": format!(
            "printf '%s' \"$TARGETCALL_SOCKET\" > {marker}; targetcall lsp request --path {path}"
          ),
          "program_bytes": 4096,
          "commands": { "channel": channel, "names": [] },
        }),
      )
      .await;
    answer_request(
      &mut peer,
      &format!("reply-{path}"),
      "targetcall",
      path,
      &format!("{path}\n"),
    )
    .await;
    let result: ShellRunResult = serde_json::from_value(peer.ok("shell").await).unwrap();
    assert_eq!(
      result.program.unwrap().value.unwrap()["stdout"],
      format!("{path}\n")
    );
    if channel == "fresh-one" {
      let first = fs::read_to_string(node.root.0.join(marker)).unwrap();
      timeout(DEADLINE, async {
        while std::path::Path::new(&first).exists() {
          sleep(Duration::from_millis(5)).await;
        }
      })
      .await
      .expect("the finished foreground call's injection is removed");
    }
  }
  let first = fs::read_to_string(node.root.0.join("first-socket")).unwrap();
  let second = fs::read_to_string(node.root.0.join("second-socket")).unwrap();
  assert_ne!(first, second);
  node.stop(peer).await;
}
