use super::*;

use serde_json::json;
use tokio::sync::oneshot::error::TryRecvError;

const URI: &str = "file:///work/proj/src/main.rs";
const DISPLAY: &str = "/work/proj/src/main.rs";
const SERVER: &str = "rust-analyzer";
const OTHER: &str = "eslint";

/// A window short enough for a test to outlive.
const QUICK: Duration = Duration::from_millis(40);

/// Longer than any window a test below sets, so a settlement scheduled by an
/// earlier publish has certainly run by the time a test looks again.
const PAST: Duration = Duration::from_millis(200);

fn docs() -> Docs {
    Docs::with_settle(QUICK)
}

fn diagnostic(message: &str) -> Value {
    json!({
        "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 3}},
        "message": message,
        "severity": 1,
    })
}

#[tokio::test]
async fn a_publish_answers_the_exact_version_that_was_queued() {
    let docs = Docs::new();
    let version = docs.begin(URI, DISPLAY);
    assert_eq!(version, 1);

    let Wait::Pending { receiver, .. } = docs.wait(URI, SERVER, 1) else {
        panic!("nothing was published yet");
    };
    docs.publish(URI, SERVER, Some(1), vec![diagnostic("boom")]);
    let diagnostics = receiver.await.expect("waiter").expect("published");
    assert_eq!(diagnostics.len(), 1);

    // A late exact query is answered from what is already held.
    assert!(
        matches!(docs.wait(URI, SERVER, 1), Wait::Ready { .. }),
        "the snapshot is held"
    );
}

#[tokio::test]
async fn one_server_never_answers_another_servers_waiter() {
    let docs = Docs::new();
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { receiver, .. } = docs.wait(URI, OTHER, version) else {
        panic!("nothing was published yet");
    };
    // The server that is not asked says nothing for this document...
    docs.publish(
        URI,
        SERVER,
        Some(version),
        vec![diagnostic("typescript says")],
    );
    assert!(
        !matches!(docs.wait(URI, OTHER, version), Wait::Ready { .. }),
        "a publish is held under the server that sent it"
    );
    assert!(matches!(
        docs.wait(URI, SERVER, version),
        Wait::Ready { .. }
    ));
    // ...and the waiting server is still waiting.
    assert!(docs.is_waiting(URI));

    docs.publish(URI, OTHER, Some(version), Vec::new());
    assert!(
        receiver
            .await
            .expect("waiter")
            .expect("published")
            .is_empty()
    );
    assert!(!docs.is_waiting(URI));
}

#[tokio::test]
async fn an_empty_publish_is_a_valid_answer() {
    let docs = Docs::new();
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { receiver, .. } = docs.wait(URI, SERVER, version) else {
        panic!("nothing was published yet");
    };
    docs.publish(URI, SERVER, Some(version), Vec::new());
    assert!(
        receiver
            .await
            .expect("waiter")
            .expect("published")
            .is_empty()
    );
}

#[tokio::test]
async fn a_newer_sync_ends_a_waiter_with_stale_and_keeps_the_new_snapshot() {
    let docs = Docs::new();
    assert_eq!(docs.begin(URI, DISPLAY), 1);
    let Wait::Pending { receiver, .. } = docs.wait(URI, SERVER, 1) else {
        panic!("nothing was published yet");
    };

    let current = docs.begin(URI, DISPLAY);
    assert_eq!(current, 2);
    let error = receiver.await.expect("waiter").expect_err("superseded");
    assert_eq!(error.code, ErrorCode::Gone);
    assert_eq!(error.reason(), Some(REASON_STALE_LSP_VERSION));
    let data = error.data.expect("structured data");
    assert_eq!(data["server"], SERVER);
    assert_eq!(data["path"], DISPLAY);
    assert_eq!(data["version"], 1);
    assert_eq!(data["current"], 2);

    // An old publish cannot answer a new version or overwrite its snapshot.
    docs.publish(URI, SERVER, Some(1), vec![diagnostic("old")]);
    assert!(!matches!(docs.wait(URI, SERVER, 2), Wait::Ready { .. }));
    docs.publish(URI, SERVER, Some(2), vec![diagnostic("new")]);
    let Wait::Ready { diagnostics } = docs.wait(URI, SERVER, 2) else {
        panic!("the new snapshot is held");
    };
    assert_eq!(diagnostics[0]["message"], "new");
    assert!(matches!(
        docs.state(URI, 1),
        VersionState::Superseded { current: 2 }
    ));
    assert!(matches!(docs.state(URI, 9), VersionState::Unknown));
    assert_eq!(docs.current(URI), Some(2));
}

#[tokio::test]
async fn a_late_versionless_publish_is_held_until_the_server_is_quiet() {
    let docs = docs();
    docs.begin(URI, DISPLAY);
    // Two versions queued back to back, then the publish the server computed for
    // the first of them, without a version to say so.
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { mut receiver, .. } = docs.wait(URI, SERVER, version) else {
        panic!("nothing was published yet");
    };
    docs.publish(URI, SERVER, None, vec![diagnostic("stale")]);

    // It answers nobody yet, and it is not filed as this version's snapshot.
    assert!(matches!(receiver.try_recv(), Err(TryRecvError::Empty)));
    assert!(
        matches!(docs.wait(URI, SERVER, version), Wait::Pending { .. }),
        "an unversioned publish waits out its window"
    );

    // Once the server has been quiet for the window it is the best answer there
    // is — reported as settled, never as this version's exact publish.
    let diagnostics = tokio::time::timeout(PAST, &mut receiver)
        .await
        .expect("the window ends")
        .expect("waiter")
        .expect("answered");
    assert_eq!(diagnostics[0]["message"], "stale");
    let Wait::Settled { diagnostics } = docs.wait(URI, SERVER, version) else {
        panic!("a settled guess is not an exact snapshot");
    };
    assert_eq!(diagnostics[0]["message"], "stale");
}

#[tokio::test]
async fn a_versioned_publish_wins_before_a_versionless_one_settles() {
    let docs = docs();
    docs.begin(URI, DISPLAY);
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { mut receiver, .. } = docs.wait(URI, SERVER, version) else {
        panic!("nothing was published yet");
    };
    // The guess arrives first...
    docs.publish(URI, SERVER, None, vec![diagnostic("guess")]);
    // ...and the publish that names this version, from the same computation, gets
    // there inside the window and answers instead.
    docs.publish(URI, SERVER, Some(version), vec![diagnostic("exact")]);
    let diagnostics = tokio::time::timeout(PAST, &mut receiver)
        .await
        .expect("answered inside the window")
        .expect("waiter")
        .expect("published");
    assert_eq!(diagnostics[0]["message"], "exact");

    // The guess never becomes an answer afterwards.
    tokio::time::sleep(PAST).await;
    let Wait::Ready { diagnostics } = docs.wait(URI, SERVER, version) else {
        panic!("the exact snapshot is what a late query sees");
    };
    assert_eq!(diagnostics[0]["message"], "exact");
}

#[tokio::test]
async fn a_second_versionless_publish_restarts_the_window() {
    let docs = docs();
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { mut receiver, .. } = docs.wait(URI, SERVER, version) else {
        panic!("nothing was published yet");
    };
    docs.publish(URI, SERVER, None, vec![diagnostic("first guess")]);
    // The server says something newer before the window is over: the first guess
    // must not be the answer, and the window starts again for the second.
    docs.publish(URI, SERVER, None, vec![diagnostic("second guess")]);
    assert!(
        matches!(docs.wait(URI, SERVER, version), Wait::Pending { .. }),
        "a newer publish restarts the window"
    );
    let diagnostics = tokio::time::timeout(PAST, &mut receiver)
        .await
        .expect("the window ends")
        .expect("waiter")
        .expect("answered");
    assert_eq!(diagnostics[0]["message"], "second guess");
}

#[tokio::test]
async fn a_stale_named_publish_restarts_the_window_rather_than_abandoning_it() {
    let docs = docs();
    docs.begin(URI, DISPLAY);
    let version = docs.begin(URI, DISPLAY);
    docs.publish(URI, SERVER, None, vec![diagnostic("guess")]);
    // A publish naming an old version is evidence this server is still working
    // through its queue: it is dropped, and the held guess may not settle on an
    // observation it has just outdated — but the window restarts, so it is not
    // abandoned either.
    docs.publish(URI, SERVER, Some(1), vec![diagnostic("old")]);
    tokio::time::sleep(PAST).await;
    let Wait::Settled { diagnostics } = docs.wait(URI, SERVER, version) else {
        panic!("the held payload settles after its restarted window");
    };
    assert_eq!(diagnostics[0]["message"], "guess");
    assert!(
        !matches!(docs.wait(URI, SERVER, 1), Wait::Ready { .. }),
        "the stale publish was never filed"
    );
}

#[tokio::test]
async fn a_versionless_publish_never_answers_the_version_queued_after_it() {
    let docs = docs();
    docs.begin(URI, DISPLAY);
    // Arrives while the first version is newest: it can describe that one, and
    // nothing later.
    docs.publish(URI, SERVER, None, vec![diagnostic("first version")]);
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { mut receiver, .. } = docs.wait(URI, SERVER, version) else {
        panic!("nothing was published yet");
    };

    // Its version is gone, so its window must pass without answering this one.
    tokio::time::sleep(PAST).await;
    assert!(matches!(receiver.try_recv(), Err(TryRecvError::Empty)));
    assert!(matches!(
        docs.wait(URI, SERVER, version),
        Wait::Pending { .. }
    ));

    // What the server says about the version this node queued does answer it.
    docs.publish(
        URI,
        SERVER,
        Some(version),
        vec![diagnostic("second version")],
    );
    let diagnostics = tokio::time::timeout(PAST, &mut receiver)
        .await
        .expect("answered")
        .expect("waiter")
        .expect("published");
    assert_eq!(diagnostics[0]["message"], "second version");
}

#[tokio::test]
async fn a_settled_versionless_publish_answers_a_query_that_arrives_later() {
    let docs = docs();
    let version = docs.begin(URI, DISPLAY);
    docs.publish(URI, SERVER, None, vec![diagnostic("unversioned")]);
    tokio::time::sleep(PAST).await;

    // No waiter was ever registered; the settled payload is still there to be
    // read, because a receipt's query can arrive long after the publish.
    let Wait::Settled { diagnostics } = docs.wait(URI, SERVER, version) else {
        panic!("the settled payload answers a late query");
    };
    assert_eq!(diagnostics[0]["message"], "unversioned");

    // A named publish for the same version replaces it, and is reported as exact.
    docs.publish(URI, SERVER, Some(version), vec![diagnostic("named")]);
    let Wait::Ready { diagnostics } = docs.wait(URI, SERVER, version) else {
        panic!("the named snapshot is preferred");
    };
    assert_eq!(diagnostics[0]["message"], "named");
}

#[tokio::test]
async fn settling_one_server_never_answers_another_servers_waiter() {
    let docs = docs();
    let version = docs.begin(URI, DISPLAY);
    let Wait::Pending { receiver, .. } = docs.wait(URI, OTHER, version) else {
        panic!("nothing was published yet");
    };
    let mut other = receiver;
    docs.publish(URI, SERVER, None, vec![diagnostic("typescript")]);
    tokio::time::sleep(PAST).await;

    assert!(matches!(other.try_recv(), Err(TryRecvError::Empty)));
    assert!(
        matches!(docs.wait(URI, OTHER, version), Wait::Pending { .. }),
        "another server's settle says nothing about eslint"
    );
    assert!(
        matches!(docs.wait(URI, SERVER, version), Wait::Settled { .. }),
        "the server that published did settle"
    );
}

#[tokio::test]
async fn the_server_going_away_answers_its_own_waiters_only() {
    let docs = Docs::new();
    docs.begin(URI, DISPLAY);
    let Wait::Pending { receiver, .. } = docs.wait(URI, SERVER, 1) else {
        panic!("nothing was published yet");
    };
    let Wait::Pending {
        receiver: other, ..
    } = docs.wait(URI, OTHER, 1)
    else {
        panic!("nothing was published yet");
    };
    docs.fail_server(
        SERVER,
        &ProtocolError::new(ErrorCode::LspUnavailable, "gone"),
    );
    let error = receiver.await.expect("waiter").expect_err("unavailable");
    assert_eq!(error.code, ErrorCode::LspUnavailable);
    assert!(docs.is_waiting(URI), "the other server is still answering");
    docs.publish(URI, OTHER, Some(1), Vec::new());
    assert!(other.await.expect("waiter").is_ok());
}
