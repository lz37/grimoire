use std::os::unix::fs::PermissionsExt;

use serde_json::Value;
use sigil_protocol::rpc::methods::{
  METHOD_RELOAD_COMMIT, METHOD_RELOAD_PREVIEW, METHOD_RESULT_LIST, METHOD_RESULT_READ,
  METHOD_SHELL_HANDOFF, METHOD_SHELL_RELEASE, METHOD_SHELL_RUN, METHOD_WORKSPACE_OPEN,
};
use sigil_protocol::rpc::shell::{REASON_SHELL_QUEUE_STALE, REASON_SHELL_STATE_LOST};
use sigil_protocol::rpc::workspace::{WorkspaceNameParams, WorkspaceOpenParams};

use super::*;
use crate::config::EnvironmentConfig;
use crate::exec::{Backend, Dispatcher, NodeBackend};
use crate::shell::resident::Sessions;
use crate::test_support::request;

struct Fixture {
  root: PathBuf,
  shells: Shells,
  workspaces: Arc<Registry>,
  streams: Arc<StreamStore>,
  sessions: Arc<Sessions>,
  users: Arc<crate::workspace::usage::Consumers>,
}

impl Fixture {
  fn new(label: &str) -> Self {
    let root = std::fs::canonicalize(temp_dir(label)).expect("fixture root");
    let shells = Shells::resolve(&ShellConfig {
      default_workdir: Some(fs::path::display(&root)),
      ..ShellConfig::default()
    });
    assert!(
      shells.supports_resident(),
      "these Linux process tests need Bash, pidfds and procfs"
    );
    Self {
      root,
      shells,
      workspaces: Arc::default(),
      streams: streams(),
      sessions: Arc::default(),
      users: Arc::default(),
    }
  }

  async fn call(&self, agent: &str, mut args: Value) -> Terminal {
    args["session"] = json!("fixture-incarnation");
    let mut request = request("resident", METHOD_SHELL_RUN, args, 8_000);
    request.agent = Some(agent.to_string());
    start(
      Invocation {
        handoff: None,
        task: StreamTask {
          request,
          out: mpsc::channel(4).0,
          stop: StopSignal::new(),
          watch: crate::observe::Watch::new(),
        },
        link: LinkContext {
          sessions: Arc::clone(&self.sessions),
          users: Arc::clone(&self.users),
          ..LinkContext::default()
        },
      },
      &self.shells,
      &self.workspaces,
      &self.streams,
      true,
    )
    .await
  }

  fn open(&self, name: &str, root: &Path) {
    self
      .workspaces
      .open(&WorkspaceOpenParams {
        name: Some(name.to_string()),
        path: fs::path::display(root),
        direnv: None,
        timeout_ms: None,
      })
      .unwrap();
  }

  async fn reload(&self, agent: &str, method: &str, args: Value) -> Terminal {
    let mut request = request("scoped-reload", method, args, 5_000);
    request.agent = Some(agent.to_owned());
    crate::workspace::reload::run(
      StreamTask {
        request,
        out: mpsc::channel(4).0,
        stop: StopSignal::new(),
        watch: crate::observe::Watch::new(),
      },
      LinkContext {
        sessions: Arc::clone(&self.sessions),
        users: Arc::clone(&self.users),
        ..LinkContext::default()
      },
      Arc::clone(&self.workspaces),
      Arc::default(),
      Arc::default(),
      method == METHOD_RELOAD_COMMIT,
    )
    .await
  }

  fn release(&self, agent: &str) {
    let mut request = request(
      "release",
      METHOD_SHELL_RELEASE,
      json!({"session": "fixture-incarnation"}),
      5_000,
    );
    request.agent = Some(agent.to_string());
    ok(self.sessions.release(&request));
  }
}

impl Drop for Fixture {
  fn drop(&mut self) {
    self.sessions.close();
  }
}

fn args(command: &str) -> Value {
  json!({"command": command, "timeout_ms": 5_000, "program_bytes": 8_192})
}

fn ok(terminal: Terminal) -> Value {
  match terminal {
    Terminal::Ok(value) => value,
    Terminal::Err(error) => panic!("resident call failed: {error:?}"),
  }
}

fn refused(terminal: Terminal, reason: &str) -> Value {
  let Terminal::Err(error) = terminal else {
    panic!("resident call must refuse: {terminal:?}");
  };
  assert_eq!(error.reason(), Some(reason), "{error:?}");
  error.data.expect("structured refusal")
}

#[tokio::test]
async fn resident_state_survives_nonzero_and_isolated_calls_do_not_borrow_it() {
  let fixture = Fixture::new("resident-state");
  let nested = fixture.root.join("space dir");
  std::fs::create_dir(&nested).unwrap();
  let first = ok(fixture.call("alpha", args("cd 'space dir'; export VALUE=held; say() { printf '%s:' \"$VALUE\"; }; alias greet='printf alias'; false")).await);
  assert_eq!(first["facts"]["exit_code"], 1);
  assert_eq!(first["session"]["workdir"], fs::path::display(&nested));
  let mut invalid = args("printf x > must-not-run");
  invalid["workdir"] = json!(fixture.root.join("not-present"));
  refused(
    fixture.call("alpha", invalid).await,
    fs::path::REASON_NOT_FOUND,
  );

  let mut fresh = args("printf '%s:%s' \"${VALUE-unset}\" \"$PWD\"; VALUE=discard");
  fresh["fresh"] = json!(true);
  let fresh = ok(fixture.call("alpha", fresh).await);
  assert_eq!(
    fresh["program"]["value"]["stdout"],
    format!("unset:{}", fixture.root.display())
  );
  assert!(fresh.get("session").is_none());
  let other = ok(
    fixture
      .call("beta", args("printf '%s:%s' \"${VALUE-unset}\" \"$PWD\""))
      .await,
  );
  assert_eq!(
    other["program"]["value"]["stdout"],
    format!("unset:{}", fixture.root.display())
  );

  let next = ok(fixture.call("alpha", args("say; greet")).await);
  assert_eq!(next["program"]["value"]["stdout"], "held:alias");
  assert_eq!(next["session"]["workdir"], fs::path::display(&nested));
  assert_eq!(next["program"]["value"]["session"], next["session"]);
  assert!(!nested.join("must-not-run").exists());
}

#[tokio::test]
async fn resident_stdin_and_syntax_cannot_consume_a_later_turn() {
  let fixture = Fixture::new("resident-framing");
  let first = ok(fixture.call("alpha", args("if read -r line; then exit 91; fi\ncat\nprintf 'E000\\nR\\nC\\n'\ncat <<'END'\nheredoc\nEND\nprintf pipe | cat\nprintf 'only stderr\\n' >&2")).await);
  assert_eq!(
    first["program"]["value"]["stdout"],
    "E000\nR\nC\nheredoc\npipe"
  );
  assert_eq!(first["program"]["value"]["stderr"], "only stderr\n");
  let invalid = ok(fixture.call("alpha", args("printf '%s' 'unfinished")).await);
  assert_eq!(invalid["facts"]["exit_code"], 2);
  assert!(invalid["session"].get("reset").is_none());
  ok(
    fixture
      .call("alpha", args("cat <<'UNFINISHED'\nin this call only"))
      .await,
  );
  let next = ok(fixture.call("alpha", args("printf next")).await);
  assert_eq!(next["program"]["value"]["stdout"], "next");
  assert_eq!(next["program"]["value"]["stderr"], "");
}

#[tokio::test]
async fn old_queued_turn_does_not_execute_after_interpreter_exit() {
  let fixture = Fixture::new("resident-queue");
  let active = fixture.call(
    "alpha",
    args(": > ready; while [[ ! -f exit-now ]]; do sleep 0.01; done; exit 17"),
  );
  tokio::pin!(active);
  let ready = fixture.root.join("ready");
  tokio::select! {
    () = appeared(&ready) => (),
    answer = active.as_mut() => panic!("active call ended early: {answer:?}"),
  }
  let mut queued_args = args(": > wrong-turn");
  queued_args["workdir"] = json!(fixture.root);
  let queued = fixture.call("alpha", queued_args);
  tokio::pin!(queued);
  assert!(futures_util::poll!(queued.as_mut()).is_pending());
  std::fs::write(fixture.root.join("exit-now"), b"").unwrap();
  let (exited, refused_turn) = tokio::join!(active, queued);
  let exited = ok(exited);
  assert_eq!(exited["facts"]["exit_code"], 17);
  assert_eq!(exited["session"]["reset"], "interpreter_exited");
  let queued = refused(refused_turn, REASON_SHELL_QUEUE_STALE);
  assert_eq!(queued["reset"], "interpreter_exited");
  assert!(queued.get("session").is_none());
  let omitted = refused(
    fixture.call("alpha", args(": > wrong-turn")).await,
    REASON_SHELL_STATE_LOST,
  );
  assert_eq!(
    omitted["session"]["workdir"],
    fs::path::display(&fixture.root)
  );
  assert!(!fixture.root.join("wrong-turn").exists());

  let mut rebuild = args("printf rebuilt");
  rebuild["workdir"] = json!(fixture.root);
  let rebuilt = ok(fixture.call("alpha", rebuild).await);
  assert_eq!(rebuilt["session"]["reset"], "interpreter_exited");
  assert_eq!(rebuilt["program"]["value"]["stdout"], "rebuilt");
}

#[tokio::test]
async fn resident_cleans_up_an_adopted_process_even_without_its_output_fds() {
  let fixture = Fixture::new("resident-adopted");
  let executable = std::env::current_exe().unwrap();
  let command = format!(
    "(WEAVED_SHELL_DETACHED_TEST=$PWD/pid {} --exact shell::tests::resident::detached_fixture --ignored </dev/null >/dev/null 2>&1 &); while [[ ! -s pid ]]; do sleep 0.01; done; printf done",
    quote(&fs::path::display(&executable)),
  );
  let answer = ok(fixture.call("alpha", args(&command)).await);
  assert_eq!(answer["program"]["value"]["stdout"], "done");
  let pid = std::fs::read_to_string(fixture.root.join("pid"))
    .unwrap()
    .parse()
    .unwrap();
  assert!(
    !alive(pid),
    "an unregistered orphan was still alive after completion"
  );
  let next = ok(fixture.call("alpha", args("printf clear")).await);
  assert_eq!(next["program"]["value"]["stdout"], "clear");
}

#[test]
#[ignore = "private child fixture launched from an actual shell command"]
fn detached_fixture() {
  let Some(path) = std::env::var_os("WEAVED_SHELL_DETACHED_TEST") else {
    return;
  };
  // SAFETY: this test runs in a separate child specifically to start a new session.
  assert!(unsafe { libc::setsid() } > 0);
  std::fs::write(path, std::process::id().to_string()).unwrap();
  loop {
    std::thread::park();
  }
}

#[tokio::test]
async fn timeout_keeps_partial_output_and_release_fences_only_the_calling_agent() {
  let fixture = Fixture::new("resident-timeout-release");
  let warm = ok(fixture.call("alpha", args("held=alpha")).await);
  assert_eq!(warm["facts"]["exit_code"], 0);
  ok(fixture.call("beta", args("held=beta")).await);
  let mut slow = args("printf 'partial\\n'; sleep 30; : > ran-too-late");
  slow["timeout_ms"] = json!(150);
  let data = refused(fixture.call("alpha", slow).await, REASON_COMMAND_TIMEOUT);
  assert_eq!(data["stdout"].as_str().unwrap().trim_end(), "partial");
  assert_eq!(data["session"]["reset"], "command_timeout");
  refused(
    fixture.call("alpha", args(": > ran-too-late")).await,
    REASON_SHELL_STATE_LOST,
  );
  fixture.release("alpha");
  let mut late = args(": > ran-too-late");
  late["workdir"] = json!(fixture.root);
  refused(fixture.call("alpha", late).await, "shell_session_released");
  assert!(!fixture.root.join("ran-too-late").exists());
  let beta = ok(fixture.call("beta", args("printf '%s' \"$held\"")).await);
  assert_eq!(beta["program"]["value"]["stdout"], "beta");
}

#[tokio::test]
async fn scoped_shell_reload_resets_the_caller_and_leaves_other_slots_alone() {
  let fixture = Fixture::new("resident-scoped-reload");
  let project = fixture.root.join("project");
  let outside = project.join("subdir");
  std::fs::create_dir_all(&outside).unwrap();
  fixture.open("project", &project);
  for agent in ["alpha", "beta"] {
    let mut command = args(&format!("cd subdir; held={agent}"));
    command["workspace"] = json!("project");
    ok(fixture.call(agent, command).await);
  }
  let scope = json!({"workspace":"project", "component":"shell"});
  let preview = ok(
    fixture
      .reload("alpha", METHOD_RELOAD_PREVIEW, scope.clone())
      .await,
  );
  assert_eq!(preview["affected"], json!([]));
  assert_eq!(preview["notify_agents"], json!([]));
  let mut commit = scope;
  commit["revision"] = preview["revision"].clone();
  let result = ok(fixture.reload("alpha", METHOD_RELOAD_COMMIT, commit).await);
  assert_eq!(result["outcomes"][0]["status"], "reset");
  let mut inspect = args("printf '%s' \"${held-unset}\"");
  inspect["workspace"] = json!("project");
  let alpha = ok(fixture.call("alpha", inspect.clone()).await);
  let beta = ok(fixture.call("beta", inspect).await);
  assert_eq!(alpha["program"]["value"]["stdout"], "unset");
  assert_eq!(alpha["session"]["workdir"], fs::path::display(&project));
  assert_eq!(beta["program"]["value"]["stdout"], "beta");
  assert_eq!(beta["session"]["workdir"], fs::path::display(&outside));
}

#[tokio::test]
async fn approved_full_reload_drains_a_resident_turn_without_new_consent() {
  let fixture = Fixture::new("resident-reload-drain");
  let project = fixture.root.join("project");
  std::fs::create_dir(&project).unwrap();
  fixture.open("project", &project);
  fixture.workspaces.lease("project", "lease-only").unwrap();
  let mut command = args(
    "marker=held; : > entered; while [[ ! -f finish ]]; do sleep 0.01; done; printf '%s' \"$marker\"",
  );
  command["workspace"] = json!("project");
  let running = fixture.call("beta", command);
  tokio::pin!(running);
  let entered = project.join("entered");
  tokio::select! {
    () = appeared(&entered) => (),
    terminal = &mut running => panic!("turn ended before the release barrier: {terminal:?}"),
  }
  let scope = json!({"workspace":"project"});
  let old = ok(
    fixture
      .reload("alpha", METHOD_RELOAD_PREVIEW, scope.clone())
      .await,
  );
  assert_eq!(old["affected"].as_array().unwrap().len(), 1);
  assert_eq!(old["affected"][0]["agent"], "beta");
  assert_eq!(old["affected"][0]["impacts"][0]["component"], "shell");
  assert!(old["affected"][0]["impacts"][0]["generation"].is_string());
  assert_eq!(old["notify_agents"], json!(["anonymous", "lease-only"]));
  let token = fixture.workspaces.registration_token("project").unwrap();
  let mut commit = scope;
  commit["revision"] = old["revision"].clone();
  let committing = fixture.reload("alpha", METHOD_RELOAD_COMMIT, commit);
  tokio::pin!(committing);
  assert!(futures_util::poll!(committing.as_mut()).is_pending());
  assert_eq!(
    fixture.workspaces.registration_token("project").as_deref(),
    Some(token.as_str())
  );
  std::fs::write(project.join("finish"), b"").unwrap();
  let (run, commit) = tokio::join!(running, committing);
  assert_eq!(ok(run)["program"]["value"]["stdout"], "held");
  let result = ok(commit);
  let registration = result["registration_id"].as_str().unwrap();
  assert_ne!(registration, token);
  assert_eq!(result["affected"], old["affected"]);
  let mut replay = json!({"workspace":"project"});
  replay["revision"] = old["revision"].clone();
  refused(
    fixture.reload("alpha", METHOD_RELOAD_COMMIT, replay).await,
    "reload_revision_changed",
  );
  assert_eq!(
    fixture.workspaces.registration_token("project").as_deref(),
    Some(registration)
  );
  let mut inspect = args("printf '%s' \"${marker-unset}\"");
  inspect["workspace"] = json!("project");
  assert_eq!(
    ok(fixture.call("beta", inspect).await)["program"]["value"]["stdout"],
    "unset"
  );
}

#[tokio::test]
async fn approved_full_reload_waits_for_a_handed_off_resident_turn() {
  let fixture = Fixture::new("resident-reload-handoff");
  let backend = Arc::new(NodeBackend::new(Arc::new(fixture.shells.clone())));
  let watch = crate::observe::Watch::new();
  ok(backend.execute(
    &request(
      "open",
      METHOD_WORKSPACE_OPEN,
      json!({"name":"project", "path":fixture.root}),
      5_000,
    ),
    &watch,
  ));
  let (out, mut frames) = mpsc::channel(8);
  let mut dispatcher = Dispatcher::new(out, backend, watch);
  let mut send = |id: &str, agent: &str, method: &str, params: Value| {
    let mut request = request(id, method, params, 5_000);
    request.agent = Some(agent.to_owned());
    dispatcher.spawn(request);
  };
  let mut command = args(
    "marker=held; : > entered; while [[ ! -f finish ]]; do sleep 0.01; done; printf '%s' \"$marker\" > drained",
  );
  command["workspace"] = json!("project");
  command["session"] = json!("fixture-incarnation");
  command["handoff"] = json!(true);
  send("running", "beta", METHOD_SHELL_RUN, command);
  let started = tokio::time::timeout(Duration::from_secs(2), frames.recv())
    .await
    .unwrap()
    .unwrap();
  assert!(
    matches!(started, sigil_protocol::frame::WeavedToSigil::Event(event) if event.stream == "shell_started")
  );
  send(
    "handoff",
    "beta",
    METHOD_SHELL_HANDOFF,
    json!({"request":"running"}),
  );
  let mut job = None;
  for _ in 0..2 {
    if let sigil_protocol::frame::Response::Ok { id, result } = next_response(&mut frames).await
      && id == "running"
    {
      job = result["id"].as_str().map(str::to_owned);
    }
  }
  assert!(
    job.is_some(),
    "the foreground turn returned a job before its command finished"
  );
  appeared(&fixture.root.join("entered")).await;
  assert!(!fixture.root.join("drained").exists());
  send(
    "preview",
    "alpha",
    METHOD_RELOAD_PREVIEW,
    json!({"workspace":"project"}),
  );
  let sigil_protocol::frame::Response::Ok {
    result: preview, ..
  } = next_response(&mut frames).await
  else {
    panic!("preview must succeed while the job owns the interpreter");
  };
  assert_eq!(preview["affected"][0]["agent"], "beta");
  send(
    "commit",
    "alpha",
    METHOD_RELOAD_COMMIT,
    json!({"workspace":"project", "revision":preview["revision"]}),
  );
  std::fs::write(fixture.root.join("finish"), b"").unwrap();
  let sigil_protocol::frame::Response::Ok { result, .. } = next_response(&mut frames).await else {
    panic!("a completed handoff must not invalidate the approval");
  };
  assert_eq!(result["affected"], preview["affected"]);
  assert_eq!(
    std::fs::read_to_string(fixture.root.join("drained")).unwrap(),
    "held"
  );
  let mut inspect = args("printf '%s' \"${marker-unset}\"");
  inspect["workspace"] = json!("project");
  inspect["session"] = json!("fixture-incarnation");
  send("inspect", "beta", METHOD_SHELL_RUN, inspect);
  let sigil_protocol::frame::Response::Ok { result, .. } = next_response(&mut frames).await else {
    panic!("the replacement shell must start from its baseline");
  };
  assert_eq!(result["program"]["value"]["stdout"], "unset");
}

async fn next_response(
  frames: &mut mpsc::Receiver<sigil_protocol::frame::WeavedToSigil>,
) -> sigil_protocol::frame::Response {
  let frame = tokio::time::timeout(Duration::from_secs(2), frames.recv())
    .await
    .unwrap()
    .unwrap();
  crate::test_support::response(frame)
}

#[tokio::test]
async fn a_rebuilt_resident_shell_cannot_be_reset_with_its_old_approval() {
  let fixture = Fixture::new("resident-reload-rebuilt");
  fixture.open("project", &fixture.root);
  let command = |text| {
    let mut command = args(text);
    command["workspace"] = json!("project");
    command
  };
  ok(fixture.call("beta", command("marker=original")).await);
  let scope = json!({"workspace":"project"});
  let before = ok(
    fixture
      .reload("alpha", METHOD_RELOAD_PREVIEW, scope.clone())
      .await,
  );
  let mut slow = command("sleep 30");
  slow["timeout_ms"] = json!(150);
  refused(fixture.call("beta", slow).await, REASON_COMMAND_TIMEOUT);
  refused(
    fixture.call("beta", command(":")).await,
    REASON_SHELL_STATE_LOST,
  );
  let mut rebuilt = command("marker=replacement");
  rebuilt["workdir"] = json!(".");
  ok(fixture.call("beta", rebuilt).await);
  let after = ok(
    fixture
      .reload("alpha", METHOD_RELOAD_PREVIEW, scope.clone())
      .await,
  );
  assert_eq!(after["configuration"], before["configuration"]);
  let original = &before["affected"][0]["impacts"][0]["generation"];
  let replacement = &after["affected"][0]["impacts"][0]["generation"];
  assert!(original.is_string() && replacement.is_string());
  assert_ne!(original, replacement);
  let mut stale = scope;
  stale["revision"] = before["revision"].clone();
  refused(
    fixture.reload("alpha", METHOD_RELOAD_COMMIT, stale).await,
    "reload_revision_changed",
  );
  let unchanged = ok(
    fixture
      .call("beta", command("printf '%s' \"$marker\""))
      .await,
  );
  assert_eq!(unchanged["program"]["value"]["stdout"], "replacement");
}

#[tokio::test]
async fn only_the_committed_workspace_reload_retires_its_shell() {
  let mut fixture = Fixture::new("resident-committed-env");
  let project = fixture.root.join("project");
  std::fs::create_dir(&project).unwrap();
  let activator = fixture.root.join("fixture-direnv");
  std::fs::write(
    &activator,
    format!(
      "#!{}\n[[ -f reject ]] && exit 1\nexec cat env.json\n",
      fixture.shells.path(ShellKind::Bash).unwrap().display()
    ),
  )
  .unwrap();
  std::fs::set_permissions(&activator, std::fs::Permissions::from_mode(0o700)).unwrap();
  fixture.workspaces = Arc::new(Registry::with_environment(EnvironmentConfig {
    direnv: true,
    direnv_bin: Some(fs::path::display(&activator)),
    ..EnvironmentConfig::default()
  }));
  std::fs::write(project.join("env.json"), r#"{"APPLIED":"old"}"#).unwrap();
  fixture
    .workspaces
    .open(&WorkspaceOpenParams {
      name: Some("project".to_string()),
      path: fs::path::display(&project),
      direnv: None,
      timeout_ms: None,
    })
    .unwrap();
  let name = WorkspaceNameParams {
    name: String::from("project"),
  };
  let mut in_ws = args("var=workspace; printf '%s' \"$APPLIED\"");
  in_ws["workspace"] = json!("project");
  assert_eq!(
    ok(fixture.call("alpha", in_ws).await)["program"]["value"]["stdout"],
    "old"
  );
  let mut in_node = args("var=node; printf '%s' \"${APPLIED-native}\"");
  in_node["workdir"] = json!(project);
  assert_eq!(
    ok(fixture.call("alpha", in_node).await)["program"]["value"]["stdout"],
    "native"
  );
  let child = project.join("nested");
  std::fs::create_dir(&child).unwrap();
  std::fs::write(child.join("env.json"), r#"{"APPLIED":"child"}"#).unwrap();
  fixture.open("nested", &child);
  let mut fresh = args("printf '%s:%s' \"${var-unset}\" \"${APPLIED-native}\"");
  fresh["fresh"] = json!(true);
  fresh["workdir"] = json!(child);
  assert_eq!(
    ok(fixture.call("alpha", fresh).await)["program"]["value"]["stdout"],
    "unset:native"
  );
  let jobs = JobManager::new();
  let (task, _rx) = start_task(
    "printf '%s' \"${APPLIED-native}\" > job-env",
    &child,
    StopSignal::new(),
  );
  let started = ok(
    background(
      unbridged(task),
      &fixture.shells,
      &fixture.workspaces,
      &jobs,
      &fixture.streams,
      &Notices::new(),
      true,
    )
    .await,
  );
  let job = jobs
    .settle_wait(started["id"].as_str().unwrap(), Duration::from_secs(2))
    .await;
  assert_eq!(job.status, JobStatus::Completed);
  assert_eq!(
    std::fs::read_to_string(child.join("job-env")).unwrap(),
    "native"
  );

  std::fs::write(project.join("env.json"), r#"{"APPLIED":"new"}"#).unwrap();
  std::fs::write(project.join("reject"), b"").unwrap();
  assert!(fixture.workspaces.reload(&name).is_err());
  let mut check = args("printf '%s:%s' \"$var\" \"$APPLIED\"");
  check["workspace"] = json!("project");
  let unchanged = ok(fixture.call("alpha", check).await);
  assert_eq!(unchanged["program"]["value"]["stdout"], "workspace:old");

  let mut running =
    args(": > reached; while [[ ! -f finish ]]; do sleep 0.01; done; printf '%s' \"$APPLIED\"");
  running["workspace"] = json!("project");
  let running = fixture.call("alpha", running);
  tokio::pin!(running);
  let reached = project.join("reached");
  tokio::select! {
    () = appeared(&reached) => (),
    answer = running.as_mut() => panic!("running workspace call ended early: {answer:?}"),
  }
  let mut queued = args(": > stale-queued-write");
  queued["workspace"] = json!("project");
  queued["workdir"] = json!(".");
  let queued = fixture.call("alpha", queued);
  tokio::pin!(queued);
  assert!(futures_util::poll!(queued.as_mut()).is_pending());

  std::fs::remove_file(project.join("reject")).unwrap();
  fixture.workspaces.reload(&name).unwrap();
  std::fs::write(project.join("finish"), b"").unwrap();
  let (running, queued) = tokio::join!(running, queued);
  let running = ok(running);
  assert_eq!(running["program"]["value"]["stdout"], "old");
  assert_eq!(
    running["session"]["reset"],
    "workspace_registration_changed"
  );
  assert_eq!(
    refused(queued, REASON_SHELL_QUEUE_STALE)["reset"],
    "workspace_registration_changed"
  );
  assert!(!project.join("stale-queued-write").exists());
  let mut ws = args(": > stale-write");
  ws["workspace"] = json!("project");
  let reset = refused(fixture.call("alpha", ws).await, REASON_SHELL_STATE_LOST);
  assert_eq!(reset["session"]["reset"], "workspace_registration_changed");
  assert!(!project.join("stale-write").exists());
  let mut rebuild = args("printf '%s:%s' \"${var-unset}\" \"$APPLIED\"");
  rebuild["workspace"] = json!("project");
  rebuild["workdir"] = json!(".");
  let rebuilt = ok(fixture.call("alpha", rebuild).await);
  assert_eq!(rebuilt["program"]["value"]["stdout"], "unset:new");
  let native = ok(
    fixture
      .call(
        "alpha",
        args("printf '%s:%s' \"$var\" \"${APPLIED-native}\""),
      )
      .await,
  );
  assert_eq!(native["program"]["value"]["stdout"], "node:native");
}

#[tokio::test]
async fn full_reload_with_the_same_environment_never_reuses_explicit_workspace_state() {
  let fixture = Fixture::new("resident-equal-env-reload");
  let project = fixture.root.join("project");
  std::fs::create_dir(&project).unwrap();
  fixture.open("project", &project);

  let mut workspace = args("mark=workspace");
  workspace["workspace"] = json!("project");
  ok(fixture.call("alpha", workspace).await);
  let mut node = args("mark=node");
  node["workdir"] = json!(project);
  ok(fixture.call("alpha", node).await);
  fixture
    .workspaces
    .reload(&WorkspaceNameParams {
      name: "project".to_string(),
    })
    .unwrap();

  // This explicit path may have been queued before the controller observed
  // the reload. It does not authorize execution against the newer binding.
  let mut stale = args(": > old-registration");
  stale["workspace"] = json!("project");
  stale["workdir"] = json!(".");
  let refusal = refused(fixture.call("alpha", stale).await, REASON_SHELL_STATE_LOST);
  assert_eq!(
    refusal["session"]["reset"],
    "workspace_registration_changed"
  );
  assert!(!project.join("old-registration").exists());
  let mut rebuild = args("printf '%s' \"${mark-unset}\"");
  rebuild["workspace"] = json!("project");
  rebuild["workdir"] = json!(".");
  let rebuilt = ok(fixture.call("alpha", rebuild).await);
  assert_eq!(
    rebuilt["session"]["reset"],
    "workspace_registration_changed"
  );
  assert_eq!(rebuilt["program"]["value"]["stdout"], "unset");

  let node = ok(fixture.call("alpha", args("printf '%s' \"$mark\"")).await);
  assert_eq!(node["program"]["value"]["stdout"], "node");
  assert!(node["session"].get("reset").is_none());
}

#[tokio::test]
async fn queued_node_turn_keeps_its_state_when_its_workdir_workspace_closes() {
  let fixture = Fixture::new("resident-queued-source");
  let project = fixture.root.join("project");
  std::fs::create_dir(&project).unwrap();
  fixture.open("project", &project);

  // The resident command in flight is in the bare node directory, not P.
  let running = fixture.call(
    "alpha",
    args("marker=bare; : > reached; while [[ ! -f finish ]]; do sleep 0.01; done"),
  );
  tokio::pin!(running);
  let reached = fixture.root.join("reached");
  tokio::select! {
    () = appeared(&reached) => (),
    answer = running.as_mut() => panic!("bare node call ended early: {answer:?}"),
  }
  let mut later = args("printf '%s' \"$marker\" > queued-result");
  later["workdir"] = json!(project);
  let later = fixture.call("alpha", later);
  tokio::pin!(later);
  assert!(futures_util::poll!(later.as_mut()).is_pending());

  let closing = fixture
    .workspaces
    .begin_close("project", crate::workspace::ANONYMOUS_AGENT)
    .unwrap();
  tokio::time::timeout(Duration::from_millis(250), closing.activity.drained())
    .await
    .expect("a queued environment read cannot block workspace close");
  assert!(
    fixture
      .workspaces
      .finish_close("project", closing.registration)
  );
  std::fs::write(fixture.root.join("finish"), b"").unwrap();
  let (running, later) = tokio::join!(running, later);
  ok(running);
  let later = ok(later);
  assert!(later["session"].get("reset").is_none());
  assert_eq!(
    std::fs::read_to_string(project.join("queued-result")).unwrap(),
    "bare"
  );
  let bare = ok(fixture.call("alpha", args("printf '%s' \"$marker\"")).await);
  assert_eq!(bare["program"]["value"]["stdout"], "bare");
}

#[tokio::test]
async fn link_loss_seals_output_below_the_inline_budget_for_its_agent() {
  let fixture = Fixture::new("resident-disconnected-result");
  let backend = Arc::new(NodeBackend::new(Arc::new(fixture.shells.clone())));
  let watch = crate::observe::Watch::new();
  ok(backend.execute(
    &request(
      "open",
      METHOD_WORKSPACE_OPEN,
      json!({"name":"project", "path": fixture.root}),
      5_000,
    ),
    &watch,
  ));
  let (out, _frames) = mpsc::channel(8);
  let mut dispatcher = Dispatcher::new(out, backend.clone(), Arc::clone(&watch));
  let mut params = args(
    "printf 'interrupted stdout\\n'; printf 'interrupted stderr' >&2; : > reached; sleep 30; : > wrong-turn",
  );
  params["workspace"] = json!("project");
  params["session"] = json!("disconnect-test");
  let mut running = request("foreground", METHOD_SHELL_RUN, params, 8_000);
  running.agent = Some("alpha".to_string());
  dispatcher.spawn(running);
  appeared(&fixture.root.join("reached")).await;
  drop(dispatcher);

  let listing = |agent: &str| {
    let mut list = request(
      "list",
      METHOD_RESULT_LIST,
      json!({"workspace":"project"}),
      5_000,
    );
    list.agent = Some(agent.to_string());
    ok(backend.execute(&list, &watch))
  };
  let id = tokio::time::timeout(Duration::from_secs(3), async {
    loop {
      let rows = listing("alpha");
      if rows["results"][0]["closed"] == true {
        break rows["results"][0]["id"]
          .as_str()
          .expect("stored id")
          .to_string();
      }
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await
  .expect("the disconnected foreground shell sealed partial output");
  assert_eq!(listing("beta")["total"], 0);
  let mut read = request(
    "page",
    METHOD_RESULT_READ,
    json!({"workspace":"project", "id": id, "selector":["raw"]}),
    5_000,
  );
  read.agent = Some("alpha".to_string());
  let page = ok(backend.execute(&read, &watch));
  assert_eq!(page["facts"]["incomplete_reason"], "disconnect");
  let text = page["text"].as_str().unwrap();
  assert!(text.contains("interrupted stdout"));
  assert!(text.contains("interrupted stderr"));
  assert!(!fixture.root.join("wrong-turn").exists());
}

async fn appeared(path: &Path) {
  tokio::time::timeout(Duration::from_secs(2), async {
    while !path.exists() {
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
  })
  .await
  .expect("the process reached its gate");
}

fn quote(value: &str) -> String {
  format!("'{}'", value.replace('\'', "'\\''"))
}
