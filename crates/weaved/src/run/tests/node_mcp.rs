use super::*;

/// Node-resident MCP over the wire: a config file with `[mcp.servers]`, no
/// workspace anywhere, and the node's own startup attempt visible in the reload
/// answer.
///
/// The backend is built exactly as `run` builds it, so this also covers
/// `Config::load` → `NodeBackend::from_config` for the node table.
#[tokio::test]
async fn node_mcp_answers_without_a_workspace_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("wire-node-mcp");
  let path = dir.join("weaved.toml");
  std::fs::write(
    &path,
    concat!(
      "name = \"win-box\"\n",
      "sigil = \"wss://dsh.example.com/sigil\"\n",
      "\n[mcp.servers.ghost]\n",
      "command = \"weaved-no-such-mcp-binary\"\n",
      "\n[mcp.servers.off]\n",
      "command = \"never-run\"\n",
      "enabled = false\n",
    ),
  )
  .expect("write node config");
  let config = crate::config::Config::load(&path).expect("the node config loads");
  assert_eq!(config.node_mcp.len(), 2);
  let backend = Arc::new(backend_for(&config));
  // What `run` spawns at startup, awaited here so the test observes the failure.
  backend.start_resident().await;

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    // A reload of the node scope reports one state per configured server: the
    // startup failure is visible, and the disabled entry never started.
    let Response::Ok { result, .. } =
      call(&mut socket, "r1", METHOD_MCP_RELOAD, serde_json::json!({})).await
    else {
      panic!("a node reload must answer");
    };
    let reloaded: sigil_protocol::rpc::mcp::McpLifecycleResult =
      serde_json::from_value(result).expect("lifecycle shape");
    assert_eq!(reloaded.workspace, None, "a node answer names no workspace");
    assert_eq!(reloaded.servers.len(), 2);
    assert_eq!(reloaded.servers[0].server, "ghost");
    assert_eq!(reloaded.servers[0].status, WorkspaceStatus::Degraded);
    assert_eq!(
      reloaded.servers[0]
        .error
        .as_ref()
        .and_then(sigil_protocol::error::ProtocolError::reason),
      Some("mcp_start_failed"),
      "the startup failure survives to the wire"
    );
    assert_eq!(reloaded.servers[1].server, "off");
    assert_eq!(reloaded.servers[1].status, WorkspaceStatus::Stopped);

    // Selecting no server is a successful node-scope request: it needs no
    // workspace, starts nothing, and omits the workspace field.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "l1",
      METHOD_MCP_LIST,
      serde_json::json!({ "servers": [] }),
    )
    .await
    else {
      panic!("a node list must answer");
    };
    let listed: sigil_protocol::rpc::mcp::McpListResult =
      serde_json::from_value(result).expect("list shape");
    assert_eq!(listed.workspace, None);
    assert!(listed.servers.is_empty());

    // Nothing opened a workspace to get here.
    let Response::Ok { result, .. } = call(
      &mut socket,
      "w1",
      METHOD_WORKSPACE_LIST,
      serde_json::json!({}),
    )
    .await
    else {
      panic!("workspace list must answer");
    };
    let workspaces: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
    assert!(
      workspaces.workspaces.is_empty(),
      "node-resident MCP needs no workspace"
    );

    close(&mut socket).await;
  });

  // The backend under test is the one built from the config file above; the
  // link config only says where to connect.
  let end = drive_with(&config_for(address), backend).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
