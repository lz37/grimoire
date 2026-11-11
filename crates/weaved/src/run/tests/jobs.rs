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
        // The id is the result: two base-36 numbers, short enough to copy.
        assert!(
            started.id.contains('-') && started.id.len() <= 8,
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
                65_536,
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
            65_536,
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
                        "workdir": workdir,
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
            assert_eq!(notify.kind, sigil_protocol::NOTIFY_JOB_FINISHED);
            let id = notify.data["id"].as_str().expect("id").to_string();
            let status = notify.data["status"].as_str().expect("status").to_string();
            assert!(notify.data["bytes"].as_u64().expect("bytes") > 0);
            let lines = notify.data["lines"].as_u64().expect("lines");
            assert_eq!(
                lines,
                if status == "completed" { 1 } else { 0 },
                "the notice counts the lines the result holds"
            );
            notified.push((id, status, notify.data["exit_code"].as_i64()));
        }
        let started_ids: Vec<String> = started.iter().map(|(_, id, _)| id.clone()).collect();
        assert_eq!(
            notified
                .iter()
                .map(|(id, _, _)| id.clone())
                .collect::<Vec<_>>(),
            started_ids,
            "each job is announced under its own id, in settle order"
        );
        assert_eq!(notified[0].1, "completed");
        assert_eq!(notified[0].2, Some(0));
        assert_eq!(notified[1].1, "failed");
        assert_eq!(notified[1].2, Some(3));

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
                    let page = read_result(
                        &mut socket,
                        &format!("rr-{label}"),
                        &result_id,
                        serde_json::json!(["1-10", "raw"]),
                        65_536,
                    )
                    .await;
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
