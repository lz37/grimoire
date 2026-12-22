use super::*;

#[tokio::test]
async fn opening_a_workspace_starts_nothing_and_reads_never_start_one() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-nostart", &["alpha"]);
  let server = &workspace.servers[0];

  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha"),
    WorkspaceStatus::Stopped
  );

  let error = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect_err("no server is running");
  assert_eq!(error.code.as_str(), "mcp_unavailable");
  assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

  let error = harness
    .runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect_err("no server is running");
  assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

  let error = harness
    .runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect_err("no server is running");
  assert_eq!(error.reason(), Some(REASON_MCP_STOPPED));

  assert_eq!(
    handle.initializes(),
    0,
    "opening, listing, describing and calling must not start a process"
  );
  assert_eq!(handle.open(), 0);
}

#[tokio::test]
async fn an_idle_server_is_reclaimed_and_says_so_afterwards() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-idle-reclaim", &["alpha"]);
  let server = &workspace.servers[0];
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");

  // Freeze the clock after the handshake: from here the only time that
  // passes is the time this test advances.
  tokio::time::pause();
  assert!(
    harness
      .runtime
      .reclaim(Duration::from_secs(60))
      .await
      .is_empty(),
    "a server that was just started has not been idle"
  );

  tokio::time::advance(Duration::from_secs(61)).await;
  let stopped = harness.runtime.reclaim(Duration::from_secs(60)).await;
  assert_eq!(
    stopped,
    vec![IdleStop {
      workspace: "proj".to_string(),
      server: "alpha".to_string(),
      idle_ms: 61_000,
    }]
  );
  eventually("the idle stop ends the fixture connection", || {
    handle.open() == 0
  })
  .await;

  // The server the caller addresses still exists; it is only gone because
  // the node reclaimed it, and the answer says exactly that.
  let error = harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect_err("the server was reclaimed");
  assert_eq!(error.code.as_str(), "mcp_unavailable");
  assert_eq!(error.reason(), Some(REASON_MCP_IDLE_STOPPED));

  let error = harness
    .runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect_err("the server was reclaimed");
  assert_eq!(error.code.as_str(), "mcp_unavailable");
  assert_eq!(error.reason(), Some(REASON_MCP_IDLE_STOPPED));
  assert_eq!(handle.calls(), 0, "a reclaimed server cannot answer a call");

  // Starting it again is the whole recovery: the mark is cleared and the
  // server answers as before.
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start again");
  assert_eq!(handle.initializes(), 2, "a new process was started");
  harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("the restarted server lists again");
}

/// A call in flight is the one thing reclamation must never take: its caller
/// is still waiting for an answer.
#[tokio::test]
async fn a_server_with_a_call_in_flight_is_skipped_and_reclaimed_later() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().slow_calls(Duration::from_millis(300)),
  );
  let (_registry, workspace) = project("mcp-idle-busy", &["alpha"]);
  let server = &workspace.servers[0];
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");

  let runtime = Arc::clone(&harness.runtime);
  let calling_workspace = workspace.clone();
  let calling_server = server.clone();
  let call = tokio::spawn(async move {
    runtime
      .call(&calling_workspace, &calling_server, "echo", Map::new())
      .await
  });

  // The fixture holds the call for 300 ms; this lands inside that window.
  tokio::time::sleep(Duration::from_millis(50)).await;
  assert!(
    harness
      .runtime
      .reclaim(Duration::from_nanos(1))
      .await
      .is_empty(),
    "a call in flight keeps its server alive"
  );

  call.await.expect("call task").expect("the call completes");
  assert_eq!(handle.calls(), 1, "the caller got its answer");
  assert_eq!(handle.open(), 1, "the server was not ended mid-call");

  // The call is over, and the same trivial threshold now has something to
  // reclaim: the idle window restarted when the call ended.
  tokio::time::sleep(Duration::from_millis(10)).await;
  let stopped = harness.runtime.reclaim(Duration::from_nanos(1)).await;
  assert_eq!(stopped.len(), 1);
  assert_eq!(stopped[0].server, "alpha");
}

/// Every operation that reaches a server restarts its idle window, so a busy
/// server is never reclaimed and a used one is not reclaimed too early.
#[tokio::test]
async fn using_a_server_restarts_its_idle_window() {
  let harness = Harness::new();
  harness.server("alpha", Fixture::default());
  let (_registry, workspace) = project("mcp-idle-touch", &["alpha"]);
  let server = &workspace.servers[0];
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");

  tokio::time::pause();
  tokio::time::advance(Duration::from_secs(50)).await;
  // A list is a use: the window starts again here, not at the start.
  harness
    .runtime
    .list(&workspace, &[server], None)
    .await
    .expect("list");
  tokio::time::advance(Duration::from_secs(50)).await;
  assert!(
    harness
      .runtime
      .reclaim(Duration::from_secs(60))
      .await
      .is_empty(),
    "50 s of a 60 s window, counted from the list"
  );

  // describe and call are uses as well.
  harness
    .runtime
    .describe(&workspace, server, "echo", None)
    .await
    .expect("describe");
  harness
    .runtime
    .call(&workspace, server, "echo", arguments(&[]))
    .await
    .expect("call");
  tokio::time::advance(Duration::from_secs(59)).await;
  assert!(
    harness
      .runtime
      .reclaim(Duration::from_secs(60))
      .await
      .is_empty(),
    "59 s of a 60 s window, counted from the call"
  );

  tokio::time::advance(Duration::from_secs(2)).await;
  let stopped = harness.runtime.reclaim(Duration::from_secs(60)).await;
  assert_eq!(stopped.len(), 1);
  assert_eq!(stopped[0].idle_ms, 61_000);
}

/// The new connection gets a fresh idle window even on unchanged configuration.
#[tokio::test]
async fn an_unchanged_reload_refreshes_the_idle_window_and_recovers_a_reclaimed_server() {
  let harness = Harness::new();
  let alpha = harness.server("alpha", Fixture::default());
  let (registry, workspace) = project("mcp-idle-reload", &["alpha"]);
  let server = &workspace.servers[0];
  harness
    .runtime
    .start(&workspace, &[server])
    .await
    .expect("start");

  tokio::time::pause();
  tokio::time::advance(Duration::from_secs(50)).await;

  // The same definition still gets a fresh connection and idle window.
  let staged = registry.prepare_mcp_reload("proj").expect("prepare");
  assert_eq!(staged.previous().servers, staged.current().servers);
  registry.commit_mcp_reload(&staged, None).expect("commit");
  let current = staged.current().clone();
  let jobs = harness
    .runtime
    .accept_reload(registry.clone(), &workspace, &current, None)
    .expect("accept");
  assert_eq!(jobs.len(), 1);
  assert_eq!(
    jobs[0]
      .wait(Duration::from_secs(5))
      .await
      .expect("the unchanged reconcile settles")
      .status,
    WorkspaceStatus::Running
  );

  tokio::time::advance(Duration::from_secs(50)).await;
  assert!(
    harness
      .runtime
      .reclaim(Duration::from_secs(60))
      .await
      .is_empty(),
    "50 s of the window, counted from the unchanged reload"
  );

  tokio::time::advance(Duration::from_secs(11)).await;
  let stopped = harness.runtime.reclaim(Duration::from_secs(60)).await;
  assert_eq!(stopped.len(), 1);
  assert_eq!(stopped[0].idle_ms, 61_000);
  assert_eq!(alpha.initializes(), 2);

  let jobs = harness
    .runtime
    .accept_reload(registry, &current, &current, Some(&["alpha".to_string()]))
    .expect("reload the reclaimed server");
  assert_eq!(
    jobs[0].wait(Duration::from_secs(5)).await,
    Some(state("alpha", WorkspaceStatus::Running))
  );
  assert_eq!(alpha.initializes(), 3);
  harness
    .runtime
    .list(&current, &[&current.servers[0]], None)
    .await
    .expect("a reclaimed server answers again after explicit reload");
}
