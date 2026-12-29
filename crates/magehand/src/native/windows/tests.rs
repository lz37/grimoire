use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use std::{env, fs};

use process_wrap::tokio::{ChildWrapper, CommandWrap, JobObject, KillOnDrop};
use sigil_protocol::frame::{
  NOTIFY_COMMAND_CANCELLED, NOTIFY_COMMAND_CHANNEL_CLOSED, NOTIFY_COMMAND_REQUEST, Notify,
  WeavedToSigil,
};
use sigil_protocol::rpc::command::{CommandReplyParams, CommandRequest, CommandRevokeParams};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};

use super::super::{Invocation, Link, ipc};
use super::*;

const HELPER: &str = "native::windows::tests::pipe_worker";
const ROLE: &str = "GRIMOIRE_TEST_PIPE_ROLE";
const ARGS: &str = "GRIMOIRE_TEST_PIPE_ARGS";
const INPUT: &str = "GRIMOIRE_TEST_PIPE_INPUT";
const WAIT: Duration = Duration::from_secs(5);
const BODY: &str = "{\"value\":\"\u{4e2d}\"}\n";
const STDOUT: &str = "rendered \u{4e2d}\n";
const STDERR: &str = "diagnostic\n";

fn prepare(link: &Link, id: &str, path: &str) -> MageHand {
  MageHand::prepare(
    ShellCommands {
      channel: id.to_string(),
      names: vec!["Ready".to_string()],
    },
    Some(link.reserve_shell(Some(id)).unwrap()),
    path,
    "weaved",
  )
  .unwrap()
  .expect("the native pipe and applets are available")
}

fn worker(bridge: &MageHand, role: &str, input: Option<&Path>) -> Box<dyn ChildWrapper> {
  let mut command = CommandWrap::with_new(env::current_exe().unwrap(), |command| {
    bridge.configure(command);
    command
      .args(["--exact", HELPER, "--ignored", "--nocapture"])
      .env(ROLE, role)
      .stdin(Stdio::piped());
    if let Some(input) = input {
      command.env(INPUT, input);
    }
  });
  command.wrap(KillOnDrop).wrap(JobObject).spawn().unwrap()
}

async fn notice(frames: &mut mpsc::Receiver<WeavedToSigil>, expected: &str) -> Notify {
  let frame = timeout(WAIT, frames.recv()).await.unwrap().unwrap();
  let WeavedToSigil::Notify(note) = frame else {
    panic!("expected a command bridge notice");
  };
  assert_eq!(note.kind, expected);
  note
}

async fn request(frames: &mut mpsc::Receiver<WeavedToSigil>) -> CommandRequest {
  serde_json::from_value(notice(frames, NOTIFY_COMMAND_REQUEST).await.data).unwrap()
}

fn reply(link: &Link, request: CommandRequest) -> Result<(), ProtocolError> {
  link.reply(CommandReplyParams {
    channel: request.channel,
    id: request.id,
    stdout: STDOUT.to_string(),
    stderr: STDERR.to_string(),
    exit_code: 7,
  })
}

async fn wait(child: &mut dyn ChildWrapper) -> std::process::ExitStatus {
  timeout(WAIT, child.wait()).await.unwrap().unwrap()
}

#[tokio::test]
async fn applets_keep_path_precedence_and_use_the_shared_argument_grammar() {
  let (out, mut frames) = mpsc::channel(16);
  let link = Link::new(out);
  let scratch = Scratch::new();
  let body = scratch.0.join("arg with spaces.json");
  fs::write(&body, BODY).unwrap();
  let bridge = prepare(&link, "applets", scratch.0.to_str().unwrap());
  let injection = bridge.injection();
  let image = scratch.0.join("targetcall.exe");
  fs::copy(env::current_exe().unwrap(), &image).unwrap();
  for name in ["__targetcall.exe", "tgtcl.exe"] {
    let shadow = scratch.0.join(name);
    fs::hard_link(&image, &shadow)
      .or_else(|_| fs::copy(&image, &shadow).map(|_| ()))
      .unwrap();
  }

  let mut child = worker(&bridge, "applets", Some(&body));
  let channel = bridge.activate(&*child);
  for (command, args) in [
    (
      "targetcall",
      vec![
        "mcp",
        "global",
        "a server",
        "odd/\u{4e2d}",
        "--json",
        "-j",
        BODY,
      ],
    ),
    (
      "__targetcall",
      vec!["lsp", "textDocument/hover", "-j", BODY],
    ),
    (
      "tgtcl",
      vec!["mcp", "global", "s", "t", "--help", "@literal"],
    ),
    ("Ready", vec!["--path", "@literal", "--other", "-"]),
  ] {
    let request = request(&mut frames).await;
    assert_eq!(request.channel, "applets");
    assert_eq!(request.command, command);
    assert_eq!(request.args, args);
    reply(&link, request).unwrap();
  }
  assert!(wait(&mut *child).await.success());
  drop(channel);
  notice(&mut frames, NOTIFY_COMMAND_CHANNEL_CLOSED).await;
  timeout(WAIT, async {
    while injection.bin_dir.exists() {
      sleep(Duration::from_millis(10)).await;
    }
  })
  .await
  .expect("retiring a bridge removes its applets");
}

#[tokio::test]
async fn a_revoked_client_cannot_use_the_replacement_even_with_its_address() {
  let (out, mut frames) = mpsc::channel(8);
  let link = Link::new(out);
  let first = prepare(&link, "turn", "");
  let endpoint = first.injection().socket;
  let mut old = worker(&first, "revoked", None);
  let old_channel = first.activate(&*old);
  let old_request = request(&mut frames).await;
  assert_eq!(old_request.args, ["in flight"]);
  link
    .revoke(CommandRevokeParams {
      channel: "turn".to_owned(),
    })
    .unwrap();
  notice(&mut frames, NOTIFY_COMMAND_CHANNEL_CLOSED).await;

  // Reuse the host id deliberately. It must not revive the old applets, old
  // job membership, or the old invocation's reply slot.
  let replacement = prepare(&link, "turn", "");
  let new_endpoint = replacement.injection().socket;
  assert_ne!(endpoint, new_endpoint);
  let mut new = worker(&replacement, "allowed", None);
  let _live_channel = replacement.activate(&*new);
  assert!(reply(&link, old_request).is_err());
  drop(old_channel);
  let mut input = old.stdin().take().unwrap();
  input
    .write_all(format!("{}\n", new_endpoint.display()).as_bytes())
    .await
    .unwrap();
  drop(input);

  let new_request = request(&mut frames).await;
  assert_eq!(new_request.args, ["from replacement"]);
  reply(&link, new_request).unwrap();
  assert!(wait(&mut *new).await.success());
  assert!(wait(&mut *old).await.success());
  assert!(matches!(
    frames.try_recv(),
    Err(mpsc::error::TryRecvError::Empty)
  ));
}

#[tokio::test]
async fn a_terminated_client_cancels_its_pending_invocation() {
  let (out, mut frames) = mpsc::channel(8);
  let link = Link::new(out);
  let bridge = prepare(&link, "pending", "");
  let mut child = worker(&bridge, "waiting", None);
  let _channel = bridge.activate(&*child);
  let invocation = request(&mut frames).await;
  child.start_kill().unwrap();
  assert!(!wait(&mut *child).await.success());
  let cancelled = notice(&mut frames, NOTIFY_COMMAND_CANCELLED).await;
  assert_eq!(cancelled.data["channel"], invocation.channel);
  assert_eq!(cancelled.data["id"], invocation.id);
  assert!(reply(&link, invocation).is_err());
}

fn raw_request(endpoint: &Path, label: &str) -> io::Result<Output> {
  let message = serde_json::to_vec(&Invocation {
    command: TARGETCALL.to_owned(),
    args: vec![label.to_owned()],
  })?;
  let mut stream = connect(endpoint)?;
  stream.write_all(&(message.len() as u32).to_be_bytes())?;
  stream.write_all(&message)?;
  let payload = ipc::read_framed_answer(stream)?;
  Ok(serde_json::from_slice(&payload)?)
}

#[test]
#[ignore = "private child for native pipe tests"]
fn pipe_worker() {
  let Ok(role) = env::var(ROLE) else { return };
  let endpoint = PathBuf::from(env::var_os(SOCKET_ENV).unwrap());
  match role.as_str() {
    "applets" => invoke_applets(),
    "invoke" => {
      let executable = env::current_exe().unwrap();
      let Some((name, socket)) = entry(&executable, "weaved", Some(&endpoint)) else {
        println!("shadow executable");
        return;
      };
      let args: Vec<String> = serde_json::from_str(&env::var(ARGS).unwrap()).unwrap();
      let status = super::super::cli::run(name, socket, args.into_iter().map(Into::into)).unwrap();
      std::process::exit(i32::from(status));
    }
    "waiting" => {
      raw_request(&endpoint, "pending").unwrap();
    }
    "revoked" => {
      let error = raw_request(&endpoint, "in flight").unwrap_err();
      assert!(
        error.to_string().contains("command pipe reply header"),
        "{error}"
      );
      assert!(raw_request(&endpoint, "after revoke").is_err());
      let mut address = String::new();
      io::stdin().lock().read_line(&mut address).unwrap();
      assert!(
        !address.trim().is_empty(),
        "replacement address not received"
      );
      assert!(raw_request(Path::new(address.trim()), "from old job").is_err());
    }
    "allowed" => assert_eq!(
      raw_request(&endpoint, "from replacement")
        .unwrap()
        .exit_code,
      7
    ),
    _ => panic!("unexpected pipe worker role"),
  }
}

fn applet(program: &Path, args: &[&str]) -> Command {
  let mut command = Command::new(program);
  command
    .args(["--exact", HELPER, "--ignored", "--nocapture"])
    .env(ROLE, "invoke")
    .env(ARGS, serde_json::to_string(args).unwrap());
  command
}

fn invoke_applets() {
  let canonical = PathBuf::from(env::var_os(BIN_ENV).unwrap());
  let bin = canonical.parent().unwrap();
  for name in ["targetcall.exe", "__targetcall.exe", "tgtcl.exe"] {
    let output = applet(Path::new(name), &[]).output().unwrap();
    assert!(output.status.success());
    assert!(
      String::from_utf8(output.stdout)
        .unwrap()
        .contains("shadow executable")
    );
  }
  let file = format!("@{}", env::var(INPUT).unwrap());
  for (program, args, stdin) in [
    (
      canonical.clone(),
      vec![
        "mcp",
        "global",
        "a server",
        "odd/\u{4e2d}",
        "--json",
        "-j",
        &file,
      ],
      None,
    ),
    (
      bin.join("__targetcall.exe"),
      vec!["lsp", "textDocument/hover", "-j", "-"],
      Some(BODY),
    ),
    (
      bin.join("tgtcl.exe"),
      vec!["mcp", "global", "s", "t", "--help", "@literal"],
      None,
    ),
    (
      bin.join("rEaDy.exe"),
      vec!["--path", "@literal", "--other", "-"],
      None,
    ),
  ] {
    let mut child = applet(&program, &args)
      .stdin(if stdin.is_some() {
        Stdio::piped()
      } else {
        Stdio::null()
      })
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .unwrap();
    if let Some(stdin) = stdin {
      child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(7));
    assert!(output.stdout.ends_with(STDOUT.as_bytes()));
    assert_eq!(output.stderr, STDERR.as_bytes());
  }
}

struct Scratch(PathBuf);

impl Scratch {
  fn new() -> Self {
    let path = env::temp_dir().join(format!("magehand-test-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&path).unwrap();
    Self(path)
  }
}

impl Drop for Scratch {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}
