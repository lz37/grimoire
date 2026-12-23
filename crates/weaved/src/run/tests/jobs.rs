use super::*;

// ---- shell.start, job.* and fs.image --------------------------------

/// One background command, from `shell.start` through `result.read` and
/// `job.kill`, over a real socket.
#[cfg(unix)]
#[tokio::test]
async fn a_background_job_is_started_listed_read_and_killed() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("job-wire").to_string_lossy().into_owned();
  let canonical = std::fs::canonicalize(&workdir)
    .expect("canonical workdir")
    .to_string_lossy()
    .into_owned();
  let command = "printf 'one\\n'; printf 'bad\\n' >&2; sleep 30";

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "st1",
        METHOD_SHELL_START,
        serde_json::json!({
            "shell": "bash",
            "command": command,
            "workdir": workdir,
        }),
        5_000,
      )),
    )
    .await;
    let started: ShellStartResult = match next_response(&mut socket).await {
      Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
      Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
    };
    // The provider's job control id includes the store epoch.
    assert!(
      result_core::is_id(&started.id),
      "the id names the result, got {}",
      started.id
    );
    assert_eq!(started.workdir, canonical);

    // A malformed selector is the shared bad_frame, not a page or an io
    // failure: the caller can tell which field to fix.
    let refused = call(
      &mut socket,
      "rrbad",
      METHOD_RESULT_READ,
      serde_json::json!({ "id": started.id, "selector": ["nonsense"] }),
    )
    .await;
    let Response::Err { error, .. } = refused else {
      panic!("a malformed result selector must fail");
    };
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(
      error.data.as_ref().and_then(|data| data["reason"].as_str()),
      Some("invalid_selector")
    );

    // The job's output is a stored result, so it is readable while the
    // command still runs: both lines arrive without waiting for the job.
    let mut text = String::new();
    for attempt in 0..100 {
      let page = read_result(
        &mut socket,
        &format!("rr{attempt}"),
        &started.id,
        serde_json::json!(["1-10", "raw"]),
      )
      .await;
      let closed = page.closed;
      text = page.text;
      if text.contains("one") && text.contains("bad") {
        assert!(!closed, "the job is still running: {text}");
        break;
      }
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(text, "one\nbad", "both pipes, numbered by arrival");

    let listed: JobListResult =
      decoded_call(&mut socket, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
        .await
        .expect("job.list");
    assert_eq!(listed.jobs.len(), 1);
    assert_eq!(listed.jobs[0].id, started.id);
    assert_eq!(listed.jobs[0].kind, ShellKind::Bash);
    assert_eq!(
      listed.jobs[0].label, command,
      "the label is the raw command"
    );
    assert_eq!(listed.jobs[0].status, JobStatus::Running);
    assert!(listed.jobs[0].finished_at.is_none());
    assert_eq!(listed.jobs[0].lines, 2, "the listing counts the lines");
    assert!(listed.jobs[0].bytes > 0);

    let one: JobInfo = decoded_call(
      &mut socket,
      "jg1",
      METHOD_JOB_GET,
      serde_json::json!({ "id": started.id }),
    )
    .await
    .expect("job.get");
    assert_eq!(one, listed.jobs[0], "one job, one record");

    let killed: JobKillResult = decoded_call(
      &mut socket,
      "jk1",
      METHOD_JOB_KILL,
      serde_json::json!({ "id": started.id, "reason": "test done" }),
    )
    .await
    .expect("job.kill");
    assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
    assert_eq!(killed.job.status, JobStatus::Stopping);

    // Wait for the supervisor to settle the record, then read the closed
    // result: killing a job never takes its bytes away.
    let mut settled = killed.job;
    for attempt in 0..200 {
      let record: JobInfo = decoded_call(
        &mut socket,
        &format!("jg{}", attempt + 2),
        METHOD_JOB_GET,
        serde_json::json!({ "id": started.id }),
      )
      .await
      .expect("job.get");
      settled = record;
      if settled.status.is_terminal() {
        break;
      }
      tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(settled.status, JobStatus::Killed);
    assert_eq!(
      settled.detail.as_deref(),
      Some("killed: test done"),
      "the kill's reason is what the detail reports"
    );
    assert!(settled.finished_at.is_some());

    let page = read_result(
      &mut socket,
      "rr-final",
      &started.id,
      serde_json::json!(["1-10"]),
    )
    .await;
    assert!(page.closed, "the supervisor closed the result");
    assert_eq!(page.text, "1:one\n2:bad");
    assert_eq!(
      page.facts.incomplete_reason,
      Some(IncompleteReason::Disconnect)
    );

    let again: JobKillResult = decoded_call(
      &mut socket,
      "jk2",
      METHOD_JOB_KILL,
      serde_json::json!({ "id": started.id }),
    )
    .await
    .expect("job.kill after settlement");
    assert_eq!(again.outcome, JobKillOutcome::AlreadyFinished);
    assert_eq!(again.job.status, JobStatus::Killed);

    // An id this process never held is `gone`, not a fresh job.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "jg-absent",
        METHOD_JOB_GET,
        serde_json::json!({ "id": "1-ffff" }),
        5_000,
      )),
    )
    .await;
    let Response::Err { error, .. } = response(next_frame(&mut socket).await) else {
      panic!("an unknown job must not be answered with a record");
    };
    assert_eq!(error.code.as_str(), "gone");
    assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));

    close(&mut socket).await;
  });

  let config = config_for(address);
  let end = drive(&config).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A job that ends by itself settles with its real exit status, closes its
/// result, and pushes exactly one notice of its own.
///
/// Two jobs settle inside one coalescing window on purpose: the notices are
/// keyed per job, so neither may hide the other, and both arrive after their
/// result's `end` record.
#[cfg(unix)]
#[tokio::test]
async fn a_finished_job_settles_with_its_exit_and_pushes_one_notice() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("job-settle").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    let opened = workspace_call(
      &mut socket,
      "open",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": workdir, "name": "project" }),
    )
    .await
    .expect("open a workspace covering the node job's directory");
    let project_registration = opened.registration.expect("registration token");
    let mut started: Vec<(String, String, JobStatus)> = Vec::new();
    let mut notices = Vec::new();

    for (id, command, expected) in [
      ("ok", "printf 'done\\n'", JobStatus::Completed),
      ("bad", "exit 3", JobStatus::Failed),
    ] {
      send(
        &mut socket,
        SigilToWeaved::Request(request(
          id,
          METHOD_SHELL_START,
          serde_json::json!({
              "shell": "bash",
              "command": command,
              "workspace": (id == "ok").then_some("project"),
              "workdir": if id == "ok" { "." } else { &workdir },
          }),
          5_000,
        )),
      )
      .await;
      let (response, arrived) = next_response_with_notices(&mut socket).await;
      notices.extend(arrived);
      let started_job: ShellStartResult = match response {
        Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
        Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
      };
      started.push((id.to_string(), started_job.id, expected));
    }

    // Collect the announcements before any `job.get`/`read` call can consume
    // them as noise while waiting for its response.
    for _ in 0..200 {
      if notices.len() == started.len() {
        break;
      }
      let frame = tokio::time::timeout(Duration::from_secs(10), next_frame(&mut socket))
        .await
        .expect("a finished job must be announced");
      let WeavedToSigil::Notify(notify) = frame else {
        panic!("only notices are due now, got {frame:?}");
      };
      notices.push(notify);
    }
    assert_eq!(notices.len(), started.len(), "one notice per finished job");
    let mut notified: Vec<(String, String, Option<i64>)> = Vec::new();
    for notify in notices {
      assert_eq!(notify.kind, sigil_protocol::frame::NOTIFY_JOB_FINISHED);
      let id = notify.data["id"].as_str().expect("id").to_string();
      let status = notify.data["status"].as_str().expect("status").to_string();
      assert!(notify.data["bytes"].as_u64().expect("bytes") > 0);
      assert!(
        notify.data["completed_ms"]
          .as_i64()
          .is_some_and(|ms| ms > 0),
        "a finished notice carries its UTC completion time"
      );
      let lines = notify.data["lines"].as_u64().expect("lines");
      if id == started[0].1 {
        assert_eq!(notify.data["workspace"], "project");
        assert_eq!(
          notify.data["workspace_root"],
          std::fs::canonicalize(&workdir)
            .unwrap()
            .to_string_lossy()
            .as_ref()
        );
        assert_eq!(
          notify.data["workspace_registration"],
          serde_json::json!(project_registration),
          "the notice names the registration that admitted the start"
        );
      } else {
        assert!(notify.data.get("workspace").is_none());
        assert!(notify.data.get("workspace_root").is_none());
        assert!(notify.data.get("workspace_registration").is_none());
      }
      assert_eq!(
        lines,
        if status == "completed" { 1 } else { 0 },
        "the notice counts the lines the result holds"
      );
      notified.push((id, status, notify.data["exit_code"].as_i64()));
    }
    let mut notified_ids: Vec<String> = notified.iter().map(|(id, _, _)| id.clone()).collect();
    notified_ids.sort();
    let mut started_ids: Vec<String> = started.iter().map(|(_, id, _)| id.clone()).collect();
    started_ids.sort();
    assert_eq!(
      notified_ids, started_ids,
      "each job is announced exactly once under its own id"
    );
    let completed = notified
      .iter()
      .find(|(id, _, _)| id.as_str() == started[0].1)
      .expect("the completed job's notice");
    assert_eq!(completed.1, "completed");
    assert_eq!(completed.2, Some(0));
    let failed = notified
      .iter()
      .find(|(id, _, _)| id.as_str() == started[1].1)
      .expect("the failed job's notice");
    assert_eq!(failed.1, "failed");
    assert_eq!(failed.2, Some(3));

    for (label, result_id, expected) in started {
      let mut record: Option<JobInfo> = None;
      for attempt in 0..200 {
        let candidate: JobInfo = decoded_call(
          &mut socket,
          &format!("get-{label}-{attempt}"),
          METHOD_JOB_GET,
          serde_json::json!({ "id": result_id }),
        )
        .await
        .expect("job.get");
        record = Some(candidate);
        if record.as_ref().is_some_and(|row| row.status.is_terminal()) {
          break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
      }
      let record = record.expect("the job answered");
      assert_eq!(record.status, expected, "job {label}");
      assert!(record.finished_at.is_some());
      match expected {
        JobStatus::Completed => {
          assert!(record.detail.is_none());
          assert_eq!(record.exit_code, Some(0));
          let page: ResultReadResult = decoded_call(
            &mut socket,
            &format!("rr-{label}"),
            METHOD_RESULT_READ,
            serde_json::json!({"workspace":"project", "id":result_id, "selector":["1-10", "raw"]}),
          )
          .await
          .expect("read the completed job on the original workspace target");
          assert_eq!(page.text, "done");
          assert!(page.closed, "the supervisor closed the result");
          assert!(page.facts.source_complete);
        }
        _ => {
          assert_eq!(
            record.detail.as_deref(),
            Some("exit code 3"),
            "the failed detail names the exit code"
          );
          assert_eq!(record.exit_code, Some(3));
        }
      }
    }

    // Nothing else is pushed: the notices were the last frames.
    quiet(&mut socket, 200).await;

    let listed: JobListResult =
      decoded_call(&mut socket, "jl1", METHOD_JOB_LIST, serde_json::json!({}))
        .await
        .expect("job.list");
    assert_eq!(listed.jobs.len(), 2);
    assert_eq!(listed.jobs[0].status, JobStatus::Completed, "oldest first");
    assert_eq!(listed.jobs[1].status, JobStatus::Failed);

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// `job.wait` answers for the mode it was asked for without ever ending a job,
/// and a `description` given at `shell.start` rides on the record, the listing
/// and the finished notice.
#[cfg(unix)]
#[tokio::test]
async fn a_job_wait_reports_records_pending_and_the_start_description() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("job-wait").to_string_lossy().into_owned();
  let description = "nightly build";

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "st",
        METHOD_SHELL_START,
        serde_json::json!({
            "shell": "bash",
            "command": "sleep 30",
            "workdir": workdir,
            "description": description,
        }),
        5_000,
      )),
    )
    .await;
    let started: ShellStartResult = match next_response(&mut socket).await {
      Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
      Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
    };

    // A zero budget is a poll: the job has not settled, and the answer says so
    // with a record rather than a `timeout` error.
    let polled: JobWaitResult = decoded_call(
      &mut socket,
      "w0",
      METHOD_JOB_WAIT,
      serde_json::json!({ "ids": [started.id], "mode": "all", "timeout_ms": 0 }),
    )
    .await
    .expect("job.wait");
    assert!(polled.timed_out);
    assert_eq!(polled.pending, vec![started.id.clone()]);
    assert_eq!(polled.jobs.len(), 1);
    assert_eq!(polled.jobs[0].id, started.id);
    assert_eq!(polled.jobs[0].status, JobStatus::Running);
    assert_eq!(polled.jobs[0].description.as_deref(), Some(description));

    // The same description is on the listing, so a caller that never waited
    // sees it too.
    let listed: JobListResult =
      decoded_call(&mut socket, "jl", METHOD_JOB_LIST, serde_json::json!({}))
        .await
        .expect("job.list");
    assert_eq!(listed.jobs.len(), 1);
    assert_eq!(listed.jobs[0].description.as_deref(), Some(description));

    // An expired wait answers what the job is doing and names it pending.
    let waited: JobWaitResult = decoded_call(
      &mut socket,
      "w1",
      METHOD_JOB_WAIT,
      serde_json::json!({ "ids": [started.id], "timeout_ms": 50 }),
    )
    .await
    .expect("job.wait");
    assert!(waited.timed_out);
    assert_eq!(waited.pending, vec![started.id.clone()]);
    assert_eq!(waited.jobs[0].status, JobStatus::Running);

    // Both waits left the job alone: killing it now is still the first request.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "k",
        METHOD_JOB_KILL,
        serde_json::json!({ "id": started.id, "reason": "test done" }),
        5_000,
      )),
    )
    .await;
    let (response, mut notices) = next_response_with_notices(&mut socket).await;
    let killed: JobKillResult = match response {
      Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
      Response::Err { error, .. } => panic!("job.kill failed: {error:?}"),
    };
    assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);

    // The finished notice carries the description it was started with.
    while notices.is_empty() {
      let frame = tokio::time::timeout(Duration::from_secs(10), next_frame(&mut socket))
        .await
        .expect("a settled job must be announced");
      let WeavedToSigil::Notify(notify) = frame else {
        panic!("only notices are due now, got {frame:?}");
      };
      notices.push(notify);
    }
    let notice = notices.pop().expect("the finished job's notice");
    assert_eq!(notice.kind, sigil_protocol::frame::NOTIFY_JOB_FINISHED);
    assert_eq!(notice.data["id"], serde_json::json!(started.id));
    assert_eq!(notice.data["status"], serde_json::json!("killed"));
    assert_eq!(notice.data["description"], serde_json::json!(description));

    // A settled job satisfies `all` at once.
    let settled: JobWaitResult = decoded_call(
      &mut socket,
      "w2",
      METHOD_JOB_WAIT,
      serde_json::json!({ "ids": [started.id], "mode": "all", "timeout_ms": 5_000 }),
    )
    .await
    .expect("job.wait");
    assert!(!settled.timed_out);
    assert!(settled.pending.is_empty());
    assert_eq!(settled.jobs[0].status, JobStatus::Killed);

    // Every id is resolved before anything waits: a bad one answers `gone`,
    // even under `any` with a terminal job first.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "w3",
        METHOD_JOB_WAIT,
        serde_json::json!({
            "ids": [started.id, "9-zz"],
            "mode": "any",
            "timeout_ms": 5_000,
        }),
        5_000,
      )),
    )
    .await;
    let (response, _) = next_response_with_notices(&mut socket).await;
    let Response::Err { error, .. } = response else {
      panic!("an unknown id must fail the whole wait");
    };
    assert_eq!(error.code.as_str(), "gone");
    assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));

    // A wait on nothing is not a wait: the request names at least one id.
    let empty: Response = call(
      &mut socket,
      "w4",
      METHOD_JOB_WAIT,
      serde_json::json!({ "ids": [], "timeout_ms": 5_000 }),
    )
    .await;
    let Response::Err { error, .. } = empty else {
      panic!("a wait with no ids must be refused");
    };
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(
      error.data.as_ref().and_then(|data| data["reason"].as_str()),
      Some("invalid_params")
    );
    assert_eq!(
      error.data.as_ref().and_then(|data| data["field"].as_str()),
      Some("ids")
    );

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
