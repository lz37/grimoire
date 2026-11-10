use super::*;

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
