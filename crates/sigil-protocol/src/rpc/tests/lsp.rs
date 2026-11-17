use super::*;

#[test]
fn write_and_edit_receipts_list_every_server_that_took_the_version() {
  // An M1 result is unchanged on the wire: no receipt, no key at all.
  assert_eq!(
    to_json(FsWriteResult {
      path: "src/a.ts".to_string(),
      operation: WriteOperation::Updated,
      version: "v2".to_string(),
      before: Some("hi\n".to_string()),
      after: "hello\n".to_string(),
      workspace: Some("proj".to_string()),
      lsp: Vec::new(),
      format: None,
    }),
    json!({
        "path": "src/a.ts",
        "operation": "updated",
        "version": "v2",
        "before": "hi\n",
        "after": "hello\n",
        "workspace": "proj",
    })
  );
  // Two servers accepted the edit, so both are named and both receipts
  // carry the one document version the write produced.
  assert_eq!(
    to_json(FsEditResult {
      path: "src/a.ts".to_string(),
      version: "v2".to_string(),
      replacements: 1,
      before: "42".to_string(),
      after: "43".to_string(),
      workspace: Some("proj".to_string()),
      lsp: vec![
        LspSync {
          server: "rust-analyzer".to_string(),
          version: 3,
        },
        LspSync {
          server: "typescript-language-server".to_string(),
          version: 3,
        },
      ],
      format: None,
    }),
    json!({
        "path": "src/a.ts",
        "version": "v2",
        "replacements": 1,
        "before": "42",
        "after": "43",
        "workspace": "proj",
        "lsp": [
            { "server": "rust-analyzer", "version": 3 },
            { "server": "typescript-language-server", "version": 3 },
        ],
    })
  );
  // A result without receipts and one with an explicit empty list both
  // parse into the current type, so an older node or an older caller is
  // never the reason a receipt is missing.
  let legacy: FsWriteResult = serde_json::from_str(
    r#"{"path":"a.ts","operation":"created","version":"v1",
            "before":null,"after":"x\n"}"#,
  )
  .expect("parses");
  assert!(legacy.lsp.is_empty());
  let explicit: FsWriteResult = serde_json::from_str(
    r#"{"path":"a.ts","operation":"created","version":"v1",
            "before":null,"after":"x\n","lsp":[]}"#,
  )
  .expect("parses");
  assert!(explicit.lsp.is_empty());
  let tagged: FsWriteResult = serde_json::from_str(
    r#"{"path":"a.ts","operation":"updated","version":"v2",
            "before":"x\n","after":"y\n",
            "lsp":[{"server":"rust-analyzer","version":7},
                    {"server":"typescript-language-server","version":7}]}"#,
  )
  .expect("parses");
  assert_eq!(
    tagged.lsp,
    vec![
      LspSync {
        server: "rust-analyzer".to_string(),
        version: 7,
      },
      LspSync {
        server: "typescript-language-server".to_string(),
        version: 7,
      },
    ]
  );
}

#[test]
fn formatting_is_an_optional_request_and_an_optional_report() {
  // Asking for formatting is one extra key; not asking keeps the old body.
  assert_eq!(
    to_json(FsWriteParams {
      path: "a.ts".to_string(),
      content: "let x=1\n".to_string(),
      precondition: None,
      workspace: None,
      format: Some(true),
    }),
    json!({ "path": "a.ts", "content": "let x=1\n", "format": true })
  );
  assert_eq!(
    to_json(FsEditParams {
      path: "a.ts".to_string(),
      old_string: "1".to_string(),
      new_string: "2".to_string(),
      replace_all: false,
      precondition: None,
      workspace: None,
      format: None,
    }),
    json!({
        "path": "a.ts",
        "old_string": "1",
        "new_string": "2",
        "replace_all": false,
    })
  );

  // A pass that changed the bytes names its server and its status.
  assert_eq!(
    to_json(FsWriteResult {
      path: "a.ts".to_string(),
      operation: WriteOperation::Updated,
      version: "v2".to_string(),
      before: Some("let x=1\n".to_string()),
      after: "let x = 1\n".to_string(),
      workspace: Some("proj".to_string()),
      lsp: Vec::new(),
      format: Some(LspFormat {
        server: "typescript-language-server".to_string(),
        status: FormatStatus::Formatted,
        error: None,
      }),
    })["format"],
    json!({ "server": "typescript-language-server", "status": "formatted" })
  );

  // A failed pass keeps the server that failed and carries its error.
  let failed = to_json(FsEditResult {
    path: "a.rs".to_string(),
    version: "v3".to_string(),
    replacements: 1,
    before: "fn  main() {}\n".to_string(),
    after: "fn main() {}\n".to_string(),
    workspace: Some("proj".to_string()),
    lsp: vec![LspSync {
      server: "rust-analyzer".to_string(),
      version: 4,
    }],
    format: Some(LspFormat {
      server: "rust-analyzer".to_string(),
      status: FormatStatus::Failed,
      error: Some(ProtocolError::upstream(
        "lsp_format_failed",
        "the formatter answered an error",
      )),
    }),
  });
  assert_eq!(failed["format"]["status"], json!("failed"));
  assert_eq!(failed["format"]["server"], json!("rust-analyzer"));
  assert_eq!(
    failed["format"]["error"]["code"],
    json!("upstream_error"),
    "a formatting failure is the node's own report, not a second write outcome"
  );
  assert_eq!(failed["after"], json!("fn main() {}\n"));

  // Both statuses are exhaustive, and each has one wire spelling.
  for status in FormatStatus::ALL {
    assert_eq!(to_json(status), json!(status.as_str()));
    assert!(
      matches!(
        status,
        FormatStatus::Formatted | FormatStatus::Unchanged | FormatStatus::Failed
      ),
      "every status is covered"
    );
  }

  // An older node's result parses into this type with no formatting report,
  // and an older caller's params parse with no request.
  let unformatted: FsWriteResult = serde_json::from_str(
    r#"{"path":"a.ts","operation":"created","version":"v1",
            "before":null,"after":"x\n"}"#,
  )
  .expect("parses");
  assert_eq!(unformatted.format, None);
  let plain: FsEditParams = serde_json::from_str(
    r#"{"path":"a.ts","old_string":"1","new_string":"2","replace_all":false}"#,
  )
  .expect("parses");
  assert_eq!(plain.format, None);
  let asked: FsEditParams = serde_json::from_str(
    r#"{"path":"a.ts","old_string":"1","new_string":"2","replace_all":false,"format":true}"#,
  )
  .expect("parses");
  assert_eq!(asked.format, Some(true));
}

#[test]
fn diagnostics_params_bind_a_workspace_or_an_absolute_path() {
  // No workspace: `path` is the target-native absolute path, exactly as in
  // `fs.write`, and every optional key stays off the wire.
  assert_eq!(
    to_json(LspDiagnosticsParams {
      path: "/home/dev/proj/src/a.rs".to_string(),
      workspace: None,
      server: None,
      version: None,
      wait_ms: None,
      selector: None,
      selector_profile: None,
    }),
    json!({ "path": "/home/dev/proj/src/a.rs" })
  );
  assert_eq!(
    to_json(LspDiagnosticsParams {
      path: "src/a.rs".to_string(),
      workspace: Some("proj".to_string()),
      server: Some("rust-analyzer".to_string()),
      version: Some(3),
      wait_ms: Some(2_000),
      selector: Some(vec!["1-5".to_string()]),
      selector_profile: Some(SelectorProfile::Logical),
    }),
    json!({
        "path": "src/a.rs",
        "workspace": "proj",
        "server": "rust-analyzer",
        "version": 3,
        "wait_ms": 2_000,
        "selector": ["1-5"],
        "selector_profile": "logical",
    })
  );
  // Naming a server and a version narrows the wait to that pair; either may
  // stand alone, and the wait is a budget on the publish, not the call
  // deadline. Absent `server` asks every server tracking this document.
  assert_eq!(
    to_json(LspDiagnosticsParams {
      path: "/home/dev/proj/src/a.rs".to_string(),
      workspace: None,
      server: None,
      version: Some(3),
      wait_ms: None,
      selector: None,
      selector_profile: None,
    }),
    json!({ "path": "/home/dev/proj/src/a.rs", "version": 3 })
  );
  let params: LspDiagnosticsParams =
    serde_json::from_str(r#"{"path":"/home/dev/proj/src/a.rs"}"#).expect("parses");
  assert_eq!(params.workspace, None);
  assert_eq!(params.server, None);
  assert_eq!(params.version, None);
  assert_eq!(params.wait_ms, None);
}

#[test]
fn diagnostics_result_answers_per_server_and_keeps_partial_success() {
  let published = json!({
      "range": {
          "start": { "line": 4, "character": 8 },
          "end": { "line": 4, "character": 12 },
      },
      "severity": 1,
      "code": "E0308",
      "source": "rust-analyzer",
      "message": "mismatched types",
      "data": { "rendered": "expected `u32`, found `&str`" },
  });
  // One server published for the version; the other had nothing to say and
  // failed on its own. The call still succeeds and both answers are visible.
  let result = LspDiagnosticsResult {
    workspace: "proj".to_string(),
    path: "/home/dev/proj/src/a.rs".to_string(),
    version: 3,
    servers: vec![
      LspServerDiagnostics {
        server: "rust-analyzer".to_string(),
        diagnostics: vec![published.clone()],
        total: 1,
        truncated: false,
        next_selector: None,
        error: None,
      },
      LspServerDiagnostics {
        server: "typescript-language-server".to_string(),
        diagnostics: Vec::new(),
        total: 0,
        truncated: false,
        next_selector: None,
        error: Some(ProtocolError::new(
          ErrorCode::LspUnavailable,
          "server exited",
        )),
      },
    ],
    page: None,
  };
  assert_eq!(
    to_json(result.clone()),
    json!({
        "workspace": "proj",
        "path": "/home/dev/proj/src/a.rs",
        "version": 3,
        "servers": [
            {
                "server": "rust-analyzer",
                "diagnostics": [published],
                "total": 1,
                "truncated": false,
            },
            {
                "server": "typescript-language-server",
                "diagnostics": [],
                "total": 0,
                "truncated": false,
                "error": { "code": "lsp_unavailable", "message": "server exited" },
            },
        ],
    })
  );
  // The document version every entry describes travels with the result, so a
  // caller that waited on receipts can tell whether the wait was satisfied.
  let text = serde_json::to_string(&result).expect("serialises");
  assert_eq!(
    serde_json::from_str::<LspDiagnosticsResult>(&text).expect("parses"),
    result
  );
  // An empty answer with no matching server is valid, and a diagnostic field
  // this crate does not know survives the round trip unchanged.
  let none: LspDiagnosticsResult =
    serde_json::from_str(r#"{"workspace":"proj","path":"/w/a.rs","version":1,"servers":[]}"#)
      .expect("parses");
  assert!(none.servers.is_empty());
  let unknown_field: LspDiagnosticsResult = serde_json::from_str(
    r#"{"workspace":"proj","path":"/w/a.rs","version":1,
            "servers":[{"server":"rust-analyzer",
                        "diagnostics":[{"futureField":{"kept":true}}]}]}"#,
  )
  .expect("parses");
  assert_eq!(
    unknown_field.servers[0].diagnostics[0],
    json!({ "futureField": { "kept": true } })
  );
  assert_eq!(unknown_field.servers[0].error, None);
}

#[test]
fn a_logical_profile_answers_one_text_page_and_no_rows() {
  // The rendered document is the answer: `servers` stays an empty list so a
  // caller cannot read a second, unpaged copy of what the page already holds.
  let result = LspDiagnosticsResult {
    workspace: "proj".to_string(),
    path: "/home/dev/proj/src/a.rs".to_string(),
    version: 3,
    servers: Vec::new(),
    page: Some(LspSelectorPage {
      text: "1:== rust-analyzer (1 diagnostics)\n2:1:9 error E0308 mismatched types".to_string(),
      first_line: 1,
      last_line: 2,
      total_lines: 2,
      truncated: false,
      next_selector: Some(vec!["folded:3-".to_string()]),
    }),
  };
  assert_eq!(
    to_json(result.clone()),
    json!({
        "workspace": "proj",
        "path": "/home/dev/proj/src/a.rs",
        "version": 3,
        "servers": [],
        "page": {
            "text": "1:== rust-analyzer (1 diagnostics)\n2:1:9 error E0308 mismatched types",
            "first_line": 1,
            "last_line": 2,
            "total_lines": 2,
            "truncated": false,
            "next_selector": ["folded:3-"],
        },
    })
  );
  // The page survives a round trip, continuation included.
  let text = serde_json::to_string(&result).expect("serialises");
  assert_eq!(
    serde_json::from_str::<LspDiagnosticsResult>(&text).expect("parses"),
    result
  );
}

#[test]
fn a_raw_request_payload_tells_absent_from_explicit_null() {
  // Absent: the node builds the method's parameters from `path`, `line` and
  // `query`, so nothing about them is on the wire.
  let absent: LspRequestParams =
    serde_json::from_str(r#"{"workspace":"proj","method":"workspace/symbol","query":"x"}"#)
      .expect("parses");
  assert_eq!(absent.payload, None);
  assert_eq!(
    to_json(&absent),
    json!({ "workspace": "proj", "method": "workspace/symbol", "query": "x" }),
    "an absent payload stays absent on the way out"
  );

  // Explicit `null`: the caller named the parameters, and they are `null`, which
  // reaches the server as `params: null`.
  let null: LspRequestParams =
    serde_json::from_str(r#"{"workspace":"proj","method":"workspace/symbol","payload":null}"#)
      .expect("parses");
  assert_eq!(null.payload, Some(serde_json::Value::Null));
  assert_eq!(
    to_json(&null)["payload"],
    json!(null),
    "an explicit null is a payload, not a missing one"
  );

  // Any other JSON value is that value, and the difference survives a round trip.
  let object: LspRequestParams = serde_json::from_str(
    r#"{"workspace":"proj","method":"workspace/symbol","payload":{"query":"x"}}"#,
  )
  .expect("parses");
  assert_eq!(object.payload, Some(json!({ "query": "x" })));
  let text = serde_json::to_string(&null).expect("serialises");
  assert_eq!(
    serde_json::from_str::<LspRequestParams>(&text).expect("parses"),
    null
  );
}
