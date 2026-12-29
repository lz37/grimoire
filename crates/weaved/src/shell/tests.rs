#[cfg(unix)]
use result_core::Limits;
#[cfg(unix)]
use sigil_protocol::frame::{Request, WeavedToSigil};
#[cfg(unix)]
use sigil_protocol::rpc::job::{JobKillOutcome, JobKillParams};
use tokio::sync::mpsc;

use super::cwd::directory;
use super::plan::{resolve_target, unavailable};
use super::*;
#[cfg(unix)]
use crate::job::KILL_GRACE;
use crate::stream::ResultOwner;
#[cfg(unix)]
use crate::stream::{NativeStream, open_store};
#[cfg(unix)]
use crate::test_support::alive;
#[cfg(unix)]
use crate::test_support::page;
use crate::test_support::temp_dir;

/// A result directory of this test's own: every stream is created inside it.
#[cfg(unix)]
fn streams() -> Arc<StreamStore> {
  open_store(temp_dir("shell-streams"), Limits::default()).expect("open store")
}

#[cfg(unix)]
fn notices() -> Arc<Notices> {
  Notices::new()
}

#[cfg(unix)]
fn unbridged(task: StreamTask) -> Invocation {
  Invocation {
    handoff: None,
    task,
    link: LinkContext::default(),
  }
}

#[cfg(target_os = "linux")]
mod resident;
#[cfg(windows)]
mod windows;

#[cfg(any(target_os = "linux", windows))]
#[tokio::test]
async fn a_removed_path_leaves_only_the_bridge_commands_searchable() {
  let root = temp_dir("shell-bridge-unset-path");
  let cwd_decoy = root.join(if cfg!(windows) {
    "targetcall.exe"
  } else {
    "targetcall"
  });
  std::fs::write(&cwd_decoy, "not the bridge").unwrap();
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&cwd_decoy, std::fs::Permissions::from_mode(0o700)).unwrap();
  }
  let shells = Shells::detect();
  let family = platform_default();
  let program = shells
    .path(family)
    .expect("the native test shell is installed");
  let probe = if cfg!(windows) {
    "$env:PATH; (Get-Command targetcall -CommandType Application -ErrorAction Stop).Source"
  } else {
    "printf '%s\\n' \"$PATH\"; command -v targetcall"
  };
  let mut environment = Environment::default();
  environment.unset.insert("PATH".into());
  let (out, _frames) = mpsc::channel(2);
  let link = magehand::Link::new(out);
  let id = "unset-path-bridge";
  let channel = link
    .reserve_shell(Some(id))
    .expect("reserve the test bridge");
  let (mut wrapped, bridge) = command_for(
    program,
    family,
    probe,
    &root,
    &environment,
    Some(ShellCommands {
      channel: id.to_string(),
      names: Vec::new(),
    }),
    Some(channel),
  )
  .expect("prepare the native shell");
  let bridge = bridge.expect("the native test platform provides a bridge");
  let injection = bridge.injection();
  let mut child = wrapped.spawn().expect("launch the native shell");
  let mut out = child.stdout().take().unwrap();
  let mut err = child.stderr().take().unwrap();
  let mut stdout = String::new();
  let mut stderr = String::new();
  let (status, _, _) = tokio::time::timeout(Duration::from_secs(5), async {
    tokio::try_join!(
      wait_leader(&mut *child),
      out.read_to_string(&mut stdout),
      err.read_to_string(&mut stderr)
    )
  })
  .await
  .expect("the shell probe exits")
  .expect("read the shell probe");
  assert!(status.success(), "{stderr}");
  let mut lines = stdout.lines();
  let search = std::env::split_paths(lines.next().expect("the effective PATH")).collect::<Vec<_>>();
  assert_eq!(search, [injection.bin_dir]);
  let discovered = std::fs::canonicalize(lines.next().expect("the discovered command")).unwrap();
  assert_eq!(
    discovered,
    std::fs::canonicalize(injection.executable).unwrap()
  );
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
  assert!(shells.available().iter().any(|name| name == "bash"));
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
  for (kind, flag) in [(ShellKind::Bash, "-c"), (ShellKind::Pwsh, "-Command")] {
    let mut process = tokio::process::Command::new("shell");
    shell_args(&mut process, kind, "echo a b");
    let args: Vec<_> = process.as_std().get_args().collect();
    assert!(args.ends_with(&[std::ffi::OsStr::new(flag), std::ffi::OsStr::new("echo a b")]));
  }
}

// ---- background jobs: admission, the kill races, and the grace ----------

/// One `shell.start` request as the dispatcher would hand it over. An absent
/// shell is absent from the JSON, exactly as a caller would omit it.
#[cfg(unix)]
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
      binding: None,
      deadline_ms: 5_000,
    },
    out,
    stop,
    watch: crate::observe::Watch::new(),
  };
  (task, rx)
}

#[cfg(unix)]
fn start_task(
  command: &str,
  workdir: &Path,
  stop: StopSignal,
) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
  start_task_with(Some("bash"), command, workdir, stop)
}

/// One `shell.run` request, with the shell omitted from the JSON when `None`.
#[cfg(unix)]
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
      binding: None,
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
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &Registry::new(),
    &streams,
    false,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("global shell is closed");
  };
  assert_eq!(error.code, ErrorCode::ShellUnavailable);
  assert_eq!(error.reason(), Some("global_shell_disabled"));
}

/// A node-scoped call whose cwd happens to be inside an open workspace still
/// needs `global_shell`; it must not inherit workspace capability by path.
#[cfg(unix)]
#[tokio::test]
async fn a_node_shell_inside_a_workspace_does_not_inherit_workspace_shell_access() {
  let dir = temp_dir("shell-node-in-ws");
  let root = std::fs::canonicalize(&dir).expect("canonical");
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&root),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open");
  let (task, _rx) = run_task(Some("bash"), "true", &root);
  let streams = streams();
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &registry,
    &streams,
    false,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("node shell must still obey global_shell");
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
    ..crate::config::EnvironmentConfig::default()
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
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &registry,
    &streams,
    false,
  )
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("the shell must run: {terminal:?}");
  };
  let result: sigil_protocol::rpc::shell::ShellRunResult =
    serde_json::from_value(value).expect("shell result");
  assert_eq!(result.tail.stdout, "from-direnv");
}

#[test]
fn a_shell_workspace_target_captures_its_root_and_registration_at_resolution() {
  let first = std::fs::canonicalize(temp_dir("shell-target-first")).expect("canonical");
  let second = std::fs::canonicalize(temp_dir("shell-target-second")).expect("canonical");
  let registry = Registry::new();
  let opened = registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&first),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open first root");
  let first_token = opened.registration.expect("registration token");
  let (owner, workspace) =
    resolve_target(Some("caller"), Some("proj"), None, &registry).expect("resolved target");
  let workspace = workspace.expect("workspace label");
  assert_eq!(workspace.alias, "proj");
  assert_eq!(workspace.root, fs::path::display(&first));
  assert_eq!(
    workspace.registration.as_deref(),
    Some(first_token.as_str())
  );
  assert_eq!(
    owner.key(),
    ResultOwner::workspace(Some("caller"), "proj", &first).key()
  );
  assert!(
    resolve_target(Some("caller"), Some("missing"), None, &registry).is_err(),
    "an unknown workspace has no owner instead of falling back to the node"
  );

  registry
    .close(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: "proj".to_string(),
    })
    .expect("close");
  let reopened = registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&second),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open second root");
  let second_token = reopened.registration.expect("new token");
  assert_ne!(first_token, second_token);
  let (moved, notice) =
    resolve_target(Some("caller"), Some("proj"), None, &registry).expect("resolved moved target");
  let moved_label = notice.expect("moved label");
  assert_eq!(moved_label.alias, "proj");
  assert_eq!(moved_label.root, fs::path::display(&second));
  assert_eq!(
    moved_label.registration.as_deref(),
    Some(second_token.as_str())
  );
  assert_ne!(moved.key(), owner.key());

  // A bound registration from original admission is kept verbatim instead of
  // being replaced by a later lookup.
  let (_, bound) = resolve_target(Some("caller"), Some("proj"), Some(&first_token), &registry)
    .expect("bound target");
  assert_eq!(bound.expect("bound label").registration, Some(first_token));
  assert_eq!(
    owner.key(),
    ResultOwner::workspace(Some("caller"), "proj", &first).key(),
    "the launch capture still names the original root"
  );
}

/// One `shell.start` against the given shells set.
#[cfg(unix)]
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
    unbridged(task),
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
#[cfg(unix)]
async fn run_with(shells: &Shells, shell: Option<&str>, command: &str, workdir: &Path) -> Terminal {
  let (task, _rx) = run_task(shell, command, workdir);
  let streams = streams();
  start(unbridged(task), shells, &Registry::new(), &streams, true).await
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
#[cfg(unix)]
async fn start_in(
  jobs: &JobManager,
  streams: &Arc<StreamStore>,
  command: &str,
  workdir: &Path,
) -> Terminal {
  let (task, _rx) = start_task(command, workdir, StopSignal::new());
  background(
    unbridged(task),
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
  let (mut line, _) = command_for(
    program,
    ShellKind::Bash,
    &command,
    &dir,
    &Environment::default(),
    None,
    None,
  )
  .expect("prepare command");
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

  job.attach_tree(tree, || None);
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

/// A promoted foreground job keeps its process tree through pipe drain: a
/// descendant that outlives the already-reaped leader is still signalled by a
/// kill in the drain window, rather than leaving the job with an empty tree.
#[cfg(unix)]
#[tokio::test]
async fn a_promoted_foreground_tree_is_killed_while_pipes_drain() {
  use sigil_protocol::frame::Response;
  use sigil_protocol::rpc::methods::{
    METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_SHELL_HANDOFF, METHOD_SHELL_RUN, METHOD_WORKSPACE_OPEN,
  };

  use crate::exec::{Backend, Dispatcher, NodeBackend};
  use crate::test_support::request;

  let dir = std::fs::canonicalize(temp_dir("shell-handoff-drain")).expect("canonical dir");
  let pids = dir.join("pids");
  let marker = dir.join("termed");
  let command = format!(
    "( trap 'printf term > {marker}; exit 0' TERM; while :; do sleep 0.05; done ) & \
         printf '%s %s\\n' \"$$\" \"$!\" > '{pids}'; exit 0",
    marker = marker.display(),
    pids = pids.display()
  );
  let backend = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));
  let watch = crate::observe::Watch::new();
  let Terminal::Ok(_) = backend.execute(
    &request(
      "open",
      METHOD_WORKSPACE_OPEN,
      json!({"name": "project", "path": dir}),
      5_000,
    ),
    &watch,
  ) else {
    panic!("workspace opens for the handoff fixture");
  };
  let (out, mut frames) = mpsc::channel(64);
  let mut dispatcher = Dispatcher::new(out, backend.clone(), Arc::clone(&watch));
  dispatcher.spawn(request(
    "fg",
    METHOD_SHELL_RUN,
    json!({
        "command": command,
        "workspace": "project",
        "workdir": ".",
        "handoff": true,
        "timeout_ms": 5_000,
    }),
    10_000,
  ));

  tokio::time::timeout(Duration::from_secs(5), async {
    loop {
      match frames.recv().await.expect("a frame") {
        WeavedToSigil::Event(event) if event.id == "fg" && event.stream == "shell_started" => {
          break;
        }
        _ => {}
      }
    }
  })
  .await
  .expect("the command announces shell_started");

  dispatcher.spawn(request(
    "handoff",
    METHOD_SHELL_HANDOFF,
    json!({"request": "fg"}),
    5_000,
  ));
  let started = tokio::time::timeout(Duration::from_secs(5), async {
    loop {
      match frames.recv().await.expect("a frame") {
        WeavedToSigil::Response(Response::Ok { id, result }) if id == "fg" => break result,
        WeavedToSigil::Response(Response::Err { id, error }) if id == "fg" => {
          panic!("handoff answer failed: {error:?}")
        }
        _ => {}
      }
    }
  })
  .await
  .expect("the promoted command answers with its job id");
  let job_id = started["id"].as_str().expect("promoted job id").to_string();

  let snapshot = |backend: &NodeBackend| {
    let terminal = backend.execute(
      &request("get", METHOD_JOB_GET, json!({"id": job_id.clone()}), 5_000),
      &watch,
    );
    let Terminal::Ok(record) = terminal else {
      panic!("job.get failed: {terminal:?}");
    };
    record
  };

  let (leader, child) = written_pids(&pids).await;
  let mut draining = false;
  for _ in 0..150 {
    let record = snapshot(&backend);
    if !alive(leader) && record["status"] == "stopping" {
      draining = true;
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert!(
    draining,
    "the promoted job is in its drain window after the leader exits"
  );
  assert!(alive(child), "the descendant still holds the pipes open");
  assert!(!marker.exists(), "nothing has signalled the group yet");

  dispatcher.spawn(request(
    "kill",
    METHOD_JOB_KILL,
    json!({"id": job_id.clone(), "reason": "drain"}),
    5_000,
  ));
  for _ in 0..150 {
    if marker.exists() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(
    marker.exists(),
    "a kill during pipe drain must signal the promoted tree's descendants"
  );

  let mut settled = None;
  for _ in 0..150 {
    let record = snapshot(&backend);
    if record["status"] == "killed" {
      settled = Some(record);
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  let settled = settled.expect("the promoted job settles as killed");
  assert_eq!(settled["detail"], "killed: drain");
  for _ in 0..100 {
    if !alive(child) {
      break;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
  }
  assert!(
    !alive(child),
    "the descendant that kept the pipes open must be gone"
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

#[cfg(unix)]
fn task_with(
  method: &str,
  params: serde_json::Value,
  deadline_ms: u64,
) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
  let (out, rx) = mpsc::channel(8);
  let task = StreamTask {
    request: Request {
      id: "t1".to_string(),
      method: method.to_string(),
      params,
      agent: Some("caller".to_string()),
      session: None,
      binding: None,
      deadline_ms,
    },
    out,
    stop: StopSignal::new(),
    watch: crate::observe::Watch::new(),
  };
  (task, rx)
}

#[cfg(unix)]
#[tokio::test]
async fn an_omitted_workdir_uses_the_configured_node_default() {
  let dir = std::fs::canonicalize(temp_dir("shell-default-cwd")).expect("canonical");
  let shells = Shells::resolve(&ShellConfig {
    default_workdir: Some(dir.to_string_lossy().into_owned()),
    ..ShellConfig::default()
  });
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({ "shell": "bash", "command": "pwd", "timeout_ms": 5_000 }),
    10_000,
  );
  let streams = streams();
  let terminal = start(unbridged(task), &shells, &Registry::new(), &streams, true).await;
  let Terminal::Ok(value) = terminal else {
    panic!("the command runs: {terminal:?}");
  };
  let result: ShellRunResult = serde_json::from_value(value).expect("shell result");
  assert_eq!(result.tail.stdout, fs::path::display(&dir));
  assert!(
    result.program.is_none(),
    "a normal call carries no program data"
  );
}

#[cfg(unix)]
#[tokio::test]
async fn background_omitted_workdir_uses_the_same_configured_default() {
  let dir = std::fs::canonicalize(temp_dir("shell-default-cwd-bg")).expect("canonical");
  let shells = Shells::resolve(&ShellConfig {
    default_workdir: Some(dir.to_string_lossy().into_owned()),
    ..ShellConfig::default()
  });
  let jobs = JobManager::new();
  let streams = streams();
  let notices = notices();
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_START,
    json!({ "shell": "bash", "command": "printf ok" }),
    5_000,
  );
  let terminal = background(
    unbridged(task),
    &shells,
    &Registry::new(),
    &jobs,
    &streams,
    &notices,
    true,
  )
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("the job starts: {terminal:?}");
  };
  let started: ShellStartResult = serde_json::from_value(value).expect("start result");
  assert_eq!(started.workdir, fs::path::display(&dir));
  let settled = jobs.settle_wait(&started.id, Duration::from_secs(5)).await;
  assert_eq!(settled.status, JobStatus::Completed);
}

#[cfg(unix)]
#[tokio::test]
async fn a_finished_workspace_job_notice_keeps_the_original_registration_and_completion_time() {
  let root = std::fs::canonicalize(temp_dir("shell-notice-registration")).expect("canonical");
  let registry = Registry::new();
  let opened = registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&root),
      name: Some("project".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open");
  let original_registration = opened.registration.expect("registration token");
  let go = root.join("go");
  let command = format!(
    "while [ ! -e '{}' ]; do sleep 0.02; done; printf 'done\\n'",
    go.display()
  );
  let jobs = JobManager::new();
  let streams = streams();
  let notices = notices();
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_START,
    json!({
        "shell": "bash",
        "command": command,
        "workspace": "project",
        "workdir": ".",
    }),
    5_000,
  );
  let terminal = background(
    unbridged(task),
    &Shells::detect(),
    &registry,
    &jobs,
    &streams,
    &notices,
    true,
  )
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("the workspace job starts: {terminal:?}");
  };
  let started: ShellStartResult = serde_json::from_value(value).expect("start result");

  // The name is closed and reopened while the job runs; the notice must still
  // carry the registration that admitted the original start.
  registry
    .close(&sigil_protocol::rpc::workspace::WorkspaceNameParams {
      name: "project".to_string(),
    })
    .expect("close");
  let reopened = registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&root),
      name: Some("project".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("reopen");
  assert_ne!(
    reopened.registration.as_deref(),
    Some(original_registration.as_str())
  );
  std::fs::write(&go, "go").expect("release job");
  let settled = jobs.settle_wait(&started.id, Duration::from_secs(5)).await;
  let completed_ms = settled.finished_at.expect("job completion time");
  assert!(completed_ms > 0);

  let mut found = None;
  for _ in 0..200 {
    for notice in notices.ready(Instant::now()) {
      if notice.kind == sigil_protocol::frame::NOTIFY_JOB_FINISHED
        && notice.data["id"].as_str() == Some(started.id.as_str())
      {
        found = Some(notice);
      }
    }
    if found.is_some() {
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  let notice = found.expect("job_finished notice");
  assert_eq!(notice.data["workspace"], "project");
  assert_eq!(notice.data["workspace_root"], fs::path::display(&root));
  assert_eq!(
    notice.data["workspace_registration"],
    json!(original_registration)
  );
  assert_eq!(
    notice.data["completed_ms"],
    json!(completed_ms),
    "completed_ms is the original completion clock, not the harvest time"
  );
}

#[cfg(unix)]
#[tokio::test]
async fn an_unusable_configured_default_fails_before_running() {
  let root = temp_dir("shell-bad-cwd");
  let marker = root.join("ran");
  let file = root.join("file");
  std::fs::write(&file, "x").expect("file");
  let shells = Shells::resolve(&ShellConfig {
    default_workdir: Some(file.to_string_lossy().into_owned()),
    ..ShellConfig::default()
  });
  let command = format!("touch '{}'", marker.display());
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({ "shell": "bash", "command": command, "timeout_ms": 5_000 }),
    10_000,
  );
  let streams = streams();
  let terminal = start(unbridged(task), &shells, &Registry::new(), &streams, true).await;
  assert!(
    matches!(terminal, Terminal::Err(_)),
    "invalid config must fail"
  );
  assert!(!marker.exists(), "nothing ran");
}

#[cfg(unix)]
#[tokio::test]
async fn shell_run_program_data_preserves_exact_channels_and_exit() {
  let dir = temp_dir("shell-program");
  let streams = streams();
  for (id, command, program_bytes, check) in [
    (
      "p1",
      "printf 'out\\r\\n'; printf 'err' >&2",
      4096u64,
      "complete",
    ),
    ("p2", "printf 'x\\n'; exit 7", 4096u64, "complete"),
    ("p3", "printf 'abcd'; exit 0", 0u64, "limit"),
    ("p4", "printf 'abcd'; exit 0", 3u64, "limit"),
    (
      "p5",
      "printf '\\xff'; printf 'ok\\n' >&2",
      4096u64,
      "partial",
    ),
  ] {
    let (task, _rx) = task_with(
      sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
      json!({
          "shell": "bash",
          "command": command,
          "workdir": dir.to_string_lossy(),
          "timeout_ms": 5_000,
          "program_bytes": program_bytes,
      }),
      10_000,
    );
    let terminal = start(
      unbridged(task),
      &Shells::detect(),
      &Registry::new(),
      &streams,
      true,
    )
    .await;
    let Terminal::Ok(value) = terminal else {
      panic!("{id} must run: {terminal:?}");
    };
    assert_eq!(value["program"]["status"], json!(check), "{id}: {value}");
    match id {
      "p1" => {
        assert_eq!(value["program"]["value"]["stdout"], json!("out\r\n"));
        assert_eq!(value["program"]["value"]["stderr"], json!("err"));
        assert_eq!(value["program"]["value"]["exit_code"], json!(0));
        assert_eq!(value["program"]["value"]["signal"], json!(null));
      }
      "p2" => {
        assert_eq!(value["program"]["value"]["stdout"], json!("x\n"));
        assert_eq!(value["program"]["value"]["exit_code"], json!(7));
      }
      "p3" | "p4" => {
        assert_eq!(value["program"]["reason"], json!("program_bytes"));
        assert!(value["program"].get("value").is_none());
      }
      "p5" => {
        assert_eq!(value["program"]["reason"], json!("non_utf8"));
        assert_eq!(value["program"]["value"]["stdout"], json!(null));
        assert_eq!(value["program"]["value"]["stderr"], json!("ok\n"));
        assert_eq!(value["program"]["value"]["exit_code"], json!(0));
      }
      _ => unreachable!(),
    }
  }
}

#[cfg(unix)]
#[tokio::test]
async fn a_transport_deadline_kills_the_subprocess_tree_without_rerunning() {
  let dir = temp_dir("shell-rpc-deadline");
  let marker = dir.join("late");
  let command = format!(
    "sh -c 'sleep 0.7; touch \"{}\"' & sleep 30",
    marker.display()
  );
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": 30_000,
        "program_bytes": 1024,
    }),
    300,
  );
  let streams = streams();
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &Registry::new(),
    &streams,
    true,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("the transport deadline must fail the call");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert!(
    error
      .data
      .as_ref()
      .is_none_or(|data| data.get("program").is_none()),
    "protocol errors carry no program data"
  );
  tokio::time::sleep(Duration::from_millis(900)).await;
  assert!(
    !marker.exists(),
    "the whole process group must be reaped at the RPC deadline"
  );
}

#[cfg(unix)]
async fn wait_until(path: &Path) {
  for _ in 0..300 {
    if path.exists() {
      return;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  panic!("{} was never written", path.display());
}

#[cfg(unix)]
#[tokio::test]
async fn a_foreground_command_timeout_kills_the_child_tree_exactly_once() {
  let dir = temp_dir("shell-timeout-once");
  let ready = dir.join("ready");
  let late = dir.join("late");
  let count = dir.join("count");
  let command = format!(
    "printf run >> '{count}'; sh -c 'sleep 1.5; touch \"{late}\"' & printf ready > '{ready}'; sleep 30",
    count = count.display(),
    late = late.display(),
    ready = ready.display()
  );
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": 1200,
    }),
    10_000,
  );
  let streams = streams();
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &Registry::new(),
    &streams,
    true,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("the command timeout must fail the call");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some("command_timeout"));
  assert!(ready.exists(), "the command started before its timeout");
  tokio::time::sleep(Duration::from_millis(1800)).await;
  assert!(
    !late.exists(),
    "the child tree must not survive the timeout"
  );
  assert_eq!(
    std::fs::read_to_string(&count).expect("count"),
    "run",
    "the command must have run exactly once"
  );
}

/// A foreground output that cannot spill has no usable address: the command
/// still ran once, and the answer is the read-only execution marker.
#[cfg(unix)]
#[tokio::test]
async fn an_unclosed_foreground_spill_reports_execution_without_an_address() {
  let dir = temp_dir("shell-unclosed-spill");
  let count = dir.join("count");
  let store_dir = temp_dir("shell-unclosed-spill-streams");
  let streams = open_store(store_dir.clone(), Limits::default()).expect("stream store");
  std::fs::remove_dir_all(&store_dir).expect("remove the result directory");
  let command = format!(
    "printf run >> '{count}'; i=0; while [ \"$i\" -lt 200 ]; do printf '%080d\\n' \"$i\"; i=$((i+1)); done",
    count = count.display()
  );
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": 5_000,
        "max_bytes": 4096,
    }),
    10_000,
  );
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &Registry::new(),
    &streams,
    true,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a result that never spilled must not answer success: {terminal:?}");
  };
  assert_eq!(error.code, ErrorCode::Gone);
  assert_eq!(error.reason(), Some(REASON_RESULT_UNAVAILABLE));
  let data = error.data.expect("structured data");
  assert_eq!(data["execution_completed"], true);
  assert_eq!(data["termination"]["reason"], "exit");
  assert_eq!(data["termination"]["exit_code"], 0);
  assert!(
    data.get("id").is_none(),
    "an unclosed spill publishes no id"
  );
  assert_eq!(
    std::fs::read_to_string(&count).expect("count"),
    "run",
    "the command ran exactly once"
  );
}

/// A close failure after the result spilled also withholds its allocated id;
/// the sealed timeout case below keeps its existing with_output receipt.
#[cfg(unix)]
#[tokio::test]
async fn an_unclosed_foreground_close_reports_execution_without_an_address() {
  let dir = temp_dir("shell-unclosed-close");
  let count = dir.join("count");
  let release = dir.join("release");
  let store_dir = temp_dir("shell-unclosed-close-streams");
  let streams = open_store(store_dir.clone(), Limits::default()).expect("stream store");
  let command = format!(
    "printf run >> '{count}'; i=0; while [ \"$i\" -lt 200 ]; do printf '%080d\\n' \"$i\"; i=$((i+1)); done; printf 'READY-FOR-CLOSE\\n'; while [ ! -f '{release}' ]; do sleep 0.01; done",
    count = count.display(),
    release = release.display()
  );
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": 5_000,
        "max_bytes": 4096,
    }),
    10_000,
  );
  let shells = Arc::new(Shells::detect());
  let registry = Arc::new(Registry::new());
  let probe = Arc::clone(&streams);
  let handle =
    tokio::spawn(async move { start(unbridged(task), &shells, &registry, &streams, true).await });
  let mut spilled = false;
  for _ in 0..500 {
    let found = std::fs::read_dir(&store_dir)
      .expect("result directory")
      .flatten()
      .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
      .any(|content| content.contains("READY-FOR-CLOSE"));
    if found {
      spilled = true;
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  assert!(
    spilled,
    "the foreground result spilled before the close failure"
  );
  probe.storage().fail_appends(true);
  std::fs::write(&release, "release").expect("release the command");
  let terminal = handle.await.expect("task joins");
  let Terminal::Err(error) = terminal else {
    panic!("a result that did not close must not answer success: {terminal:?}");
  };
  assert_eq!(error.code, ErrorCode::Gone);
  assert_eq!(error.reason(), Some(REASON_RESULT_UNAVAILABLE));
  let data = error.data.expect("structured data");
  assert_eq!(data["execution_completed"], true);
  assert_eq!(data["termination"]["reason"], "exit");
  assert_eq!(data["termination"]["exit_code"], 0);
  assert!(
    data.get("id").is_none(),
    "an unclosed close publishes no id"
  );
  assert_eq!(
    std::fs::read_to_string(&count).expect("count"),
    "run",
    "the command ran exactly once"
  );
  let unclosed = std::fs::read_dir(&store_dir)
    .expect("result directory")
    .flatten()
    .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
    .any(|content| content.contains("READY-FOR-CLOSE") && !content.contains("\"k\":\"end\""));
  assert!(
    unclosed,
    "the result file stayed open after the failed close"
  );
}

/// When the command times out and its result cannot be sealed, the answer keeps
/// the timeout termination facts, the read-only marker, and no result address.
#[cfg(unix)]
#[tokio::test]
async fn an_unclosed_foreground_timeout_keeps_its_termination_facts() {
  let dir = temp_dir("shell-unclosed-timeout");
  let count = dir.join("count");
  let store_dir = temp_dir("shell-unclosed-timeout-streams");
  let streams = open_store(store_dir, Limits::default()).expect("stream store");
  let timeout_ms = 300;
  let command = format!(
    "printf run >> '{count}'; i=0; while [ \"$i\" -lt 200 ]; do printf '%080d\\n' \"$i\"; i=$((i+1)); done; sleep 30",
    count = count.display()
  );
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": timeout_ms,
        "max_bytes": 4096,
    }),
    10_000,
  );
  let shells = Arc::new(Shells::detect());
  let registry = Arc::new(Registry::new());
  streams.storage().fail_appends(true);
  let terminal = start(unbridged(task), &shells, &registry, &streams, true).await;
  let Terminal::Err(error) = terminal else {
    panic!("a timed-out result that did not close must fail: {terminal:?}");
  };
  assert_eq!(error.code, ErrorCode::Gone);
  assert_eq!(error.reason(), Some(REASON_RESULT_UNAVAILABLE));
  assert!(
    error.message.contains("300 ms budget") && error.message.contains("do not repeat"),
    "the message preserves the timeout and the no-replay rule: {}",
    error.message
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["execution_completed"], true);
  assert!(
    data.get("id").is_none(),
    "an unclosed timeout publishes no id"
  );
  assert_eq!(data["termination"]["code"], "timeout");
  assert_eq!(data["termination"]["reason"], REASON_COMMAND_TIMEOUT);
  assert_eq!(data["termination"]["timeout_ms"], timeout_ms);
  assert_eq!(
    std::fs::read_to_string(&count).expect("count"),
    "run",
    "the command ran exactly once"
  );
}

/// A sealed timeout is still a readable disconnect receipt: only an unclosed
/// stream loses its address.
#[cfg(unix)]
#[tokio::test]
async fn a_sealed_foreground_timeout_keeps_its_output_receipt() {
  let dir = temp_dir("shell-sealed-timeout");
  let store_dir = temp_dir("shell-sealed-timeout-streams");
  let streams = open_store(store_dir, Limits::default()).expect("stream store");
  let command =
    "i=0; while [ \"$i\" -lt 200 ]; do printf '%080d\\n' \"$i\"; i=$((i+1)); done; sleep 30";
  let (task, _rx) = task_with(
    sigil_protocol::rpc::methods::METHOD_SHELL_RUN,
    json!({
        "shell": "bash",
        "command": command,
        "workdir": dir.to_string_lossy(),
        "timeout_ms": 500,
        "max_bytes": 4096,
    }),
    10_000,
  );
  let terminal = start(
    unbridged(task),
    &Shells::detect(),
    &Registry::new(),
    &streams,
    true,
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("the command timeout must fail the call");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some(REASON_COMMAND_TIMEOUT));
  let data = error.data.expect("timeout output receipt");
  assert_eq!(data["reason"], REASON_COMMAND_TIMEOUT);
  assert!(data["stdout"].as_str().is_some_and(|text| !text.is_empty()));
  assert_eq!(data["stderr"], "");
  let id = data["id"].as_str().expect("the sealed result has an id");
  assert_eq!(data["facts"]["incomplete_reason"], "disconnect");
  let key = streams
    .resolve(Some(&ResultOwner::node(Some("caller")).key()), id)
    .expect("the sealed result address resolves");
  let page = streams
    .page(&key, &["1-10".to_string()])
    .expect("read the sealed result");
  assert!(
    page.closed,
    "the timeout result is sealed with its end record"
  );
}

#[cfg(unix)]
#[tokio::test]
async fn a_foreground_command_cancel_kills_the_child_tree_exactly_once() {
  let dir = temp_dir("shell-cancel-once");
  let ready = dir.join("ready");
  let late = dir.join("late");
  let count = dir.join("count");
  let command = format!(
    "printf run >> '{count}'; sh -c 'sleep 1.5; touch \"{late}\"' & printf ready > '{ready}'; sleep 30",
    count = count.display(),
    late = late.display(),
    ready = ready.display()
  );
  let (out, _rx) = mpsc::channel(8);
  let stop = StopSignal::new();
  let task = StreamTask {
    request: Request {
      id: "cancel1".to_string(),
      method: sigil_protocol::rpc::methods::METHOD_SHELL_RUN.to_string(),
      params: json!({
          "shell": "bash",
          "command": command,
          "workdir": dir.to_string_lossy(),
          "timeout_ms": 60_000,
      }),
      agent: Some("caller".to_string()),
      session: None,
      binding: None,
      deadline_ms: 65_000,
    },
    out,
    stop: stop.clone(),
    watch: crate::observe::Watch::new(),
  };
  let shells = Arc::new(Shells::detect());
  let registry = Arc::new(Registry::new());
  let streams = streams();
  let handle =
    tokio::spawn(async move { start(unbridged(task), &shells, &registry, &streams, true).await });
  wait_until(&ready).await;
  stop.stop();
  let terminal = handle.await.expect("task joins");
  let Terminal::Err(error) = terminal else {
    panic!("the cancelled command must fail the call");
  };
  assert_eq!(error.code, ErrorCode::Cancelled);
  tokio::time::sleep(Duration::from_millis(1800)).await;
  assert!(
    !late.exists(),
    "the child tree must not survive cancellation"
  );
  assert_eq!(
    std::fs::read_to_string(&count).expect("count"),
    "run",
    "the command must have run exactly once"
  );
}
