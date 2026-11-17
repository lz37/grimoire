use super::*;

#[test]
fn mcp_selection_distinguishes_every_server_from_none() {
  assert_eq!(
    to_json(McpServersParams {
      workspace: Some("proj".to_string()),
      servers: None,
    }),
    json!({ "workspace": "proj" })
  );
  assert_eq!(
    to_json(McpServersParams {
      workspace: Some("proj".to_string()),
      servers: Some(Vec::new()),
    }),
    json!({ "workspace": "proj", "servers": [] })
  );
  assert_eq!(
    to_json(McpServersParams {
      workspace: Some("proj".to_string()),
      servers: Some(vec!["git".to_string(), "codegraph".to_string()]),
    }),
    json!({ "workspace": "proj", "servers": ["git", "codegraph"] })
  );
  let absent: McpServersParams =
    serde_json::from_str(r#"{"workspace":"proj"}"#).expect("servers is optional");
  assert_eq!(absent.servers, None);
  let none: McpServersParams = serde_json::from_str(r#"{"workspace":"proj","servers":[]}"#)
    .expect("an empty selection is a selection");
  assert_eq!(none.servers, Some(Vec::new()));
}

#[test]
fn mcp_lifecycle_reports_each_server_state_and_keeps_partial_success() {
  assert_eq!(
    to_json(McpLifecycleResult {
      workspace: Some("proj".to_string()),
      servers: vec![
        McpServerState {
          server: "git".to_string(),
          status: WorkspaceStatus::Running,
          error: None,
        },
        McpServerState {
          server: "codegraph".to_string(),
          status: WorkspaceStatus::Stopped,
          error: Some(ProtocolError::new(ErrorCode::UpstreamError, "spawn failed")),
        },
      ],
    }),
    json!({
        "workspace": "proj",
        "servers": [
            { "server": "git", "status": "running" },
            {
                "server": "codegraph",
                "status": "stopped",
                "error": { "code": "upstream_error", "message": "spawn failed" },
            },
        ],
    })
  );
  // A stop that leaves nothing running is a successful result, not an error.
  assert_eq!(
    to_json(McpLifecycleResult {
      workspace: Some("proj".to_string()),
      servers: Vec::new(),
    }),
    json!({ "workspace": "proj", "servers": [] })
  );
}

#[test]
fn mcp_list_projects_native_tools_into_discovery_summaries() {
  assert_eq!(
    to_json(McpServerTools {
      server: "git".to_string(),
      tools: vec![McpToolSummary {
        name: "status".to_string(),
        description: Some("Show the working tree status".to_string()),
      }],
      total: 1,
      truncated: false,
      next_selector: None,
    }),
    json!({
        "server": "git",
        "tools": [{
            "name": "status",
            "description": "Show the working tree status",
        }],
        "total": 1,
        "truncated": false,
    })
  );
  // An empty successful enumeration is a valid catalog.
  assert_eq!(
    to_json(McpListResult {
      workspace: Some("proj".to_string()),
      servers: vec![McpServerTools {
        server: "git".to_string(),
        tools: Vec::new(),
        total: 0,
        truncated: false,
        next_selector: None,
      }],
    }),
    json!({
        "workspace": "proj",
        "servers": [{
            "server": "git",
            "tools": [],
            "total": 0,
            "truncated": false,
        }],
    })
  );
}

#[test]
fn mcp_describe_and_call_name_one_tool_and_default_to_no_arguments() {
  assert_eq!(
    to_json(McpToolParams {
      workspace: Some("proj".to_string()),
      server: "git".to_string(),
      tool: "status".to_string(),
    }),
    json!({ "workspace": "proj", "server": "git", "tool": "status" })
  );
  let omitted: McpCallParams =
    serde_json::from_str(r#"{"workspace":"proj","server":"git","tool":"status"}"#)
      .expect("arguments defaults to an empty object");
  assert!(omitted.arguments.is_empty());
  assert_eq!(
    to_json(omitted),
    json!({
        "workspace": "proj",
        "server": "git",
        "tool": "status",
        "arguments": {},
    })
  );
  let mut arguments = serde_json::Map::new();
  arguments.insert("path".to_string(), json!("src"));
  arguments.insert("short".to_string(), json!(true));
  let supplied = McpCallParams {
    workspace: Some("proj".to_string()),
    server: "git".to_string(),
    tool: "status".to_string(),
    arguments,
    max_bytes: Some(4096),
  };
  assert_eq!(
    to_json(supplied.clone()),
    json!({
        "workspace": "proj",
        "server": "git",
        "tool": "status",
        "arguments": { "path": "src", "short": true },
        "max_bytes": 4096,
    })
  );
  let text = serde_json::to_string(&supplied).expect("serialises");
  assert_eq!(
    serde_json::from_str::<McpCallParams>(&text).expect("parses"),
    supplied
  );
}

#[test]
fn mcp_answers_keep_the_upstream_value_or_its_summary() {
  // An answer that fit: the upstream object is the value, unchanged.
  let fitting = McpResult {
    value: json!({ "content": [{ "type": "text", "text": "ok" }] }),
    id: None,
    facts: Facts::default(),
  };
  assert_eq!(
    to_json(fitting),
    json!({
        "value": { "content": [{ "type": "text", "text": "ok" }] },
        "facts": Facts::default(),
    })
  );

  // A stored answer: the id addresses it, and the value is the summary.
  let stored = McpResult {
    value: to_json(McpSummary {
      result: "ok\n".to_string(),
      bytes: 2,
      complete: true,
      parts: vec![FactPart {
        index: 0,
        kind: FactPartKind::Text,
        mime: None,
        bytes: 2,
        stored: true,
      }],
    }),
    id: Some("3-1k".to_string()),
    facts: Facts {
      bytes_seen: 3,
      bytes_kept: 3,
      total_lines: 1,
      source_complete: true,
      ..Facts::default()
    },
  };
  assert_eq!(
    to_json(stored),
    json!({
        "value": {
            "result": "ok\n",
            "bytes": 2,
            "complete": true,
            "parts": [{
                "index": 0,
                "kind": "text",
                "bytes": 2,
                "stored": true,
            }],
        },
        "id": "3-1k",
        "facts": {
            "bytes_seen": 3,
            "bytes_kept": 3,
            "total_lines": 1,
            "head_dropped": false,
            "partial_first_line": false,
            "source_complete": true,
        },
    })
  );
}

#[test]
fn mcp_budgets_default_to_absent_and_cross_as_one_number() {
  let omitted: McpCallParams =
    serde_json::from_str(r#"{"workspace":"proj","server":"git","tool":"status"}"#)
      .expect("max_bytes is optional");
  assert_eq!(omitted.max_bytes, None);
  assert!(
    !serde_json::to_string(&omitted)
      .expect("serialises")
      .contains("max_bytes")
  );

  assert_eq!(
    to_json(McpResourceParams {
      workspace: Some("proj".to_string()),
      server: "docs".to_string(),
      uri: "file:///srv/a.md".to_string(),
      selector: Some(vec!["2-3".to_string()]),
      max_bytes: Some(1024),
    }),
    json!({
        "workspace": "proj",
        "server": "docs",
        "uri": "file:///srv/a.md",
        "selector": ["2-3"],
        "max_bytes": 1024,
    })
  );
  let omitted: McpResourceParams =
    serde_json::from_str(r#"{"workspace":"proj","server":"docs","uri":"file:///srv/a.md"}"#)
      .expect("max_bytes is optional");
  assert_eq!(omitted.max_bytes, None);
}

#[test]
fn a_reload_wait_budget_crosses_as_its_own_field() {
  // The transport deadline carries headroom past the caller's wait, so the
  // budget is its own number: a node that read only `deadline_ms` would wait
  // longer than the caller asked for.
  assert_eq!(
    to_json(McpReloadParams {
      workspace: Some("proj".to_string()),
      servers: Some(vec!["git".to_string()]),
      timeout_ms: Some(30_000),
    }),
    json!({ "workspace": "proj", "servers": ["git"], "timeout_ms": 30_000 })
  );
  let reload: McpReloadParams =
    serde_json::from_str(r#"{"timeout_ms":250}"#).expect("a budget without a scope");
  assert_eq!(reload.timeout_ms, Some(250));
  assert_eq!(reload.workspace, None);
}

#[test]
fn an_omitted_workspace_selects_the_node_resident_scope() {
  // Every request that used to require a workspace now accepts its absence as
  // "the node-resident servers", and serialises it as no field at all.
  for params in [
    to_json(McpServersParams {
      workspace: None,
      servers: None,
    }),
    to_json(McpListParams {
      workspace: None,
      servers: None,
      selector: None,
    }),
    to_json(McpToolParams {
      workspace: None,
      server: "git".to_string(),
      tool: "status".to_string(),
    }),
    to_json(McpCallParams {
      workspace: None,
      server: "git".to_string(),
      tool: "status".to_string(),
      arguments: serde_json::Map::new(),
      max_bytes: None,
    }),
    to_json(McpResourcesParams {
      workspace: None,
      servers: None,
      selector: None,
    }),
    to_json(McpResourceParams {
      workspace: None,
      server: "docs".to_string(),
      uri: "file:///srv/a.md".to_string(),
      selector: None,
      max_bytes: None,
    }),
    to_json(McpReloadParams {
      workspace: None,
      servers: None,
      timeout_ms: None,
    }),
  ] {
    assert!(
      params.get("workspace").is_none(),
      "an absent workspace is omitted, never null: {params}"
    );
  }

  // Every one of them parses without a workspace field.
  let servers: McpServersParams = serde_json::from_str("{}").expect("no workspace");
  assert_eq!(servers.workspace, None);
  let list: McpListParams = serde_json::from_str(r#"{"selector":["1-2"]}"#).expect("no workspace");
  assert_eq!(list.workspace, None);
  let tool: McpToolParams =
    serde_json::from_str(r#"{"server":"git","tool":"status"}"#).expect("no workspace");
  assert_eq!(tool.workspace, None);
  let call: McpCallParams =
    serde_json::from_str(r#"{"server":"git","tool":"status"}"#).expect("no workspace");
  assert_eq!(call.workspace, None);
  let resources: McpResourcesParams = serde_json::from_str("{}").expect("no workspace");
  assert_eq!(resources.workspace, None);
  let resource: McpResourceParams =
    serde_json::from_str(r#"{"server":"docs","uri":"file:///srv/a.md"}"#).expect("no workspace");
  assert_eq!(resource.workspace, None);
  let reload: McpReloadParams = serde_json::from_str("{}").expect("no workspace");
  assert_eq!(reload.workspace, None);
  assert_eq!(
    reload.timeout_ms, None,
    "an absent wait budget spends the request deadline"
  );

  // A node answer omits the workspace field and stays readable by an older
  // consumer that looks for it.
  assert_eq!(
    to_json(McpListResult {
      workspace: None,
      servers: Vec::new(),
    }),
    json!({ "servers": [] })
  );
  assert_eq!(
    to_json(McpLifecycleResult {
      workspace: None,
      servers: Vec::new(),
    }),
    json!({ "servers": [] })
  );
  assert_eq!(
    to_json(McpResourcesResult {
      workspace: None,
      servers: Vec::new(),
    }),
    json!({ "servers": [] })
  );
  // A workspace answer keeps the field it always had.
  assert_eq!(
    to_json(McpListResult {
      workspace: Some("proj".to_string()),
      servers: Vec::new(),
    }),
    json!({ "workspace": "proj", "servers": [] })
  );
}
