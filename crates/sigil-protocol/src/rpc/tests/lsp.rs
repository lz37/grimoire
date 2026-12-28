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
      project_version: None,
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
      project_version: None,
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
      facts: None,
      program_bytes: None,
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
      facts: Some(true),
      program_bytes: None,
    }),
    json!({
        "path": "src/a.rs",
        "workspace": "proj",
        "server": "rust-analyzer",
        "version": 3,
        "wait_ms": 2_000,
        "selector": ["1-5"],
        "facts": true,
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
      facts: None,
      program_bytes: None,
    }),
    json!({ "path": "/home/dev/proj/src/a.rs", "version": 3 })
  );
  // `selector` counts the lines of the one rendered document and there is no
  // second dialect key: `1-5` cannot mean five items anywhere in this answer.
  let profiled = to_json(LspDiagnosticsParams {
    path: "src/a.rs".to_string(),
    workspace: Some("proj".to_string()),
    server: None,
    version: None,
    wait_ms: None,
    selector: Some(vec!["raw".to_string()]),
    facts: None,
    program_bytes: None,
  });
  assert_eq!(profiled["selector"], json!(["raw"]));
  assert!(profiled.get("selector_profile").is_none());
  let params: LspDiagnosticsParams =
    serde_json::from_str(r#"{"path":"/home/dev/proj/src/a.rs"}"#).expect("parses");
  assert_eq!(params.workspace, None);
  assert_eq!(params.server, None);
  assert_eq!(params.version, None);
  assert_eq!(params.wait_ms, None);
  assert_eq!(params.selector, None);
  assert_eq!(params.facts, None);
  assert_eq!(params.program_bytes, None);
}

/// One rendered page, in the envelope every LSP read answer carries.
fn page() -> ReadPage {
  ReadPage {
    text:
      "## rust-analyzer (1 diagnostic)\n\n| Line | Column | Severity | Source | Code | Message |\n\
           | --- | --- | --- | --- | --- | --- |\n\
           | 5 | 9 | error | rust-analyzer | E0308 | mismatched types |"
        .to_string(),
    first_line: 1,
    last_line: 5,
    total_lines: 5,
    truncated: true,
    next_selector: Some(vec!["folded:6-".to_string()]),
  }
}

#[test]
fn diagnostics_result_carries_the_version_and_one_document() {
  // A server that failed is a section of the same document, not a second shape:
  // the result carries the version the sections describe and the page itself.
  let result = LspDiagnosticsResult {
    workspace: "proj".to_string(),
    path: "/home/dev/proj/src/a.rs".to_string(),
    version: 3,
    page: page(),
    servers: None,
    program: None,
  };
  assert_eq!(
    to_json(result.clone()),
    json!({
        "workspace": "proj",
        "path": "/home/dev/proj/src/a.rs",
        "version": 3,
        "page": {
            "text": "## rust-analyzer (1 diagnostic)\n\n| Line | Column | Severity | Source | Code | Message |\n\
                     | --- | --- | --- | --- | --- | --- |\n\
                     | 5 | 9 | error | rust-analyzer | E0308 | mismatched types |",
            "first_line": 1,
            "last_line": 5,
            "total_lines": 5,
            "truncated": true,
            "next_selector": ["folded:6-"],
        },
    })
  );
  // There is no second, unpaged copy of the answer on the wire.
  assert!(to_json(&result).get("servers").is_none());
  // The page survives a round trip, continuation included, and a page with no
  // continuation omits the key.
  let text = serde_json::to_string(&result).expect("serialises");
  assert_eq!(
    serde_json::from_str::<LspDiagnosticsResult>(&text).expect("parses"),
    result
  );
  let mut short = page();
  short.truncated = false;
  short.next_selector = None;
  let text = serde_json::to_string(&LspDiagnosticsResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    version: 1,
    page: short,
    servers: None,
    program: None,
  })
  .expect("serialises");
  assert!(!text.contains("next_selector"), "{text}");
  // An unpinned read has the page alone; the wire does not carry a second copy.
  assert!(!text.contains("servers"), "{text}");
}

#[test]
fn a_version_pinned_diagnostics_answer_carries_its_facts() {
  // A caller that pinned the version asked about one write's bytes, so the same
  // answers travel as facts beside the page — with no item page of their own.
  let result = LspDiagnosticsResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    version: 3,
    page: page(),
    servers: Some(vec![
      LspDiagnosticFacts {
        server: "rust-analyzer".to_string(),
        diagnostics: vec![json!({ "message": "bad", "severity": 1 })],
        error: None,
      },
      LspDiagnosticFacts {
        server: "ts".to_string(),
        diagnostics: Vec::new(),
        error: Some(ProtocolError::new(
          ErrorCode::LspUnavailable,
          "server exited",
        )),
      },
    ]),
    program: None,
  };
  let value = to_json(result.clone());
  assert_eq!(value["servers"][0]["server"], json!("rust-analyzer"));
  assert_eq!(
    value["servers"][0]["diagnostics"][0]["message"],
    json!("bad")
  );
  assert_eq!(
    value["servers"][1]["error"]["code"],
    json!("lsp_unavailable")
  );
  assert!(value["servers"][0].get("total").is_none());
  assert!(value["servers"][0].get("truncated").is_none());
  assert!(value["servers"][0].get("next_selector").is_none());
  let text = serde_json::to_string(&result).expect("serialises");
  assert_eq!(
    serde_json::from_str::<LspDiagnosticsResult>(&text).expect("parses"),
    result
  );
}

#[test]
fn every_read_result_carries_one_required_page() {
  // Locations, symbols and hover answer the same envelope; code actions add the
  // apply receipt beside it, and nothing re-introduces per-server rows.
  let locations = to_json(LspLocationsResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert_eq!(locations["page"]["total_lines"], json!(5));
  assert!(locations.get("servers").is_none());
  let symbols = to_json(LspSymbolsResult {
    workspace: "proj".to_string(),
    path: "*".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert_eq!(symbols["path"], json!("*"));
  assert!(symbols.get("servers").is_none());
  let hover = to_json(LspHoverResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert!(hover.get("servers").is_none());
  assert!(hover.get("total").is_none());
  let actions = to_json(LspCodeActionsResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    page: page(),
    applied: None,
    program: None,
  });
  assert!(actions.get("applied").is_none());
  assert!(actions.get("program").is_none());
  // An apply is a receipt about the call, carried beside — never inside — the page.
  let applied = to_json(LspCodeActionsResult {
    workspace: "proj".to_string(),
    path: "/w/a.rs".to_string(),
    page: page(),
    applied: Some(LspAppliedAction {
      server: "ra".to_string(),
      title: "Organize imports".to_string(),
      applied: true,
      edits: Vec::new(),
      operations: Vec::new(),
      command: None,
      error: None,
    }),
    program: None,
  });
  assert_eq!(applied["applied"]["applied"], json!(true));
  assert_eq!(applied["page"]["last_line"], json!(5));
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

#[test]
fn facts_opt_in_is_optional_and_its_server_facts_elide_when_absent() {
  let params: LspPositionParams =
    serde_json::from_str(r#"{"workspace":"proj","path":"src/a.rs","line":1,"column":2}"#)
      .expect("parses");
  assert_eq!(params.facts, None);
  assert_eq!(params.program_bytes, None);
  let opted: LspPositionParams = serde_json::from_str(
    r#"{"workspace":"proj","path":"src/a.rs","line":1,"column":2,"facts":true}"#,
  )
  .expect("parses");
  assert_eq!(opted.facts, Some(true));
  let diagnostics: LspDiagnosticsParams =
    serde_json::from_str(r#"{"path":"a.rs","facts":true}"#).expect("parses");
  assert_eq!(diagnostics.facts, Some(true));
  let symbols: LspSymbolsParams =
    serde_json::from_str(r#"{"workspace":"proj","path":"*","facts":true}"#).expect("parses");
  assert_eq!(symbols.facts, Some(true));

  let with_facts = to_json(LspLocationsResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    servers: Some(vec![LspServerLocations {
      server: "rust-analyzer".to_string(),
      locations: vec![LspLocation {
        path: "src/lib.rs".to_string(),
        line: 1,
        column: 5,
      }],
      error: None,
    }]),
    program: None,
  });
  assert_eq!(with_facts["servers"][0]["server"], json!("rust-analyzer"));
  assert_eq!(with_facts["servers"][0]["locations"][0]["column"], json!(5));
  assert!(with_facts["servers"][0].get("error").is_none());
  let elided = to_json(LspLocationsResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert!(elided.get("servers").is_none());
  let hover = to_json(LspHoverResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    servers: Some(vec![LspServerHover {
      server: "ra".to_string(),
      contents: "fn main".to_string(),
      range: None,
      error: None,
    }]),
    program: None,
  });
  assert_eq!(hover["servers"][0]["contents"], json!("fn main"));
  let symbols = to_json(LspSymbolsResult {
    workspace: "proj".to_string(),
    path: "*".to_string(),
    page: page(),
    servers: Some(vec![LspServerSymbols {
      server: "ra".to_string(),
      symbols: Vec::new(),
      error: Some(ProtocolError::new(
        ErrorCode::LspUnavailable,
        "server exited",
      )),
    }]),
    program: None,
  });
  assert_eq!(
    symbols["servers"][0]["error"]["code"],
    json!("lsp_unavailable")
  );
  let elided_symbols = to_json(LspSymbolsResult {
    workspace: "proj".to_string(),
    path: "*".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert!(elided_symbols.get("servers").is_none());
}

#[test]
fn program_opt_in_is_optional_and_the_reply_program_elides_when_absent() {
  let params: LspDiagnosticsParams =
    serde_json::from_str(r#"{"path":"a.rs","program_bytes":4096}"#).expect("parses");
  assert_eq!(params.program_bytes, Some(4_096));
  let positions: LspPositionParams = serde_json::from_str(
    r#"{"workspace":"proj","path":"src/a.rs","line":1,"column":2,"program_bytes":0}"#,
  )
  .expect("parses");
  assert_eq!(positions.program_bytes, Some(0));
  let symbols: LspSymbolsParams =
    serde_json::from_str(r#"{"workspace":"proj","path":"*","program_bytes":1024}"#)
      .expect("parses");
  assert_eq!(symbols.program_bytes, Some(1_024));
  let actions: LspCodeActionsParams =
    serde_json::from_str(r#"{"workspace":"proj","path":"src/a.rs","line":1,"program_bytes":2048}"#)
      .expect("parses");
  assert_eq!(actions.program_bytes, Some(2_048));

  let value = to_json(LspLocationsResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    servers: None,
    program: Some(ProgramData::complete(json!({ "servers": [] }))),
  });
  assert_eq!(value["program"]["status"], json!("complete"));
  assert_eq!(value["program"]["value"]["servers"], json!([]));
  assert!(value["program"].get("reason").is_none());
  let elided = to_json(LspLocationsResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    servers: None,
    program: None,
  });
  assert!(elided.get("program").is_none());
  let actions = to_json(LspCodeActionsResult {
    workspace: "proj".to_string(),
    path: "src/a.rs".to_string(),
    page: page(),
    applied: None,
    program: Some(ProgramData::complete(json!({
        "workspace": "proj",
        "path": "src/a.rs",
        "actions": [{ "title": "Organize imports", "has_edit": true }],
    }))),
  });
  assert_eq!(actions["program"]["status"], json!("complete"));
  assert_eq!(
    actions["program"]["value"]["actions"][0]["title"],
    json!("Organize imports")
  );
}

#[test]
fn request_result_carries_sealed_size_only_when_it_has_a_result_id() {
  let sealed = to_json(LspRequestResult {
    workspace: "proj".to_string(),
    server: "ra".to_string(),
    method: "custom/long".to_string(),
    result: json!(null),
    page: page(),
    result_id: Some("0-1".to_string()),
    result_bytes: Some(4_096),
    result_lines: Some(300),
    result_created_s: None,
  });
  assert_eq!(sealed["result_id"], json!("0-1"));
  assert_eq!(sealed["result_bytes"], json!(4_096));
  assert_eq!(sealed["result_lines"], json!(300));
  let inline = to_json(LspRequestResult {
    workspace: "proj".to_string(),
    server: "ra".to_string(),
    method: "custom/short".to_string(),
    result: json!({ "ok": true }),
    page: page(),
    result_id: None,
    result_bytes: None,
    result_lines: None,
    result_created_s: None,
  });
  assert!(inline.get("result_id").is_none());
  assert!(inline.get("result_bytes").is_none());
  assert!(inline.get("result_lines").is_none());
}

#[test]
fn a_reload_wait_budget_crosses_as_its_own_field() {
  let params = to_json(LspReloadParams {
    workspace: "proj".to_string(),
    server: Some("ra".to_string()),
    timeout_ms: Some(30_000),
  });
  assert_eq!(
    params,
    json!({ "workspace": "proj", "server": "ra", "timeout_ms": 30_000 })
  );
  let omitted: LspReloadParams =
    serde_json::from_str(r#"{"workspace":"proj"}"#).expect("a budget is optional");
  assert_eq!(omitted.timeout_ms, None);
  assert_eq!(to_json(omitted), json!({ "workspace": "proj" }));
}
