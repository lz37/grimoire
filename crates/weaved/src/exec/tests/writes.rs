use super::*;

#[tokio::test]
async fn a_write_and_an_edit_are_answered_once_each() {
    let path = temp_dir("exec-write").join("a.ts");
    let served = path.to_string_lossy().into_owned();
    let (out, mut answers) = mpsc::channel(8);
    let mut dispatcher = Dispatcher::new(
        out,
        Arc::new(NodeBackend::new(Arc::new(Shells::detect()))),
        crate::observe::Watch::new(),
    );

    dispatcher.spawn(request(
        "w",
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": served,
            "content": "one\ntwo\n",
            "precondition": { "kind": "absent" },
        }),
        10_000,
    ));
    let frame = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("write answer")
        .expect("frame");
    let Response::Ok { id, result } = response(frame) else {
        panic!("the write must succeed");
    };
    assert_eq!(id, "w");
    let written: sigil_protocol::FsWriteResult =
        serde_json::from_value(result).expect("write result shape");
    assert_eq!(written.operation, sigil_protocol::WriteOperation::Created);
    assert_eq!(written.before, None);

    dispatcher.spawn(request(
        "e",
        METHOD_FS_EDIT,
        serde_json::json!({
            "path": served,
            "old_string": "two",
            "new_string": "TWO",
            "replace_all": false,
            "precondition": { "kind": "version", "version": written.version },
        }),
        10_000,
    ));
    let frame = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("edit answer")
        .expect("frame");
    let Response::Ok { id, result } = response(frame) else {
        panic!("the edit must succeed");
    };
    assert_eq!(id, "e");
    let edited: sigil_protocol::FsEditResult =
        serde_json::from_value(result).expect("edit result shape");
    assert_eq!(edited.replacements, 1);
    assert_eq!(
        std::fs::read_to_string(&path).expect("read file"),
        "one\nTWO\n"
    );
    assert!(dispatcher.cancel("e").is_none(), "both slots are settled");
}

#[tokio::test]
async fn a_cancelled_write_is_answered_by_the_cancel_only() {
    struct Delayed {
        inner: NodeBackend,
        delay: Duration,
    }

    impl Backend for Delayed {
        fn execute(&self, request: &Request, _watch: &Watch) -> Terminal {
            std::thread::sleep(self.delay);
            self.inner
                .execute(request, &crate::observe::Watch::default())
        }
    }

    let path = temp_dir("exec-write-cancel").join("a.ts");
    let served = path.to_string_lossy().into_owned();
    let (out, mut answers) = mpsc::channel(8);
    let backend: Arc<dyn Backend> = Arc::new(Delayed {
        inner: NodeBackend::new(Arc::new(Shells::detect())),
        delay: Duration::from_millis(100),
    });
    let mut dispatcher = Dispatcher::new(out, backend, crate::observe::Watch::new());
    dispatcher.spawn(request(
        "w",
        METHOD_FS_WRITE,
        serde_json::json!({ "path": served, "content": "one\n" }),
        10_000,
    ));

    let stop = dispatcher.cancel("w").expect("a live request");
    stop.stop();
    assert!(dispatcher.cancel("w").is_none(), "a repeat is quiet");
    assert!(
        timeout(Duration::from_millis(400), answers.recv())
            .await
            .is_err(),
        "a cancelled write must not also answer with its own result"
    );
}
