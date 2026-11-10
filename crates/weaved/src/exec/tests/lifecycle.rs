use super::*;

#[tokio::test]
async fn a_finished_request_is_answered_once() {
    let (out, mut answers) = mpsc::channel(8);
    let backend = Arc::new(Slow {
        delay: Duration::ZERO,
        terminal: Terminal::Ok(serde_json::json!({ "ok": true })),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

    let frame = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("answer")
        .expect("frame");
    let Response::Ok { id, result } = response(frame) else {
        panic!("ping must succeed");
    };
    assert_eq!(id, "a");
    assert_eq!(result["ok"], true);

    // The slot is gone, so a late cancel is quiet and cannot double-answer.
    assert!(dispatcher.cancel("a").is_none());
}

#[tokio::test]
async fn a_cancelled_request_is_answered_by_the_caller_only() {
    let (out, mut answers) = mpsc::channel(8);
    let backend = Arc::new(Slow {
        delay: Duration::from_millis(100),
        terminal: Terminal::Ok(serde_json::json!({})),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

    let stop = dispatcher.cancel("a").expect("a live request");
    // The caller (the connection loop) owns the `cancelled` response.
    assert!(dispatcher.cancel("a").is_none(), "a repeat is quiet");
    assert!(dispatcher.cancel("never-sent").is_none());
    stop.stop();

    // The task must not answer after losing its slot.
    assert!(
        timeout(Duration::from_millis(400), answers.recv())
            .await
            .is_err(),
        "a cancelled request must not also answer with its own result"
    );
}

#[tokio::test]
async fn a_cancel_that_arrives_before_the_task_starts_is_still_quiet() {
    let (out, mut answers) = mpsc::channel(8);
    let backend = Arc::new(Slow {
        delay: Duration::ZERO,
        terminal: Terminal::Ok(serde_json::json!({})),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

    // No yield: the cancel wins the race and the task must stay silent.
    let stop = dispatcher.cancel("a").expect("a live request");
    drop(stop);
    assert!(
        timeout(Duration::from_millis(200), answers.recv())
            .await
            .is_err(),
        "the removed slot is the only terminal"
    );
}

#[tokio::test]
async fn the_relative_deadline_answers_timeout_exactly_once() {
    let (out, mut answers) = mpsc::channel(8);
    let backend = Arc::new(Slow {
        delay: Duration::from_millis(200),
        terminal: Terminal::Ok(serde_json::json!({})),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 20));

    let frame = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("answer")
        .expect("frame");
    let Response::Err { id, error } = response(frame) else {
        panic!("a late request must time out");
    };
    assert_eq!(id, "a");
    assert_eq!(error.code.as_str(), "timeout");

    assert!(
        timeout(Duration::from_millis(400), answers.recv())
            .await
            .is_err(),
        "the backend result must be discarded after the timeout"
    );
    assert!(dispatcher.cancel("a").is_none());
}

#[tokio::test]
async fn file_work_does_not_serialize_other_requests() {
    let (out, mut answers) = mpsc::channel(8);
    let mut dispatcher = Dispatcher::new(
        out,
        Arc::new(NodeBackend::new(Arc::new(Shells::detect()))),
        crate::observe::Watch::new(),
    );

    // A scan of a large file and a ping: the ping must not wait for it.
    let content = "0123456789\n".repeat(1_000_000);
    let big = temp_dir("exec-big").join("big.txt");
    std::fs::write(&big, content).expect("write big");

    dispatcher.spawn(request(
        "read",
        METHOD_FS_READ,
        serde_json::json!({
            "path": big.to_string_lossy(),
            "selector": ["1"],
        }),
        60_000,
    ));
    dispatcher.spawn(request(
        "ping",
        METHOD_NODE_PING,
        serde_json::json!({}),
        5_000,
    ));

    let first = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("first answer")
        .expect("frame");
    assert_eq!(
        response(first).id(),
        "ping",
        "the ping must not queue behind the read"
    );

    let second = timeout(Duration::from_secs(60), answers.recv())
        .await
        .expect("second answer")
        .expect("frame");
    let Response::Ok { id, result } = response(second) else {
        panic!("the read must succeed");
    };
    assert_eq!(id, "read");
    let read: FsReadResult = serde_json::from_value(result).expect("read result");
    assert_eq!(read.total_lines, 1_000_000);
}

#[tokio::test]
async fn aborting_forgets_every_slot() {
    let (out, mut answers) = mpsc::channel(8);
    let backend = Arc::new(Slow {
        delay: Duration::from_millis(100),
        terminal: Terminal::Ok(serde_json::json!({})),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));
    dispatcher.abort_all();
    assert!(dispatcher.cancel("a").is_none());
    assert!(
        timeout(Duration::from_millis(300), answers.recv())
            .await
            .is_err(),
        "a lost link answers nothing"
    );
}

/// A lost link must also end the work behind an in-flight request: the future
/// is dropped, but a blocking walk cannot be, so the latch is what stops it.
#[tokio::test]
async fn aborting_latches_every_in_flight_signal() {
    struct Capture {
        seen: Arc<Mutex<Option<StopSignal>>>,
    }

    impl Backend for Capture {
        fn execute(&self, _request: &Request, _watch: &Watch) -> Terminal {
            Terminal::Ok(serde_json::json!({}))
        }

        fn stream(
            &self,
            task: StreamTask,
        ) -> Option<futures_util::future::BoxFuture<'static, Terminal>> {
            *self.seen.lock().unwrap() = Some(task.stop.clone());
            Some(Box::pin(async move {
                // A stream that only ends when its latch is set, like a search
                // that would otherwise keep walking.
                task.stop.stopped().await;
                Terminal::Err(cancelled("cancelled"))
            }))
        }
    }

    let seen = Arc::new(Mutex::new(None));
    let (out, mut answers) = mpsc::channel(4);
    let mut dispatcher = Dispatcher::new(
        out,
        Arc::new(Capture {
            seen: Arc::clone(&seen),
        }),
        crate::observe::Watch::new(),
    );
    dispatcher.spawn(request(
        "s",
        METHOD_SEARCH_GLOB,
        serde_json::json!({}),
        30_000,
    ));
    let stop = timeout(Duration::from_secs(5), async {
        loop {
            if let Some(stop) = seen.lock().unwrap().clone() {
                break stop;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the stream task must start");

    dispatcher.abort_all();
    assert!(
        stop.is_stopped(),
        "a lost link must stop the work behind the request"
    );
    assert!(
        timeout(Duration::from_millis(300), answers.recv())
            .await
            .is_err(),
        "a lost link answers nothing"
    );
}
