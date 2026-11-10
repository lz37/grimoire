use super::*;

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
