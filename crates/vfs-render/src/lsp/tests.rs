use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  LspCodeAction, LspLocation, LspPoint, LspProgress, LspProgressKind, LspRange,
  LspServerCapabilities, LspServerStatus, LspSymbol,
};
use sigil_protocol::rpc::workspace::{WorkspaceService, WorkspaceStatus};
use vfs_core::{
  LSP_CAPABILITIES, LSP_CODE_ACTIONS_LOGICAL, LSP_DIAGNOSTICS_LOGICAL, LSP_HOVER_LOGICAL, LSP_LIST,
  LSP_REFERENCES, LSP_STATUS, LSP_SYMBOLS,
};

use super::{
  ServerActions, ServerDiagnostics, ServerHover, ServerLocations, ServerSymbols, read_actions,
  read_capabilities, read_diagnostics, read_hover, read_locations, read_servers, read_status,
  read_symbols, reply_document,
};

fn tokens(list: &[&str]) -> Vec<String> {
  list.iter().map(|token| (*token).to_string()).collect()
}

fn raw() -> Vec<String> {
  tokens(&["raw"])
}

fn location(path: &str, line: u32, column: u32) -> LspLocation {
  LspLocation {
    path: path.to_string(),
    line,
    column,
  }
}

fn point(line: u32, column: u32) -> LspPoint {
  LspPoint { line, column }
}

fn unavailable() -> ProtocolError {
  ProtocolError::new(ErrorCode::LspUnavailable, "server exited")
}

#[test]
fn locations_spell_one_table_per_server_and_a_failed_server_section() {
  let locations = [
    location("/src/a.rs", 3, 1),
    location("/src/with space/b.rs", 12, 4),
  ];
  let servers = [
    ServerLocations {
      server: "rust-analyzer",
      error: None,
      locations: &locations,
    },
    ServerLocations {
      server: "typescript-language-server",
      error: Some(&unavailable()),
      locations: &[],
    },
  ];
  let page = read_locations(&servers, &raw(), LSP_REFERENCES).expect("a page");
  assert_eq!(
    page.text,
    "## rust-analyzer (2 locations)\n\
     \n\
     | Path | Line | Column |\n\
     | --- | --- | --- |\n\
     | /src/a.rs | 3 | 1 |\n\
     | /src/with space/b.rs | 12 | 4 |\n\
     \n\
     ## typescript-language-server\n\
     \n\
     error `lsp_unavailable`: server exited"
  );
  assert_eq!(page.total_lines, 10);
  // One location is one location: the heading counts what the section holds.
  let single = [ServerLocations {
    server: "ra",
    error: None,
    locations: &[location("/src/a.rs", 1, 1)],
  }];
  let page = read_locations(&single, &raw(), LSP_REFERENCES).expect("a page");
  assert!(page.text.starts_with("## ra (1 location)"), "{}", page.text);
}

#[test]
fn an_answer_from_no_server_is_an_empty_document() {
  let page = read_locations(&[], &raw(), LSP_REFERENCES).expect("a page");
  assert_eq!(page.text, "");
  assert_eq!(page.total_lines, 0);
  assert!(!page.truncated);
}

#[test]
fn a_server_with_no_locations_still_keeps_its_place() {
  let servers = [ServerLocations {
    server: "ra",
    error: None,
    locations: &[],
  }];
  let page = read_locations(&servers, &raw(), LSP_REFERENCES).expect("a page");
  assert_eq!(
    page.text,
    "## ra (0 locations)\n\n| Path | Line | Column |\n| --- | --- | --- |"
  );
}

#[test]
fn a_diagnostic_row_names_position_severity_code_and_message() {
  let published = vec![
    json!({
        "range": { "start": { "line": 4, "character": 8 }, "end": { "line": 4, "character": 12 } },
        "severity": 1,
        "code": "E0308",
        "source": "rust-analyzer",
        "message": "mismatched types | expected `u32`",
    }),
    json!({ "message": "no range at all" }),
  ];
  let servers = [ServerDiagnostics {
    server: "ra",
    error: None,
    diagnostics: &published,
  }];
  let page = read_diagnostics(&servers, &raw(), LSP_DIAGNOSTICS_LOGICAL).expect("a page");
  assert_eq!(
    page.text,
    "## ra (2 diagnostics)\n\
     \n\
     | Line | Column | Severity | Source | Code | Message |\n\
     | --- | --- | --- | --- | --- | --- |\n\
     | 5 | 9 | error | rust-analyzer | E0308 | mismatched types &#124; expected &#96;u32&#96; |\n\
     | 0 | 0 | diagnostic |  |  | no range at all |"
  );
}

#[test]
fn symbols_keep_the_kind_number_and_an_absent_container_empty() {
  let symbols = vec![
    LspSymbol {
      name: "run".to_string(),
      kind: 12,
      container: Some("Runner".to_string()),
      path: "/src/a.rs".to_string(),
      line: 3,
      column: 1,
    },
    LspSymbol {
      name: "helper".to_string(),
      kind: 6,
      container: None,
      path: "/src/b.rs".to_string(),
      line: 9,
      column: 5,
    },
  ];
  let servers = [ServerSymbols {
    server: "ra",
    error: None,
    symbols: &symbols,
  }];
  let page = read_symbols(&servers, &raw(), LSP_SYMBOLS).expect("a page");
  assert_eq!(
    page.text,
    "## ra (2 symbols)\n\
     \n\
     | Name | Kind | Container | Path | Line | Column |\n\
     | --- | --- | --- | --- | --- | --- |\n\
     | run | 12 | Runner | /src/a.rs | 3 | 1 |\n\
     | helper | 6 |  | /src/b.rs | 9 | 5 |"
  );
}

#[test]
fn an_action_row_indexes_the_servers_own_list_and_states_what_apply_does() {
  let actions = vec![
    LspCodeAction {
      title: "Organize imports".to_string(),
      kind: Some("source.organizeImports".to_string()),
      has_edit: true,
      command: None,
      disabled: None,
    },
    LspCodeAction {
      title: "Explain".to_string(),
      kind: None,
      has_edit: false,
      command: Some("ra.explain".to_string()),
      disabled: Some("no source".to_string()),
    },
  ];
  let servers = [ServerActions {
    server: "ra",
    error: None,
    actions: &actions,
  }];
  let page = read_actions(&servers, &raw(), LSP_CODE_ACTIONS_LOGICAL).expect("a page");
  assert_eq!(
    page.text,
    "## ra (2 actions)\n\
     \n\
     | # | Title | Kind | Disabled | Edit | Command |\n\
     | --- | --- | --- | --- | --- | --- |\n\
     | 1 | Organize imports | source.organizeImports |  | edit |  |\n\
     | 2 | Explain |  | no source |  | ra.explain |"
  );
}

#[test]
fn hover_keeps_the_authored_lines_and_names_the_span_it_belongs_to() {
  let servers = [ServerHover {
    server: "ra",
    error: None,
    contents: "```rust\nfn main()\n```",
    range: Some(LspRange {
      start: point(1, 1),
      end: point(1, 4),
    }),
  }];
  let page = read_hover(&servers, "/src/a.rs", &raw(), LSP_HOVER_LOGICAL).expect("a page");
  assert_eq!(
    page.text,
    "## ra\n\n```rust\nfn main()\n```\n\nrange: `/src/a.rs`:1:1-1:4"
  );
  assert_eq!(page.total_lines, 7);
  // No range, no range block: the answer named no span of its own.
  let plain = [ServerHover {
    server: "ra",
    error: None,
    contents: "a type",
    range: None,
  }];
  let page = read_hover(&plain, "/src/a.rs", &raw(), LSP_HOVER_LOGICAL).expect("a page");
  assert_eq!(page.text, "## ra\n\na type");
  // The index keeps the authored lines exactly as the splitter always spelled
  // them: a CRLF answer loses only its terminator, blank lines stay blank,
  // and a trailing line ending adds no line of its own.
  let crlf = [ServerHover {
    server: "ra",
    error: None,
    contents: "first\r\n\r\nsecond\r\r\n",
    range: None,
  }];
  let page = read_hover(&crlf, "/src/a.rs", &raw(), LSP_HOVER_LOGICAL).expect("a page");
  assert_eq!(page.text, "## ra\n\nfirst\n\nsecond\r");
  assert_eq!(page.total_lines, 5);
}

#[test]
fn a_folded_window_numbers_the_document_and_offers_the_rest() {
  let locations = [
    location("/src/a.rs", 3, 1),
    location("/src/b.rs", 4, 2),
    location("/src/c.rs", 5, 3),
  ];
  let servers = [ServerLocations {
    server: "ra",
    error: None,
    locations: &locations,
  }];
  let page = read_locations(&servers, &tokens(&["folded:1-2"]), LSP_REFERENCES).expect("a page");
  assert_eq!(page.text, "1:## ra (3 locations)\n2:");
  assert_eq!(page.total_lines, 7);
  assert!(page.truncated);
  assert_eq!(page.next_selector, Some(tokens(&["folded:3-4"])));
  let rest = read_locations(&servers, &tokens(&["3-"]), LSP_REFERENCES).expect("a page");
  assert_eq!(
    rest.text,
    "3:| Path | Line | Column |\n\
     4:| --- | --- | --- |\n\
     5:| /src/a.rs | 3 | 1 |\n\
     6:| /src/b.rs | 4 | 2 |\n\
     7:| /src/c.rs | 5 | 3 |"
  );
  assert!(!rest.truncated);
  assert_eq!(rest.next_selector, None);
}

#[test]
fn servers_are_ordered_by_name_not_by_registration() {
  let rows = [
    WorkspaceService {
      server: "ts".to_string(),
      status: WorkspaceStatus::Stopped,
    },
    WorkspaceService {
      server: "ra".to_string(),
      status: WorkspaceStatus::Running,
    },
  ];
  let page = read_servers(&rows, &raw(), LSP_LIST).expect("a page");
  assert_eq!(
    page.text, "| Server | Status |\n| --- | --- |\n| ra | running |\n| ts | stopped |",
    "the document is the same whatever order the workspace registered its servers in"
  );
  // Nothing configured still spells the header, so a caller sees the table that
  // would hold a server rather than an unexplained empty answer.
  let empty = read_servers(&[], &raw(), LSP_LIST).expect("a page");
  assert_eq!(empty.text, "| Server | Status |\n| --- | --- |");
}

#[test]
fn the_same_answer_always_spells_the_same_bytes() {
  let locations = [location("/src/a.rs", 3, 1)];
  let build = || {
    let servers = [ServerLocations {
      server: "ra",
      error: None,
      locations: &locations,
    }];
    read_locations(&servers, &tokens(&["folded:1-2000"]), LSP_REFERENCES).expect("a page")
  };
  assert_eq!(build(), build());
}

fn status_row(server: &str, state: WorkspaceStatus, indexing: Vec<LspProgress>) -> LspServerStatus {
  LspServerStatus {
    server: server.to_string(),
    status: state,
    initialized: state == WorkspaceStatus::Running,
    indexing,
  }
}

#[test]
fn status_spells_one_row_per_server_in_name_order() {
  let rows = [
    status_row(
      "ts",
      WorkspaceStatus::Stopped,
      vec![LspProgress {
        token: json!("ts/indexing"),
        kind: LspProgressKind::Begin,
        title: Some("Indexing".to_string()),
        message: None,
        percentage: None,
      }],
    ),
    status_row("ra", WorkspaceStatus::Running, Vec::new()),
  ];
  let page = read_status(&rows, &raw(), LSP_STATUS).expect("a page");
  assert_eq!(
    page.text,
    "| Server | Status | Initialized | Indexing |\n\
     | --- | --- | --- | --- |\n\
     | ra | running | initialized |  |\n\
     | ts | stopped | not initialized | begin Indexing |"
  );
  assert_eq!(page.total_lines, 4);
}

#[test]
fn a_progress_window_spells_its_message_and_percentage() {
  let rows = [status_row(
    "ra",
    WorkspaceStatus::Running,
    vec![
      LspProgress {
        token: json!("ra/indexing"),
        kind: LspProgressKind::Report,
        title: Some("Indexing".to_string()),
        message: Some("128/256".to_string()),
        percentage: Some(50),
      },
      LspProgress {
        token: json!("ra/fetch"),
        kind: LspProgressKind::Begin,
        title: None,
        message: Some("downloading".to_string()),
        percentage: None,
      },
    ],
  )];
  let page = read_status(&rows, &raw(), LSP_STATUS).expect("a page");
  assert_eq!(
    page.text,
    "| Server | Status | Initialized | Indexing |\n\
     | --- | --- | --- | --- |\n\
     | ra | running | initialized | report Indexing: 128/256 50%, begin: downloading |"
  );
}

#[test]
fn status_without_servers_says_so() {
  let page = read_status(&[], &raw(), LSP_STATUS).expect("a page");
  assert_eq!(page.text, "No language servers.");
  assert_eq!(page.total_lines, 1);
}

#[test]
fn capabilities_spell_one_fenced_section_per_server() {
  let rows = [
    LspServerCapabilities {
      server: "ts".to_string(),
      initialized: false,
      capabilities: serde_json::Value::Null,
    },
    LspServerCapabilities {
      server: "ra".to_string(),
      initialized: true,
      capabilities: json!({ "textDocumentSync": 1, "definitionProvider": true }),
    },
  ];
  let page = read_capabilities(&rows, &raw(), LSP_CAPABILITIES).expect("a page");
  assert_eq!(
    page.text,
    "## ra (initialized)\n\
     \n\
     ```json\n\
     {\"definitionProvider\":true,\"textDocumentSync\":1}\n\
     ```\n\
     \n\
     ## ts (not initialized)\n\
     \n\
     ```json\n\
     null\n\
     ```"
  );
  assert_eq!(page.total_lines, 11);
}

#[test]
fn capabilities_without_servers_say_so() {
  let page = read_capabilities(&[], &raw(), LSP_CAPABILITIES).expect("a page");
  assert_eq!(page.text, "No language servers.");
}

#[test]
fn a_string_reply_is_the_document_itself() {
  let reply = json!("hover 你好 😀\nsecond line");
  let document = reply_document(&reply);
  assert_eq!(document, "hover 你好 😀\nsecond line");
}

#[test]
fn other_replies_are_one_deterministic_fenced_json_block() {
  assert_eq!(
    reply_document(&json!({ "b": 1, "a": [true, null] })),
    "```json\n{\n  \"a\": [\n    true,\n    null\n  ],\n  \"b\": 1\n}\n```"
  );
  // A real null answer is a fact of its own, not silence.
  assert_eq!(
    reply_document(&serde_json::Value::Null),
    "```json\nnull\n```"
  );
  assert_eq!(reply_document(&json!(7)), "```json\n7\n```");
  assert_eq!(reply_document(&json!([])), "```json\n[]\n```");
}
