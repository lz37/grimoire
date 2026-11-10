use super::*;

use std::time::Instant;

use serde_json::json;

use crate::exec::StopSignal;
use crate::workspace::lsp::REASON_STALE_LSP_VERSION;
use crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED;
use crate::workspace::lsp::test_server::{Hands, Peer};

const SERVER: &str = "rust-analyzer";
const OTHER: &str = "eslint";

fn environment() -> Environment {
    Environment::skipped()
}

/// One configured entry. Attached peers never run this program; the restart test
/// does, and a path that cannot exist keeps that test the same on a machine
/// where rust-analyzer is installed.
fn config() -> LspServer {
    LspServer {
        name: SERVER.to_string(),
        command: Some("/nonexistent/rust-analyzer".to_string()),
        args: Vec::new(),
        file_types: vec![".rs".to_string()],
        language_id: None,
        root_markers: Vec::new(),
        init_options: None,
        settings: None,
    }
}

fn second() -> LspServer {
    LspServer {
        name: OTHER.to_string(),
        command: Some("/nonexistent/eslint".to_string()),
        args: Vec::new(),
        file_types: vec![".rs".to_string()],
        language_id: None,
        root_markers: Vec::new(),
        init_options: None,
        settings: None,
    }
}

/// A workspace with one file the configured server handles.
fn project(label: &str) -> (PathBuf, PathBuf) {
    let root = crate::test_support::temp_dir(label);
    std::fs::create_dir_all(root.join("src")).expect("create");
    let file = root.join("src").join("main.rs");
    std::fs::write(&file, "fn main() {}\n").expect("write");
    (root, file)
}

/// Install a controlled peer as one server's process.
fn attach(
    services: &LspRuntime,
    root: &Path,
    config: &LspServer,
    hands: Hands,
) -> Arc<WorkspaceLsp> {
    let service = services.workspace("proj", root, &environment());
    service
        .attach(config, hands.reader, hands.writer)
        .expect("attach the peer");
    service
}

/// Write through the same path the backend uses: one mutation slot, one receipt.
fn synced(services: &LspRuntime, root: &Path, file: &Path) -> Vec<LspSync> {
    services.synced(
        "proj",
        root,
        &[config()],
        &environment(),
        file,
        "fn main() {}\n",
        &crate::fs::mutate::exclusive(),
    )
}

/// Answer the handshake, then expect one document sync; returns its version.
fn expect_sync(peer: &mut Peer, method: &str) -> u64 {
    let message = peer.expect(method);
    let version = message["params"]["textDocument"]["version"]
        .as_u64()
        .expect("a version");
    if method == "textDocument/didOpen" {
        assert_eq!(message["params"]["textDocument"]["text"], "fn main() {}\n");
        assert_eq!(message["params"]["textDocument"]["languageId"], "rust");
    } else {
        assert_eq!(
            message["params"]["contentChanges"][0]["text"], "fn main() {}\n",
            "full sync carries the whole document"
        );
    }
    peer.expect("textDocument/didSave");
    version
}

#[tokio::test]
async fn a_versionless_query_cold_starts_the_server_and_answers_its_version() {
    let (root, file) = project("lsp-query-cold");
    let uri = file_uri(&file).expect("file uri");
    let root_uri = file_uri(&root).expect("root uri");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    assert_eq!(service.status(SERVER), WorkspaceStatus::Running);
    let peer_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        let request = peer.expect("initialize");
        assert_eq!(request["params"]["rootUri"], root_uri);
        assert_eq!(request["params"]["workspaceFolders"][0]["uri"], root_uri);
        assert_eq!(
            request["params"]["capabilities"]["textDocument"]["publishDiagnostics"]["versionSupport"],
            true,
            "a server publishes versions only to a client that says it understands them"
        );
        let id = request["id"].clone();
        peer.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "capabilities": {} },
        }));
        peer.expect("initialized");
        let version = expect_sync(&mut peer, "textDocument/didOpen");
        peer.publish(
            &peer_uri,
            Some(version),
            json!([{
                "range": {
                    "start": { "line": 0, "character": 0 },
                    "end": { "line": 0, "character": 2 }
                },
                "message": "unused",
                "severity": 2,
            }]),
        );
        peer
    });

    let answer = services
        .diagnostics(
            "proj",
            &root,
            &[config()],
            &environment(),
            &file,
            None,
            Duration::from_millis(5_000),
        )
        .await
        .expect("diagnostics");
    assert_eq!(answer.version, 1);
    assert_eq!(answer.servers.len(), 1);
    let entry = &answer.servers[0];
    assert_eq!(entry.server, SERVER);
    assert_eq!(entry.error, None);
    assert_eq!(entry.diagnostics.len(), 1);
    assert_eq!(entry.diagnostics[0]["message"], "unused");
    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_write_queues_a_version_without_waiting_and_its_receipt_finds_the_answer() {
    let (root, file) = project("lsp-query-exact");
    let uri = file_uri(&file).expect("file uri");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let peer_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
        peer.publish(&peer_uri, Some(1), json!([]));
        assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
        peer
    });

    let receipts = synced(&services, &root, &file);
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].server, SERVER);
    assert_eq!(receipts[0].version, 1);
    let exact = services
        .diagnostics(
            "proj",
            &root,
            &[config()],
            &environment(),
            &file,
            Some(1),
            Duration::from_millis(5_000),
        )
        .await
        .expect("diagnostics");
    assert_eq!(exact.version, 1);
    assert_eq!(exact.servers.len(), 1);
    assert_eq!(exact.servers[0].error, None);
    assert!(
        exact.servers[0].diagnostics.is_empty(),
        "an empty publish is a valid terminal answer"
    );

    let second_write = synced(&services, &root, &file);
    assert_eq!(
        second_write[0].version, 2,
        "versions are monotonic per document"
    );
    drop(driven.join().expect("peer"));
    drop(service);
}

/// The server's own capabilities as a formatter.
fn formats() -> serde_json::Value {
    json!({ "documentFormattingProvider": true })
}

#[tokio::test]
async fn a_format_pass_asks_the_server_about_the_queued_version_and_applies_its_edits() {
    let (root, file) = project("lsp-format-apply");
    let uri = file_uri(&file).expect("file uri");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let peer_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        let request = peer.expect_initialize_with(formats());
        assert_eq!(
            request["params"]["capabilities"]["textDocument"]["formatting"]["dynamicRegistration"],
            false,
            "this client formats on request, never through registration"
        );
        peer.expect("initialized");
        let opened = peer.expect("textDocument/didOpen");
        assert_eq!(
            opened["params"]["textDocument"]["text"], "fn main(){}\n",
            "the formatter is asked about the bytes that were just written"
        );
        peer.expect("textDocument/didSave");
        let request = peer.answer_formatting(json!([{
            "range": {
                "start": { "line": 0, "character": 9 },
                "end": { "line": 0, "character": 9 }
            },
            "newText": " "
        }]));
        assert_eq!(
            request["params"]["textDocument"]["uri"],
            json!(peer_uri),
            "the request names the document the version was queued for"
        );
        assert_eq!(
            request["params"]["options"]["tabSize"],
            json!(2),
            "the fallback indent width is the 2-space convention"
        );
        assert_eq!(request["params"]["options"]["trimTrailingWhitespace"], true);
        peer
    });

    let ordered = crate::fs::mutate::exclusive();
    let receipts = services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &file,
        "fn main(){}\n",
        &ordered,
    );
    assert_eq!(receipts.len(), 1);
    let outcome = services.formatted(
        "proj",
        &root,
        &[config()],
        &environment(),
        FormatSource {
            path: &file,
            text: "fn main(){}\n",
        },
        Duration::from_millis(5_000),
        &ordered,
    );
    drop(ordered);
    assert_eq!(
        outcome.text, "fn main() {}\n",
        "the edit is applied to the text the server was shown"
    );
    let report = outcome.format.expect("a formatter ran");
    assert_eq!(report.server, SERVER);
    assert_eq!(report.status, FormatStatus::Formatted);
    assert_eq!(report.error, None);

    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_formatter_that_changes_nothing_reports_unchanged_and_keeps_the_bytes() {
    let (root, file) = project("lsp-format-unchanged");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize_with(formats());
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");
        peer.answer_formatting(serde_json::Value::Null);
        peer
    });

    let ordered = crate::fs::mutate::exclusive();
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &file,
        "fn main(){}\n",
        &ordered,
    );
    let outcome = services.formatted(
        "proj",
        &root,
        &[config()],
        &environment(),
        FormatSource {
            path: &file,
            text: "fn main(){}\n",
        },
        Duration::from_millis(5_000),
        &ordered,
    );
    drop(ordered);
    assert_eq!(
        outcome.text, "fn main(){}\n",
        "a null answer leaves the document exactly as written"
    );
    assert_eq!(
        outcome.format.expect("a formatter ran").status,
        FormatStatus::Unchanged
    );

    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_formatter_error_is_reported_and_leaves_the_written_bytes_alone() {
    let (root, file) = project("lsp-format-failed");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize_with(formats());
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");
        peer.refuse_formatting(-32603, "the formatter crashed");
        peer
    });

    let ordered = crate::fs::mutate::exclusive();
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &file,
        "fn main(){}\n",
        &ordered,
    );
    let outcome = services.formatted(
        "proj",
        &root,
        &[config()],
        &environment(),
        FormatSource {
            path: &file,
            text: "fn main(){}\n",
        },
        Duration::from_millis(5_000),
        &ordered,
    );
    drop(ordered);
    assert_eq!(outcome.text, "fn main(){}\n", "the write is not reversed");
    let report = outcome.format.expect("the failing server is named");
    assert_eq!(report.server, SERVER);
    assert_eq!(report.status, FormatStatus::Failed);
    let error = report.error.expect("a failure carries its cause");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));
    assert!(error.message.contains("the formatter crashed"), "{error:?}");

    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_server_without_a_formatter_is_not_asked_and_reports_no_pass() {
    let (root, file) = project("lsp-format-unsupported");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        // No `documentFormattingProvider`: the client must not spend a round
        // trip finding that out.
        peer.expect_initialize_with(json!({ "textDocumentSync": 1 }));
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");
        peer
    });

    let ordered = crate::fs::mutate::exclusive();
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &file,
        "fn main(){}\n",
        &ordered,
    );
    let outcome = services.formatted(
        "proj",
        &root,
        &[config()],
        &environment(),
        FormatSource {
            path: &file,
            text: "fn main(){}\n",
        },
        Duration::from_millis(5_000),
        &ordered,
    );
    drop(ordered);
    assert_eq!(outcome.text, "fn main(){}\n");
    assert_eq!(
        outcome.format, None,
        "no formatter means no report at all, not an empty one"
    );

    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn the_first_advertising_server_formats_and_the_next_is_not_asked() {
    let (root, file) = project("lsp-format-order");
    let (silent_hands, silent) = Peer::pair();
    let (formatter_hands, formatter) = Peer::pair();
    let services = LspRuntime::new();
    let _silent = attach(&services, &root, &config(), silent_hands);
    let second_config = second();
    let _service = attach(&services, &root, &second_config, formatter_hands);

    let silent_thread = std::thread::spawn(move || {
        let mut peer = silent;
        peer.expect_initialize_with(serde_json::json!({}));
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");
        peer
    });
    let formatter_thread = std::thread::spawn(move || {
        let mut peer = formatter;
        peer.expect_initialize_with(formats());
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");
        peer.answer_formatting(json!([{
            "range": {
                "start": { "line": 0, "character": 0 },
                "end": { "line": 0, "character": 10 }
            },
            "newText": ""
        }]));
        peer
    });

    let ordered = crate::fs::mutate::exclusive();
    let servers = [config(), second_config];
    services.synced(
        "proj",
        &root,
        &servers,
        &environment(),
        &file,
        "fn main(){}\n",
        &ordered,
    );
    let outcome = services.formatted(
        "proj",
        &root,
        &servers,
        &environment(),
        FormatSource {
            path: &file,
            text: "fn main(){}\n",
        },
        Duration::from_millis(5_000),
        &ordered,
    );
    drop(ordered);
    assert_eq!(outcome.text, "}\n");
    assert_eq!(
        outcome.format.expect("one formatter").server,
        OTHER,
        "the first server that advertises a formatter owns the pass"
    );

    drop(silent_thread.join().expect("peer"));
    drop(formatter_thread.join().expect("peer"));
}

#[tokio::test]
async fn a_query_for_a_version_that_was_never_queued_is_gone() {
    let (root, file) = project("lsp-query-unknown");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
        peer
    });
    assert_eq!(synced(&services, &root, &file)[0].version, 1);

    // A receipt from before a restart, or a forged one, names a version nothing
    // here queued; waiting for it would wait forever.
    let error = services
        .diagnostics(
            "proj",
            &root,
            &[config()],
            &environment(),
            &file,
            Some(9),
            Duration::from_millis(50),
        )
        .await
        .expect_err("unknown version");
    assert_eq!(error.code, ErrorCode::Gone);
    assert_eq!(error.reason(), Some(REASON_STALE_LSP_VERSION));
    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_superseded_version_is_gone_rather_than_answered_with_a_newer_snapshot() {
    let (root, file) = project("lsp-query-stale");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
        assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
        peer
    });
    let receipt = synced(&services, &root, &file)[0].clone();
    let newer = synced(&services, &root, &file)[0].clone();
    assert!(newer.version > receipt.version);

    let error = services
        .diagnostics(
            "proj",
            &root,
            &[config()],
            &environment(),
            &file,
            Some(receipt.version),
            Duration::from_millis(5_000),
        )
        .await
        .expect_err("superseded");
    assert_eq!(error.code, ErrorCode::Gone);
    assert_eq!(error.reason(), Some(REASON_STALE_LSP_VERSION));
    let data = error.data.expect("structured data");
    assert_eq!(data["version"], receipt.version);
    assert_eq!(data["current"], newer.version);
    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn one_version_is_queued_for_every_server_and_each_answers_alone() {
    let (root, file) = project("lsp-fanout");
    let uri = file_uri(&file).expect("file uri");
    let display = path::display(&file);
    let (hands, first) = Peer::pair();
    let (other_hands, other) = Peer::pair();
    let services = LspRuntime::new();
    let _first_service = attach(&services, &root, &config(), hands);
    let second_config = second();
    let service = attach(&services, &root, &second_config, other_hands);

    // The second server answers with its own empty publish; the first says
    // nothing at all.
    let other_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = other;
        peer.expect_initialize();
        peer.expect("initialized");
        let version = expect_sync(&mut peer, "textDocument/didOpen");
        assert_eq!(version, 1, "both servers are handed the same version");
        peer.publish(&other_uri, Some(version), json!([]));
        peer
    });
    let first_thread = std::thread::spawn(move || {
        let mut peer = first;
        peer.expect_initialize();
        peer.expect("initialized");
        let version = expect_sync(&mut peer, "textDocument/didOpen");
        assert_eq!(version, 1);
        peer
    });

    let prepared = service
        .prepare(
            &[config(), second_config.clone()],
            &uri,
            &display,
            &file,
            None,
        )
        .expect("prepare");
    assert_eq!(prepared.version, 1);
    assert_eq!(prepared.entries.len(), 2);

    // The server that published answers with an empty list and no error...
    let answered = service
        .ask(
            &prepared.entries[1],
            &uri,
            &display,
            prepared.version,
            Duration::from_millis(5_000),
        )
        .await
        .expect("an answer");
    assert_eq!(answered.server, OTHER);
    assert_eq!(answered.error, None);
    assert!(answered.diagnostics.is_empty());

    // ...and the one that said nothing carries `timeout` without hiding it.
    let silent = service
        .ask(
            &prepared.entries[0],
            &uri,
            &display,
            prepared.version,
            Duration::from_millis(50),
        )
        .await
        .expect("an entry, not a failed call");
    assert_eq!(silent.server, SERVER);
    assert_eq!(
        silent.error.as_ref().expect("an error").code,
        ErrorCode::Timeout
    );
    assert_eq!(
        silent.error.as_ref().unwrap().reason(),
        Some(REASON_LSP_WAIT_EXPIRED)
    );
    assert!(silent.diagnostics.is_empty());
    drop(driven.join().expect("peer"));
    drop(first_thread.join().expect("peer"));
}

#[tokio::test]
async fn a_pending_query_is_answered_when_the_workspace_stops() {
    let (root, file) = project("lsp-query-stop");
    let uri = file_uri(&file).expect("file uri");
    let (hands, peer) = Peer::pair();
    let services = Arc::new(LspRuntime::new());
    let service = attach(&services, &root, &config(), hands);
    let (ready_send, ready_receive) = std::sync::mpsc::channel();
    let peer_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        let version = expect_sync(&mut peer, "textDocument/didOpen");
        peer.publish(&peer_uri, Some(version), json!([]));
        assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
        ready_send
            .send(())
            .expect("test waits for the ready server");
        // The stop is a polite one: the server is asked, then told to exit.
        let shutdown = peer.expect("shutdown");
        let id = shutdown["id"].clone();
        peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
        peer.expect("exit");
        peer
    });

    let written = synced(&services, &root, &file);
    let unpublished = synced(&services, &root, &file);
    assert!(unpublished[0].version > written[0].version);
    let waiting = {
        let services = Arc::clone(&services);
        let root = root.clone();
        let file = file.clone();
        tokio::spawn(async move {
            services
                .diagnostics(
                    "proj",
                    &root,
                    &[config()],
                    &environment(),
                    &file,
                    Some(2),
                    Duration::from_secs(10),
                )
                .await
        })
    };
    let started = Instant::now();
    while !service.docs.is_waiting(&uri) {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the query registers a waiter"
        );
        tokio::task::yield_now().await;
    }
    ready_receive
        .recv_timeout(Duration::from_secs(5))
        .expect("the server initialized and synchronized both versions");
    services.stop_workspace("proj");
    let answer = waiting.await.expect("task").expect("an answer");
    assert_eq!(answer.version, 2);
    assert_eq!(
        answer.servers[0]
            .error
            .as_ref()
            .expect("the stopped server has no diagnostics")
            .code,
        ErrorCode::LspUnavailable
    );
    assert!(answer.servers[0].diagnostics.is_empty());
    assert_eq!(
        services.service_status("proj", SERVER),
        WorkspaceStatus::Stopped
    );
    drop(driven.join().expect("peer"));
    drop(service);
}

#[tokio::test]
async fn a_dead_peer_is_degraded_and_the_next_query_tries_to_start_again() {
    let (root, file) = project("lsp-query-restart");
    let (hands, peer) = Peer::pair();
    let services = LspRuntime::new();
    let service = attach(&services, &root, &config(), hands);
    assert_eq!(service.status(SERVER), WorkspaceStatus::Running);
    drop(peer);

    let started = Instant::now();
    while service.status(SERVER) != WorkspaceStatus::Degraded {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a closed peer degrades the service"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        services.service_status("proj", SERVER),
        WorkspaceStatus::Degraded
    );
    assert_eq!(
        services.service_status("proj", OTHER),
        WorkspaceStatus::Stopped
    );

    // The configured program is not installed here, so the retry answers with an
    // entry error instead of hanging or pretending a version was queued.
    let answer = services
        .diagnostics(
            "proj",
            &root,
            &[config()],
            &environment(),
            &file,
            None,
            Duration::from_millis(50),
        )
        .await
        .expect("an answer with an entry error");
    assert_eq!(answer.servers.len(), 1);
    assert_eq!(
        answer.servers[0].error.as_ref().expect("an error").code,
        ErrorCode::LspUnavailable
    );
    assert!(answer.servers[0].diagnostics.is_empty());
    assert_eq!(service.status(SERVER), WorkspaceStatus::Degraded);
}

#[tokio::test]
async fn nothing_startable_means_no_receipt_and_no_answer() {
    let (root, file) = project("lsp-query-other");
    let services = LspRuntime::new();
    let mut other = config();
    other.name = OTHER.to_string();
    // An entry with no command is configuration this node lists and never runs.
    other.command = None;
    assert!(
        services
            .synced(
                "proj",
                &root,
                &[other.clone()],
                &environment(),
                &file,
                "fn main() {}\n",
                &crate::fs::mutate::exclusive(),
            )
            .is_empty(),
        "an entry this node does not run is never queued"
    );
    assert_eq!(
        services.service_status("proj", OTHER),
        WorkspaceStatus::Stopped
    );
    let error = services
        .diagnostics(
            "proj",
            &root,
            &[other],
            &environment(),
            &file,
            None,
            Duration::from_millis(50),
        )
        .await
        .expect_err("no startable server");
    assert_eq!(error.code, ErrorCode::LspUnavailable);
}

#[test]
fn one_workspace_keeps_one_service_and_versions_only_grow() {
    let (root, file) = project("lsp-version-order");
    let services = LspRuntime::new();
    let service = services.workspace("proj", &root, &environment());
    let uri = file_uri(&file).expect("uri");
    let display = path::display(&file);
    let mut last = 0;
    for _ in 0..3 {
        let version = service.docs.begin(&uri, &display);
        assert!(version > last, "versions never go backwards");
        last = version;
    }
    assert!(Arc::ptr_eq(
        &service,
        &services.workspace("proj", &root, &environment())
    ));
    assert_eq!(service.status(SERVER), WorkspaceStatus::Stopped);
}

#[test]
fn a_file_the_server_does_not_handle_earns_no_receipt() {
    let (root, _) = project("lsp-extension");
    let services = LspRuntime::new();
    let notes = root.join("notes.txt");
    std::fs::write(&notes, "text\n").expect("write");
    assert!(
        services
            .synced(
                "proj",
                &root,
                &[config()],
                &environment(),
                &notes,
                "text\n",
                &crate::fs::mutate::exclusive(),
            )
            .is_empty()
    );
}

#[test]
fn concurrent_writes_queue_versions_in_the_order_their_bytes_landed() {
    let (root, file) = project("lsp-order");
    let uri = file_uri(&file).expect("file uri");
    let (hands, peer) = Peer::pair();
    let services = Arc::new(LspRuntime::new());
    let service = attach(&services, &root, &config(), hands);
    let peer_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        let mut seen = Vec::new();
        for index in 0..6 {
            let method = if index == 0 {
                "textDocument/didOpen"
            } else {
                "textDocument/didChange"
            };
            let message = peer.expect(method);
            let version = message["params"]["textDocument"]["version"]
                .as_u64()
                .expect("a version");
            let text = if index == 0 {
                message["params"]["textDocument"]["text"]
                    .as_str()
                    .expect("the first text")
                    .to_string()
            } else {
                message["params"]["contentChanges"][0]["text"]
                    .as_str()
                    .expect("the changed text")
                    .to_string()
            };
            peer.expect("textDocument/didSave");
            seen.push((version, text));
        }
        let _ = peer_uri;
        (seen, peer)
    });

    // Writers take the mutation slot, write their bytes, and queue exactly what
    // is on disk while they still hold it. Nothing else may write in between.
    let mut landed: Vec<(u64, String)> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..6)
            .map(|index| {
                let services = Arc::clone(&services);
                let root = root.clone();
                let file = file.clone();
                scope.spawn(move || {
                    let ordered = crate::fs::mutate::exclusive();
                    let text = format!("// writer {index}\n");
                    std::fs::write(&file, &text).expect("write");
                    let on_disk = std::fs::read_to_string(&file).expect("read");
                    let receipts = services.synced(
                        "proj",
                        &root,
                        &[config()],
                        &environment(),
                        &file,
                        &on_disk,
                        &ordered,
                    );
                    drop(ordered);
                    (receipts[0].version, on_disk)
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().expect("writer"))
            .collect()
    });
    landed.sort();
    let (seen, peer) = driven.join().expect("peer");
    assert_eq!(
        seen.iter()
            .map(|(version, text)| (*version, text.clone()))
            .collect::<Vec<_>>(),
        landed,
        "the order documents are queued in is the order their bytes landed in"
    );
    drop(peer);
    drop(service);
}

#[tokio::test]
async fn a_write_queues_one_version_for_two_servers_which_answer_separately() {
    let (root, file) = project("lsp-two-servers");
    let uri = file_uri(&file).expect("file uri");
    let typescript = LspServer {
        name: "typescript".to_string(),
        command: Some("/nonexistent/typescript-language-server".to_string()),
        args: vec!["--stdio".to_string()],
        file_types: vec![".rs".to_string()],
        language_id: None,
        root_markers: Vec::new(),
        init_options: None,
        settings: None,
    };
    let eslint = LspServer {
        name: OTHER.to_string(),
        ..typescript.clone()
    };
    let (hands, publishing) = Peer::pair();
    let (other_hands, silent) = Peer::pair();
    let services = LspRuntime::new();
    let service = services.workspace("proj", &root, &environment());
    service
        .attach(&typescript, hands.reader, hands.writer)
        .expect("attach typescript");
    service
        .attach(&eslint, other_hands.reader, other_hands.writer)
        .expect("attach eslint");

    let receipts = services.synced(
        "proj",
        &root,
        &[typescript.clone(), eslint.clone()],
        &environment(),
        &file,
        "fn main() {}\n",
        &crate::fs::mutate::exclusive(),
    );
    assert_eq!(receipts.len(), 2, "both matching servers were queued for");
    assert_eq!(receipts[0].server, "typescript");
    assert_eq!(receipts[1].server, OTHER);
    assert_eq!(
        receipts[0].version, receipts[1].version,
        "one document version is shared by every server"
    );
    let version = receipts[0].version;

    let published_uri = uri.clone();
    let driven = std::thread::spawn(move || {
        let mut peer = publishing;
        peer.expect_initialize();
        peer.expect("initialized");
        assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), version);
        peer.publish(
            &published_uri,
            Some(version),
            json!([{
                "range": {
                    "start": { "line": 0, "character": 0 },
                    "end": { "line": 0, "character": 2 }
                },
                "message": "from typescript",
            }]),
        );
        peer
    });
    let quiet = std::thread::spawn(move || {
        let mut peer = silent;
        peer.expect_initialize();
        peer.expect("initialized");
        assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), version);
        // Never publishes: the answer must still name this server.
        peer
    });

    let answer = services
        .diagnostics(
            "proj",
            &root,
            &[typescript.clone(), eslint.clone()],
            &environment(),
            &file,
            Some(version),
            Duration::from_millis(200),
        )
        .await
        .expect("both servers are asked");
    assert_eq!(answer.version, version);
    assert_eq!(answer.servers.len(), 2, "declared order is kept");
    assert_eq!(answer.servers[0].server, "typescript");
    assert_eq!(answer.servers[0].error, None);
    assert_eq!(
        answer.servers[0].diagnostics[0]["message"],
        "from typescript"
    );
    assert_eq!(answer.servers[1].server, OTHER);
    assert_eq!(
        answer.servers[1].error.as_ref().expect("no publish").code,
        ErrorCode::Timeout,
        "one silent server is that entry's failure, not the call's"
    );
    assert!(answer.servers[1].diagnostics.is_empty());
    drop(driven.join().expect("peer"));
    drop(quiet.join().expect("peer"));
}

/// One `lsp.diagnostics` request as the dispatcher hands it to the streaming
/// half: a relative deadline and a stop latch, and no events.
fn diagnostics_task(
    id: &str,
    params: serde_json::Value,
    deadline_ms: u64,
    stop: StopSignal,
) -> StreamTask {
    let (out, _events) = tokio::sync::mpsc::channel(8);
    StreamTask {
        request: sigil_protocol::Request {
            id: id.to_string(),
            method: sigil_protocol::METHOD_LSP_DIAGNOSTICS.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms,
        },
        out,
        stop,
        watch: crate::observe::Watch::new(),
    }
}

/// A registered workspace whose configured server is a controlled peer, so the
/// streaming entry can be driven end to end through the registry.
fn served(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer) {
    let (root, _file) = project(label);
    std::fs::write(
        root.join(".lsp.json"),
        json!({ "servers": { SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        } } })
        .to_string(),
    )
    .expect("write the workspace configuration");
    let registry = Registry::new();
    registry
        .open(&sigil_protocol::WorkspaceOpenParams {
            path: path::display(&root),
            name: Some("proj".to_string()),
            direnv: None,
            timeout_ms: None,
        })
        .expect("open the workspace");
    let services = Arc::new(LspRuntime::new());
    let (hands, peer) = Peer::pair();
    services
        .workspace("proj", &root, &environment())
        .attach(&config(), hands.reader, hands.writer)
        .expect("attach the peer");
    (root, services, Arc::new(registry), peer)
}

/// One navigation request as the dispatcher hands it to the streaming half.
fn navigation_task(
    id: &str,
    method: &str,
    params: serde_json::Value,
    deadline_ms: u64,
) -> StreamTask {
    let (out, _events) = tokio::sync::mpsc::channel(8);
    StreamTask {
        request: sigil_protocol::Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms,
        },
        out,
        stop: crate::exec::StopSignal::new(),
        watch: crate::observe::Watch::new(),
    }
}

/// Expect the first sync of one document, assert its text, and consume the
/// `didSave` that follows it. Returns the version the client queued.
fn expect_open(peer: &mut Peer, text: &str) -> u64 {
    let message = peer.expect("textDocument/didOpen");
    assert_eq!(message["params"]["textDocument"]["text"], text);
    let version = message["params"]["textDocument"]["version"]
        .as_u64()
        .expect("a version");
    peer.expect("textDocument/didSave");
    version
}

/// Wait until the peer has taken the document sync, which is only sent once the
/// session is ready: the point where a query may find it tracking the document.
fn wait_opened(sync: &std::sync::mpsc::Receiver<()>) {
    sync.recv_timeout(Duration::from_secs(5))
        .expect("the client synchronized the document");
}

#[tokio::test]
async fn a_character_position_crosses_as_utf16_and_the_answer_comes_back_as_characters() {
    let (root, services, registry, peer) = served("lsp-navigation-definition");
    let root = std::fs::canonicalize(&root).expect("canonical root");
    // The queried character sits after an emoji, so counting characters and
    // counting UTF-16 units disagree about the column.
    let document = root.join("src").join("main.rs");
    let text = "// 😀漢\nfn main() {}\n";
    std::fs::write(&document, text).expect("write the document");
    // The answer points into a second file with the same shape: UTF-16 unit 5 is
    // the `x` after the emoji, whose 1-based character column is 5 — no
    // conversion would have said 6.
    let target = root.join("src").join("lib.rs");
    std::fs::write(&target, "// 😀x\n").expect("write the target");
    let target_uri = file_uri(&target).expect("target uri");

    let (sync, opened) = std::sync::mpsc::channel();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        expect_open(&mut peer, "// 😀漢\nfn main() {}\n");
        sync.send(()).expect("the test is still waiting");
        let request = peer.answer_request(
            "textDocument/definition",
            json!([{
                "uri": target_uri,
                "range": {
                    "start": { "line": 0, "character": 5 },
                    "end": { "line": 0, "character": 6 },
                },
            }]),
        );
        (peer, request)
    });

    // Queue the document the way a write does: only a server holding it may be
    // asked a navigation question.
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &document,
        text,
        &crate::fs::mutate::exclusive(),
    );
    wait_opened(&opened);

    let task = navigation_task(
        "n1",
        sigil_protocol::METHOD_LSP_DEFINITION,
        json!({ "workspace": "proj", "path": "src/main.rs", "line": 1, "column": 5 }),
        5_000,
    );
    let terminal = tokio::time::timeout(
        Duration::from_secs(5),
        super::definition(task, Arc::clone(&registry), Arc::clone(&services)),
    )
    .await
    .expect("the call answers");
    let (peer, request) = driven.join().expect("peer");
    // Column 5 of `// 😀漢` is the `漢`: four characters before it, five UTF-16
    // units (the emoji is two).
    assert_eq!(
        request["params"]["position"],
        json!({ "line": 0, "character": 5 })
    );
    let Terminal::Ok(result) = terminal else {
        panic!("a server that answered is a successful call");
    };
    let answer: sigil_protocol::LspLocationsResult =
        serde_json::from_value(result).expect("locations shape");
    assert_eq!(answer.workspace, "proj");
    assert_eq!(answer.path, path::display(&document));
    assert_eq!(answer.servers.len(), 1);
    assert_eq!(answer.servers[0].error, None);
    assert_eq!(
        answer.servers[0].locations,
        vec![sigil_protocol::LspLocation {
            path: path::display(&target),
            line: 1,
            column: 5,
        }]
    );
    drop(peer);
    services.stop_workspace("proj");
}

#[tokio::test]
async fn references_carry_the_declaration_flag_and_an_empty_answer_is_not_an_error() {
    let (root, services, registry, peer) = served("lsp-navigation-references");
    let root = std::fs::canonicalize(&root).expect("canonical root");
    let document = root.join("src").join("main.rs");
    let text = "// 😀漢\nfn main() {}\n";
    std::fs::write(&document, text).expect("write the document");
    let (sync, opened) = std::sync::mpsc::channel();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        expect_open(&mut peer, "// 😀漢\nfn main() {}\n");
        sync.send(()).expect("the test is still waiting");
        let request = peer.answer_request("textDocument/references", json!([]));
        (peer, request)
    });
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &document,
        text,
        &crate::fs::mutate::exclusive(),
    );
    wait_opened(&opened);
    let task = navigation_task(
        "n1",
        sigil_protocol::METHOD_LSP_REFERENCES,
        json!({
            "workspace": "proj",
            "path": "src/main.rs",
            "line": 2,
            "column": 1,
            "include_declaration": false,
        }),
        5_000,
    );
    let terminal = tokio::time::timeout(
        Duration::from_secs(5),
        super::references(task, Arc::clone(&registry), Arc::clone(&services)),
    )
    .await
    .expect("the call answers");
    let (peer, request) = driven.join().expect("peer");
    assert_eq!(
        request["params"]["context"],
        json!({ "includeDeclaration": false })
    );
    let Terminal::Ok(result) = terminal else {
        panic!("an empty reference list is a successful answer");
    };
    let answer: sigil_protocol::LspLocationsResult =
        serde_json::from_value(result).expect("locations shape");
    assert_eq!(answer.servers.len(), 1);
    assert!(answer.servers[0].locations.is_empty());
    assert_eq!(answer.servers[0].error, None);
    drop(peer);
    services.stop_workspace("proj");
}

#[tokio::test]
async fn hover_flattens_markup_and_projects_its_range() {
    let (root, services, registry, peer) = served("lsp-navigation-hover");
    let root = std::fs::canonicalize(&root).expect("canonical root");
    let document = root.join("src").join("main.rs");
    let text = "fn main() {}\n";
    std::fs::write(&document, text).expect("write the document");
    let (sync, opened) = std::sync::mpsc::channel();
    let driven = std::thread::spawn(move || {
        let mut peer = peer;
        peer.expect_initialize();
        peer.expect("initialized");
        expect_open(&mut peer, "fn main() {}\n");
        sync.send(()).expect("the test is still waiting");
        let request = peer.answer_request(
            "textDocument/hover",
            json!({
                "contents": { "kind": "markdown", "value": "fn main() -> ()" },
                "range": {
                    "start": { "line": 0, "character": 3 },
                    "end": { "line": 0, "character": 7 },
                },
            }),
        );
        (peer, request)
    });
    services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &document,
        text,
        &crate::fs::mutate::exclusive(),
    );
    wait_opened(&opened);
    let task = navigation_task(
        "n1",
        sigil_protocol::METHOD_LSP_HOVER,
        json!({ "workspace": "proj", "path": "src/main.rs", "line": 1, "column": 4 }),
        5_000,
    );
    let terminal = tokio::time::timeout(
        Duration::from_secs(5),
        super::hover(task, Arc::clone(&registry), Arc::clone(&services)),
    )
    .await
    .expect("the call answers");
    let (peer, _request) = driven.join().expect("peer");
    let Terminal::Ok(result) = terminal else {
        panic!("a hover answer is a successful call");
    };
    let answer: sigil_protocol::LspHoverResult =
        serde_json::from_value(result).expect("hover shape");
    assert_eq!(answer.servers.len(), 1);
    assert_eq!(answer.servers[0].contents, "fn main() -> ()");
    assert_eq!(
        answer.servers[0].range,
        Some(sigil_protocol::LspRange {
            start: sigil_protocol::LspPoint { line: 1, column: 4 },
            end: sigil_protocol::LspPoint { line: 1, column: 8 },
        })
    );
    drop(peer);
    services.stop_workspace("proj");
}

#[tokio::test]
async fn a_document_no_server_holds_answers_an_empty_fan_out() {
    // No server was ever started for this workspace: a configured entry exists,
    // so the query is a valid one, and nothing is tracking the document.
    let (root, _file) = project("lsp-navigation-untracked");
    std::fs::write(
        root.join(".lsp.json"),
        json!({ "servers": { SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        } } })
        .to_string(),
    )
    .expect("write the workspace configuration");
    let registry = Registry::new();
    registry
        .open(&sigil_protocol::WorkspaceOpenParams {
            path: path::display(&root),
            name: Some("proj".to_string()),
            direnv: None,
            timeout_ms: None,
        })
        .expect("open the workspace");
    let registry = Arc::new(registry);
    let services = Arc::new(LspRuntime::new());
    let task = navigation_task(
        "n1",
        sigil_protocol::METHOD_LSP_DEFINITION,
        json!({ "workspace": "proj", "path": "src/main.rs", "line": 1, "column": 1 }),
        5_000,
    );
    let terminal = tokio::time::timeout(
        Duration::from_secs(5),
        super::definition(task, Arc::clone(&registry), Arc::clone(&services)),
    )
    .await
    .expect("the call answers");
    let Terminal::Ok(result) = terminal else {
        panic!("no tracking server is an empty answer, not a failure");
    };
    let answer: sigil_protocol::LspLocationsResult =
        serde_json::from_value(result).expect("locations shape");
    assert!(answer.servers.is_empty());
    assert_eq!(
        services.service_status("proj", SERVER),
        WorkspaceStatus::Stopped,
        "a navigation never starts a server"
    );
}

#[test]
fn an_ended_session_posts_one_lsp_exited_notice() {
    let hub = crate::notices::Notices::with_window(Duration::from_millis(10));
    let services = LspRuntime::with_notices(Arc::clone(&hub));
    let (root, _file) = project("lsp-notice-exited");
    let (hands, peer) = Peer::pair();
    let service = attach(&services, &root, &config(), hands);
    assert_eq!(service.status(SERVER), WorkspaceStatus::Running);
    // A peer that goes away without a word is the crash a caller has to hear
    // about: the session ends and the link is told.
    drop(peer);
    let started = Instant::now();
    while service.status(SERVER) != WorkspaceStatus::Degraded {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a closed peer ends the session"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(30));
    let ready = hub.ready(Instant::now());
    assert_eq!(ready.len(), 1, "{ready:?}");
    assert_eq!(ready[0].kind, sigil_protocol::NOTIFY_LSP_EXITED);
    assert_eq!(ready[0].data["workspace"], "proj");
    assert_eq!(ready[0].data["server"], SERVER);
    assert_eq!(ready[0].data["reason"], "exited");
    drop(services);
}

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
    let answer: sigil_protocol::LspDiagnosticsResult =
        serde_json::from_value(result).expect("diagnostics shape");
    assert_eq!(answer.version, 1);
    assert_eq!(answer.servers.len(), 1);
    assert_eq!(answer.servers[0].error, None);
    assert_eq!(answer.servers[0].diagnostics[0]["message"], "unused");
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
