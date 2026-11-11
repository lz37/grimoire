use super::*;

#[test]
fn search_params_carry_the_workspace_budget_and_case_switch() {
    assert_eq!(
        to_json(SearchGlobParams {
            path: "/home/dev/proj".to_string(),
            pattern: "src/**/*.ts".to_string(),
            workspace: None,
            max_results: 200,
            selector: None,
        }),
        json!({
            "path": "/home/dev/proj",
            "pattern": "src/**/*.ts",
            "max_results": 200,
        })
    );
    assert_eq!(
        to_json(SearchGrepParams {
            path: "src".to_string(),
            pattern: "TODO|FIXME".to_string(),
            include: Some("*.rs".to_string()),
            workspace: Some("proj".to_string()),
            max_results: 50,
            ignore_case: Some(true),
            selector: Some(vec!["1-20".to_string()]),
        }),
        json!({
            "path": "src",
            "pattern": "TODO|FIXME",
            "include": "*.rs",
            "workspace": "proj",
            "max_results": 50,
            "ignore_case": true,
            "selector": ["1-20"],
        })
    );
    // Absent `ignore_case` means case-sensitive, and an omitted field keeps
    // the caller's JSON free of a key it never asked for.
    assert_eq!(
        to_json(SearchGrepParams {
            path: "src".to_string(),
            pattern: "todo".to_string(),
            include: None,
            workspace: None,
            max_results: 50,
            ignore_case: None,
            selector: None,
        }),
        json!({ "path": "src", "pattern": "todo", "max_results": 50 })
    );
}

#[test]
fn search_results_are_path_matches_and_line_matches() {
    assert_eq!(
        to_json(SearchGlobResult {
            path: "/home/dev/proj".to_string(),
            matches: vec![SearchPathMatch {
                path: "/home/dev/proj/src/a.ts".to_string(),
                kind: EntryKind::File,
            }],
            total: 2,
            truncated: true,
            next_selector: Some(vec!["2-2".to_string()]),
            workspace: Some("proj".to_string()),
        }),
        json!({
            "path": "/home/dev/proj",
            "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
            "total": 2,
            "truncated": true,
            "next_selector": ["2-2"],
            "workspace": "proj",
        })
    );
    assert_eq!(
        to_json(SearchGrepResult {
            path: "/home/dev/proj".to_string(),
            matches: vec![SearchLineMatch {
                path: "/home/dev/proj/src/a.ts".to_string(),
                line: 7,
                text: "  // TODO: drop this".to_string(),
            }],
            total: 1,
            truncated: false,
            next_selector: None,
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj",
            "matches": [{
                "path": "/home/dev/proj/src/a.ts",
                "line": 7,
                "text": "  // TODO: drop this",
            }],
            "total": 1,
            "truncated": false,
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
        serde_json::from_str(r#"{"path":"/tmp","pattern":"*.rs","max_results":10}"#)
            .expect("parses");
    assert_eq!(glob.workspace, None);
    assert_eq!(glob.max_results, 10);
    let grep: SearchGrepParams =
        serde_json::from_str(r#"{"path":"/tmp","pattern":"x","max_results":10}"#).expect("parses");
    assert_eq!(grep.ignore_case, None);
    assert_eq!(grep.include, None);
    assert_eq!(grep.workspace, None);
}
