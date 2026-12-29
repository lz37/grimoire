//! `lsp.reload` as its callers see it: one accepted reconcile per workspace and
//! server, a caller budget that covers the accept and only bounds the wait, work
//! that outlives the caller, and a fence that keeps a closed workspace closed.

use std::future::Future;
#[cfg(unix)]
use std::time::Instant;

use sigil_protocol::rpc::lsp::{LspReloadResult, LspStatusResult};
use sigil_protocol::rpc::workspace::WorkspaceNameParams;

// The test module is named after the operation it drives, so the entry points are
// imported from the streaming module by name rather than reached through `super`.
use super::super::stream::{reload as reload_entry, status as status_entry};
use super::*;

const RELOAD: &str = sigil_protocol::rpc::methods::METHOD_LSP_RELOAD;
const STATUS: &str = sigil_protocol::rpc::methods::METHOD_LSP_STATUS;
const CAPABILITIES: &str = sigil_protocol::rpc::methods::METHOD_LSP_CAPABILITIES;

/// One call, under a ceiling far above the budget it was given.
async fn answered(future: impl Future<Output = Terminal>) -> Terminal {
  tokio::time::timeout(Duration::from_secs(10), future)
    .await
    .expect("the call answers")
}

/// One reload request for the workspace's only server.
fn reload_request(id: &str, deadline_ms: u64) -> StreamTask {
  reload_request_with(id, deadline_ms, None)
}

/// One reload request with an optional explicit wait budget separate from the
/// transport deadline.
fn reload_request_with(id: &str, deadline_ms: u64, timeout_ms: Option<u64>) -> StreamTask {
  let mut params = json!({ "workspace": "proj", "server": SERVER });
  if let Some(timeout_ms) = timeout_ms {
    params["timeout_ms"] = json!(timeout_ms);
  }
  navigation_task(id, RELOAD, params, deadline_ms)
}

/// Read `lsp.status` until the workspace's one server reaches `want`.
///
/// An accepted reload outlives its caller, so a test that watched the caller
/// answer `timeout` or `cancelled` observes what the work did through the status
/// the model would read.
async fn status_until(
  services: &Arc<LspRuntime>,
  registry: &Arc<Registry>,
  want: WorkspaceStatus,
) -> WorkspaceStatus {
  for _ in 0..500 {
    let terminal = status_entry(
      navigation_task("s1", STATUS, json!({ "workspace": "proj" }), 5_000),
      Arc::clone(registry),
      Arc::clone(services),
    )
    .await;
    let Terminal::Ok(value) = terminal else {
      panic!("a status read is an answer");
    };
    let status: LspStatusResult = serde_json::from_value(value).expect("status shape");
    if status.servers.len() == 1 && status.servers[0].status == want {
      return want;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  panic!("the workspace's server never reached {want:?}");
}

/// Wait for the peer to take the client's stop, without occupying the runtime.
///
/// The client's work runs on this runtime's tasks, so the wait is handed to the
/// blocking pool: a test that blocked the runtime thread here would never let the
/// accepted reload reach the stop it is waiting for.
async fn wait_for_stop(stopping: std::sync::mpsc::Receiver<()>) {
  tokio::task::spawn_blocking(move || {
    stopping
      .recv_timeout(Duration::from_secs(5))
      .expect("the reload stopped the old session")
  })
  .await
  .expect("the wait runs");
}

/// Complete the handshake the reload's stop has to end.
async fn handshake(services: &Arc<LspRuntime>, registry: &Arc<Registry>) {
  let ready = answered(super::capabilities(
    navigation_task("c1", CAPABILITIES, json!({ "workspace": "proj" }), 5_000),
    Arc::clone(registry),
    Arc::clone(services),
  ))
  .await;
  assert!(
    matches!(ready, Terminal::Ok(_)),
    "the server completed its handshake before the reload"
  );
}

#[tokio::test]
async fn a_second_caller_joins_the_reload_and_its_expired_wait_says_so() {
  let (_root, services, registry, peer) = served("lsp-reload-shared");
  let (release, allowed) = std::sync::mpsc::channel();
  let (answer, answered_stop) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    // The stop is held until both callers are in. A second accepted operation
    // would find no session left to stop and finish at once; the only way a
    // caller can still be waiting here is that it joined this one.
    allowed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test releases the stop");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).expect("the test is listening");
    answered_stop
      .recv_timeout(Duration::from_secs(5))
      .expect("the test answers the stop");
    let id = shutdown["id"].clone();
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
    peer.expect("exit");
    peer
  });
  // The reload stops the session this handshake established. A server that never
  // finished its handshake would be ended by the fast path, so nothing about
  // single-flight could be observed from it.
  handshake(&services, &registry).await;
  let first = tokio::spawn(reload_entry(
    reload_request("r1", 10_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  // The accepted job is inside its stop, so it is in the map and running: a second
  // acceptance would find no session left to stop and answer at once, and only a
  // caller that joined this one can still be waiting.
  release.send(()).expect("the peer is waiting");
  wait_for_stop(saw_stop).await;
  let second = answered(reload_entry(
    reload_request("r2", 150),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = second else {
    panic!("a caller whose wait expired is told so, not handed a result");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some("lsp_reload_in_progress"));
  let data = error.data.expect("structured data");
  assert_eq!(data["workspace"], "proj");
  assert_eq!(data["server"], SERVER);
  assert_eq!(data["timeout_ms"], 150);

  // The accepted reconcile outlives the caller that stopped waiting.
  answer.send(()).expect("the peer answers the stop");
  let first = tokio::time::timeout(Duration::from_secs(10), first)
    .await
    .expect("the accepted reload finishes")
    .expect("the task runs");
  let Terminal::Ok(value) = first else {
    panic!("a reload that ran answers with its rows");
  };
  let answer: LspReloadResult = serde_json::from_value(value).expect("reload shape");
  assert_eq!(answer.workspace, "proj");
  assert_eq!(answer.servers.len(), 1);
  assert_eq!(answer.servers[0].server, SERVER);
  // The entry still configures `/nonexistent/rust-analyzer`, so the restart the
  // reload attempted is reported as this entry's own failure.
  assert_eq!(answer.servers[0].status, WorkspaceStatus::Degraded);
  let failure = answer.servers[0].error.as_ref().expect("the start failed");
  assert_eq!(failure.code, ErrorCode::LspUnavailable);

  // A later status read sees what the reload left behind, which is how a model
  // observes a reload whose own wait expired.
  assert_eq!(
    status_until(&services, &registry, WorkspaceStatus::Degraded).await,
    WorkspaceStatus::Degraded
  );

  let peer = driven.join().expect("peer");
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn two_callers_share_one_accepted_reload() {
  let (_root, services, registry, peer) = served("lsp-reload-concurrent");
  let (release, allowed) = std::sync::mpsc::channel();
  let (answer, answered_stop) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    allowed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test releases the stop");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).expect("the test is listening");
    answered_stop
      .recv_timeout(Duration::from_secs(5))
      .expect("the test answers the stop");
    let id = shutdown["id"].clone();
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
    peer.expect("exit");
    peer
  });
  handshake(&services, &registry).await;
  let first = tokio::spawn(reload_entry(
    reload_request("r1", 10_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  release.send(()).expect("the peer is waiting");
  wait_for_stop(saw_stop).await;
  let second = tokio::spawn(reload_entry(
    reload_request("r2", 10_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  // A second acceptance would find no session left to stop and finish at once, so
  // a caller that is still waiting here joined the reload already running. The map
  // holds that one job, whatever both callers' budgets are.
  tokio::time::sleep(Duration::from_millis(200)).await;
  assert!(
    !second.is_finished(),
    "the second caller waits on the accepted reload instead of running its own"
  );
  assert_eq!(
    services
      .reloads
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
      .len(),
    1,
    "one accepted reload serves both callers"
  );
  answer.send(()).expect("the peer answers the stop");
  let rows: Vec<LspReloadResult> = Vec::from(
    [
      tokio::time::timeout(Duration::from_secs(10), first)
        .await
        .expect("the first caller answers")
        .expect("the task runs"),
      tokio::time::timeout(Duration::from_secs(10), second)
        .await
        .expect("the second caller answers")
        .expect("the task runs"),
    ]
    .map(|terminal| match terminal {
      Terminal::Ok(value) => serde_json::from_value(value).expect("reload shape"),
      Terminal::Err(error) => panic!("both callers wait on a reload that ran: {error:?}"),
    }),
  );
  assert_eq!(rows[0], rows[1], "both callers see the same one reconcile");
  assert_eq!(rows[0].servers.len(), 1);
  assert_eq!(rows[0].servers[0].status, WorkspaceStatus::Degraded);

  let peer = driven.join().expect("peer");
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_close_during_an_accepted_reload_never_starts_the_server_again() {
  let (_root, services, registry, peer) = served("lsp-reload-closed");
  let (release, allowed) = std::sync::mpsc::channel();
  let (answer, answered_stop) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    allowed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test releases the stop");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).expect("the test is listening");
    answered_stop
      .recv_timeout(Duration::from_secs(5))
      .expect("the test answers the stop");
    let id = shutdown["id"].clone();
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
    peer.expect("exit");
    peer
  });
  handshake(&services, &registry).await;
  let caller = tokio::spawn(reload_entry(
    reload_request("r1", 10_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  release.send(()).expect("the peer is waiting");
  // The accepted job is inside its stop: the old process ends there, and the
  // start that would follow it is the one the close has to forbid.
  wait_for_stop(saw_stop).await;
  // A workspace close is both halves: the registration ends, and the runtime the
  // registration started ends with it.
  registry
    .close(&WorkspaceNameParams {
      name: "proj".to_string(),
    })
    .expect("close the workspace");
  services.stop_workspace("proj");
  answer.send(()).expect("the peer answers the stop");
  let terminal = tokio::time::timeout(Duration::from_secs(10), caller)
    .await
    .expect("the accepted reload finishes")
    .expect("the task runs");
  let Terminal::Ok(value) = terminal else {
    panic!("a reload that ran answers with its rows");
  };
  let answer: LspReloadResult = serde_json::from_value(value).expect("reload shape");
  assert_eq!(answer.servers.len(), 1);
  assert_eq!(answer.servers[0].server, SERVER);
  // Nothing was started for a workspace that closed: the row says the server is
  // stopped, and it is not an error because nothing failed.
  assert_eq!(answer.servers[0].status, WorkspaceStatus::Stopped);
  assert!(
    answer.servers[0].error.is_none(),
    "a closed workspace is not a failed reload: {:?}",
    answer.servers[0].error
  );
  // The closed workspace gained neither a runtime entry nor a process.
  assert!(
    services.live("proj").is_none(),
    "an accepted reload must not recreate a closed workspace's entry"
  );
  assert!(services.running("proj").is_empty());

  let peer = driven.join().expect("peer");
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_new_definition_queues_behind_the_old_reload_instead_of_joining_its_result() {
  let (root, services, registry, mut peer) = served("lsp-reload-newer");
  let (answer, answered) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    peer.expect_initialize();
    peer.expect("initialized");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).unwrap();
    answered.recv_timeout(Duration::from_secs(5)).unwrap();
    peer.send(json!({"jsonrpc":"2.0", "id":shutdown["id"], "result":null}));
    peer.expect("exit");
    peer
  });
  handshake(&services, &registry).await;
  let first = tokio::spawn(reload_entry(
    reload_request("first", 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  wait_for_stop(saw_stop).await;
  std::fs::write(root.join(".lsp.json"), r#"{"servers":{}}"#).unwrap();
  let second = tokio::spawn(reload_entry(
    reload_request("second", 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  // Wait for the removal to be installed, not for an arbitrary sleep; its
  // reconcile must still be waiting behind the older in-flight restart.
  tokio::time::timeout(Duration::from_secs(2), async {
    while !registry.lsp_servers("proj").unwrap().is_empty() {
      tokio::task::yield_now().await;
    }
  })
  .await
  .unwrap();
  answer.send(()).unwrap();
  let Terminal::Ok(older) = first.await.unwrap() else {
    panic!("older reload")
  };
  let Terminal::Ok(newer) = second.await.unwrap() else {
    panic!("newer reload")
  };
  assert_eq!(older["servers"][0]["status"], "degraded");
  assert_eq!(newer["servers"][0]["status"], "stopped");
  drop(driven.join().unwrap());
  services.stop_workspace("proj");
}

#[tokio::test]
#[cfg(unix)]
async fn a_slow_accept_spends_the_callers_whole_budget() {
  let (root, services, registry, peer) = served("lsp-reload-slow-accept");
  let (release, allowed) = std::sync::mpsc::channel();
  let (answer, answered_stop) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    allowed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test releases the stop");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).expect("the test is listening");
    answered_stop
      .recv_timeout(Duration::from_secs(5))
      .expect("the test answers the stop");
    let id = shutdown["id"].clone();
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
    peer.expect("exit");
    peer
  });
  handshake(&services, &registry).await;
  let configuration = root.join(".lsp.json");
  // The configuration read is the accept's own work, and it blocks here until the
  // test opens the other end — longer than the caller's whole budget.
  std::fs::remove_file(&configuration).expect("the fifo replaces the file");
  fifo(&configuration);
  let started = Instant::now();
  let caller = tokio::spawn(reload_entry(
    reload_request_with("r1", 5_000, Some(300)),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  // The configuration stays blocked. The caller's own 300 ms wait budget must
  // answer before this test releases acceptance, even with a 5 s transport
  // deadline; the detached accept continues.
  let terminal = tokio::time::timeout(Duration::from_millis(800), caller)
    .await
    .expect("the caller budget ends before the slow accept is released")
    .expect("the task runs");
  std::fs::write(&configuration, config_json())
    .expect("hand the configuration to the blocked read");
  release.send(()).expect("the peer is waiting");
  // The accepted work is held inside its stop, proving it outlived the caller.
  wait_for_stop(saw_stop).await;
  let Terminal::Err(error) = terminal else {
    panic!("a blocked accept must not hold the caller past its budget");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some("lsp_reload_in_progress"));
  assert_eq!(
    error.data.expect("structured data")["timeout_ms"],
    300,
    "the explicit wait budget is reported, not the transport deadline"
  );
  // The answer precedes the configuration release: acceptance cannot spend time
  // outside the caller's budget and then report a timeout afterwards.
  assert!(
    started.elapsed() < Duration::from_millis(800),
    "the caller deadline includes a blocked accept"
  );
  // The accepted reconcile still ran, and its failed start is what a later status
  // read reports.
  answer.send(()).expect("the peer answers the stop");
  assert_eq!(
    status_until(&services, &registry, WorkspaceStatus::Degraded).await,
    WorkspaceStatus::Degraded
  );

  let peer = driven.join().expect("peer");
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_cancelled_caller_leaves_the_accepted_reload_running() {
  let (_root, services, registry, peer) = served("lsp-reload-cancelled");
  let (release, allowed) = std::sync::mpsc::channel();
  let (answer, answered_stop) = std::sync::mpsc::channel();
  let (stopping, saw_stop) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    allowed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test releases the stop");
    let shutdown = peer.expect("shutdown");
    stopping.send(()).expect("the test is listening");
    answered_stop
      .recv_timeout(Duration::from_secs(5))
      .expect("the test answers the stop");
    let id = shutdown["id"].clone();
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
    peer.expect("exit");
    peer
  });
  handshake(&services, &registry).await;
  let stop = StopSignal::new();
  let caller = tokio::spawn(reload_entry(
    stoppable_task(
      "r1",
      RELOAD,
      json!({ "workspace": "proj", "server": SERVER }),
      10_000,
      stop.clone(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  release.send(()).expect("the peer is waiting");
  wait_for_stop(saw_stop).await;
  // The caller withdraws while its wait is the only thing left of its call.
  stop.stop();
  let terminal = tokio::time::timeout(Duration::from_secs(2), caller)
    .await
    .expect("a cancel ends the wait")
    .expect("the task runs");
  let Terminal::Err(error) = terminal else {
    panic!("a withdrawn request answers nothing");
  };
  assert_eq!(error.code, ErrorCode::Cancelled);
  assert_eq!(error.reason(), Some("cancelled"));
  // The accepted reconcile is untouched by the withdrawal: it still stops the old
  // session and attempts the start.
  answer.send(()).expect("the peer answers the stop");
  assert_eq!(
    status_until(&services, &registry, WorkspaceStatus::Degraded).await,
    WorkspaceStatus::Degraded
  );

  let peer = driven.join().expect("peer");
  drop(peer);
  services.stop_workspace("proj");
}
