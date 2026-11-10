use super::*;

/// The loop must keep reading (and so keep answering) while a file read is
/// still running.
#[tokio::test]
async fn the_socket_answers_while_a_file_read_is_running() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let served = sample_file("wire-responsive")
        .to_string_lossy()
        .into_owned();

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "read",
                METHOD_FS_READ,
                serde_json::json!({ "path": served, "selector": ["1"] }),
                20_000,
            )),
        )
        .await;
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "ping",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000,
            )),
        )
        .await;

        let first = response(next_frame(&mut socket).await);
        assert_eq!(first.id(), "ping", "the ping must not wait for the read");
        let second = response(next_frame(&mut socket).await);
        assert_eq!(second.id(), "read");
        assert!(second.is_ok());
        close(&mut socket).await;
    });

    let end = drive_with(&config_for(address), slow_backend(300)).await;
    assert!(!end.reconnects());
    server.await.expect("server task");
}

/// A cancel answers once, repeating it is quiet, and the cancelled read never
/// also reports its own result.
#[tokio::test]
async fn a_cancel_settles_the_request_exactly_once() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let served = sample_file("wire-cancel").to_string_lossy().into_owned();

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "read",
                METHOD_FS_READ,
                serde_json::json!({ "path": served, "selector": ["1"] }),
                20_000,
            )),
        )
        .await;
        for _ in 0..2 {
            send(
                &mut socket,
                SigilToWeaved::Cancel(Cancel {
                    id: "read".to_string(),
                    reason: "client_cancelled".to_string(),
                }),
            )
            .await;
        }
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "ping",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000,
            )),
        )
        .await;

        let first = response(next_frame(&mut socket).await);
        let Response::Err { id, error } = first else {
            panic!("a cancelled request must fail");
        };
        assert_eq!(id, "read");
        assert_eq!(error.code.as_str(), "cancelled");
        assert_eq!(error.reason(), Some("client_cancelled"));

        let second = response(next_frame(&mut socket).await);
        assert_eq!(second.id(), "ping", "the read must not answer twice");
        assert!(second.is_ok());
        close(&mut socket).await;
    });

    let end = drive_with(&config_for(address), slow_backend(300)).await;
    assert!(!end.reconnects());
    server.await.expect("server task");
}

/// A request whose relative deadline elapses answers `timeout` once, and a
/// cancel that arrives afterwards is quiet.
#[tokio::test]
async fn a_deadline_settles_the_request_exactly_once() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let served = sample_file("wire-deadline").to_string_lossy().into_owned();

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "read",
                METHOD_FS_READ,
                serde_json::json!({ "path": served, "selector": ["1"] }),
                50,
            )),
        )
        .await;

        let first = response(next_frame(&mut socket).await);
        let Response::Err { id, error } = first else {
            panic!("a late request must time out");
        };
        assert_eq!(id, "read");
        assert_eq!(error.code.as_str(), "timeout");

        // The slot is gone: a late cancel must not add a second answer.
        send(
            &mut socket,
            SigilToWeaved::Cancel(Cancel {
                id: "read".to_string(),
                reason: "late".to_string(),
            }),
        )
        .await;
        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "ping",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000,
            )),
        )
        .await;

        let second = response(next_frame(&mut socket).await);
        assert_eq!(second.id(), "ping", "the read must not answer twice");
        assert!(second.is_ok());
        close(&mut socket).await;
    });

    let end = drive_with(&config_for(address), slow_backend(400)).await;
    assert!(!end.reconnects());
    server.await.expect("server task");
}

/// Every success answer leaves through one encoder, so a single record past
/// the frame limit is refused exactly like an aggregated one. `job.get` and
/// `job.kill` answer with a `JobInfo`, whose label is the raw command: a label
/// long enough to pass the frame limit must be refused, not sent truncated.
#[test]
fn a_single_answer_past_the_frame_limit_is_refused_not_sent() {
    let refused = frame_text(WeavedToSigil::Response(Response::ok(
        "jg",
        json!({ "id": "bash-0123456789abcdef", "label": "x".repeat(MAX_FRAME_BYTES * 2) }),
    )))
    .expect("the refusal encodes");
    assert!(
        refused.len() <= MAX_FRAME_BYTES,
        "the refusal must fit one frame, got {} bytes",
        refused.len()
    );
    let WeavedToSigil::Response(Response::Err { id, error }) =
        serde_json::from_str(&refused).expect("the refusal parses")
    else {
        panic!("an answer past the frame limit must not be a success frame");
    };
    assert_eq!(
        id, "jg",
        "the refusal answers the request it could not carry"
    );
    assert_eq!(error.code.as_str(), "overloaded");
    assert_eq!(error.reason(), Some(REASON_RESPONSE_TOO_LARGE));
    assert_eq!(
        error.data.expect("structured data")["max_bytes"],
        MAX_FRAME_BYTES as u64
    );

    // An answer that fits is what it always was.
    let fits = frame_text(WeavedToSigil::Response(Response::ok(
        "jg2",
        json!({ "ok": true }),
    )))
    .expect("encodes");
    assert!(matches!(
        serde_json::from_str::<WeavedToSigil>(&fits).expect("parses"),
        WeavedToSigil::Response(Response::Ok { .. })
    ));
}

/// A `job.list` whose answer cannot fit one frame is answered `overloaded`
/// instead of being sent: the sigil drops the link on an oversized message,
/// which would take the whole job table with it.
#[cfg(unix)]
#[tokio::test]
async fn an_oversized_job_list_is_refused_and_the_link_keeps_answering() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let workdir = temp_dir("job-frame-limit").to_string_lossy().into_owned();
    // Twenty-four 100 KiB labels: each command is spawnable, the aggregate
    // snapshot exceeds the frame limit without any single oversized request.
    let command = format!("{}\nsleep 30", "#".repeat(100_000));

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        let mut ids = Vec::new();
        for index in 0..24 {
            send(
                &mut socket,
                SigilToWeaved::Request(request(
                    &format!("st{index}"),
                    METHOD_SHELL_START,
                    serde_json::json!({
                        "shell": "bash",
                        "command": &command,
                        "workdir": &workdir,
                    }),
                    5_000,
                )),
            )
            .await;
            let started: ShellStartResult = match next_response(&mut socket).await {
                Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
                Response::Err { error, .. } => panic!("shell.start failed: {error:?}"),
            };
            ids.push(started.id);
        }

        send(
            &mut socket,
            SigilToWeaved::Request(request("jl", METHOD_JOB_LIST, serde_json::json!({}), 5_000)),
        )
        .await;
        let (text, frame) = next_text(&mut socket).await;
        assert!(
            text.len() <= MAX_FRAME_BYTES,
            "the node sent {} bytes; the sigil drops the link on that",
            text.len()
        );
        let WeavedToSigil::Response(Response::Err { id, error }) = frame else {
            panic!("an answer past the frame limit must not be a success frame");
        };
        assert_eq!(
            id, "jl",
            "the refusal answers the request it could not carry"
        );
        assert_eq!(error.code.as_str(), "overloaded");
        assert_eq!(error.reason(), Some(REASON_RESPONSE_TOO_LARGE));
        let data = error.data.expect("structured data");
        assert_eq!(data["max_bytes"], MAX_FRAME_BYTES as u64);
        assert!(
            data["answered_bytes"].as_u64().expect("bytes") > MAX_FRAME_BYTES as u64,
            "the refused answer is what exceeded the limit"
        );

        // The refusal was an answer, not a broken link: one record still fits,
        // and so does the kill that ends it.
        let one: JobInfo = decoded_call(
            &mut socket,
            "jg",
            METHOD_JOB_GET,
            serde_json::json!({ "id": &ids[0] }),
        )
        .await
        .expect("job.get still answers on the same link");
        assert_eq!(one.label, command);
        assert_eq!(one.status, JobStatus::Running);

        let killed: JobKillResult = decoded_call(
            &mut socket,
            "jk",
            METHOD_JOB_KILL,
            serde_json::json!({ "id": &ids[0] }),
        )
        .await
        .expect("job.kill still answers on the same link");
        assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);

        close(&mut socket).await;
    });

    let end = drive(&config_for(address)).await;
    assert!(!end.reconnects(), "the link never needed a reconnect");
    server.await.expect("server task");
}
