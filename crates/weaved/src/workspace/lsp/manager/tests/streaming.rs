use super::*;

#[tokio::test]
async fn the_streaming_entry_answers_a_publish_within_its_deadline() {
  let (root, services, registry, peer) = served("lsp-entry-answer");
  let uri = file_uri(&root.join("src").join("main.rs")).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_sync(&mut peer, "textDocument/didOpen");
    peer.publish(
      &uri,
      Some(version),
      json!([{ "message": "unused", "severity": 2 }]),
    );
    peer
  });
  let task = diagnostics_task(
    "d1",
    json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 5_000 }),
    5_000,
    StopSignal::new(),
  );
  let terminal = tokio::time::timeout(
    Duration::from_secs(5),
    super::diagnostics(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the call answers");
  let Terminal::Ok(result) = terminal else {
    panic!("a publish is a successful answer");
  };
  let answer: sigil_protocol::rpc::lsp::LspDiagnosticsResult =
    serde_json::from_value(result).expect("diagnostics shape");
  assert_eq!(answer.version, 1);
  // The publish is the server's section of the one document: a diagnostic with
  // no range still carries its severity and message at the place it named.
  assert_eq!(
    answer.page.text,
    "1:## rust-analyzer (1 diagnostic)\n\
     2:\n\
     3:| Line | Column | Severity | Source | Code | Message |\n\
     4:| --- | --- | --- | --- | --- | --- |\n\
     5:| 0 | 0 | warning |  |  | unused |"
  );
  assert_eq!(answer.page.total_lines, 5);
  assert!(!answer.page.truncated);
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_long_wait_is_answered_timeout_at_the_request_deadline() {
  // The peer never answers the handshake, so nothing will ever publish: the
  // five-second `wait_ms` must not outlive the request's own 200 ms budget.
  let (_root, services, registry, peer) = served("lsp-entry-deadline");
  let task = diagnostics_task(
    "d1",
    json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 5_000 }),
    200,
    StopSignal::new(),
  );
  let started = Instant::now();
  let terminal = tokio::time::timeout(
    Duration::from_secs(2),
    super::diagnostics(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the request deadline is what bounds the call");
  assert!(
    started.elapsed() < Duration::from_secs(2),
    "a short deadline must not wait out the longer `wait_ms`"
  );
  let Terminal::Err(error) = terminal else {
    panic!("a missed deadline must not answer diagnostics");
  };
  assert_eq!(error.code, ErrorCode::Timeout);
  assert_eq!(error.reason(), Some("deadline"));
  assert_eq!(error.data.expect("structured data")["deadline_ms"], 200);
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_cancelled_query_answers_cancelled_without_waiting_for_a_publish() {
  let (_root, services, registry, peer) = served("lsp-entry-cancel");
  let stop = StopSignal::new();
  let task = diagnostics_task(
    "d1",
    json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 30_000 }),
    30_000,
    stop.clone(),
  );
  let pending = tokio::spawn(super::diagnostics(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ));
  // Let the call reach its wait, then withdraw it the way the loop does.
  tokio::time::sleep(Duration::from_millis(50)).await;
  let started = Instant::now();
  stop.stop();
  let terminal = tokio::time::timeout(Duration::from_secs(2), pending)
    .await
    .expect("a cancel ends the wait")
    .expect("the task finishes");
  assert!(started.elapsed() < Duration::from_secs(2));
  let Terminal::Err(error) = terminal else {
    panic!("a cancelled query answers no diagnostics");
  };
  assert_eq!(error.code, ErrorCode::Cancelled);
  assert_eq!(error.reason(), Some("cancelled"));
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_query_cancelled_before_it_starts_queues_nothing() {
  let (root, services, registry, _peer) = served("lsp-entry-cancel-early");
  let uri = file_uri(&root.join("src").join("main.rs")).expect("file uri");
  let stop = StopSignal::new();
  stop.stop();
  let task = diagnostics_task(
    "d1",
    json!({ "workspace": "proj", "path": "src/main.rs" }),
    5_000,
    stop,
  );
  let terminal = super::diagnostics(task, Arc::clone(&registry), Arc::clone(&services)).await;
  let Terminal::Err(error) = terminal else {
    panic!("a withdrawn request answers nothing");
  };
  assert_eq!(error.code, ErrorCode::Cancelled);
  // Nothing was read or queued for a request that never had a caller: no
  // document version, and so no waiter that could outlive it.
  let service = services.workspace("proj", &root, &environment());
  assert!(
    service.docs.current(&uri).is_none(),
    "a withdrawn request queues no document version"
  );
  services.stop_workspace("proj");
}
