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

/// One page as every reading surface answers it.
fn page(text: &str, last: u64, total: u64) -> ReadPage {
  ReadPage {
    text: text.to_string(),
    first_line: 1,
    last_line: last,
    total_lines: total,
    truncated: false,
    next_selector: None,
  }
}

#[test]
fn mcp_list_projects_native_tools_into_discovery_summaries() {
  assert_eq!(
    to_json(McpServerTools {
      server: "git".to_string(),
      tools: vec![McpToolSummary {
        name: "status".to_string(),
        description: Some("Show the working tree status".to_string()),
        required: Some(vec!["repository".to_string()]),
      }],
      total: 1,
    }),
    json!({
        "server": "git",
        "tools": [{
            "name": "status",
            "description": "Show the working tree status",
            "required": ["repository"],
        }],
        "total": 1,
    })
  );
  // The catalog is one Markdown table, and the page carries the continuation.
  assert_eq!(
    to_json(McpListResult {
      pending_config: None,
      workspace: Some("proj".to_string()),
      servers: vec![McpServerTools {
        server: "git".to_string(),
        tools: vec![McpToolSummary {
          name: "status".to_string(),
          description: Some("Show the working tree status".to_string()),
          required: None,
        }],
        total: 1,
      }],
      page: page(
        "| Server | Tool | Description |\n\
         | --- | --- | --- |\n\
         | git | status | Show the working tree status |",
        3,
        3,
      ),
    }),
    json!({
        "workspace": "proj",
        "servers": [{
            "server": "git",
            "tools": [{
                "name": "status",
                "description": "Show the working tree status",
            }],
            "total": 1,
        }],
        "page": {
            "text": "| Server | Tool | Description |\n| --- | --- | --- |\n| git | status | Show the working tree status |",
            "first_line": 1,
            "last_line": 3,
            "total_lines": 3,
            "truncated": false,
        },
    })
  );
  // An empty successful enumeration is a valid catalog.
  assert_eq!(
    to_json(McpListResult {
      pending_config: None,
      workspace: Some("proj".to_string()),
      servers: vec![McpServerTools {
        server: "git".to_string(),
        tools: Vec::new(),
        total: 0,
      }],
      page: page("No MCP tools.", 1, 1),
    }),
    json!({
        "workspace": "proj",
        "servers": [{
            "server": "git",
            "tools": [],
            "total": 0,
        }],
        "page": {
            "text": "No MCP tools.",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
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
      selector: Some(vec!["folded:1-200".to_string()]),
    }),
    json!({
        "workspace": "proj",
        "server": "git",
        "tool": "status",
        "selector": ["folded:1-200"],
    })
  );
  // An omitted window names the default page, so the field is absent.
  let unpaged: McpToolParams =
    serde_json::from_str(r#"{"server":"git","tool":"status"}"#).expect("no selector");
  assert_eq!(unpaged.selector, None);
  assert!(
    !serde_json::to_string(&unpaged)
      .expect("serialises")
      .contains("selector")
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
    program_bytes: None,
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
    program: None,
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
      is_error: None,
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
    program: None,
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
fn mcp_call_program_data_is_opt_in_and_reports_complete_or_limit() {
  let omitted: McpCallParams =
    serde_json::from_str(r#"{"workspace":"proj","server":"git","tool":"status"}"#)
      .expect("program_bytes is optional");
  assert_eq!(omitted.program_bytes, None);
  assert!(
    !serde_json::to_string(&omitted)
      .expect("serialises")
      .contains("program_bytes"),
    "an ordinary call requests no program data"
  );

  let requested = McpCallParams {
    workspace: Some("proj".to_string()),
    server: "git".to_string(),
    tool: "status".to_string(),
    arguments: serde_json::Map::new(),
    max_bytes: None,
    program_bytes: Some(128),
  };
  assert_eq!(
    to_json(requested.clone()),
    json!({
        "workspace": "proj",
        "server": "git",
        "tool": "status",
        "arguments": {},
        "program_bytes": 128,
    })
  );
  let text = serde_json::to_string(&requested).expect("serialises");
  assert_eq!(
    serde_json::from_str::<McpCallParams>(&text).expect("parses"),
    requested
  );

  let answer = json!({
      "content": [{ "type": "text", "text": "denied" }],
      "isError": true,
  });
  let mut result = McpResult {
    value: answer.clone(),
    id: None,
    facts: Facts::default(),
    program: None,
  };
  assert!(
    to_json(result.clone()).get("program").is_none(),
    "the ordinary answer carries no program field"
  );

  result.program = Some(ProgramData::complete(answer.clone()));
  assert_eq!(
    to_json(result.clone())["program"],
    json!({ "status": "complete", "value": answer }),
    "complete program data keeps the raw upstream answer including isError"
  );

  result.program = Some(ProgramData::limit());
  let limited = to_json(result);
  assert_eq!(
    limited["program"],
    json!({ "status": "limit", "reason": "program_bytes" }),
    "an over-budget answer is a limit, never a partial or fake value"
  );
  assert_eq!(
    limited["value"]["isError"], true,
    "the envelope keeps its own trusted isError answer"
  );
}

#[test]
fn mcp_call_budget_defaults_to_absent_and_crosses_as_one_number() {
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
      program_bytes: None,
    }),
    json!({
        "workspace": "proj",
        "server": "docs",
        "uri": "file:///srv/a.md",
        "selector": ["2-3"],
    })
  );
}

#[test]
fn mcp_resource_program_data_is_opt_in_and_keeps_raw_contents() {
  let omitted: McpResourceParams =
    serde_json::from_str(r#"{"server":"docs","uri":"file:///srv/a.md"}"#)
      .expect("program_bytes is optional");
  assert_eq!(omitted.program_bytes, None);
  assert!(
    !serde_json::to_string(&omitted)
      .expect("serialises")
      .contains("program_bytes"),
    "an ordinary resource read requests no program data"
  );

  let requested = McpResourceParams {
    workspace: None,
    server: "docs".to_string(),
    uri: "file:///srv/a.md".to_string(),
    selector: Some(vec!["2-3".to_string()]),
    program_bytes: Some(4096),
  };
  assert_eq!(
    to_json(requested.clone()),
    json!({
        "server": "docs",
        "uri": "file:///srv/a.md",
        "selector": ["2-3"],
        "program_bytes": 4096,
    })
  );
  let text = serde_json::to_string(&requested).expect("serialises");
  assert_eq!(
    serde_json::from_str::<McpResourceParams>(&text).expect("parses"),
    requested
  );

  // The program value is the upstream ReadResourceResult, including both a
  // text part's bytes and a binary part's base64 payload, never the display
  // page's placeholder or a truncated page.
  let answer = json!({
      "contents": [
          { "uri": "memo://text", "mimeType": "text/plain", "text": "line one\nline two" },
          { "uri": "memo://blob", "mimeType": "image/png", "blob": "AAAABBBB" },
      ],
  });
  let mut result = McpResult {
    value: json!({
        "server": "docs",
        "contents": [
            { "uri": "memo://text", "mimeType": "text/plain" },
            { "uri": "memo://blob", "mimeType": "image/png" },
        ],
        "page": page("1:line one", 1, 2),
    }),
    id: None,
    facts: Facts::default(),
    program: None,
  };
  assert!(
    to_json(result.clone()).get("program").is_none(),
    "the ordinary resource answer carries no program field"
  );
  result.program = Some(ProgramData::complete(answer.clone()));
  assert_eq!(
    to_json(result.clone())["program"],
    json!({ "status": "complete", "value": answer }),
    "complete program data keeps the raw contents including blob and text"
  );
  result.program = Some(ProgramData::limit());
  assert_eq!(
    to_json(result)["program"],
    json!({ "status": "limit", "reason": "program_bytes" }),
    "an over-budget resource program is a limit, never a partial page"
  );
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
      selector: None,
    }),
    to_json(McpCallParams {
      workspace: None,
      server: "git".to_string(),
      tool: "status".to_string(),
      arguments: serde_json::Map::new(),
      max_bytes: None,
      program_bytes: None,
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
      program_bytes: None,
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

  // A node answer omits the workspace field and still carries the page.
  assert_eq!(
    to_json(McpListResult {
      pending_config: None,
      workspace: None,
      servers: Vec::new(),
      page: page("No MCP tools.", 1, 1),
    }),
    json!({
        "servers": [],
        "page": {
            "text": "No MCP tools.",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
    })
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
      page: page("No MCP resources.", 1, 1),
    }),
    json!({
        "servers": [],
        "page": {
            "text": "No MCP resources.",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
    })
  );
  // A workspace answer keeps the field it always had.
  assert_eq!(
    to_json(McpListResult {
      pending_config: None,
      workspace: Some("proj".to_string()),
      servers: Vec::new(),
      page: page("No MCP tools.", 1, 1),
    }),
    json!({
        "workspace": "proj",
        "servers": [],
        "page": {
            "text": "No MCP tools.",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
    })
  );
}
