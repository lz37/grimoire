use super::*;

#[test]
fn a_replaced_close_ends_the_process() {
  let end = remote_close(true, close_frame(CLOSE_REPLACED, "replaced"));
  assert_eq!(
    end,
    LinkEnd::Terminal("sigil closed with 4003 (replaced)".to_string())
  );
  assert!(!end.reconnects());
}

#[test]
fn a_shutdown_close_reconnects_after_a_ready_link() {
  let end = remote_close(true, close_frame(4005, "shutdown"));
  assert_eq!(
    end,
    LinkEnd::ReadyLost("sigil closed with 4005 (shutdown)".to_string())
  );
  assert!(end.reconnects());
  assert!(end.reached_ready());
}

#[test]
fn a_shutdown_close_before_ready_still_reconnects() {
  let end = remote_close(false, close_frame(4005, "shutdown"));
  assert!(matches!(end, LinkEnd::EarlyLost(_)));
  assert!(end.reconnects());
  assert!(!end.reached_ready());
}

#[test]
fn a_close_frame_without_a_code_is_transient() {
  let end = remote_close(true, None);
  assert_eq!(
    end,
    LinkEnd::ReadyLost("sigil closed the link without a code".to_string())
  );
}

#[test]
fn a_close_without_reason_text_falls_back_to_the_code_reason() {
  let end = remote_close(false, close_frame(4006, ""));
  assert_eq!(end.describe(), "sigil closed with 4006 (bad_frame)");
  assert!(!end.reconnects());
}

#[test]
fn an_eof_before_ready_is_an_early_loss() {
  let end = lost(false, "sigil dropped the socket without a close frame");
  assert!(matches!(end, LinkEnd::EarlyLost(_)));
  assert!(end.reconnects());
}

#[test]
fn a_local_close_never_reconnects() {
  assert!(!locally_closed(CLOSE_BAD_FRAME).reconnects());
  assert_eq!(
    locally_closed(4002).describe(),
    "closed with 4002 (version_mismatch)"
  );
}

#[tokio::test]
async fn wss_starts_tls_on_both_first_connect_and_reconnect() {
  use tokio::io::AsyncReadExt;

  for _ in 0..2 {
    let (client, mut server) = tokio::io::duplex(4096);
    let (result, ()) = tokio::join!(
      tokio_tungstenite::client_async_tls("wss://localhost", client),
      async move {
        // A TLS handshake record, not the plaintext HTTP upgrade.
        assert_eq!(server.read_u8().await.expect("TLS record type"), 0x16);
      }
    );
    assert!(result.is_err(), "peer closed during the handshake");
  }
}

#[test]
fn close_reasons_are_never_private() {
  for code in [CLOSE_BAD_FRAME, 4001, 4002, 4007] {
    let reason = close_reason(code);
    assert!(!reason.is_empty());
    assert!(!reason.contains("ed25519:"));
  }
}

#[test]
fn the_jitter_sample_is_a_unit_interval_value() {
  for _ in 0..32 {
    let unit = random_unit();
    assert!((0.0..1.0).contains(&unit), "{unit} is not in [0, 1)");
  }
}

/// Two links against a real loopback sigil: the first is dropped without a
/// close frame, the second is replaced on purpose. The run loop must come
/// back after the drop and stop after the replacement.
///
/// The one real sleep is the backoff floor; nothing else waits.
#[tokio::test]
async fn a_dropped_link_is_retried_and_a_replaced_link_stops() {
  let (listener, address) = bind().await;
  let node_id = node_id();

  let server = tokio::spawn(async move {
    // Link one: authenticate, then vanish without a close frame.
    let socket = handshake(&listener, &node_id).await;
    drop(socket);

    // Link two: same node, replaced by the sigil. Reconnecting now would
    // start a fight, so weaved must exit instead.
    let (stream, _) = listener.accept().await.expect("second connection");
    let mut socket = accept_async(stream).await.expect("websocket handshake");
    assert!(matches!(
      socket.next().await.expect("hello frame"),
      Ok(Message::Text(_))
    ));
    socket
      .close(Some(CloseFrame {
        code: CloseCode::from(CLOSE_REPLACED),
        reason: "replaced".into(),
      }))
      .await
      .expect("close sent");
  });

  // Generous bound: the point is that the loop returns, not how fast.
  let config = config_for(address);
  let node = node_for(&config);
  let state = crate::test_support::temp_dir("run-direct");
  tokio::time::timeout(Duration::from_secs(30), run(&config, &node, &state))
    .await
    .expect("a transient loss must reconnect, not hang")
    .expect("a replaced link is a clean stop");
  server.await.expect("server task");
}

/// A link that dies mid-command must not leave the command running.
#[cfg(unix)]
#[tokio::test]
async fn a_dropped_link_kills_the_running_command() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("shell-abandoned");
  let workdir = dir.to_string_lossy().into_owned();
  let marker = dir.join("late.txt");
  let ready = dir.join("ready");

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    submitted_shell_run(
      &mut socket,
      &node_id,
      "sh9",
      "printf started; touch ready; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
      &workdir,
      true,
    )
    .await;
    // Wait for the command to be demonstrably running, then vanish without a
    // close frame: the link is simply gone.
    for _ in 0..250 {
      if ready.exists() {
        break;
      }
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(ready.exists(), "the command started before the link died");
    drop(socket);

    let mut next = handshake(&listener, &node_id).await;
    let page = retained_shell_output(&mut next, &node_id).await;
    assert!(page.closed);
    assert_eq!(page.text, "started");
    assert_eq!(
      page.facts.incomplete_reason,
      Some(IncompleteReason::Disconnect)
    );
    assert!(
      submitted_result(&mut next, &node_id, "sibling", "another-agent")
        .await
        .is_none()
    );
    close(&mut next).await;
  });

  let config = config_for(address);
  let node = node_for(&config);
  let state = temp_dir("run-shell-reconnect");
  tokio::time::timeout(Duration::from_secs(30), run(&config, &node, &state))
    .await
    .expect("the reconnect must happen, not hang")
    .expect("the link ends cleanly");
  server.await.expect("server task");

  // The aborted request took its whole process group with it.
  tokio::time::sleep(Duration::from_millis(1200)).await;
  assert!(
    !marker.exists(),
    "a dropped link must not orphan the command"
  );
}

/// The job table belongs to the node, not to the link: a job started on one link
/// is still listed, readable and killable on the next one.
#[cfg(unix)]
#[tokio::test]
async fn a_job_survives_a_dropped_link_and_is_visible_to_the_next_one() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("job-survives").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut first = handshake(&listener, &node_id).await;
    send(
      &mut first,
      SigilToWeaved::Request(request(
        "st1",
        METHOD_SHELL_START,
        serde_json::json!({
            "shell": "bash",
            "command": "printf 'before drop\\n'; sleep 30",
            "workdir": workdir,
        }),
        5_000,
      )),
    )
    .await;
    let started: ShellStartResult = match next_response(&mut first).await {
      Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
      Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    // Drop without a close frame: the link is lost, not terminated.
    drop(first);

    let mut second = handshake(&listener, &node_id).await;
    let listed: JobListResult =
      decoded_call(&mut second, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
        .await
        .expect("the job table outlives the link");
    let job = listed
      .jobs
      .iter()
      .find(|job| job.id == started.id)
      .unwrap_or_else(|| panic!("{} must still be listed: {:?}", started.id, listed.jobs));
    assert_eq!(job.status, JobStatus::Running);

    // Output produced before the drop is still stored: the result is a file,
    // not a buffer owned by the link that started the job.
    let mut text = String::new();
    for attempt in 0..50 {
      let page = read_result(
        &mut second,
        &format!("rr{attempt}"),
        &started.id,
        serde_json::json!(["1-10", "raw"]),
      )
      .await;
      text = page.text;
      if text.contains("before drop") {
        break;
      }
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
      text
        .replace(&format!("\n{CONTINUATION_MARK}")[..], "")
        .trim_end(),
      "before drop"
    );

    let killed: JobKillResult = decoded_call(
      &mut second,
      "jk1",
      METHOD_JOB_KILL,
      serde_json::json!({ "id": started.id }),
    )
    .await
    .expect("a job from the previous link is still killable");
    assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);

    let mut status = JobStatus::Stopping;
    for attempt in 0..200 {
      let record: JobInfo = decoded_call(
        &mut second,
        &format!("jg{attempt}"),
        METHOD_JOB_GET,
        serde_json::json!({ "id": started.id }),
      )
      .await
      .expect("job.get");
      status = record.status;
      if status.is_terminal() {
        break;
      }
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(status, JobStatus::Killed);

    close(&mut second).await;
  });

  let config = config_for(address);
  let node = node_for(&config);
  let state = crate::test_support::temp_dir("run-direct");
  tokio::time::timeout(Duration::from_secs(30), run(&config, &node, &state))
    .await
    .expect("the reconnect must happen, not hang")
    .expect("the link ends cleanly");
  server.await.expect("server task");
}
