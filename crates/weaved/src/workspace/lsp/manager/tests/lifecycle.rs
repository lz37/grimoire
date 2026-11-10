use super::*;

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
