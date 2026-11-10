use super::*;

use std::path::{Path, PathBuf};

use sigil_protocol::{
    FsListResult, FsReadResult, NodeDescribeResult, REASON_METHOD_UNKNOWN, WorkspaceInfo,
    WorkspaceListResult,
};
use tokio::time::timeout;

use crate::test_support::{request, response, temp_dir};

fn sample_file() -> PathBuf {
    let dir = temp_dir("exec-read");
    let path = dir.join("a.ts");
    std::fs::write(&path, "one\ntwo\nthree\n").expect("write sample");
    path
}

/// A backend that answers with a fixed outcome after a delay, so cancel and
/// deadline behaviour is tested without a slow filesystem.
struct Slow {
    delay: Duration,
    terminal: Terminal,
}

impl Backend for Slow {
    fn execute(&self, _request: &Request, _watch: &Watch) -> Terminal {
        if !self.delay.is_zero() {
            std::thread::sleep(self.delay);
        }
        self.terminal.clone()
    }
}

#[tokio::test]
async fn ping_succeeds_and_unknown_methods_are_upstream_errors() {
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    assert!(matches!(
        backend.execute(
            &request("1", METHOD_NODE_PING, serde_json::json!({}), 5_000),
            &crate::observe::Watch::default()
        ),
        Terminal::Ok(_)
    ));

    let Terminal::Err(error) = backend.execute(
        &request("2", "lsp.definition", serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("unimplemented methods must fail");
    };
    assert_eq!(error.code.as_str(), "upstream_error");
    assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));

    // The streaming entry refuses an unregistered method itself instead of
    // falling through to `execute`.
    let streamed = backend
        .stream(StreamTask {
            request: request("3", "lsp.rename", serde_json::json!({}), 5_000),
            out: mpsc::channel(4).0,
            stop: StopSignal::new(),
            watch: crate::observe::Watch::new(),
        })
        .expect("an unknown method is answered, not owned by execute");
    let Terminal::Err(error) = streamed.await else {
        panic!("an unknown method must fail");
    };
    assert_eq!(error.code.as_str(), "upstream_error");
    assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
}

#[test]
fn fs_stat_and_fs_read_decode_the_frozen_params() {
    let path = sample_file();
    let backend = NodeBackend::new(Arc::new(Shells::detect()));

    let Terminal::Ok(value) = backend.execute(
        &request(
            "1",
            METHOD_FS_STAT,
            serde_json::json!({ "path": path.to_string_lossy() }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("stat must succeed");
    };
    let stat: sigil_protocol::FsStatResult =
        serde_json::from_value(value).expect("stat result shape");
    assert_eq!(stat.kind, sigil_protocol::EntryKind::File);

    let Terminal::Ok(value) = backend.execute(
        &request(
            "2",
            METHOD_FS_READ,
            serde_json::json!({
                "path": path.to_string_lossy(),
                "selectorFallback": ":2-3",
            }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("read must succeed");
    };
    let read: FsReadResult = serde_json::from_value(value).expect("read result shape");
    assert_eq!(read.text, "2:two\n3:three");
    assert_eq!(read.last_line, 3);
    assert_eq!(read.total_lines, 3);
}

#[test]
fn malformed_params_fail_without_touching_the_filesystem() {
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let Terminal::Err(error) = backend.execute(
        &request(
            "1",
            METHOD_FS_READ,
            serde_json::json!({ "selector": ["1-10"] }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("missing path must fail");
    };
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(error.reason(), Some("invalid_params"));
}

#[test]
fn node_describe_answers_its_own_name_and_the_full_prose() {
    let backend = NodeBackend::with_config(
        "dev".to_string(),
        "Line one.\nLine two, with the detail a listing must not carry.".to_string(),
        Arc::new(Shells::detect()),
        EnvironmentConfig::default(),
        false,
        crate::stream::store::StreamStore::open(
            crate::test_support::temp_dir("exec-streams"),
            crate::stream::store::Limits::default(),
        )
        .expect("store"),
    );

    let Terminal::Ok(value) = backend.execute(
        &request(
            "d1",
            METHOD_NODE_DESCRIBE,
            serde_json::json!({ "name": "dev" }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("the node answers for its own name");
    };
    let described: NodeDescribeResult = serde_json::from_value(value).expect("describe shape");
    assert_eq!(described.name, "dev");
    assert_eq!(
        described.description,
        "Line one.\nLine two, with the detail a listing must not carry."
    );

    // The answer is the node's own truth even when the caller's alias names
    // something else: the caller sees the difference in `name`.
    let Terminal::Ok(value) = backend.execute(
        &request(
            "d2",
            METHOD_NODE_DESCRIBE,
            serde_json::json!({ "name": "other" }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("a describe is answered by the node it reached");
    };
    let described: NodeDescribeResult = serde_json::from_value(value).expect("describe shape");
    assert_eq!(
        described.name, "dev",
        "the result is the node's own name, not an echo of the request"
    );
    assert_eq!(
        described.description,
        "Line one.\nLine two, with the detail a listing must not carry."
    );

    // A request without the field is a broken frame, not an empty answer.
    let Terminal::Err(error) = backend.execute(
        &request("d3", METHOD_NODE_DESCRIBE, serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("a describe without a name must be refused");
    };
    assert_eq!(error.code, ErrorCode::BadFrame);
}

#[test]
fn fs_list_routes_a_workspace_relative_path_and_an_absolute_one() {
    let dir = temp_dir("exec-list");
    std::fs::create_dir_all(dir.join("src")).expect("create");
    std::fs::write(dir.join("src").join("b.rs"), "fn b() {}\n").expect("write");
    std::fs::write(dir.join("src").join("a.rs"), "fn a() {}\n").expect("write");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);

    // Workspace-relative: the same rules `fs.stat` applies.
    let Terminal::Ok(value) = backend.execute(
        &request(
            "l1",
            METHOD_FS_LIST,
            serde_json::json!({ "path": "src", "workspace": info.name }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("a workspace-relative list must succeed");
    };
    let listed: FsListResult = serde_json::from_value(value).expect("list shape");
    assert_eq!(
        listed
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        ["a.rs", "b.rs"]
    );
    assert_eq!(listed.total, 2);
    assert!(!listed.truncated);
    let root = std::fs::canonicalize(&dir).expect("canonical");
    assert_eq!(listed.path, crate::fs::path::display(&root.join("src")));

    // Absolute, and the same answer.
    let Terminal::Ok(value) = backend.execute(
        &request(
            "l2",
            METHOD_FS_LIST,
            serde_json::json!({ "path": crate::fs::path::display(&root.join("src")) }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("an absolute list must succeed");
    };
    let absolute: FsListResult = serde_json::from_value(value).expect("list shape");
    assert_eq!(absolute, listed);

    // A workspace-relative spelling may not climb out of its root.
    let Terminal::Err(error) = backend.execute(
        &request(
            "l3",
            METHOD_FS_LIST,
            serde_json::json!({ "path": "../..", "workspace": info.name }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("a climbing path must be refused");
    };
    assert_eq!(error.reason(), Some("escapes_workspace"));
}

/// The table's `streaming` flag is the dispatch contract: exactly those
/// methods are answered by the stream entry.
#[tokio::test]
async fn the_streaming_flag_matches_the_stream_entry() {
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    for (method, policy) in authorize::POLICIES {
        let request = request(method, method, serde_json::json!({}), 5_000);
        let streaming = backend
            .stream(StreamTask {
                request,
                out: mpsc::channel(4).0,
                stop: StopSignal::new(),
                watch: crate::observe::Watch::new(),
            })
            .is_some();
        assert_eq!(streaming, policy.streaming, "{method} streams");
    }
}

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

/// A write and an edit through the real dispatcher: both are handed to the
/// blocking pool, answer once, and the second one presents the version the
/// first one returned.
/// Answer one request through a dispatcher and hand back the single frame it
/// wrote, so a test drives the real per-connection path.
async fn dispatched(
    dispatcher: &mut Dispatcher,
    answers: &mut mpsc::Receiver<WeavedToSigil>,
    request: Request,
) -> Response {
    dispatcher.spawn(request);
    let frame = timeout(Duration::from_secs(5), answers.recv())
        .await
        .expect("an answer")
        .expect("a frame");
    response(frame)
}

/// The dispatcher a test drives by hand: one connection, one watch.
fn linked(backend: Arc<dyn Backend>) -> (Dispatcher, mpsc::Receiver<WeavedToSigil>) {
    let (out, answers) = mpsc::channel(8);
    (
        Dispatcher::new(out, backend, crate::observe::Watch::new()),
        answers,
    )
}

#[tokio::test]
async fn a_read_on_this_link_authorises_an_observed_write() {
    let dir = temp_dir("exec-observed");
    let path = dir.join("a.ts");
    std::fs::write(&path, "one\n").expect("write");
    let served = path.to_string_lossy().into_owned();
    let (mut dispatcher, mut answers) =
        linked(Arc::new(NodeBackend::new(Arc::new(Shells::detect()))));

    let Response::Ok { id, result } = dispatched(
        &mut dispatcher,
        &mut answers,
        request(
            "r",
            METHOD_FS_READ,
            serde_json::json!({ "path": served, "selector": ["1-10"] }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read must succeed");
    };
    assert_eq!(id, "r");
    let read: FsReadResult = serde_json::from_value(result).expect("read shape");
    assert_eq!(read.text, "1:one");

    let Response::Ok { id, .. } = dispatched(
        &mut dispatcher,
        &mut answers,
        request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "two\n",
                "precondition": { "kind": "observed" },
            }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read on this link authorises the write");
    };
    assert_eq!(id, "w");
    assert_eq!(std::fs::read_to_string(&path).expect("read file"), "two\n");
}

#[tokio::test]
async fn an_observation_does_not_survive_a_reconnect() {
    let dir = temp_dir("exec-observed-reconnect");
    let path = dir.join("a.ts");
    std::fs::write(&path, "one\n").expect("write");
    let served = path.to_string_lossy().into_owned();
    let backend: Arc<dyn Backend> = Arc::new(NodeBackend::new(Arc::new(Shells::detect())));

    // The first link reads the file.
    let (mut first, mut first_answers) = linked(Arc::clone(&backend));
    let Response::Ok { .. } = dispatched(
        &mut first,
        &mut first_answers,
        request(
            "r",
            METHOD_FS_READ,
            serde_json::json!({ "path": served, "selector": ["1-10"] }),
            10_000,
        ),
    )
    .await
    else {
        panic!("the read must succeed");
    };
    drop(first);

    // A reconnected link starts with nothing observed: what the previous
    // connection read is not an observation this one may write on.
    let (mut second, mut second_answers) = linked(backend);
    let Response::Err { id, error } = dispatched(
        &mut second,
        &mut second_answers,
        request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "two\n",
                "precondition": { "kind": "observed" },
            }),
            10_000,
        ),
    )
    .await
    else {
        panic!("a reconnected link has observed nothing");
    };
    assert_eq!(id, "w");
    assert_eq!(error.reason(), Some("not_observed"));
    assert_eq!(std::fs::read_to_string(&path).expect("read file"), "one\n");
}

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

/// The registry lives in the backend, not in a link: a second request on the
/// same backend still sees a workspace opened by the first (that is what a
/// reconnect is), and a rebuilt backend starts empty (that is a restart).
#[test]
fn a_workspace_outlives_the_link_but_not_the_backend() {
    let dir = temp_dir("exec-workspaces");
    let canonical = std::fs::canonicalize(&dir).expect("canonical temp dir");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));

    let opened = backend.execute(
        &request(
            "o1",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": dir.to_string_lossy() }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    );
    let Terminal::Ok(result) = opened else {
        panic!("opening the temp directory must succeed: {opened:?}");
    };
    let info: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
    assert_eq!(info.path, canonical.to_string_lossy().into_owned());

    let Terminal::Ok(result) = backend.execute(
        &request("l1", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert_eq!(listed.workspaces, vec![info]);

    let rebuilt = NodeBackend::new(Arc::new(Shells::detect()));
    let Terminal::Ok(result) = rebuilt.execute(
        &request("l2", METHOD_WORKSPACE_LIST, serde_json::json!({}), 5_000),
        &crate::observe::Watch::default(),
    ) else {
        panic!("list must succeed");
    };
    let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert!(
        listed.workspaces.is_empty(),
        "a new backend is a new process and knows no workspace"
    );
}

/// A project directory whose `.lsp.json` declares the given server entries.
///
/// The node has no built-in server table, so a fixture that expects a file to be
/// queued must declare `fileTypes` on the entry it writes; nothing supplies them.
fn lsp_project(label: &str, servers: serde_json::Value) -> PathBuf {
    let dir = temp_dir(label);
    std::fs::create_dir_all(dir.join("src")).expect("create");
    std::fs::write(
        dir.join(".lsp.json"),
        serde_json::json!({ "servers": servers }).to_string(),
    )
    .expect("write lsp config");
    dir
}

fn opened(backend: &NodeBackend, dir: &Path) -> WorkspaceInfo {
    let Terminal::Ok(result) = backend.execute(
        &request(
            "o",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": dir.to_string_lossy() }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("open must succeed");
    };
    serde_json::from_value(result).expect("workspace shape")
}

/// Run one streaming request to its terminal frame; `lsp.diagnostics` sends no
/// events, so only the answer matters.
async fn streamed(backend: &NodeBackend, request: Request) -> Terminal {
    let (out, _events) = mpsc::channel(8);
    backend
        .stream(StreamTask {
            request,
            out,
            stop: StopSignal::new(),
            watch: crate::observe::Watch::new(),
        })
        .expect("a streaming method")
        .await
}

#[cfg(unix)]
#[tokio::test]
async fn opening_reading_and_running_commands_never_start_a_server() {
    let dir = temp_dir("exec-lsp-noexec");
    std::fs::create_dir_all(dir.join("src")).expect("create");
    std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write");
    let marker = dir.join("started");
    let config = serde_json::json!({
        "rust-analyzer": {
            "command": "sh",
            "args": ["-c", format!("touch {}", marker.display())],
        }
    });
    std::fs::write(
        dir.join(".lsp.json"),
        serde_json::json!({ "servers": config }).to_string(),
    )
    .expect("write lsp config");

    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    assert_eq!(info.lsp[0].server, "rust-analyzer");
    assert_eq!(
        info.lsp[0].status,
        sigil_protocol::WorkspaceStatus::Stopped,
        "opening names the server and starts nothing"
    );

    let served = std::fs::canonicalize(&dir)
        .expect("canonical")
        .join("src")
        .join("a.rs")
        .to_string_lossy()
        .into_owned();
    for (id, method, params) in [
        ("s1", METHOD_FS_STAT, serde_json::json!({ "path": served })),
        (
            "r1",
            METHOD_FS_READ,
            serde_json::json!({ "path": served, "selector": ["1-10"] }),
        ),
        (
            "g1",
            METHOD_SEARCH_GREP,
            serde_json::json!({ "pattern": "fn", "path": served }),
        ),
        (
            "w1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
        ),
    ] {
        assert!(
            matches!(
                backend.execute(
                    &request(id, method, params, 5_000),
                    &crate::observe::Watch::default()
                ),
                Terminal::Ok(_) | Terminal::Err(_)
            ),
            "{method} answers"
        );
    }
    // A command that really runs does not start a language server either.
    let terminal = backend
        .stream(StreamTask {
            request: request(
                "c1",
                METHOD_SHELL_RUN,
                serde_json::json!({
                    "shell": "bash",
                    "command": "true",
                    "workdir": dir.to_string_lossy(),
                    "timeout_ms": 5_000,
                }),
                10_000,
            ),
            watch: crate::observe::Watch::new(),
            out: mpsc::channel(8).0,
            stop: StopSignal::new(),
        })
        .expect("shell.run streams")
        .await;
    assert!(matches!(terminal, Terminal::Ok(_)), "{terminal:?}");

    std::thread::sleep(Duration::from_millis(150));
    assert!(
        !marker.exists(),
        "nothing opened, read or run may execute the configured command"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_successful_write_queues_one_version_per_tracked_file() {
    let dir = lsp_project(
        "exec-lsp-receipt",
        serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
    );
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);

    let mut versions = Vec::new();
    for id in ["w1", "w2"] {
        let Terminal::Ok(result) = backend.execute(
            &request(
                id,
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/a.rs",
                    "content": "fn main() {}\n",
                    "workspace": info.name,
                }),
                5_000,
            ),
            &crate::observe::Watch::default(),
        ) else {
            panic!("a write inside a workspace must succeed");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert_eq!(written.lsp.len(), 1, "one server handles this file");
        let receipt = &written.lsp[0];
        assert_eq!(receipt.server, "rust-analyzer");
        versions.push(receipt.version);
    }
    assert_eq!(versions, vec![1, 2], "versions are monotonic per document");

    // A file no configured server handles is written and not queued.
    let Terminal::Ok(result) = backend.execute(
        &request(
            "w3",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "notes.txt",
                "content": "text\n",
                "workspace": info.name,
            }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("the write must succeed");
    };
    let written: sigil_protocol::FsWriteResult =
        serde_json::from_value(result).expect("write shape");
    assert!(written.lsp.is_empty(), "no server handles .txt");

    // An absolute path outside every workspace is written and not queued.
    let outside = temp_dir("exec-lsp-outside").join("a.rs");
    let Terminal::Ok(result) = backend.execute(
        &request(
            "w4",
            METHOD_FS_WRITE,
            serde_json::json!({ "path": outside.to_string_lossy(), "content": "fn x() {}\n" }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("the write must succeed");
    };
    let written: sigil_protocol::FsWriteResult =
        serde_json::from_value(result).expect("write shape");
    assert_eq!(written.workspace, None);
    assert!(written.lsp.is_empty(), "no workspace, no queue");

    // The status is the live one: one server, shared by both writes.
    let Terminal::Ok(result) = backend.execute(
        &request(
            "s1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("status must answer");
    };
    let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
    assert_eq!(
        status.lsp[0].status,
        sigil_protocol::WorkspaceStatus::Running
    );
    assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Running);
    assert_eq!(
        backend.lsp.service_status(&info.name, "typescript"),
        sigil_protocol::WorkspaceStatus::Stopped,
        "a server this node does not run is never started"
    );
}

#[cfg(unix)]
#[test]
fn a_failed_write_or_edit_starts_nothing() {
    let dir = temp_dir("exec-lsp-failed");
    std::fs::create_dir_all(dir.join("src")).expect("create");
    let marker = dir.join("started");
    std::fs::write(
        dir.join(".lsp.json"),
        serde_json::json!({
            "servers": {
                "rust-analyzer": {
                    "command": "sh",
                    "args": ["-c", format!("touch {}", marker.display())],
                }
            }
        })
        .to_string(),
    )
    .expect("write lsp config");
    let file = dir.join("src").join("a.rs");
    std::fs::write(&file, "one\n").expect("write");

    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);

    // A precondition that cannot hold, and an edit that matches nothing, are
    // both failures before anything could be queued.
    for (id, method, params) in [
        (
            "w1",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.rs",
                "content": "two\n",
                "precondition": { "kind": "absent" },
                "workspace": info.name,
            }),
        ),
        (
            "e1",
            METHOD_FS_EDIT,
            serde_json::json!({
                "path": "src/a.rs",
                "old_string": "absent",
                "new_string": "present",
                "replace_all": false,
                "workspace": info.name,
            }),
        ),
    ] {
        assert!(
            matches!(
                backend.execute(
                    &request(id, method, params, 5_000),
                    &crate::observe::Watch::default()
                ),
                Terminal::Err(_)
            ),
            "{method} must fail"
        );
    }
    std::thread::sleep(Duration::from_millis(150));
    assert!(!marker.exists(), "a failed mutation queues nothing");
    assert_eq!(
        backend.lsp.service_status(&info.name, "rust-analyzer"),
        sigil_protocol::WorkspaceStatus::Stopped
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_missing_server_binary_leaves_the_write_successful_and_reports_degraded() {
    let dir = temp_dir("exec-lsp-missing");
    std::fs::create_dir_all(dir.join("src")).expect("create");
    let program = dir.join("bin").join("rust-analyzer");
    std::fs::write(
        dir.join(".lsp.json"),
        serde_json::json!({
            "servers": { "rust-analyzer": {
                "command": program.to_string_lossy(),
                "fileTypes": [".rs"],
            } }
        })
        .to_string(),
    )
    .expect("write lsp config");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);

    let Terminal::Ok(result) = backend.execute(
        &request(
            "w1",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.rs",
                "content": "fn main() {}\n",
                "workspace": info.name,
            }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("the bytes are on disk whether or not a server can run");
    };
    let written: sigil_protocol::FsWriteResult =
        serde_json::from_value(result).expect("write shape");
    assert!(
        written.lsp.is_empty(),
        "nothing was queued, so there is no receipt"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("src").join("a.rs")).expect("read"),
        "fn main() {}\n"
    );

    let Terminal::Ok(result) = backend.execute(
        &request(
            "s1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("status must answer");
    };
    let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
    assert_eq!(
        status.lsp[0].status,
        sigil_protocol::WorkspaceStatus::Degraded
    );
    assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Degraded);

    let terminal = streamed(
        &backend,
        request(
            "d1",
            METHOD_LSP_DIAGNOSTICS,
            serde_json::json!({ "path": "src/a.rs", "workspace": info.name }),
            10_000,
        ),
    )
    .await;
    // A server that cannot start is that entry's failure: the call still answers,
    // naming the server and the reason, with no diagnostics for it.
    let Terminal::Ok(result) = terminal else {
        panic!("a whole-call failure would hide the other servers' answers");
    };
    let answer: sigil_protocol::LspDiagnosticsResult =
        serde_json::from_value(result).expect("diagnostics shape");
    assert_eq!(answer.workspace, info.name);
    assert_eq!(answer.servers.len(), 1);
    assert_eq!(answer.servers[0].server, "rust-analyzer");
    assert!(answer.servers[0].diagnostics.is_empty());
    let error = answer.servers[0].error.as_ref().expect("the start failure");
    assert_eq!(error.code, ErrorCode::LspUnavailable);
}

#[cfg(unix)]
#[tokio::test]
async fn a_close_and_a_reload_stop_the_server_and_a_new_use_starts_another() {
    let dir = lsp_project(
        "exec-lsp-stop",
        serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
    );
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    let write = |id: &str| {
        backend.execute(
            &request(
                id,
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/a.rs",
                    "content": "fn main() {}\n",
                    "workspace": info.name,
                }),
                5_000,
            ),
            &crate::observe::Watch::default(),
        )
    };
    assert!(matches!(write("w1"), Terminal::Ok(_)));
    assert_eq!(
        backend.lsp.service_status(&info.name, "rust-analyzer"),
        sigil_protocol::WorkspaceStatus::Running
    );

    // A reload that takes effect stops the old process; the answer says so.
    let Terminal::Ok(result) = backend.execute(
        &request(
            "g1",
            METHOD_WORKSPACE_RELOAD,
            serde_json::json!({ "name": info.name }),
            10_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("reload must succeed");
    };
    let reloaded: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
    assert_eq!(
        reloaded.lsp[0].status,
        sigil_protocol::WorkspaceStatus::Stopped
    );
    assert_eq!(reloaded.status, sigil_protocol::WorkspaceStatus::Stopped);

    // The next matching write starts one again, from the same configuration.
    assert!(matches!(write("w2"), Terminal::Ok(_)));
    assert_eq!(
        backend.lsp.service_status(&info.name, "rust-analyzer"),
        sigil_protocol::WorkspaceStatus::Running
    );

    // A close stops it too, and the name is gone.
    let Terminal::Ok(_) = backend.execute(
        &request(
            "c1",
            METHOD_WORKSPACE_CLOSE,
            serde_json::json!({ "name": info.name }),
            10_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("close must succeed");
    };
    assert_eq!(
        backend.lsp.service_status(&info.name, "rust-analyzer"),
        sigil_protocol::WorkspaceStatus::Stopped
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_second_server_runs_for_its_own_file_types_and_a_disabled_one_never_does() {
    let dir = temp_dir("exec-lsp-second");
    std::fs::create_dir_all(dir.join("src")).expect("create");
    let started = dir.join("typescript-started");
    let forbidden = dir.join("disabled-started");
    std::fs::write(
        dir.join(".lsp.json"),
        serde_json::json!({
            "servers": {
                "typescript": {
                    "command": "sh",
                    "args": [
                        "-c",
                        format!("touch {}; exec sleep 30", started.display()),
                    ],
                    "fileTypes": [".ts"],
                    "languageId": "typescript",
                },
                "off": {
                    "disabled": true,
                    "command": "sh",
                    "args": ["-c", format!("touch {}", forbidden.display())],
                    "fileTypes": [".ts"],
                },
            }
        })
        .to_string(),
    )
    .expect("write lsp config");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);

    // Any enabled entry whose file types match starts: it is not a built-in table.
    let Terminal::Ok(result) = backend.execute(
        &request(
            "w1",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.ts",
                "content": "export const a = 1\n",
                "workspace": info.name,
            }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("the write must succeed");
    };
    let written: sigil_protocol::FsWriteResult =
        serde_json::from_value(result).expect("write shape");
    assert_eq!(written.lsp.len(), 1, "the matching server queued a version");
    assert_eq!(written.lsp[0].server, "typescript");

    let began = std::time::Instant::now();
    while !started.exists() {
        assert!(
            began.elapsed() < Duration::from_secs(5),
            "the configured command runs for its own file type"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !forbidden.exists(),
        "a disabled entry is not a startable server, whatever its command"
    );
    assert_eq!(
        backend.lsp.service_status(&info.name, "typescript"),
        sigil_protocol::WorkspaceStatus::Running
    );
}

/// A server that never answers its handshake, so a query for its document can
/// only end on the controls the request itself carries.
#[cfg(unix)]
fn silent_lsp_project(label: &str) -> PathBuf {
    let dir = lsp_project(
        label,
        serde_json::json!({ "rust-analyzer": {
            "command": "sleep",
            "args": ["30"],
            "fileTypes": [".rs"],
        } }),
    );
    std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write a.rs");
    dir
}

/// `wait_ms` bounds one server's wait; the request's own relative deadline
/// bounds the whole call, so a long wait under a short deadline answers
/// `timeout` at the deadline instead of outliving it.
#[cfg(unix)]
#[tokio::test]
async fn a_diagnostics_wait_is_bounded_by_the_request_deadline() {
    let dir = silent_lsp_project("exec-lsp-deadline");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    let began = std::time::Instant::now();
    let terminal = streamed(
        &backend,
        request(
            "d1",
            METHOD_LSP_DIAGNOSTICS,
            serde_json::json!({
                "path": "src/a.rs",
                "workspace": info.name,
                "wait_ms": 5_000,
            }),
            150,
        ),
    )
    .await;
    assert!(
        began.elapsed() < Duration::from_secs(2),
        "the deadline bounds the whole call; wait_ms only bounds one wait"
    );
    let Terminal::Err(error) = terminal else {
        panic!("a missed deadline must not answer diagnostics");
    };
    assert_eq!(error.code, ErrorCode::Timeout);
    assert_eq!(error.reason(), Some("deadline"));
    assert_eq!(error.data.expect("data")["deadline_ms"], 150);
}

/// A withdrawn query stops waiting at once and keeps quiet: the loop that
/// cancelled it owns the one `cancelled` frame.
#[cfg(unix)]
#[tokio::test]
async fn a_cancelled_diagnostics_request_is_answered_by_the_cancel_only() {
    let dir = silent_lsp_project("exec-lsp-cancel");
    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    let (out, mut answers) = mpsc::channel(8);
    let mut dispatcher = Dispatcher::new(out, Arc::new(backend), crate::observe::Watch::new());
    dispatcher.spawn(request(
        "d1",
        METHOD_LSP_DIAGNOSTICS,
        serde_json::json!({
            "path": "src/a.rs",
            "workspace": info.name,
            "wait_ms": 30_000,
        }),
        30_000,
    ));

    // Let the call reach its wait, then withdraw it the way the loop does.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let began = std::time::Instant::now();
    let stop = dispatcher.cancel("d1").expect("a live request");
    stop.stop();
    assert!(
        timeout(Duration::from_millis(600), answers.recv())
            .await
            .is_err(),
        "a cancelled query must not also answer with its own result"
    );
    assert!(
        began.elapsed() < Duration::from_secs(2),
        "a cancel ends the wait instead of running it out"
    );
    assert!(dispatcher.cancel("d1").is_none(), "settled exactly once");
}

/// The `mcp.*` family is answered by the streaming path, names the configured
/// servers, and starts nothing by itself.
#[cfg(unix)]
#[tokio::test]
async fn mcp_methods_are_streamed_and_start_nothing_on_their_own() {
    let dir = temp_dir("exec-mcp");
    let marker = dir.join("started");
    std::fs::write(
        dir.join(".mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "filesystem": {
                    "command": "sh",
                    "args": ["-c", format!("touch {}", marker.display())],
                }
            }
        })
        .to_string(),
    )
    .expect("write mcp config");

    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    assert_eq!(info.mcp[0].server, "filesystem");
    assert_eq!(
        info.mcp[0].status,
        sigil_protocol::WorkspaceStatus::Stopped,
        "opening names the server and starts nothing"
    );
    assert_eq!(info.status, sigil_protocol::WorkspaceStatus::Stopped);

    // Listing a configured but stopped server is `mcp_unavailable`: the method
    // never starts one.
    let terminal = streamed(
        &backend,
        request(
            "l1",
            METHOD_MCP_LIST,
            serde_json::json!({ "workspace": info.name }),
            5_000,
        ),
    )
    .await;
    let Terminal::Err(error) = terminal else {
        panic!("listing a stopped server must fail: {terminal:?}");
    };
    assert_eq!(error.code.as_str(), "mcp_unavailable");

    // An unknown selection is a broken request naming the servers that exist.
    let terminal = streamed(
        &backend,
        request(
            "s1",
            METHOD_MCP_START,
            serde_json::json!({ "workspace": info.name, "servers": ["nope"] }),
            5_000,
        ),
    )
    .await;
    let Terminal::Err(error) = terminal else {
        panic!("an unknown server must fail: {terminal:?}");
    };
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(
        error.data.expect("structured data")["known"],
        serde_json::json!(["filesystem"])
    );

    // Stopping what is not running is the state the caller asked for.
    let Terminal::Ok(value) = streamed(
        &backend,
        request(
            "s2",
            METHOD_MCP_STOP,
            serde_json::json!({ "workspace": info.name }),
            5_000,
        ),
    )
    .await
    else {
        panic!("an idempotent stop must succeed");
    };
    let stopped: sigil_protocol::McpLifecycleResult =
        serde_json::from_value(value).expect("lifecycle shape");
    assert_eq!(
        stopped.servers[0].status,
        sigil_protocol::WorkspaceStatus::Stopped
    );

    assert!(
        !marker.exists(),
        "no mcp method may run a configured command without a start"
    );

    // Closing the workspace forgets the name; the registry has no live state
    // left to describe.
    assert!(matches!(
        backend.execute(
            &request(
                "w1",
                METHOD_WORKSPACE_CLOSE,
                serde_json::json!({ "name": info.name }),
                5_000,
            ),
            &crate::observe::Watch::default()
        ),
        Terminal::Ok(_)
    ));
    assert!(backend.workspaces.identity(&info.name).is_none());
}

/// A real child process is started by `mcp.start`, and one that cannot speak
/// the protocol is reported per server instead of failing the call.
#[cfg(unix)]
#[tokio::test]
async fn a_real_child_that_cannot_handshake_is_one_servers_failure() {
    let dir = temp_dir("exec-mcp-real");
    std::fs::write(
        dir.join(".mcp.json"),
        serde_json::json!({
            "mcpServers": {
                "broken": { "command": "sh", "args": ["-c", "exit 1"] }
            }
        })
        .to_string(),
    )
    .expect("write mcp config");

    let backend = NodeBackend::new(Arc::new(Shells::detect()));
    let info = opened(&backend, &dir);
    let Terminal::Ok(value) = streamed(
        &backend,
        request(
            "s1",
            METHOD_MCP_START,
            serde_json::json!({ "workspace": info.name }),
            5_000,
        ),
    )
    .await
    else {
        panic!("starting a broken server is a per-server outcome");
    };
    let started: sigil_protocol::McpLifecycleResult =
        serde_json::from_value(value).expect("lifecycle shape");
    assert_eq!(
        started.servers[0].status,
        sigil_protocol::WorkspaceStatus::Degraded
    );
    assert_eq!(
        started.servers[0]
            .error
            .as_ref()
            .and_then(sigil_protocol::ProtocolError::reason),
        Some("mcp_start_failed")
    );

    let Terminal::Ok(value) = backend.execute(
        &request(
            "w1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        ),
        &crate::observe::Watch::default(),
    ) else {
        panic!("status must succeed");
    };
    let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
    assert_eq!(
        status.mcp[0].status,
        sigil_protocol::WorkspaceStatus::Degraded,
        "the workspace reports the failure it owns"
    );
    assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Degraded);
}
