use super::super::process::State;
use super::*;

#[tokio::test]
async fn a_duplicate_start_is_answered_from_the_running_process() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-idempotent-start", &["alpha"]);
  let server = &workspace.servers[0];

  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("first start");
  let again = harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("second start");
  assert_eq!(again, vec![state("alpha", WorkspaceStatus::Running)]);
  assert_eq!(
    handle.initializes(),
    1,
    "a healthy duplicate start must not start a second process"
  );
  assert_eq!(handle.open(), 1);
}

#[tokio::test]
async fn a_stopped_stop_is_quiet_and_a_stop_ends_the_process() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-stop", &["alpha"]);
  let server = &workspace.servers[0];

  let quiet = harness
    .runtime
    .stop(&workspace, &[server])
    .await
    .expect("stopping a stopped server is a successful no-op");
  assert_eq!(quiet, vec![state("alpha", WorkspaceStatus::Stopped)]);

  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");
  assert_eq!(handle.open(), 1);
  let stopped = harness
    .runtime
    .stop(&workspace, &[server])
    .await
    .expect("stop");
  assert_eq!(stopped, vec![state("alpha", WorkspaceStatus::Stopped)]);
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha"),
    WorkspaceStatus::Stopped
  );
  eventually("the stopped server to close its connection", || {
    handle.open() == 0
  })
  .await;

  let again = harness
    .runtime
    .stop(&workspace, &[server])
    .await
    .expect("stop again");
  assert_eq!(again, vec![state("alpha", WorkspaceStatus::Stopped)]);
}

#[tokio::test]
async fn restart_always_replaces_the_process() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-restart", &["alpha"]);
  let server = &workspace.servers[0];

  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");
  let restarted = harness
    .runtime
    .restart(&workspace, &[server])
    .await
    .expect("restart");
  assert_eq!(restarted, vec![state("alpha", WorkspaceStatus::Running)]);
  assert_eq!(
    handle.initializes(),
    2,
    "a restart replaces the process, so initialize runs again"
  );
}

#[tokio::test]
async fn only_the_selected_servers_act() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let beta = harness.server("beta", Fixture::default());
  let (_registry, workspace) = project("mcp-only-selected", &["alpha", "beta"]);

  let states = harness
    .runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start alpha");
  assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
  assert_eq!(alpha.initializes(), 1);
  assert_eq!(beta.initializes(), 0);
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "beta"),
    WorkspaceStatus::Stopped
  );

  let none = harness
    .runtime
    .start(&workspace, &[])
    .await
    .expect("selecting no server is a successful no-op");
  assert!(none.is_empty());
  assert_eq!(beta.initializes(), 0);
}

#[tokio::test]
async fn a_failed_start_is_degraded_and_leaves_its_sibling_running() {
  let harness = Harness::new();
  harness.server("alpha", Fixture::default());
  harness.server("broken", Fixture::default().refusing());
  let (_registry, workspace) = project("mcp-degraded", &["alpha", "broken"]);

  let states = harness
    .runtime
    .start(&workspace, &[&workspace.servers[0], &workspace.servers[1]])
    .await
    .expect("start both");

  assert_eq!(states[0], state("alpha", WorkspaceStatus::Running));
  assert_eq!(states[1].server, "broken");
  assert_eq!(states[1].status, WorkspaceStatus::Degraded);
  assert_eq!(
    states[1].error.as_ref().and_then(ProtocolError::reason),
    Some(crate::workspace::mcp::REASON_MCP_START_FAILED)
  );
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "broken"),
    WorkspaceStatus::Degraded,
    "a failed start is visible in the workspace status"
  );
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha"),
    WorkspaceStatus::Running,
    "one failing server must not disturb another"
  );
}

/// One handshake that never answers spends its own operation only: the servers
/// configured after it are attempted too, and their answers keep the selection
/// order.
#[tokio::test]
async fn a_hung_handshake_does_not_hold_up_the_servers_after_it() {
  let harness = Harness::new();
  let hung = harness.server(
    "hung",
    // Longer than this test waits: the attempt is released by the registration
    // ending, not by its own answer.
    Fixture::default().slow_initialize(Duration::from_secs(30)),
  );
  let ready = harness.server("ready", Fixture::default());
  let (_registry, workspace) = project("mcp-concurrent-start", &["hung", "ready"]);
  assert_eq!(
    workspace
      .servers
      .iter()
      .map(|server| server.name.as_str())
      .collect::<Vec<_>>(),
    vec!["hung", "ready"],
    "the configured order puts the hung server first"
  );

  let runtime = Arc::clone(&harness.runtime);
  let starting = {
    let runtime = Arc::clone(&runtime);
    let workspace = workspace.clone();
    tokio::spawn(async move {
      let selected: Vec<_> = workspace.servers.iter().collect();
      runtime.start(&workspace, &selected).await
    })
  };

  // Both attempts are initiated: the first handshake arrives and stays
  // unanswered, and the second server is running regardless.
  eventually("the first handshake to arrive", || hung.initializes() == 1).await;
  eventually("the later server to be running", || {
    runtime.status(&workspace.name, workspace.registration, "ready") == WorkspaceStatus::Running
  })
  .await;
  assert_eq!(ready.initializes(), 1);
  assert!(
    !starting.is_finished(),
    "the later server answered before the earlier attempt was released"
  );

  // Ending the registration cancels the hung handshake: a start in flight for a
  // generation that is gone answers `ws_unknown`, in selection order.
  let report = runtime
    .begin_close(&workspace)
    .join()
    .await
    .expect("the close reports");
  assert!(report.complete);
  let error = starting
    .await
    .expect("the start task")
    .expect_err("a start whose first server never answered is not a success");
  assert_eq!(error.code.as_str(), "ws_unknown");
  assert_eq!(error.reason(), Some(REASON_STALE_REGISTRATION));
  eventually("the started server to end", || ready.open() == 0).await;
}

#[tokio::test]
async fn a_missing_environment_variable_fails_only_the_server_that_needs_it() {
  let harness = Harness::new();
  harness.server("alpha", Fixture::default());
  harness.server("beta", Fixture::default());
  let (_registry, workspace) = project_with(
    "mcp-env",
    json!({
        "alpha": { "command": "alpha" },
        "beta": { "command": "beta", "env": { "TOKEN": "${NOT_SET_ANYWHERE}" } },
    }),
  );

  let states = harness
    .runtime
    .start(&workspace, &[&workspace.servers[0], &workspace.servers[1]])
    .await
    .expect("start both");

  assert_eq!(states[0], state("alpha", WorkspaceStatus::Running));
  assert_eq!(states[1].status, WorkspaceStatus::Degraded);
  let error = states[1].error.as_ref().expect("the missing variable");
  assert_eq!(error.reason(), Some(REASON_MCP_ENV_MISSING));
  assert_eq!(
    error.data.as_ref().expect("data")["variable"],
    "NOT_SET_ANYWHERE"
  );
  assert_eq!(
    harness.handle("beta").open(),
    0,
    "a server whose environment cannot be resolved is never started"
  );
}

#[tokio::test]
async fn an_expanded_variable_reaches_the_started_server() {
  let harness = Harness::new();
  harness.env("TOKEN", "resolved-value");
  harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project_with(
    "mcp-env-ok",
    json!({
        "alpha": { "command": "alpha", "env": { "TOKEN": "${TOKEN}" } },
    }),
  );

  let states = harness
    .runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("start");
  assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);
}

#[tokio::test]
async fn a_connection_that_ends_on_its_own_is_degraded() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default().hanging_up());
  let (_registry, workspace) = project("mcp-hangup", &["alpha"]);
  let server = &workspace.servers[0];

  let states = harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");
  assert_eq!(states, vec![state("alpha", WorkspaceStatus::Running)]);

  // Nobody stopped it: the connection ended, and the status must say so.
  eventually("the status to report a server that exited", || {
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha")
      == WorkspaceStatus::Degraded
  })
  .await;
  assert_eq!(handle.open(), 0, "the fixture's connection is gone");

  // A server that ended on its own is not a server a call can use, and a
  // start replaces it rather than resurrecting it.
  let error = harness
    .runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect_err("a degraded server answers no calls");
  assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));
}

/// `mcp.stop` is the operator's own end, so the slot is `Empty` afterwards: the
/// next operation answers the plain `mcp_stopped` of a server nobody started, and
/// the idle mark or the failure of the process that was stopped is forgotten.
#[tokio::test]
async fn a_stop_moves_the_slot_to_empty() {
  let harness = Harness::new();
  harness.server("alpha", Fixture::default());
  harness.server("broken", Fixture::default().refusing());
  let (_registry, workspace) = project("mcp-stop-empty", &["alpha", "broken"]);
  let (alpha, broken) = (&workspace.servers[0], &workspace.servers[1]);

  harness
    .runtime
    .start(&workspace, &[alpha])
    .await
    .expect("start alpha");
  let failed = harness
    .runtime
    .start(&workspace, &[broken])
    .await
    .expect("a refused start is an answer, not a transport failure");
  assert_eq!(failed[0].status, WorkspaceStatus::Degraded);

  // The idle ticker is the other state a stop has to clear.
  tokio::time::pause();
  tokio::time::advance(Duration::from_secs(61)).await;
  assert_eq!(
    harness.runtime.reclaim(Duration::from_secs(60)).await.len(),
    1
  );
  let idle = harness
    .runtime
    .list(&workspace, &[alpha], None)
    .await
    .expect_err("the server was reclaimed");
  assert_eq!(idle.reason(), Some(REASON_MCP_IDLE_STOPPED));

  let stopped = harness
    .runtime
    .stop(&workspace, &[alpha, broken])
    .await
    .expect("stop both");
  assert_eq!(
    stopped
      .iter()
      .map(|answer| answer.status)
      .collect::<Vec<_>>(),
    vec![WorkspaceStatus::Stopped, WorkspaceStatus::Stopped]
  );
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "broken"),
    WorkspaceStatus::Stopped,
    "a stopped server is stopped, not degraded by the failure it forgot"
  );
  let after = harness
    .runtime
    .list(&workspace, &[alpha], None)
    .await
    .expect_err("a stopped server is not running");
  assert_eq!(
    after.reason(),
    Some(REASON_MCP_STOPPED),
    "an explicit stop must not keep answering idle_stopped"
  );
}

#[test]
fn a_failed_start_keeps_the_idle_marker() {
  let slot = Slot::default();
  slot.lock().state = State::IdleStopped;
  slot.fail(sigil_protocol::error::ProtocolError::upstream(
    "failed",
    "start failed after reclaim",
  ));
  assert!(matches!(slot.absent(), Absent::IdleStopped));
}
