#![cfg(all(
  target_os = "linux",
  target_arch = "x86_64",
  target_pointer_width = "64"
))]

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::ExitStatusExt;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const CONTROLLER_ENV: &str = "FAMILIAR_TEST_STDIO_PARENT_CONTROLLER";

fn stdio_proof() -> String {
  format!(
    "{{\"kind\":\"confined\",\"policy\":\"linux-x86_64-stdio-v1\",\"protocol\":1,\"executor\":\"{}\"}}",
    env!("CARGO_PKG_VERSION")
  )
}

fn methods() -> Value {
  json!({
    "ws": ["shell", "fs.readFile"],
    "node": ["shell"],
    "global": ["mcp_tool_call"],
    "result": ["read"],
  })
}

struct Worker {
  child: Child,
  stdin: ChildStdin,
  stdout: BufReader<ChildStdout>,
}

impl Worker {
  fn start(memory_bytes: usize) -> Self {
    let mut child = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
      .args([
        "--stdio-isolated",
        "--memory-bytes",
        &memory_bytes.to_string(),
      ])
      .env_clear()
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .unwrap();
    let stdin = child.stdin.take().unwrap();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let mut worker = Self {
      child,
      stdin,
      stdout,
    };
    worker.send(json!({
      "kind": "stdio_isolated_init",
      "concurrency": 16,
      "methods": methods(),
    }));
    let proof = worker.read_line();
    assert_eq!(proof, format!("{}\n", stdio_proof()));
    worker
  }

  fn send(&mut self, frame: Value) {
    writeln!(self.stdin, "{frame}").unwrap();
    self.stdin.flush().unwrap();
  }

  fn read_line(&mut self) -> String {
    let mut line = String::new();
    assert_ne!(
      self.stdout.read_line(&mut line).unwrap(),
      0,
      "executor closed stdout"
    );
    line
  }

  fn next_frame(&mut self) -> Value {
    serde_json::from_str(&self.read_line()).unwrap()
  }

  fn next(&mut self) -> Value {
    loop {
      let frame = self.next_frame();
      if frame["kind"] != "release" {
        return frame;
      }
    }
  }

  fn done(&mut self, run: u64) -> Value {
    let frame = self.next();
    assert_eq!(frame["kind"], "done", "{frame}");
    assert_eq!(frame["run"], run, "{frame}");
    frame
  }

  fn ready(&mut self, run: u64) {
    assert_eq!(self.next(), json!({"kind": "ready", "run": run}));
  }

  fn run(&mut self, run: u64, code: &str) -> Value {
    self.send(json!({"kind": "run", "run": run, "code": code, "timeout": 3000}));
    let done = self.done(run);
    if done["fatal"] != true {
      self.ready(run);
    }
    done
  }

  fn finish(mut self) {
    drop(self.stdin);
    let status = self.child.wait().unwrap();
    let mut rest = String::new();
    self.stdout.read_to_string(&mut rest).unwrap();
    assert!(rest.is_empty(), "unexpected stdout after shutdown: {rest}");
    assert!(status.success(), "executor exited with {status}");
  }
}

fn spawn_binary(memory_bytes: Option<usize>) -> Child {
  let mut command = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"));
  if let Some(memory_bytes) = memory_bytes {
    command.args([
      "--stdio-isolated",
      "--memory-bytes",
      &memory_bytes.to_string(),
    ]);
  }
  command
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap()
}

#[test]
fn stdio_isolated_hands_off_state_clocks_and_allocations() {
  let mut worker = Worker::start(256 * 1024 * 1024);
  let first = worker.run(
    1,
    r#"
      const before = Date.now()
      const bytes = new Uint8Array(2 << 20)
      bytes[0] = 7
      const values = Array.from({ length: 1000 }, (_, i) => i + bytes[0])
      const random = Math.random()
      const after = Date.now()
      const stored = 41
      return {
        count: values.length,
        sum: values.reduce((total, value) => total + value, 0),
        random,
        clock: after >= before && after > 0,
        stored,
      }
    "#,
  );
  assert!(first.get("error").is_none(), "{first}");
  let value = &first["value"];
  assert_eq!(value["count"], 1000);
  assert_eq!(value["sum"], 506_500);
  assert_eq!(value["clock"], true);
  let random = value["random"].as_f64().unwrap();
  assert!((0.0..1.0).contains(&random), "random: {random}");
  assert_eq!(value["stored"], 41);

  let second = worker.run(
    2,
    "return { stored: stored + 1, now: Date.now() > 0, sized: bytes.length }",
  );
  assert!(second.get("error").is_none(), "{second}");
  assert_eq!(second["value"]["stored"], 42);
  assert_eq!(second["value"]["now"], true);
  assert_eq!(second["value"]["sized"], 2 << 20);

  worker.send(json!({
    "kind": "run",
    "run": 3,
    "code": "const ws = target('ws:proj'); return await ws.fs.readFile({ path: 'a.txt' })",
    "timeout": 3000,
  }));
  let call = worker.next();
  assert_eq!(call["kind"], "call", "{call}");
  assert_eq!(call["run"], 3);
  assert_eq!(call["target"], "ws:proj");
  assert_eq!(call["method"], "fs.readFile");
  assert_eq!(call["args"], json!({"path": "a.txt"}));
  worker.send(json!({
    "kind": "reply",
    "run": 3,
    "id": call["id"],
    "value": "hello",
  }));
  let done = worker.done(3);
  assert_eq!(done["value"], "hello");
  worker.ready(3);
  worker.finish();
}

#[test]
fn stdio_isolated_enforces_timeouts_and_memory_budget() {
  for code in ["for (;;) {}", "return new Promise(() => {});"] {
    let mut worker = Worker::start(256 * 1024 * 1024);
    worker.send(json!({"kind": "run", "run": 1, "code": code, "timeout": 100}));
    let done = worker.done(1);
    assert_eq!(done["error"]["code"], "code_mode_timeout", "{done}");
    assert_eq!(done["fatal"], true, "{done}");
    worker.finish();
  }

  let mut worker = Worker::start(48 * 1024 * 1024);
  let done = worker.run(
    1,
    "try { new ArrayBuffer(128 << 20) } catch {} return 'still alive'",
  );
  assert_eq!(done["error"]["code"], "code_mode_memory", "{done}");
  assert_eq!(done["fatal"], true, "{done}");
  worker.finish();
}

#[test]
fn stdio_isolated_initialization_failure_emits_no_proof() {
  let mut child = spawn_binary(Some(64 * 1024 * 1024));
  {
    let stdin = child.stdin.as_mut().unwrap();
    writeln!(
      stdin,
      "{}",
      json!({
        "kind": "stdio_isolated_init",
        "concurrency": 0,
        "methods": methods(),
      })
    )
    .unwrap();
    stdin.flush().unwrap();
  }
  let output = child.wait_with_output().unwrap();
  assert!(
    !output.status.success(),
    "initialization failure was accepted"
  );
  assert!(
    output.stdout.is_empty(),
    "initialization failure produced stdout: {}",
    String::from_utf8_lossy(&output.stdout)
  );
  assert!(
    String::from_utf8_lossy(&output.stderr).contains("familiar-kernel:"),
    "initialization failure produced no stderr diagnostic"
  );
}

#[test]
fn stdio_isolated_parent_death_stops_busy_cell_without_leaks() {
  if std::env::var_os(CONTROLLER_ENV).is_some() {
    run_parent_controller();
    return;
  }
  // SAFETY: PR_SET_CHILD_SUBREAPER takes scalar arguments.
  let status = unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1_u64, 0_u64, 0_u64, 0_u64) };
  assert_eq!(
    status,
    0,
    "cannot become child subreaper: {}",
    std::io::Error::last_os_error()
  );
  let mut controller = Command::new(std::env::current_exe().unwrap())
    .args([
      "--exact",
      "stdio_isolated_parent_death_stops_busy_cell_without_leaks",
      "--nocapture",
    ])
    .env(CONTROLLER_ENV, "1")
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
  let mut stdout = BufReader::new(controller.stdout.take().unwrap());
  let mut worker_pid = None;
  let mut line = String::new();
  loop {
    line.clear();
    if stdout.read_line(&mut line).unwrap() == 0 {
      break;
    }
    if let Some(pid) = line.trim().strip_prefix("worker-pid: ") {
      worker_pid = Some(pid.parse::<libc::pid_t>().unwrap());
      break;
    }
  }
  let worker_pid = match worker_pid {
    Some(pid) => pid,
    None => {
      let _ = controller.kill();
      let _ = controller.wait();
      let mut stderr = String::new();
      if let Some(mut pipe) = controller.stderr.take() {
        let _ = pipe.read_to_string(&mut stderr);
      }
      panic!("controller did not report its worker pid: {stderr}");
    }
  };
  let killed_at = Instant::now();
  controller.kill().unwrap();
  let status = controller.wait().unwrap();
  assert_eq!(
    status.signal(),
    Some(libc::SIGKILL),
    "controller was not killed: {status}"
  );
  let mut worker_status = 0;
  let deadline = Instant::now() + Duration::from_secs(3);
  loop {
    // SAFETY: waitpid writes status for this adopted child PID.
    let result = unsafe { libc::waitpid(worker_pid, &mut worker_status, libc::WNOHANG) };
    if result == worker_pid {
      break;
    }
    if result == -1 {
      let error = std::io::Error::last_os_error();
      if error.raw_os_error() == Some(libc::EINTR) {
        continue;
      }
      panic!("worker {worker_pid} was not adopted after controller death: {error}");
    }
    if Instant::now() >= deadline {
      // SAFETY: kill targets the leaked worker PID; waitpid reaps it.
      let _ = unsafe { libc::kill(worker_pid, libc::SIGKILL) };
      let _ = unsafe { libc::waitpid(worker_pid, &mut worker_status, 0) };
      panic!(
        "executor {worker_pid} survived controller death for {:#?}",
        killed_at.elapsed()
      );
    }
    std::thread::sleep(Duration::from_millis(10));
  }
  let status = std::process::ExitStatus::from_raw(worker_status);
  assert_eq!(
    status.signal(),
    Some(libc::SIGKILL),
    "unexpected executor exit status: {status}"
  );
  assert!(
    killed_at.elapsed() < Duration::from_secs(3),
    "executor exit took {:#?}",
    killed_at.elapsed()
  );
}

fn run_parent_controller() {
  let memory = 64 * 1024 * 1024;
  let mut worker = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
    .args([
      "--stdio-isolated",
      "--memory-bytes",
      &memory.to_string(),
      "--parent-pid",
      &std::process::id().to_string(),
    ])
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
  let worker_pid = worker.id();
  let mut stdin = worker.stdin.take().unwrap();
  let mut stdout = BufReader::new(worker.stdout.take().unwrap());
  writeln!(
    stdin,
    "{}",
    json!({
      "kind": "stdio_isolated_init",
      "concurrency": 16,
      "methods": methods(),
    })
  )
  .unwrap();
  stdin.flush().unwrap();
  let mut proof = String::new();
  stdout.read_line(&mut proof).unwrap();
  assert_eq!(proof, format!("{}\n", stdio_proof()));
  writeln!(
    stdin,
    "{}",
    json!({
      "kind": "run",
      "run": 1,
      "code": "for (;;) {}",
      "timeout": 60000,
    })
  )
  .unwrap();
  stdin.flush().unwrap();
  std::thread::sleep(Duration::from_millis(200));
  assert!(
    worker.try_wait().unwrap().is_none(),
    "worker exited before controller death"
  );
  println!("worker-pid: {worker_pid}");
  std::io::stdout().flush().unwrap();
  loop {
    std::thread::sleep(Duration::from_secs(60));
  }
}

#[test]
fn stdio_isolated_probe_needs_exact_init_and_cleans_up_on_eof() {
  let worker = Worker::start(64 * 1024 * 1024);
  worker.finish();

  for kind in ["confined_init", "init"] {
    let mut child = spawn_binary(Some(64 * 1024 * 1024));
    {
      let stdin = child.stdin.as_mut().unwrap();
      writeln!(
        stdin,
        "{}",
        json!({
          "kind": kind,
          "concurrency": 16,
          "methods": methods(),
        })
      )
      .unwrap();
      stdin.flush().unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success(), "{kind} was accepted");
    assert!(
      output.stdout.is_empty(),
      "{kind} produced stdout: {}",
      String::from_utf8_lossy(&output.stdout)
    );
    assert!(
      String::from_utf8_lossy(&output.stderr).contains("familiar-kernel:"),
      "{kind} produced no stderr diagnostic"
    );
  }
}

#[test]
fn stdio_isolated_launch_fails_closed_without_pipe_stdio_or_valid_args() {
  for args in [
    vec!["--stdio-isolated"],
    vec!["--stdio-isolated", "--memory-bytes", "0"],
    vec!["--stdio-isolated", "--memory-bytes", "x"],
    vec!["--stdio-isolated", "--memory-bytes", "1024", "extra"],
    vec!["--stdio-isolated", "--unknown"],
    vec!["--unknown"],
    vec![
      "--stdio-isolated",
      "--parent-pid",
      "1",
      "--memory-bytes",
      "67108864",
    ],
    vec![
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
    ],
    vec![
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
      "0",
    ],
    vec![
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
      "x",
    ],
    vec![
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
      "1",
      "extra",
    ],
    vec![
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
      "1",
      "--parent-pid",
      "1",
    ],
  ] {
    let output = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
      .args(&args)
      .env_clear()
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .unwrap()
      .wait_with_output()
      .unwrap();
    assert!(!output.status.success(), "{args:?} was accepted");
    assert!(
      output.stdout.is_empty(),
      "{args:?} produced stdout: {}",
      String::from_utf8_lossy(&output.stdout)
    );
  }

  let wrong_parent = (std::process::id() + 1).to_string();
  let mismatch = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
    .args([
      "--stdio-isolated",
      "--memory-bytes",
      "67108864",
      "--parent-pid",
      &wrong_parent,
    ])
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap()
    .wait_with_output()
    .unwrap();
  assert!(
    !mismatch.status.success(),
    "mismatched parent pid was accepted"
  );
  assert!(mismatch.stdout.is_empty());

  let null_stdin = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
    .args(["--stdio-isolated", "--memory-bytes", "67108864"])
    .env_clear()
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap()
    .wait_with_output()
    .unwrap();
  assert!(!null_stdin.status.success(), "non-pipe stdin was accepted");
  assert!(null_stdin.stdout.is_empty());

  let mut null_stdout = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
    .args(["--stdio-isolated", "--memory-bytes", "67108864"])
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
  {
    let stdin = null_stdout.stdin.as_mut().unwrap();
    writeln!(
      stdin,
      "{}",
      json!({
        "kind": "stdio_isolated_init",
        "concurrency": 16,
        "methods": methods(),
      })
    )
    .unwrap();
    stdin.flush().unwrap();
  }
  let output = null_stdout.wait_with_output().unwrap();
  assert!(!output.status.success(), "non-pipe stdout was accepted");

  let stderr_path =
    std::env::temp_dir().join(format!("familiar-stdio-stderr-{}.log", std::process::id()));
  let stderr_file = std::fs::File::create(&stderr_path).unwrap();
  let output = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
    .args(["--stdio-isolated", "--memory-bytes", "67108864"])
    .env_clear()
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::from(stderr_file))
    .spawn()
    .unwrap()
    .wait_with_output()
    .unwrap();
  assert!(!output.status.success(), "file-backed stderr was accepted");
  assert!(output.stdout.is_empty());
  let _ = std::fs::remove_file(&stderr_path);
}
