use super::*;

/// A notice the backend is holding is published on the live link as one
/// `notify`, and it is not an answer: the link still answers the next request.
#[tokio::test]
async fn a_ready_notice_is_published_as_one_notify_frame() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let backend: Arc<dyn Backend> = Arc::new(ReadyNotices {
        notices: std::sync::Mutex::new(vec![crate::notices::Ready {
            kind: sigil_protocol::NOTIFY_LSP_EXITED,
            data: serde_json::json!({
                "workspace": "proj",
                "server": "rust-analyzer",
                "reason": "exited",
            }),
        }]),
    });

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        // The publisher ticks on its own clock; the paused clock advances it.
        tokio::time::pause();
        tokio::time::advance(NOTICE_PERIOD * 2).await;

        let (text, frame) = next_text(&mut socket).await;
        let WeavedToSigil::Notify(notify) = frame else {
            panic!("a due notice must be a notify, got {frame:?}");
        };
        assert_eq!(notify.kind, sigil_protocol::NOTIFY_LSP_EXITED);
        assert_eq!(notify.data["workspace"], "proj");
        assert_eq!(notify.data["server"], "rust-analyzer");
        assert_eq!(notify.data["reason"], "exited");
        assert!(!text.contains("\"id\""), "a notice carries no request id");

        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "r1",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000,
            )),
        )
        .await;
        let Response::Ok { id, .. } = response(next_frame(&mut socket).await) else {
            panic!("the ping must still be answered");
        };
        assert_eq!(id, "r1");
        close(&mut socket).await;
    });

    let end = drive_with(&config_for(address), backend).await;
    assert!(
        !end.reconnects(),
        "a local close is not a transport failure"
    );
    server.await.expect("server task");
}

/// A reclaimed server is announced once, on the live link, as a `notify` — and
/// the notice is not an answer: the next frame the link writes is the response
/// to a request the sigil sent.
#[tokio::test]
async fn an_idle_reclaim_sends_one_notify_frame() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let (backend, scans) = reclaim_backend(vec![reclaimed("proj", "docs", 61_000)]);

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        // Freeze time once the link is up: from here the ticker's interval is
        // what the test advances, not wall-clock time.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(61)).await;

        let (text, frame) = next_text(&mut socket).await;
        let WeavedToSigil::Notify(notify) = frame else {
            panic!("an idle reclaim must be a notify, got {frame:?}");
        };
        assert_eq!(notify.kind, NOTIFY_MCP_IDLE_STOPPED);
        assert_eq!(
            notify.data,
            serde_json::json!({ "workspace": "proj", "server": "docs", "idle_ms": 61_000 })
        );
        assert!(
            !text.contains("\"id\""),
            "a notice carries no request id: {text}"
        );

        send(
            &mut socket,
            SigilToWeaved::Request(request(
                "r1",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000,
            )),
        )
        .await;
        let Response::Ok { id, .. } = response(next_frame(&mut socket).await) else {
            panic!("the ping must still be answered");
        };
        assert_eq!(id, "r1");
        assert!(
            scans.load(std::sync::atomic::Ordering::SeqCst) >= 1,
            "the ticker scanned at least once"
        );
        close(&mut socket).await;
    });

    let mut config = config_for(address);
    config.mcp = crate::config::McpConfig { idle_ms: 60_000 };
    let end = drive_within(&config, backend, Duration::from_secs(300)).await;
    assert!(!end.reconnects(), "a replaced link is terminal");
    server.await.expect("server task");
}

/// `[mcp] idle_ms = 0` starts no ticker at all: an hour of virtual time passes
/// and the node never asks its backend to reclaim anything.
#[tokio::test]
async fn a_node_with_reclamation_off_never_scans() {
    let (listener, address) = bind().await;
    let node_id = node_id();

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        tokio::time::pause();
        // An hour is far past any threshold a wrong implementation would have
        // armed from `idle_ms = 0`.
        tokio::time::advance(Duration::from_secs(3_600)).await;
        tokio::time::sleep(Duration::from_millis(10)).await;
        close(&mut socket).await;
    });

    let (backend, scans) = reclaim_backend(vec![reclaimed("proj", "docs", 61_000)]);
    let end = drive_within(
        &config_for(address),
        backend,
        Duration::from_secs(2 * 3_600),
    )
    .await;
    assert!(!end.reconnects(), "a replaced link is terminal");
    assert_eq!(
        scans.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "reclamation is opt-in"
    );
    server.await.expect("server task");
}
