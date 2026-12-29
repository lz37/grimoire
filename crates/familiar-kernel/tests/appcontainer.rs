#![cfg(all(windows, target_arch = "x86_64"))]

use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::io::AsRawHandle;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use serde_json::{Value, json};
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Threading::WaitForSingleObject;

const MEMORY: &str = "201326592";
const PROOF: &str = "{\"kind\":\"confined\",\"policy\":\"windows-x86_64-appcontainer-v1\"}";
const STEP_MS: u32 = 8_000;

struct Kernel {
  child: Child,
  input: Option<ChildStdin>,
  output: Receiver<io::Result<String>>,
}

fn command() -> Command {
  let mut command = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"));
  command
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
  command
}

fn start_frame() -> Value {
  json!({
    "kind": "confined_init",
    "methods": {"ws": ["fs.readFile"], "node": [], "global": [], "result": []}
  })
}

impl Kernel {
  fn spawn() -> Self {
    let mut child = command()
      .args(["--appcontainer", "--memory-bytes", MEMORY])
      .spawn()
      .unwrap();
    let (send, output) = mpsc::channel();
    let pipe = child.stdout.take().unwrap();
    std::thread::spawn(move || {
      for line in BufReader::new(pipe).lines() {
        if send.send(line).is_err() {
          break;
        }
      }
    });
    Self {
      input: child.stdin.take(),
      child,
      output,
    }
  }

  fn send(&mut self, frame: Value) {
    writeln!(self.input.as_mut().unwrap(), "{frame}").unwrap();
  }

  fn start(&mut self) {
    self.send(start_frame());
    assert_eq!(self.line(), PROOF);
  }

  fn line(&mut self) -> String {
    match self
      .output
      .recv_timeout(Duration::from_millis(u64::from(STEP_MS)))
    {
      Ok(line) => line.unwrap(),
      Err(error) => {
        // Include native launch diagnostics on early close instead of hiding the
        // reason behind a missing frame assertion.
        let _ = self.child.kill();
        let _ = self.child.wait();
        let stderr = io::read_to_string(self.child.stderr.take().unwrap()).unwrap();
        panic!("no worker frame: {error}; {stderr}");
      }
    }
  }

  fn frame(&mut self, kind: &str) -> Value {
    loop {
      let frame: Value = serde_json::from_str(&self.line()).unwrap();
      if frame["kind"] != "release" {
        assert_eq!(frame["kind"], kind, "{frame}");
        return frame;
      }
    }
  }

  fn run(&mut self, run: u64, code: &str, timeout: u64) {
    self.send(json!({"kind": "run", "run": run, "code": code, "timeout": timeout}));
  }

  fn eof(&mut self) {
    drop(self.input.take());
  }

  fn exit(&mut self) -> ExitStatus {
    assert_eq!(
      unsafe { WaitForSingleObject(self.child.as_raw_handle(), STEP_MS) },
      WAIT_OBJECT_0,
      "AppContainer supervisor did not reap the worker",
    );
    self.child.wait().unwrap()
  }
}

impl Drop for Kernel {
  fn drop(&mut self) {
    self.eof();
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

#[test]
fn appcontainer_probe_closes_after_exact_namespace_proof() {
  let mut worker = Kernel::spawn();
  worker.send(start_frame());
  worker.eof();
  assert_eq!(worker.line(), PROOF);
  assert!(worker.exit().success());
  assert!(matches!(
    worker.output.recv_timeout(Duration::from_secs(1)),
    Err(mpsc::RecvTimeoutError::Disconnected)
  ));
}

#[test]
fn appcontainer_preserves_closure_and_round_trips_a_tool_reply() {
  let mut worker = Kernel::spawn();
  worker.start();
  worker.run(
    1,
    "let total: number = 19; const capture = () => total; return capture()",
    2_000,
  );
  assert_eq!(worker.frame("done")["value"], 19);
  assert_eq!(worker.frame("ready")["run"], 1);

  worker.run(
    2,
    "total = 42; return [capture(), await target('ws:fixture').fs.readFile({path: 'synthetic'})]",
    2_000,
  );
  let call = worker.frame("call");
  assert_eq!(call["target"], "ws:fixture");
  assert_eq!(call["method"], "fs.readFile");
  assert_eq!(call["args"], json!({"path": "synthetic"}));
  worker.send(json!({"kind": "reply", "run": 2, "id": call["id"], "value": "marker"}));
  assert_eq!(worker.frame("done")["value"], json!([42, "marker"]));
  assert_eq!(worker.frame("ready")["run"], 2);
  worker.eof();
  assert!(worker.exit().success());
}

#[test]
fn appcontainer_reply_deadline_survives_partial_pipe_input() {
  let mut worker = Kernel::spawn();
  worker.start();
  worker.run(
    1,
    "return await target('ws:fixture').fs.readFile({path: 'never-returned'})",
    750,
  );
  worker.frame("call");
  worker
    .input
    .as_mut()
    .unwrap()
    .write_all(b"{\"kind\":\"reply\"")
    .unwrap();
  worker.frame("seal");
  let result = worker.frame("done");
  assert_eq!(result["error"]["code"], "code_mode_timeout");
  assert_eq!(result["fatal"], true);
  // Keep stdin open: success requires the deadline, not EOF, to stop the worker.
  assert!(worker.exit().success());
}

#[test]
fn appcontainer_refuses_direct_unconfined_entries() {
  for args in [
    &[][..],
    &["--appcontainer-child", "--memory-bytes", MEMORY][..],
  ] {
    let mut child = command()
      .args(args)
      .env("FAMILIAR_MEMORY_BYTES", MEMORY)
      .spawn()
      .unwrap();
    let mut input = child.stdin.take().unwrap();
    if let Err(error) = writeln!(input, "{}", start_frame()) {
      assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    assert!(
      output.stdout.is_empty(),
      "unconfined entry published a proof"
    );
  }
}
