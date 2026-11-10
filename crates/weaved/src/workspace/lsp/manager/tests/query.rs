use super::*;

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
