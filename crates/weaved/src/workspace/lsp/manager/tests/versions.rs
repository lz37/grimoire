use super::*;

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
