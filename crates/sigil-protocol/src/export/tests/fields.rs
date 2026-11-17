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
  assert_eq!(
    type_of("LspServerDiagnostics", "diagnostics"),
    "Array<unknown>"
  );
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
  };
  assert_eq!(to_json(&call)["arguments"], serde_json::json!({}));
  let tools = McpServerTools {
    server: "git".to_string(),
    tools: vec![McpToolSummary {
      name: "status".to_string(),
      description: None,
    }],
    total: 1,
    truncated: false,
    next_selector: None,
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
