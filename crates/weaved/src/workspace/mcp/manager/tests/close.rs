use std::sync::Arc;
use std::time::Duration;

use super::*;

#[tokio::test]
async fn a_close_drains_the_call_in_flight_and_outlives_its_caller() {
  let harness = Harness::new();
  let handle = harness.server(
    "alpha",
    Fixture::default().slow_calls(Duration::from_millis(200)),
  );
  let (_registry, workspace) = project("mcp-close-drain", &["alpha"]);
  let server = workspace.servers[0].clone();
  harness
    .runtime
    .start(&workspace, &[&server])
    .await
    .expect("start");

  let call = {
    let runtime = Arc::clone(&harness.runtime);
    let workspace = workspace.clone();
    let server = server.clone();
    tokio::spawn(async move {
      runtime
        .call(
          &workspace,
          &server,
          "echo",
          arguments(&[("text", json!("hi"))]),
        )
        .await
    })
  };
  eventually("the fixture received the call", || handle.calls() == 1).await;

  let job = harness.runtime.begin_close(&workspace);
  assert!(
    tokio::time::timeout(Duration::from_millis(10), job.join())
      .await
      .is_err(),
    "a short caller wait expires while the accepted close keeps draining"
  );

  // Admission stopped the instant the close was accepted.
  let error = harness
    .runtime
    .list(&workspace, &[&server], None)
    .await
    .expect_err("a closing registration refuses new operations");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::mcp::REASON_STALE_REGISTRATION)
  );

  let answered = call
    .await
    .expect("the call task ends")
    .expect("the in-flight call still answers");
  assert_eq!(
    answered.result,
    json!({ "content": [{ "type": "text", "text": "ok" }] })
  );

  let report = tokio::time::timeout(Duration::from_secs(5), job.join())
    .await
    .expect("the accepted close finishes after its caller stopped waiting")
    .expect("the close worker reports its outcome");
  assert!(report.complete, "every process ended and cleaned up");
  assert_eq!(report.workspace, workspace.name);
  assert_eq!(report.registration, workspace.registration);
  assert_eq!(report.servers[0].server, "alpha");
  assert_eq!(report.servers[0].status, WorkspaceStatus::Stopped);
  assert!(report.servers[0].error.is_none());
  eventually("no connection survives the close", || handle.open() == 0).await;

  // The primitive is retryable: a second close of the same registration
  // settles instead of hanging on a job that already finished.
  let retried = harness
    .runtime
    .begin_close(&workspace)
    .join()
    .await
    .expect("a second close settles");
  assert!(retried.complete);
}

#[tokio::test]
async fn a_close_preserves_the_reason_a_server_never_started() {
  let harness = Harness::new();
  let handle = harness.server("alpha", Fixture::default().refusing());
  let (_registry, workspace) = project("mcp-close-failure", &["alpha"]);

  let states = harness
    .runtime
    .start(&workspace, &[&workspace.servers[0]])
    .await
    .expect("a failed start is an answer, not an aborted request");
  assert_eq!(states[0].status, WorkspaceStatus::Degraded);
  assert_eq!(handle.initializes(), 0);

  let report = harness
    .runtime
    .begin_close(&workspace)
    .join()
    .await
    .expect("the close settles");

  assert!(
    report.complete,
    "nothing was left running, so the close is complete"
  );
  assert_eq!(
    report.servers[0].status,
    WorkspaceStatus::Degraded,
    "the retained start failure is reported rather than a false stopped"
  );
  assert_eq!(
    report.servers[0]
      .error
      .as_ref()
      .and_then(ProtocolError::reason),
    Some(crate::workspace::mcp::REASON_MCP_START_FAILED)
  );
  assert_eq!(
    harness
      .runtime
      .status(&workspace.name, workspace.registration, "alpha"),
    WorkspaceStatus::Stopped,
    "the registration is gone only after a complete close"
  );

  // A second close of the same registration is the retry primitive: it settles
  // instead of hanging on a job that already finished.
  let retried = harness.runtime.begin_close(&workspace);
  let report = retried.join().await.expect("the retried close settles");
  assert!(report.complete);
}
