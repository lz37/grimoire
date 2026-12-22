use result_core::Limits;
use sigil_protocol::frame::{Request, WeavedToSigil};
use sigil_protocol::rpc::job::{JobKillOutcome, JobKillParams};
use tokio::sync::mpsc;

use super::*;
use crate::job::KILL_GRACE;
use crate::stream::{NativeStream, ResultOwner, open_store};
use crate::test_support::{alive, page, temp_dir};

/// A result directory of this test's own: every stream is created inside it.
fn streams() -> Arc<StreamStore> {
  open_store(temp_dir("shell-streams"), Limits::default()).expect("open store")
}

fn notices() -> Arc<Notices> {
  Notices::new()
}

fn with_bash(path: Option<&Path>) -> ShellConfig {
  ShellConfig {
    bash: path.map(|path| path.to_string_lossy().into_owned()),
    ..ShellConfig::default()
  }
}

#[test]
fn every_shell_family_is_always_described_and_consistently() {
  for shells in [Shells::detect(), Shells::resolve(&ShellConfig::default())] {
    let info = shells.info();
    assert_eq!(
      info.keys().map(String::as_str).collect::<Vec<_>>(),
      ["bash", "cmd", "fish", "pwsh", "sh", "zsh"]
    );
    for (name, shell) in &info {
      assert_eq!(
        shell.available,
        shell.path.is_some(),
        "{name} must not claim a shell it cannot name"
      );
      assert_eq!(
        shells.available().contains(name),
        shell.available,
        "{name} must appear in the available list exactly when it is available"
      );
    }
  }
}

#[cfg(unix)]
#[test]
fn a_unix_node_defaults_to_bash_and_no_pwsh() {
  let shells = Shells::detect();
  let bash = shells
    .path(ShellKind::Bash)
    .expect("bash is a Unix default");
  assert!(bash.is_absolute(), "{bash:?} must be absolute");
  assert!(executable(bash));
  assert!(shells.path(ShellKind::Pwsh).is_none());
  assert!(shells.path(ShellKind::Cmd).is_none());
  assert!(shells.available().contains(&"bash".to_string()));
}

#[test]
fn a_configured_shell_that_does_not_exist_is_unavailable() {
  let dir = temp_dir("shells-missing");
  let missing = dir.join("bash");
  let shells = Shells::resolve(&with_bash(Some(&missing)));
  assert!(shells.path(ShellKind::Bash).is_none());
  assert!(!shells.info()["bash"].available);
}

#[cfg(unix)]
#[test]
fn a_configured_shell_must_be_an_executable_file() {
  use std::os::unix::fs::PermissionsExt;

  let dir = temp_dir("shells-mode");
  let script = dir.join("bash");
  std::fs::write(&script, "#!/bin/sh\n").expect("write");

  assert!(
    Shells::resolve(&with_bash(Some(&script)))
      .path(ShellKind::Bash)
      .is_none()
  );
  assert!(
    Shells::resolve(&with_bash(Some(&dir)))
      .path(ShellKind::Bash)
      .is_none(),
    "a directory is not a shell"
  );

  std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
  let shells = Shells::resolve(&with_bash(Some(&script)));
  assert_eq!(shells.path(ShellKind::Bash), Some(script.as_path()));
  assert_eq!(
    shells.info()["bash"].path.as_deref(),
    Some(script.to_string_lossy().as_ref())
  );
}

#[test]
fn the_environment_is_only_the_documented_basics() {
  let env = base_env();
  for (key, _) in &env {
    assert!(
      BASE_ENV.contains(&key.as_str()),
      "{key} is not one of the documented basics"
    );
  }
  assert!(
    env.iter().any(|(key, _)| key == "PATH"),
    "PATH is always injected so a command can resolve its own name"
  );
}

#[test]
fn a_workdir_must_be_an_absolute_existing_directory() {
  let dir = temp_dir("shell-directory");
  let file = dir.join("a.txt");
  std::fs::write(&file, "x\n").expect("write");

  assert!(
    directory(&file.to_string_lossy()).is_err(),
    "a file is not a directory"
  );
  assert_eq!(
    directory(&file.to_string_lossy())
      .expect_err("a file is not a directory")
      .reason(),
    Some(fs::path::REASON_NOT_A_DIRECTORY)
  );
  assert_eq!(
    directory(&dir.join("absent").to_string_lossy())
      .expect_err("missing")
      .reason(),
    Some(fs::path::REASON_NOT_FOUND)
  );
  assert_eq!(
    directory("relative/dir").expect_err("relative").reason(),
    Some(fs::path::REASON_ILLEGAL_ON_TARGET)
  );
  assert_eq!(
    directory(&dir.to_string_lossy()).expect("the directory resolves"),
    std::fs::canonicalize(&dir).expect("canonical")
  );
}

#[test]
fn an_absent_shell_names_what_the_node_has() {
  let dir = temp_dir("shells-unavailable");
  let shells = Shells::resolve(&with_bash(None));
  let error = unavailable(ShellKind::Pwsh, &shells);
  assert_eq!(error.code.as_str(), "shell_unavailable");
  let data = error.data.expect("structured data");
  assert_eq!(data["shell"], "pwsh");
  assert_eq!(
    data["available"],
    serde_json::json!(shells.available()),
    "the list is the node's own answer"
  );
  // `with_bash(None)` still resolves the platform default, so the list is
  // whatever this machine really has; the shape is what is under test.
  assert!(dir.is_dir());
}

#[test]
fn each_shell_gets_its_own_command_flag() {
  assert_eq!(shell_flag(ShellKind::Bash), "-c");
  assert_eq!(shell_flag(ShellKind::Pwsh), "-Command");
}

// ---- background jobs: admission, the kill races, and the grace ----------

/// One `shell.start` request as the dispatcher would hand it over. An absent
/// shell is absent from the JSON, exactly as a caller would omit it.
fn start_task_with(
  shell: Option<&str>,
  command: &str,
  workdir: &Path,
  stop: StopSignal,
) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
  let (out, rx) = mpsc::channel(4);
  let mut params = json!({
      "command": command,
      "workdir": workdir.to_string_lossy(),
  });
  if let Some(shell) = shell {
    params["shell"] = json!(shell);
  }
  let task = StreamTask {
    request: Request {
      id: "st1".to_string(),
      method: sigil_protocol::rpc::methods::METHOD_SHELL_START.to_string(),
      params,
      agent: None,
      session: None,
      deadline_ms: 5_000,
    },
    out,
    stop,
    watch: crate::observe::Watch::new(),
  };
  (task, rx)
}

fn start_task(
  command: &str,
  workdir: &Path,
  stop: StopSignal,
) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
  start_task_with(Some("bash"), command, workdir, stop)
}

/// One `shell.run` request, with the shell omitted from the JSON when `None`.
fn run_task(
  shell: Option<&str>,
  command: &str,
  workdir: &Path,
) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
  let (out, rx) = mpsc::channel(16);
  let mut params = json!({
      "command": command,
      "workdir": workdir.to_string_lossy(),
      "timeout_ms": 5_000,
  });
  if let Some(shell) = shell {
    params["shell"] = json!(shell);
  }
  let task = StreamTask {
    request: Request {
      id: "r1".to_string(),
      method: sigil_protocol::rpc::methods::METHOD_SHELL_RUN.to_string(),
      params,
      agent: None,
      session: None,
      deadline_ms: 15_000,
    },
    out,
    stop: StopSignal::new(),
    watch: crate::observe::Watch::new(),
  };
  (task, rx)
}

#[cfg(unix)]
#[tokio::test]
async fn a_shell_outside_every_workspace_needs_global_shell() {
  let dir = temp_dir("shell-global-closed");
  let (task, _rx) = run_task(Some("bash"), "true", &dir);
  let streams = streams();
  let terminal = start(task, &Shells::detect(), &Registry::new(), &streams, false).await;
  let Terminal::Err(error) = terminal else {
    panic!("global shell is closed");
  };
  assert_eq!(error.code, ErrorCode::ShellUnavailable);
  assert_eq!(error.reason(), Some("global_shell_disabled"));
}

/// A resolved direnv environment reaches the shell child.
#[cfg(unix)]
#[tokio::test]
async fn a_shell_child_receives_the_resolved_direnv_environment() {
  use std::os::unix::fs::PermissionsExt;

  let dir = temp_dir("shell-direnv-env");
  let script = dir.join("fake-direnv");
  std::fs::write(
    &script,
    "#!/bin/sh\nprintf '{\"GRIMOIRE_CHILD_ENV\":\"from-direnv\"}'\n",
  )
  .expect("direnv script");
  std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
  let root = std::fs::canonicalize(&dir).expect("canonical");
  let registry = Registry::with_environment(crate::config::EnvironmentConfig {
    direnv: true,
    direnv_bin: Some(script.to_string_lossy().into_owned()),
    direnv_timeout_ms: 1_000,
  });
  let info = registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: root.to_string_lossy().into_owned(),
      name: None,
      direnv: None,
      timeout_ms: None,
    })
    .expect("open");
  let (mut task, _rx) = run_task(Some("bash"), "printf '%s' \"$GRIMOIRE_CHILD_ENV\"", &dir);
  task.request.params["workspace"] = json!(info.name);
  task.request.params["workdir"] = json!(".");
  let streams = streams();
  let terminal = start(task, &Shells::detect(), &registry, &streams, false).await;
  let Terminal::Ok(value) = terminal else {
    panic!("the shell must run: {terminal:?}");
  };
  let result: sigil_protocol::rpc::shell::ShellRunResult =
    serde_json::from_value(value).expect("shell result");
  assert_eq!(result.tail.stdout, "from-direnv");
}

#[test]
fn a_shell_workspace_target_captures_its_root_at_resolution() {
  let first = std::fs::canonicalize(temp_dir("shell-target-first")).expect("canonical");
  let second = std::fs::canonicalize(temp_dir("shell-target-second")).expect("canonical");
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&first),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open first root");
  let (owner, workspace) =
    resolve_target(Some("caller"), Some("proj"), &registry).expect("resolved target");
  assert_eq!(
    workspace,
    Some(("proj".to_string(), fs::path::display(&first)))
  );
  assert_eq!(
    owner.key(),
    ResultOwner::workspace(Some("caller"), "proj", &first).key()
  );
  assert!(
    resolve_target(Some("caller"), Some("missing"), &registry).is_err(),
    "an unknown workspace has no owner instead of falling back to the node"
  );

  registry
    .close(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: "proj".to_string(),
    })
    .expect("close");
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&second),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open second root");
  let (moved, notice) =
    resolve_target(Some("caller"), Some("proj"), &registry).expect("resolved moved target");
  assert_eq!(
    notice,
    Some(("proj".to_string(), fs::path::display(&second)))
  );
  assert_ne!(moved.key(), owner.key());
  assert_eq!(
    owner.key(),
    ResultOwner::workspace(Some("caller"), "proj", &first).key(),
    "the launch capture still names the original root"
  );
}

/// One `shell.start` against the given shells set.
async fn start_with(
  shells: &Shells,
  jobs: &JobManager,
  shell: Option<&str>,
  command: &str,
  workdir: &Path,
) -> Terminal {
  let (task, _rx) = start_task_with(shell, command, workdir, StopSignal::new());
  let streams = streams();
  background(
    task,
    shells,
    &Registry::new(),
    jobs,
    &streams,
    &notices(),
    true,
  )
  .await
}

/// One `shell.run` against the given shells set.
async fn run_with(shells: &Shells, shell: Option<&str>, command: &str, workdir: &Path) -> Terminal {
  let (task, _rx) = run_task(shell, command, workdir);
  let streams = streams();
  start(task, shells, &Registry::new(), &streams, true).await
}

/// A `pwsh` stand-in that runs its `-Command` argument through `/bin/sh`, so
/// a Unix test can prove an explicit shell family reached the spawn.
#[cfg(unix)]
fn shells_with_pwsh_stub(dir: &Path) -> Shells {
  use std::os::unix::fs::PermissionsExt;

  let script = dir.join("pwsh");
  std::fs::write(&script, "#!/bin/sh\nshift\nexec /bin/sh -c \"$1\"\n").expect("write");
  std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
  Shells::resolve(&ShellConfig {
    pwsh: Some(script.to_string_lossy().into_owned()),
    ..ShellConfig::default()
  })
}

/// An omitted shell is the node's answer, and the foreground result says
/// which family that answer meant.
#[cfg(unix)]
#[tokio::test]
async fn an_omitted_shell_foreground_resolves_to_the_platform_default() {
  let dir = temp_dir("shell-default-run");
  let terminal = run_with(&Shells::detect(), None, "printf default", &dir).await;
  let Terminal::Ok(result) = terminal else {
    panic!("the command runs: {terminal:?}");
  };
  let result: ShellRunResult = serde_json::from_value(result).expect("shell result");
  assert_eq!(result.resolved_as, platform_default());
  assert_eq!(result.resolved_as, ShellKind::Bash);
  assert_eq!(result.facts.exit_code, Some(0));
  assert_eq!(result.tail.stdout, "default");
  assert!(
    result.id.is_none(),
    "a small foreground result carries no id"
  );
}

/// The background handle names the same resolution, and the job it admits is
/// really that family.
#[cfg(unix)]
#[tokio::test]
async fn an_omitted_shell_background_resolves_to_the_platform_default() {
  let dir = temp_dir("shell-default-start");
  let jobs = JobManager::new();
  let terminal = start_with(&Shells::detect(), &jobs, None, "printf background", &dir).await;
  let Terminal::Ok(started) = terminal else {
    panic!("the job starts: {terminal:?}");
  };
  let started: ShellStartResult = serde_json::from_value(started).expect("start result");
  assert_eq!(started.resolved_as, platform_default());
  assert_eq!(started.resolved_as, ShellKind::Bash);

  let job = jobs.get(&started.id).expect("admitted");
  assert_eq!(job.snapshot().kind, ShellKind::Bash);
  // The job answered with a result that already exists: one byte of output is
  // still a readable file, because a background job is read after the answer.
  assert!(
    job
      .stream()
      .path()
      .expect("a job always has a file")
      .exists()
  );
  let settled = jobs.settle_wait(&started.id, Duration::from_secs(5)).await;
  assert_eq!(settled.status, JobStatus::Completed);
  assert_eq!(page(job.stream(), &["1-10", "raw"]).text, "background");
}

/// An explicit family still wins over the platform default, and both result
/// paths report the family that actually ran.
#[cfg(unix)]
#[tokio::test]
async fn an_explicit_shell_overrides_the_platform_default_in_both_paths() {
  let dir = temp_dir("shell-explicit");
  let shells = shells_with_pwsh_stub(&dir);

  let terminal = run_with(&shells, Some("pwsh"), "printf explicit", &dir).await;
  let Terminal::Ok(result) = terminal else {
    panic!("the command runs: {terminal:?}");
  };
  let result: ShellRunResult = serde_json::from_value(result).expect("shell result");
  assert_eq!(result.resolved_as, ShellKind::Pwsh);
  assert_eq!(result.tail.stdout, "explicit");

  let jobs = JobManager::new();
  let terminal = start_with(&shells, &jobs, Some("pwsh"), "printf started", &dir).await;
  let Terminal::Ok(started) = terminal else {
    panic!("the job starts: {terminal:?}");
  };
  let started: ShellStartResult = serde_json::from_value(started).expect("start result");
  assert_eq!(started.resolved_as, ShellKind::Pwsh);
  assert_eq!(
    jobs.get(&started.id).expect("admitted").snapshot().kind,
    ShellKind::Pwsh
  );
}

/// One `shell.start` against a fresh node, answered as the dispatcher sees it.
async fn start_in(
  jobs: &JobManager,
  streams: &Arc<StreamStore>,
  command: &str,
  workdir: &Path,
) -> Terminal {
  let (task, _rx) = start_task(command, workdir, StopSignal::new());
  background(
    task,
    &Shells::detect(),
    &Registry::new(),
    jobs,
    streams,
    &notices(),
    true,
  )
  .await
}

/// The leader and grandchild pids a test command wrote, once the file exists.
#[cfg(unix)]
async fn written_pids(path: &Path) -> (i32, i32) {
  for _ in 0..250 {
    if let Ok(text) = std::fs::read_to_string(path) {
      let mut parts = text.split_whitespace();
      if let (Some(leader), Some(child)) = (parts.next(), parts.next())
        && let (Ok(leader), Ok(child)) = (leader.parse::<i32>(), child.parse::<i32>())
      {
        return (leader, child);
      }
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  panic!("the command never wrote its pids");
}

/// A start this node has no room for is refused before anything runs: a
/// command that did run would leave its marker, and a process, behind.
#[cfg(unix)]
#[tokio::test]
async fn a_refused_start_never_runs_the_command() {
  let dir = temp_dir("job-capacity");
  let marker = dir.join("spawned");
  let jobs = JobManager::new();
  let streams = streams();
  // Every slot is live, so nothing can be evicted to make room.
  for _ in 0..sigil_protocol::rpc::shared::MAX_RETAINED_JOBS {
    jobs
      .reserve(
        ShellKind::Bash,
        "occupied".to_string(),
        None,
        Arc::clone(&streams),
        Default::default(),
        64 * 1024,
      )
      .expect("a free slot")
      .commit();
  }
  let command = format!("printf spawned > '{}'; sleep 30", marker.display());

  let terminal = start_in(&jobs, &streams, &command, &dir).await;
  let Terminal::Err(error) = terminal else {
    panic!("a full table must refuse the start");
  };
  assert_eq!(error.code.as_str(), "overloaded");
  assert_eq!(
    error.reason(),
    Some(sigil_protocol::rpc::shared::REASON_JOB_CAPACITY)
  );

  // A wrong implementation spawned first and killed after: the command would
  // have had time to write its marker.
  tokio::time::sleep(Duration::from_millis(250)).await;
  assert!(!marker.exists(), "the refused command must never have run");
  assert_eq!(
    jobs.list().len(),
    sigil_protocol::rpc::shared::MAX_RETAINED_JOBS as usize,
    "a refusal adds no record"
  );
}

/// A kill that lands between admission and the attach has no group to signal.
/// The attach must deliver that stop to the group it creates.
#[cfg(unix)]
#[tokio::test]
async fn a_kill_before_the_group_is_attached_still_reaches_it() {
  let dir = temp_dir("job-attach-race");
  let command = "while :; do sleep 0.05; done".to_string();
  let shells = Shells::detect();
  let program = shells.path(ShellKind::Bash).expect("bash on a Unix node");
  let jobs = JobManager::new();
  let streams = streams();

  let reservation = jobs
    .reserve(
      ShellKind::Bash,
      command.clone(),
      None,
      Arc::clone(&streams),
      Default::default(),
      64 * 1024,
    )
    .expect("a free slot");
  let mut line = command_for(
    program,
    ShellKind::Bash,
    &command,
    &dir,
    &std::collections::BTreeMap::new(),
  );
  let mut child = line.spawn().expect("the command starts");
  let tree = Tree::new(&*child);

  // The window under test: the job is registered, the group is not attached.
  let job = reservation.commit();
  let killed = jobs
    .kill(&JobKillParams {
      id: job.id().to_string(),
      reason: Some("cancelled".to_string()),
    })
    .expect("kill");
  assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
  assert_eq!(job.status(), JobStatus::Stopping);

  job.attach_tree(tree);
  let status = tokio::time::timeout(Duration::from_secs(5), wait_leader(&mut *child))
    .await
    .expect("attach must deliver the stop the kill could not")
    .expect("the leader is reaped");
  assert!(!status.success(), "SIGTERM ended the untrapped shell");
}

/// The leader can be gone while the pipes stay open. §4.7 calls that window
/// `stopping`, and a first kill in it is not a duplicate: it must send SIGTERM
/// to the group holding the pipes, and the settlement is `killed`.
#[cfg(unix)]
#[tokio::test]
async fn a_kill_after_the_leader_exited_still_reaches_the_draining_group() {
  let dir = temp_dir("job-drain-race");
  let pids = dir.join("pids");
  let marker = dir.join("termed");
  // The leader writes both pids and exits at once. The grandchild keeps the
  // pipes open and records the SIGTERM it traps, so the test can tell a
  // signal that was sent from one that was skipped.
  let command = format!(
    "( trap 'printf term > {marker}; exit 0' TERM; while :; do sleep 0.05; done ) & \
         printf '%s %s\\n' \"$$\" \"$!\" > '{pids}'; exit 0",
    marker = marker.display(),
    pids = pids.display()
  );
  let jobs = JobManager::new();
  let streams = streams();
  let Terminal::Ok(started) = start_in(&jobs, &streams, &command, &dir).await else {
    panic!("the job starts");
  };
  let job_id = started["id"].as_str().expect("an id").to_string();
  let job = jobs.get(&job_id).expect("admitted");

  let (leader, child) = written_pids(&pids).await;
  // The leader must be reaped *and* the record must already say `stopping`:
  // that is the window §4.7 describes, and it is where the kill lands.
  let mut draining = false;
  for _ in 0..150 {
    if !alive(leader) && job.status() == JobStatus::Stopping {
      draining = true;
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert!(
    draining,
    "the leader-exited drain window is `stopping`, not `running`"
  );
  assert!(alive(child), "the grandchild holds the pipes open");
  assert!(!marker.exists(), "nothing has signalled the group yet");

  let killed = jobs
    .kill(&JobKillParams {
      id: job_id.clone(),
      reason: Some("drain".to_string()),
    })
    .expect("kill");
  assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
  assert_eq!(
    killed.job.status,
    JobStatus::Stopping,
    "the kill requests the stop, the settlement reports it"
  );

  for _ in 0..150 {
    if marker.exists() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(
    marker.exists(),
    "the first kill in the drain window must send SIGTERM"
  );

  let settled = jobs.settle_wait(&job_id, Duration::from_secs(5)).await;
  assert_eq!(settled.status, JobStatus::Killed);
  assert_eq!(settled.detail.as_deref(), Some("killed: drain"));
  // The subshell is reparented when the leader exits, so its exit is reaped
  // by init, not by this process: poll instead of assuming it is already gone.
  for _ in 0..100 {
    if !alive(child) {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(
    !alive(child),
    "the group that kept the pipes open must be gone"
  );
}

/// A group that ignores SIGTERM must not hold the job in `stopping` forever:
/// the trap proves SIGTERM arrived, staying alive proves it was not enough,
/// and the SIGKILL that follows is what settles the job.
#[cfg(unix)]
#[tokio::test]
async fn a_group_that_ignores_sigterm_is_killed_after_the_grace() {
  let dir = temp_dir("job-term-grace");
  let ready = dir.join("ready");
  let marker = dir.join("termed");
  let command = format!(
    "trap 'printf term >> {}' TERM; printf ready > {}; while :; do sleep 0.05; done",
    marker.display(),
    ready.display()
  );
  let jobs = JobManager::new();
  let streams = streams();
  let Terminal::Ok(started) = start_in(&jobs, &streams, &command, &dir).await else {
    panic!("the job starts");
  };
  let job_id = started["id"].as_str().expect("an id").to_string();
  for _ in 0..150 {
    if ready.exists() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(ready.exists(), "the TERM trap is installed before the kill");

  let began = Instant::now();
  let killed = jobs
    .kill(&JobKillParams {
      id: job_id.clone(),
      reason: Some("stubborn".to_string()),
    })
    .expect("kill");
  assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
  assert_eq!(
    killed.job.status,
    JobStatus::Stopping,
    "a kill is a request"
  );

  tokio::time::sleep(Duration::from_millis(300)).await;
  assert!(marker.exists(), "the group was asked to stop with SIGTERM");
  assert_eq!(
    jobs.get(&job_id).expect("job").status(),
    JobStatus::Stopping,
    "SIGTERM alone must not settle a group that ignores it"
  );
  assert!(began.elapsed() < KILL_GRACE, "the grace is not over yet");

  let settled = jobs
    .settle_wait(&job_id, KILL_GRACE + Duration::from_secs(3))
    .await;
  assert_eq!(settled.status, JobStatus::Killed);
  assert!(settled.finished_at.is_some());
  assert!(
    began.elapsed() >= KILL_GRACE,
    "the SIGKILL waits for the grace"
  );
}
