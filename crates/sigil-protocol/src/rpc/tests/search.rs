use super::*;

/// One wire page for the assertions below: the search tests check the envelope
/// and the row union, not the layout the renderer's own test owns.
fn page() -> ReadPage {
  ReadPage {
    text: "1:| /w/a.rs | file |".to_string(),
    first_line: 1,
    last_line: 1,
    total_lines: 1,
    truncated: false,
    next_selector: None,
  }
}

#[test]
fn search_params_carry_the_workspace_scan_bound_and_case_switch() {
  assert_eq!(
    to_json(SearchGlobParams {
      path: "/home/dev/proj".to_string(),
      pattern: "src/**/*.ts".to_string(),
      workspace: None,
      max_results: Some(200),
      selector: None,
    }),
    json!({
        "path": "/home/dev/proj",
        "pattern": "src/**/*.ts",
        "max_results": 200,
    })
  );
  // An absent bound keeps every match, so the key is not written at all.
  assert_eq!(
    to_json(SearchGlobParams {
      path: "/home/dev/proj".to_string(),
      pattern: "*.rs".to_string(),
      workspace: None,
      max_results: None,
      selector: Some(vec!["folded:1-200".to_string()]),
    }),
    json!({
        "path": "/home/dev/proj",
        "pattern": "*.rs",
        "selector": ["folded:1-200"],
    })
  );
  assert_eq!(
    to_json(SearchGrepParams {
      path: "src".to_string(),
      pattern: "TODO|FIXME".to_string(),
      include: Some("*.rs".to_string()),
      workspace: Some("proj".to_string()),
      mode: Some(GrepMode::Count),
      ignore_case: Some(true),
      selector: Some(vec!["1-20".to_string()]),
    }),
    json!({
        "path": "src",
        "pattern": "TODO|FIXME",
        "include": "*.rs",
        "workspace": "proj",
        "mode": "count",
        "ignore_case": true,
        "selector": ["1-20"],
    })
  );
  // `content` is the default mode, so it stays off the wire.
  assert_eq!(
    to_json(SearchGrepParams {
      path: "src".to_string(),
      pattern: "todo".to_string(),
      include: None,
      workspace: None,
      mode: None,
      ignore_case: None,
      selector: None,
    }),
    json!({ "path": "src", "pattern": "todo" })
  );
  for mode in GrepMode::ALL {
    assert_eq!(to_json(mode), json!(mode.as_str()));
  }
  assert_eq!(GrepMode::default(), GrepMode::Content);
}

#[test]
fn search_results_carry_one_page_and_the_rows_it_served() {
  assert_eq!(
    to_json(SearchGlobResult {
      path: "/home/dev/proj".to_string(),
      matches: vec![SearchPathMatch {
        path: "/home/dev/proj/src/a.ts".to_string(),
        kind: EntryKind::File,
      }],
      total: 2,
      page: page(),
      workspace: Some("proj".to_string()),
    }),
    json!({
        "path": "/home/dev/proj",
        "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
        "total": 2,
        "page": {
            "text": "1:| /w/a.rs | file |",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
        "workspace": "proj",
    })
  );
  // A content answer is tagged by its mode and carries the lines it served.
  assert_eq!(
    to_json(SearchGrepResult {
      path: "/home/dev/proj".to_string(),
      rows: SearchGrepRows::Content {
        matches: vec![SearchLineMatch {
          path: "/home/dev/proj/src/a.ts".to_string(),
          line: 7,
          text: "  // TODO: drop this".to_string(),
        }],
      },
      total: 1,
      page: page(),
      workspace: None,
    }),
    json!({
        "path": "/home/dev/proj",
        "rows": {
            "mode": "content",
            "matches": [{
                "path": "/home/dev/proj/src/a.ts",
                "line": 7,
                "text": "  // TODO: drop this",
            }],
        },
        "total": 1,
        "page": {
            "text": "1:| /w/a.rs | file |",
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        },
    })
  );
  // A count answer carries per-file counts and no line text at all.
  assert_eq!(
    to_json(SearchGrepResult {
      path: "/home/dev/proj".to_string(),
      rows: SearchGrepRows::Count {
        counts: vec![SearchFileCount {
          path: "/home/dev/proj/src/a.ts".to_string(),
          count: 12,
        }],
      },
      total: 1,
      page: page(),
      workspace: None,
    })["rows"],
    json!({
        "mode": "count",
        "counts": [{ "path": "/home/dev/proj/src/a.ts", "count": 12 }],
    })
  );
  // `text` is the line itself: a CRLF file's `\r` is stripped by the node and
  // never reaches the wire.
  let line: SearchLineMatch =
    serde_json::from_str(r#"{"path":"/work/crlf.txt","line":2,"text":"two"}"#).expect("parses");
  assert_eq!(line.text, "two");
  assert_eq!(
    to_json(line),
    json!({ "path": "/work/crlf.txt", "line": 2, "text": "two" })
  );
}

#[test]
fn search_params_parse_without_the_optional_keys() {
  let glob: SearchGlobParams =
    serde_json::from_str(r#"{"path":"/tmp","pattern":"*.rs","max_results":10}"#).expect("parses");
  assert_eq!(glob.workspace, None);
  assert_eq!(glob.max_results, Some(10));
  let unbounded: SearchGlobParams =
    serde_json::from_str(r#"{"path":"/tmp","pattern":"*.rs"}"#).expect("parses");
  assert_eq!(
    unbounded.max_results, None,
    "an absent bound keeps every match"
  );

  let grep: SearchGrepParams =
    serde_json::from_str(r#"{"path":"/tmp","pattern":"x"}"#).expect("parses");
  assert_eq!(grep.ignore_case, None);
  assert_eq!(grep.include, None);
  assert_eq!(grep.workspace, None);
  assert_eq!(grep.mode, None, "an absent mode is the content document");
  assert_eq!(grep.selector, None);
}
