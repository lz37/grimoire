use super::*;

#[test]
fn shell_requests_may_omit_the_shell_and_results_name_the_resolution() {
  let module = protocol_ts();
  for object in ["ShellRunParams", "ShellStartParams"] {
    let decl = declaration(&module, object);
    let (_, optional) = declared_fields(decl)
      .into_iter()
      .find(|(name, _)| name == "shell")
      .unwrap_or_else(|| panic!("{object} has no shell field"));
    assert!(optional, "{object}.shell is the node's choice when omitted");
  }
  for object in ["ShellRunResult", "ShellStartResult"] {
    let decl = declaration(&module, object);
    let (_, optional) = declared_fields(decl)
      .into_iter()
      .find(|(name, _)| name == "resolved_as")
      .unwrap_or_else(|| panic!("{object} has no resolved_as field"));
    assert!(
      !optional,
      "{object}.resolved_as is what actually ran; it is never omitted"
    );
    assert_eq!(field_type(decl, "resolved_as"), "ShellKind");
  }
}

#[test]
fn hello_result_retention_is_optional_and_typed() {
  let module = protocol_ts();
  let decl = declaration(&module, "Hello");
  let (_, optional) = declared_fields(decl)
    .into_iter()
    .find(|(name, _)| name == "result_retention")
    .unwrap_or_else(|| panic!("Hello has no result_retention field"));
  assert!(
    optional,
    "Hello.result_retention is optional for nodes that advertised none"
  );
  assert_eq!(field_type(decl, "result_retention"), "ResultRetention");

  let retention = declaration(&module, "ResultRetention");
  assert_eq!(field_type(retention, "idle_ttl_ms"), "number");
  assert_eq!(field_type(retention, "max_lifetime_ms"), "number");
}

#[test]
fn nullable_fields_are_not_optional() {
  let module = protocol_ts();
  let decl = declaration(&module, "FsWriteResult");
  let declared = declared_fields(decl)
    .into_iter()
    .find(|(name, _)| name == "before")
    .unwrap_or_else(|| panic!("FsWriteResult has no field before"));
  assert!(
    !declared.1,
    "FsWriteResult.before is sent as null, not omitted"
  );
  assert_eq!(
    field_type(decl, "before"),
    "string | null",
    "FsWriteResult.before must carry JSON null"
  );
  let before = to_json(FsWriteResult {
    path: "/home/dev/proj/src/a.ts".to_string(),
    operation: WriteOperation::Created,
    version: "v1".to_string(),
    before: None,
    after: "hello\n".to_string(),
    project_version: None,
    workspace: None,
    lsp: Vec::new(),
    format: None,
  });
  assert_eq!(before["before"], Value::Null);

  // An exit code is not nullable: a process that ended on a signal has no
  // code at all, so the field is absent rather than `null`.
  let exited = to_json(Facts {
    exit_code: Some(0),
    ..Facts::default()
  });
  assert_eq!(exited["exit_code"], Value::from(0));
  let signalled = to_json(Facts {
    signal: Some("SIGTERM".to_string()),
    ..Facts::default()
  });
  assert!(
    signalled.get("exit_code").is_none(),
    "a signal-ended command omits the code: {signalled}"
  );
  assert_eq!(signalled["signal"], "SIGTERM");
}

#[test]
fn json_passthrough_fields_stay_untyped() {
  let module = protocol_ts();
  let type_of = |object: &str, field: &str| field_type(declaration(&module, object), field);
  assert_eq!(type_of("Request", "params"), "unknown");
  assert_eq!(type_of("ProtocolError", "data"), "unknown");
  assert_eq!(type_of("LspRequestResult", "result"), "unknown");
  assert_eq!(type_of("McpServerTools", "tools"), "Array<McpToolSummary>");
  assert_eq!(type_of("McpServerResources", "resources"), "Array<unknown>");
  assert_eq!(type_of("McpServerResources", "templates"), "Array<unknown>");
  assert_eq!(
    type_of("McpCallParams", "arguments"),
    "Record<string, unknown>"
  );
  // The passthrough really is the caller's JSON, not a re-serialised shape.
  let error = ProtocolError::new(ErrorCode::Timeout, "deadline exceeded")
    .with_data(serde_json::json!({ "any": ["shape", 1, null] }));
  assert_eq!(
    to_json(&error)["data"],
    serde_json::json!({ "any": ["shape", 1, null] })
  );
  let call = McpCallParams {
    workspace: Some("proj".to_string()),
    server: "git".to_string(),
    tool: "status".to_string(),
    arguments: serde_json::Map::new(),
    max_bytes: None,
    program_bytes: None,
  };
  assert_eq!(to_json(&call)["arguments"], serde_json::json!({}));
  let tools = McpServerTools {
    server: "git".to_string(),
    tools: vec![McpToolSummary {
      name: "status".to_string(),
      description: None,
      required: None,
    }],
    total: 1,
  };
  assert_eq!(to_json(&tools)["tools"][0]["name"], "status");
}

#[test]
fn every_reload_parameter_is_emitted_optional() {
  let module = protocol_ts();
  let decl = declaration(&module, "McpReloadParams");
  assert_eq!(field_type(decl, "timeout_ms"), "number");
  assert_eq!(field_type(decl, "servers"), "Array<string>");
  // Absent is a request with no field at all, so every one of them is optional:
  // a node-resident reload omits `workspace`, and an unselected reload omits
  // `servers`.
  let fields = declared_fields(decl);
  assert_eq!(fields.len(), 3, "the reload parameters are three: {decl}");
  for (field, optional) in &fields {
    assert!(
      *optional,
      "{field} is emitted required, but a reload may omit it: {decl}"
    );
  }
}

#[test]
fn large_integers_are_typescript_numbers() {
  let module = protocol_ts();
  assert!(
    !module.contains("bigint"),
    "u64/i64 wire values are JSON numbers, not bigint"
  );
  for (object, field) in [
    ("Request", "deadline_ms"),
    ("FsStatResult", "size"),
    ("JobInfo", "started_at"),
    ("LspDiagnosticsResult", "version"),
    ("McpReloadParams", "timeout_ms"),
  ] {
    assert_eq!(
      field_type(declaration(&module, object), field),
      "number",
      "{object}.{field} must be a number"
    );
  }
  let event = to_json(WeavedToSigil::Event(Event {
    id: REQUEST_ID.to_string(),
    stream: "stdout".to_string(),
    seq: u64::MAX,
    data: String::new(),
    lost: None,
  }));
  assert!(event["seq"].is_number(), "u64 travels as a JSON number");
}

#[test]
fn program_data_keeps_complete_partial_and_limit_shapes() {
  let module = protocol_ts();
  let decl = declaration(&module, "ProgramData");
  let fields = declared_fields(decl);
  assert_eq!(field_type(decl, "status"), "ProgramStatus");
  assert_eq!(field_type(decl, "value"), "unknown");
  assert_eq!(field_type(decl, "reason"), "string");
  for (field, optional) in &fields {
    if field == "status" {
      assert!(!optional, "ProgramData.status is always sent: {decl}");
    } else {
      assert!(
        optional,
        "ProgramData.{field} is omitted when absent: {decl}"
      );
    }
  }
  assert_eq!(
    to_json(ProgramData::complete(serde_json::json!({ "ok": true }))),
    serde_json::json!({
      "status": "complete",
      "value": { "ok": true },
    })
  );
  assert_eq!(
    to_json(ProgramData::partial(
      serde_json::json!([1, 2]),
      "server_error"
    )),
    serde_json::json!({
      "status": "partial",
      "value": [1, 2],
      "reason": "server_error",
    })
  );
  assert_eq!(
    to_json(ProgramData::limit()),
    serde_json::json!({
      "status": "limit",
      "reason": "program_bytes",
    })
  );
  assert!(accepts::<ProgramData>(&serde_json::json!({
    "status": "partial",
    "value": null,
  })));
}

#[test]
fn program_and_binding_fields_are_optional_and_omitted_when_absent() {
  let module = protocol_ts();
  let samples = samples();
  for (object, field) in [
    ("ShellRunParams", "workdir"),
    ("ShellRunParams", "program_bytes"),
    ("ShellRunParams", "commands"),
    ("ShellRunParams", "fresh"),
    ("ShellRunParams", "session"),
    ("ShellRunParams", "result_submission"),
    ("ResultListParams", "submissions"),
    ("ResultListResult", "submissions"),
    ("ShellStartParams", "workdir"),
    ("ShellStartParams", "commands"),
    ("ShellRunResult", "program"),
    ("ShellRunResult", "session"),
    ("ShellState", "reset"),
    ("SearchGlobParams", "path"),
    ("SearchGlobParams", "program_bytes"),
    ("SearchGlobResult", "program"),
    ("SearchGrepParams", "path"),
    ("SearchGrepParams", "program_bytes"),
    ("SearchGrepResult", "program"),
    ("FsListParams", "program_bytes"),
    ("FsListResult", "program"),
    ("FsReadParams", "program_bytes"),
    ("FsReadResult", "program"),
    ("LspDiagnosticsParams", "program_bytes"),
    ("LspDiagnosticsResult", "program"),
    ("LspPositionParams", "program_bytes"),
    ("LspLocationsResult", "program"),
    ("LspHoverResult", "program"),
    ("LspSymbolsParams", "program_bytes"),
    ("LspSymbolsResult", "program"),
    ("LspCodeActionsParams", "program_bytes"),
    ("LspCodeActionsResult", "program"),
    ("McpCallParams", "program_bytes"),
    ("McpResourceParams", "program_bytes"),
    ("McpResult", "program"),
    ("WorkspaceInfo", "registration"),
    ("WorkspaceIdentityResult", "remote"),
    ("WorkspaceIdentityResult", "ambiguous"),
    ("WorkspaceReleaseItem", "registration"),
    ("Request", "binding"),
    ("RequestBinding", "workspace"),
    ("RequestBinding", "registration"),
    ("ProgramData", "value"),
    ("ProgramData", "reason"),
  ] {
    let sample = samples
      .iter()
      .find(|sample| sample.name == object)
      .unwrap_or_else(|| panic!("no sample for {object}"));
    let value = sample
      .json
      .get(field)
      .unwrap_or_else(|| panic!("{object}.{field} is hidden from the sample"));
    assert!(
      !value.is_null(),
      "{object}.{field} should exercise a present value: {value}"
    );
    let decl = declaration(&module, object);
    let (_, optional) = declared_fields(decl)
      .into_iter()
      .find(|(name, _)| name == field)
      .unwrap_or_else(|| panic!("{object} has no {field} field: {decl}"));
    assert!(
      optional,
      "{object}.{field} must be emitted optional: {decl}"
    );
  }

  let page = ReadPage {
    text: String::new(),
    first_line: 1,
    last_line: 0,
    total_lines: 0,
    truncated: false,
    next_selector: None,
  };
  macro_rules! assert_omitted {
    ($value:expr, $($field:literal),+) => {{
      let json = to_json($value);
      $(
        assert!(
          json.get($field).is_none(),
          "{} should be omitted when absent: {json}",
          $field
        );
      )+
    }};
  }
  assert_omitted!(
    ShellRunParams {
      handoff: false,
      description: None,
      shell: None,
      command: "true".to_string(),
      workdir: None,
      timeout_ms: 1_000,
      workspace: None,
      max_bytes: None,
      program_bytes: None,
      commands: None,
      fresh: false,
      session: None,
      result_submission: None,
    },
    "workdir",
    "program_bytes",
    "commands",
    "fresh",
    "session",
    "result_submission"
  );
  assert_omitted!(
    ShellStartParams {
      shell: None,
      command: "true".to_string(),
      workdir: None,
      workspace: None,
      description: None,
      max_bytes: None,
      commands: None,
    },
    "workdir",
    "commands"
  );
  assert_omitted!(
    ShellRunResult {
      resolved_as: ShellKind::Bash,
      tail: ShellTail {
        stdout: String::new(),
        stderr: String::new(),
      },
      id: None,
      facts: Facts::default(),
      program: None,
      session: None,
    },
    "program",
    "session"
  );
  assert_omitted!(
    ShellState {
      workdir: "/work".to_string(),
      reset: None,
    },
    "reset"
  );
  assert_omitted!(
    SearchGlobParams {
      path: None,
      pattern: "*".to_string(),
      workspace: None,
      max_results: None,
      selector: None,
      program_bytes: None,
    },
    "path",
    "program_bytes"
  );
  assert_omitted!(
    SearchGlobResult {
      path: ".".to_string(),
      matches: Vec::new(),
      total: 0,
      page: page.clone(),
      workspace: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    SearchGrepParams {
      path: None,
      pattern: "x".to_string(),
      include: None,
      workspace: None,
      mode: None,
      ignore_case: None,
      selector: None,
      program_bytes: None,
    },
    "path",
    "program_bytes"
  );
  assert_omitted!(
    SearchGrepResult {
      path: ".".to_string(),
      rows: SearchGrepRows::Content {
        matches: Vec::new()
      },
      total: 0,
      page: page.clone(),
      workspace: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    FsListParams {
      path: ".".to_string(),
      workspace: None,
      selector: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    FsListResult {
      path: ".".to_string(),
      entries: Vec::new(),
      total: 0,
      page: page.clone(),
      program: None,
    },
    "program"
  );
  assert_omitted!(
    FsReadParams {
      path: "/a".to_string(),
      selector_fallback: None,
      selector: None,
      workspace: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    FsReadResult {
      path: "/a".to_string(),
      text: String::new(),
      first_line: 1,
      last_line: 0,
      total_lines: 0,
      next_selector: None,
      truncated: false,
      version: "v1".to_string(),
      resolved_as: ReadResolution::Literal,
      workspace: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    LspDiagnosticsParams {
      path: "src/a.rs".to_string(),
      workspace: None,
      server: None,
      version: None,
      wait_ms: None,
      selector: None,
      facts: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    LspDiagnosticsResult {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      version: 1,
      page: page.clone(),
      servers: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    LspPositionParams {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      line: 1,
      column: None,
      symbol: None,
      server: None,
      include_declaration: None,
      selector: None,
      facts: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    LspLocationsResult {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      page: page.clone(),
      servers: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    LspHoverResult {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      page: page.clone(),
      servers: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    LspSymbolsParams {
      workspace: "proj".to_string(),
      path: "*".to_string(),
      server: None,
      query: None,
      selector: None,
      facts: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    LspSymbolsResult {
      workspace: "proj".to_string(),
      path: "*".to_string(),
      page: page.clone(),
      servers: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    LspCodeActionsParams {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      line: 1,
      column: Some(1),
      symbol: None,
      query: None,
      apply: None,
      selector: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    LspCodeActionsResult {
      workspace: "proj".to_string(),
      path: "src/a.rs".to_string(),
      page: page.clone(),
      applied: None,
      program: None,
    },
    "program"
  );
  assert_omitted!(
    McpCallParams {
      workspace: None,
      server: "git".to_string(),
      tool: "status".to_string(),
      arguments: serde_json::Map::new(),
      max_bytes: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    McpResourceParams {
      workspace: None,
      server: "docs".to_string(),
      uri: "file:///srv/a.md".to_string(),
      selector: None,
      program_bytes: None,
    },
    "program_bytes"
  );
  assert_omitted!(
    McpResult {
      value: serde_json::json!({}),
      id: None,
      facts: Facts::default(),
      program: None,
    },
    "program"
  );
  let mut info = workspace_info();
  info.registration = None;
  assert_omitted!(info, "registration");
  assert_omitted!(
    WorkspaceReleaseItem {
      name: "proj".to_string(),
      outcome: WorkspaceReleaseOutcome::Closed,
      holder_count: 0,
      registration: None,
      reason: None,
    },
    "registration"
  );
  assert_omitted!(
    RequestBinding {
      node_id: NODE_ID.to_string(),
      workspace: None,
      registration: None,
    },
    "workspace",
    "registration"
  );
  assert_omitted!(
    Request {
      id: REQUEST_ID.to_string(),
      method: "node.ping".to_string(),
      params: serde_json::json!({}),
      agent: None,
      session: None,
      deadline_ms: 5_000,
      binding: None,
    },
    "binding"
  );

  let opted = to_json(ShellRunParams {
    handoff: false,
    description: None,
    shell: None,
    command: "true".to_string(),
    workdir: Some("/work".to_string()),
    timeout_ms: 1_000,
    workspace: None,
    max_bytes: None,
    program_bytes: Some(65_536),
    commands: Some(ShellCommands {
      channel: "channel-1".to_string(),
      names: vec!["lookup".to_string()],
    }),
    fresh: true,
    session: None,
    result_submission: Some("0123456789abcdef0123456789abcdef".to_string()),
  });
  assert_eq!(
    opted["commands"],
    serde_json::json!({ "channel": "channel-1", "names": ["lookup"] })
  );
  assert_eq!(opted["workdir"], "/work");
  assert_eq!(opted["program_bytes"], 65_536);
  assert_eq!(opted["fresh"], true);
  assert_eq!(
    opted["result_submission"],
    "0123456789abcdef0123456789abcdef"
  );
}
