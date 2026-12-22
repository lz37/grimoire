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
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped,
    "opening names the server and starts nothing"
  );
  assert_eq!(
    info.status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );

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
  let stopped: sigil_protocol::rpc::mcp::McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(
    stopped.servers[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Stopped
  );

  assert!(
    !marker.exists(),
    "no mcp method may run a configured command without a start"
  );

  // Closing the workspace forgets the name; the registry has no live state
  // left to describe.
  assert!(matches!(
    streamed(
      &backend,
      request(
        "w1",
        METHOD_WORKSPACE_CLOSE,
        serde_json::json!({ "name": info.name, "timeout_ms": 5_000 }),
        5_000,
      ),
    )
    .await,
    Terminal::Ok(_)
  ));
  assert!(backend.workspaces.identity(&info.name).is_none());
}

/// A reload validates the whole file before it mutates anything: a broken
/// `.mcp.json` fails with the configuration error and the live list is untouched.
#[tokio::test]
async fn a_reload_with_a_broken_configuration_changes_nothing() {
  let dir = temp_dir("exec-mcp-reload-invalid");
  std::fs::write(
    dir.join(".mcp.json"),
    serde_json::json!({
        "mcpServers": { "alpha": { "command": "never-run" } }
    })
    .to_string(),
  )
  .expect("write mcp config");
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let info = opened(&backend, &dir);
  assert_eq!(info.mcp.len(), 1);

  std::fs::write(
    dir.join(".mcp.json"),
    serde_json::json!({
        "mcpServers": {
            "alpha": { "command": 5 },
            "beta": { "command": "never-run" },
        }
    })
    .to_string(),
  )
  .expect("write broken mcp config");

  let terminal = streamed(
    &backend,
    request(
      "r1",
      METHOD_MCP_RELOAD,
      serde_json::json!({ "workspace": info.name }),
      5_000,
    ),
  )
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a broken configuration must fail the reload: {terminal:?}");
  };
  assert_eq!(
    error.reason(),
    Some(crate::workspace::REASON_CONFIG_INVALID),
    "the family's own configuration error, not a partial reconcile"
  );

  // The previous entry is still the workspace's, so nothing was half applied.
  let Terminal::Ok(value) = backend.execute(
    &request(
      "w1",
      METHOD_WORKSPACE_STATUS,
      serde_json::json!({ "name": info.name }),
      5_000,
    ),
    &crate::observe::Watch::default(),
  ) else {
    panic!("status must answer");
  };
  let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
  assert_eq!(
    status
      .mcp
      .iter()
      .map(|service| service.server.as_str())
      .collect::<Vec<_>>(),
    ["alpha"]
  );
}

fn node_server(name: &str, command: &str, enabled: bool) -> crate::workspace::McpServer {
  crate::workspace::McpServer {
    name: name.to_string(),
    enabled,
    transport: crate::workspace::McpTransport::Stdio,
    command: command.to_string(),
    args: Vec::new(),
    env: std::collections::BTreeMap::new(),
    cwd: None,
  }
}

#[tokio::test]
async fn mcp_without_a_workspace_answers_from_the_node_scope() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));

  // Every request that used to demand a workspace now selects the node scope.
  let Terminal::Ok(value) = streamed(
    &backend,
    request("l1", METHOD_MCP_LIST, serde_json::json!({}), 5_000),
  )
  .await
  else {
    panic!("a node list with no configured servers must succeed");
  };
  let listed: sigil_protocol::rpc::mcp::McpListResult =
    serde_json::from_value(value).expect("list shape");
  assert_eq!(listed.workspace, None, "a node answer names no workspace");
  assert!(listed.servers.is_empty());

  let Terminal::Ok(value) = streamed(
    &backend,
    request("s1", METHOD_MCP_START, serde_json::json!({}), 5_000),
  )
  .await
  else {
    panic!("a node start with no configured servers must succeed");
  };
  let lifecycle: sigil_protocol::rpc::mcp::McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(lifecycle.workspace, None);
  assert!(lifecycle.servers.is_empty());

  let Terminal::Ok(value) = streamed(
    &backend,
    request("r1", METHOD_MCP_RELOAD, serde_json::json!({}), 5_000),
  )
  .await
  else {
    panic!("a node reload with no config file must succeed");
  };
  let lifecycle: sigil_protocol::rpc::mcp::McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(lifecycle.workspace, None);
  assert!(lifecycle.servers.is_empty());

  // A node-scope miss is a configuration refusal, never `ws_unknown` or a
  // missing-workspace error.
  let Terminal::Err(error) = streamed(
    &backend,
    request(
      "d1",
      METHOD_MCP_DESCRIBE,
      serde_json::json!({ "server": "git", "tool": "status" }),
      5_000,
    ),
  )
  .await
  else {
    panic!("an unknown node server must be refused");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  let data = error.data.expect("structured data");
  assert_eq!(data["scope"], "node");
  assert!(
    data.get("workspace").is_none(),
    "a node refusal names no workspace: {data}"
  );
  assert_eq!(data["known"], serde_json::json!([]));
}

#[tokio::test]
async fn a_node_server_that_cannot_start_is_reported_without_stopping_the_node() {
  let backend = NodeBackend::with_node_mcp(
    Arc::new(Shells::detect()),
    None,
    vec![node_server("ghost", "weaved-no-such-mcp-binary", true)],
  );

  // Startup attempts every enabled server; one failure is recorded, not fatal.
  backend.start_resident().await;
  assert!(matches!(
    backend.execute(
      &request("p1", METHOD_NODE_PING, serde_json::json!({}), 5_000),
      &crate::observe::Watch::default()
    ),
    Terminal::Ok(_)
  ));

  // The retained failure is what a reload of the node scope reports: the same
  // per-server state a workspace reload answers with.
  let Terminal::Ok(value) = streamed(
    &backend,
    request("r1", METHOD_MCP_RELOAD, serde_json::json!({}), 5_000),
  )
  .await
  else {
    panic!("a node reload must settle");
  };
  let lifecycle: sigil_protocol::rpc::mcp::McpLifecycleResult =
    serde_json::from_value(value).expect("lifecycle shape");
  assert_eq!(lifecycle.workspace, None);
  assert_eq!(lifecycle.servers[0].server, "ghost");
  assert_eq!(
    lifecycle.servers[0].status,
    sigil_protocol::rpc::workspace::WorkspaceStatus::Degraded
  );
  assert_eq!(
    lifecycle.servers[0]
      .error
      .as_ref()
      .and_then(sigil_protocol::error::ProtocolError::reason),
    Some("mcp_start_failed"),
    "the startup failure is visible, not silently dropped"
  );

  // `mcp.list` is the other status surface: a node scope has no workspace
  // record to report `degraded`, so the refusal carries the same retained
  // reason instead of a generic "not running".
  let Terminal::Err(error) = streamed(
    &backend,
    request(
      "l1",
      METHOD_MCP_LIST,
      serde_json::json!({ "servers": ["ghost"] }),
      5_000,
    ),
  )
  .await
  else {
    panic!("a server that never started cannot be listed");
  };
  assert_eq!(error.code.as_str(), "mcp_unavailable");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "mcp_start_failed");
  assert_eq!(data["scope"], "node");
  assert_eq!(data["server"], "ghost");
}
