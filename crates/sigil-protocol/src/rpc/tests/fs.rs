use super::*;

#[test]
fn stat_shapes_use_snake_case_and_omit_an_unknown_mtime() {
    assert_eq!(
        to_json(FsStatParams {
            path: "/home/dev/proj/src/a.ts".to_string(),
            workspace: None,
        }),
        json!({ "path": "/home/dev/proj/src/a.ts" })
    );
    assert_eq!(
        to_json(FsStatResult {
            path: "/home/dev/proj/src/a.ts".to_string(),
            kind: EntryKind::File,
            size: 42,
            version: "v1".to_string(),
            mtime_ms: None,
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj/src/a.ts",
            "kind": "file",
            "size": 42,
            "version": "v1",
        })
    );
    assert_eq!(
        to_json(FsStatResult {
            path: "/home/dev/proj".to_string(),
            kind: EntryKind::Directory,
            size: 0,
            version: "v2".to_string(),
            mtime_ms: Some(1_761_800_000_000),
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj",
            "kind": "directory",
            "size": 0,
            "version": "v2",
            "mtime_ms": 1_761_800_000_000i64,
        })
    );
    assert_eq!(to_json(EntryKind::Other), json!("other"));
}

#[test]
fn list_shapes_carry_names_kinds_and_sizes() {
    // A listing is one directory plus its immediate entries, so the params
    // are the same `workspace`/`path` pair `fs.stat` takes.
    assert_eq!(
        to_json(FsListParams {
            path: "/home/dev/proj/src".to_string(),
            workspace: None,
            selector: None,
        }),
        json!({ "path": "/home/dev/proj/src" })
    );
    assert_eq!(
        to_json(FsListParams {
            path: "src".to_string(),
            workspace: Some("proj".to_string()),
            selector: Some(vec!["10-20".to_string()]),
        }),
        json!({ "path": "src", "workspace": "proj", "selector": ["10-20"] })
    );

    // `size` is a regular file's own bytes; a directory and a link have none.
    assert_eq!(
        to_json(FsListEntry {
            name: "a.ts".to_string(),
            kind: ListEntryKind::File,
            size: Some(42),
        }),
        json!({ "name": "a.ts", "kind": "file", "size": 42 })
    );
    assert_eq!(
        to_json(FsListEntry {
            name: "src".to_string(),
            kind: ListEntryKind::Dir,
            size: None,
        }),
        json!({ "name": "src", "kind": "dir" })
    );
    // The kind is the link itself, never what it names.
    assert_eq!(to_json(ListEntryKind::Link), json!("link"));
    for kind in ListEntryKind::ALL {
        assert_eq!(to_json(kind), json!(kind.as_str()));
    }

    assert_eq!(
        to_json(FsListResult {
            path: "/home/dev/proj/src".to_string(),
            entries: vec![FsListEntry {
                name: "a.ts".to_string(),
                kind: ListEntryKind::File,
                size: Some(42),
            }],
            total: 9,
            truncated: true,
            next_selector: Some(vec!["11-20".to_string()]),
        }),
        json!({
            "path": "/home/dev/proj/src",
            "entries": [{ "name": "a.ts", "kind": "file", "size": 42 }],
            "total": 9,
            "truncated": true,
            "next_selector": ["11-20"],
        })
    );
    assert_eq!(MAX_LIST_ENTRIES, 2000);
}

#[test]
fn describe_shapes_carry_the_name_and_the_full_description() {
    assert_eq!(
        to_json(NodeDescribeParams {
            name: "win-box".to_string(),
        }),
        json!({ "name": "win-box" })
    );
    assert_eq!(
        to_json(NodeDescribeResult {
            name: "win-box".to_string(),
            description: "Two lines.\nSecond line.".to_string(),
        }),
        json!({
            "name": "win-box",
            "description": "Two lines.\nSecond line.",
        })
    );
    // An empty description is still the field: the caller distinguishes
    // "no prose" from "no answer".
    assert_eq!(
        to_json(NodeDescribeResult {
            name: "win-box".to_string(),
            description: String::new(),
        })["description"],
        json!("")
    );
}

#[test]
fn navigation_shapes_are_field_triples_with_no_address() {
    assert_eq!(
        to_json(LspPositionParams {
            workspace: "proj".to_string(),
            path: "src/a.rs".to_string(),
            line: 3,
            column: 5,
            include_declaration: None,
            selector: None,
        }),
        json!({ "workspace": "proj", "path": "src/a.rs", "line": 3, "column": 5 })
    );
    assert_eq!(
        to_json(LspPositionParams {
            workspace: "proj".to_string(),
            path: "src/a.rs".to_string(),
            line: 3,
            column: 5,
            include_declaration: Some(false),
            selector: Some(vec!["1-5".to_string()]),
        })["include_declaration"],
        json!(false)
    );
    assert_eq!(
        to_json(LspLocation {
            path: "/home/dev/proj/src/lib.rs".to_string(),
            line: 3,
            column: 1,
        }),
        json!({ "path": "/home/dev/proj/src/lib.rs", "line": 3, "column": 1 })
    );
    let locations = to_json(LspLocationsResult {
        workspace: "proj".to_string(),
        path: "/home/dev/proj/src/a.rs".to_string(),
        servers: vec![
            LspLocationsServer {
                server: "rust-analyzer".to_string(),
                locations: Vec::new(),
                total: 0,
                truncated: false,
                next_selector: None,
                error: None,
            },
            LspLocationsServer {
                server: "eslint".to_string(),
                locations: Vec::new(),
                total: 0,
                truncated: false,
                next_selector: None,
                error: Some(ProtocolError::new(ErrorCode::LspUnavailable, "exited")),
            },
        ],
    });
    // An empty answer and a failed server are different rows, never collapsed.
    assert_eq!(locations["servers"][0]["locations"], json!([]));
    assert!(locations["servers"][0].get("error").is_none());
    assert_eq!(
        locations["servers"][1]["error"]["code"],
        json!("lsp_unavailable")
    );
    assert!(!locations.to_string().contains("res://"));

    assert_eq!(
        to_json(LspHoverResult {
            workspace: "proj".to_string(),
            path: "/home/dev/proj/src/a.rs".to_string(),
            servers: vec![LspHoverServer {
                server: "rust-analyzer".to_string(),
                contents: "fn main()".to_string(),
                range: Some(LspRange {
                    start: LspPoint { line: 3, column: 1 },
                    end: LspPoint { line: 3, column: 9 },
                }),
                error: None,
            }],
            total: 1,
            truncated: false,
            next_selector: None,
        })["servers"][0],
        json!({
            "server": "rust-analyzer",
            "contents": "fn main()",
            "range": {
                "start": { "line": 3, "column": 1 },
                "end": { "line": 3, "column": 9 },
            },
        })
    );
}

#[test]
fn resource_shapes_carry_pages_templates_and_text_only() {
    assert_eq!(
        to_json(McpResourcesParams {
            workspace: "proj".to_string(),
            servers: None,
            selector: None,
        }),
        json!({ "workspace": "proj" })
    );
    assert_eq!(
        to_json(McpResourcesParams {
            workspace: "proj".to_string(),
            servers: Some(vec!["docs".to_string()]),
            selector: Some(vec!["2-2".to_string()]),
        }),
        json!({ "workspace": "proj", "servers": ["docs"], "selector": ["2-2"] })
    );
    assert_eq!(
        to_json(McpServerResources {
            server: "docs".to_string(),
            resources: vec![json!({ "uri": "file:///a", "name": "a" })],
            templates: vec![json!({ "uriTemplate": "file:///{p}", "name": "t" })],
            total: 3,
            truncated: true,
            next_selector: Some(vec!["3-3".to_string()]),
            error: None,
        }),
        json!({
            "server": "docs",
            "resources": [{ "uri": "file:///a", "name": "a" }],
            "templates": [{ "uriTemplate": "file:///{p}", "name": "t" }],
            "total": 3,
            "truncated": true,
            "next_selector": ["3-3"],
        })
    );
    assert_eq!(
        to_json(McpResourceParams {
            workspace: "proj".to_string(),
            server: "docs".to_string(),
            uri: "file:///a".to_string(),
            selector: None,
            max_bytes: None,
        }),
        json!({ "workspace": "proj", "server": "docs", "uri": "file:///a" })
    );
    // A text part carries its text; a binary part carries the placeholder and
    // never the bytes, because `text` is the only content field there is.
    assert_eq!(
        to_json(McpResourceContents {
            uri: "file:///a.png".to_string(),
            mime_type: Some("image/png".to_string()),
            text: Some("[Binary content: image/png, 24 base64 chars]".to_string()),
        }),
        json!({
            "uri": "file:///a.png",
            "mimeType": "image/png",
            "text": "[Binary content: image/png, 24 base64 chars]",
        })
    );
    assert_eq!(
        to_json(McpResourceResult {
            server: "docs".to_string(),
            contents: vec![McpResourceContents {
                uri: "file:///a".to_string(),
                mime_type: None,
                text: Some("1:hi".to_string()),
            }],
            first_line: Some(1),
            last_line: Some(1),
            total_lines: Some(1),
            truncated: false,
            next_selector: None,
        }),
        json!({
            "server": "docs",
            "contents": [{ "uri": "file:///a", "text": "1:hi" }],
            "first_line": 1,
            "last_line": 1,
            "total_lines": 1,
            "truncated": false,
        })
    );
}

#[test]
fn read_shapes_carry_the_shared_selector_and_the_page_fields() {
    assert_eq!(
        to_json(FsReadParams {
            path: "/home/dev/proj/src/a.ts".to_string(),
            selector_fallback: None,
            selector: None,
            max_bytes: None,
            workspace: None,
        }),
        json!({ "path": "/home/dev/proj/src/a.ts" })
    );
    assert_eq!(
        to_json(FsReadParams {
            path: "/home/dev/proj/src/a.ts".to_string(),
            selector_fallback: Some(":10-20".to_string()),
            selector: Some(vec!["1-5".to_string(), "raw".to_string()]),
            max_bytes: Some(4096),
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj/src/a.ts",
            "selectorFallback": ":10-20",
            "selector": ["1-5", "raw"],
            "max_bytes": 4096,
        })
    );
    assert_eq!(
        to_json(FsReadResult {
            path: "/home/dev/proj/src/a.ts".to_string(),
            text: "7:const answer = 42".to_string(),
            first_line: 1,
            last_line: 7,
            total_lines: 120,
            next_selector: Some(vec!["8-300".to_string()]),
            truncated: true,
            version: "v1".to_string(),
            resolved_as: ReadResolution::Literal,
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj/src/a.ts",
            "text": "7:const answer = 42",
            "first_line": 1,
            "last_line": 7,
            "total_lines": 120,
            "next_selector": ["8-300"],
            "truncated": true,
            "version": "v1",
            "resolved_as": "literal",
        })
    );
    assert_eq!(to_json(ReadResolution::Lines), json!("lines"));
}

#[test]
fn preconditions_are_tagged_and_optional() {
    assert_eq!(to_json(Precondition::Absent), json!({ "kind": "absent" }));
    assert_eq!(
        to_json(Precondition::Version {
            version: "v1".to_string(),
        }),
        json!({ "kind": "version", "version": "v1" })
    );
    assert_eq!(
        to_json(FsWriteParams {
            path: "/tmp/new.txt".to_string(),
            content: "hello\n".to_string(),
            precondition: None,
            workspace: None,
            format: None,
        }),
        json!({ "path": "/tmp/new.txt", "content": "hello\n" })
    );
}

#[test]
fn write_results_report_a_null_before_when_the_file_was_created() {
    assert_eq!(
        to_json(FsWriteResult {
            path: "/tmp/new.txt".to_string(),
            operation: WriteOperation::Created,
            version: "v1".to_string(),
            before: None,
            after: "hello\n".to_string(),
            workspace: None,
            lsp: Vec::new(),
            format: None,
        }),
        json!({
            "path": "/tmp/new.txt",
            "operation": "created",
            "version": "v1",
            "before": null,
            "after": "hello\n",
        })
    );
    assert_eq!(
        to_json(FsWriteResult {
            path: "/tmp/new.txt".to_string(),
            operation: WriteOperation::Updated,
            version: "v2".to_string(),
            before: Some("hi\n".to_string()),
            after: "hello\n".to_string(),
            workspace: None,
            lsp: Vec::new(),
            format: None,
        })["before"],
        json!("hi\n")
    );
}

#[test]
fn edit_shapes_carry_whole_file_before_and_after() {
    assert_eq!(
        to_json(FsEditParams {
            path: "/home/dev/proj/src/a.ts".to_string(),
            old_string: "42".to_string(),
            new_string: "43".to_string(),
            replace_all: false,
            precondition: Some(Precondition::Version {
                version: "v1".to_string(),
            }),
            workspace: None,
            format: None,
        }),
        json!({
            "path": "/home/dev/proj/src/a.ts",
            "old_string": "42",
            "new_string": "43",
            "replace_all": false,
            "precondition": { "kind": "version", "version": "v1" },
        })
    );
    assert_eq!(
        to_json(FsEditResult {
            path: "/home/dev/proj/src/a.ts".to_string(),
            version: "v2".to_string(),
            replacements: 1,
            before: "42".to_string(),
            after: "43".to_string(),
            workspace: None,
            lsp: Vec::new(),
            format: None,
        }),
        json!({
            "path": "/home/dev/proj/src/a.ts",
            "version": "v2",
            "replacements": 1,
            "before": "42",
            "after": "43",
        })
    );
}

#[test]
fn delete_shapes_report_what_left_and_what_stayed() {
    assert_eq!(MAX_DELETE_ENTRIES, 10_000);
    assert_eq!(
        to_json(FsDeleteParams {
            path: "/home/dev/proj/tmp".to_string(),
            recursive: None,
            workspace: None,
        }),
        json!({ "path": "/home/dev/proj/tmp" })
    );
    assert_eq!(
        to_json(FsDeleteParams {
            path: "tmp".to_string(),
            recursive: Some(true),
            workspace: Some("proj".to_string()),
        }),
        json!({
            "path": "tmp",
            "recursive": true,
            "workspace": "proj",
        })
    );
    assert_eq!(
        to_json(FsDeleteResult {
            path: "/home/dev/proj/tmp".to_string(),
            deleted: vec![
                DeletedEntry {
                    path: "/home/dev/proj/tmp/a.txt".to_string(),
                    kind: DeletedKind::File,
                    bytes: Some(12),
                },
                DeletedEntry {
                    path: "/home/dev/proj/tmp/link".to_string(),
                    kind: DeletedKind::Link,
                    bytes: None,
                },
                DeletedEntry {
                    path: "/home/dev/proj/tmp".to_string(),
                    kind: DeletedKind::Dir,
                    bytes: None,
                },
            ],
            count: 3,
            failed: vec![DeleteFailure {
                path: "/home/dev/proj/tmp/locked".to_string(),
                reason: "permission denied".to_string(),
            }],
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj/tmp",
            "deleted": [
                { "path": "/home/dev/proj/tmp/a.txt", "kind": "file", "bytes": 12 },
                { "path": "/home/dev/proj/tmp/link", "kind": "link" },
                { "path": "/home/dev/proj/tmp", "kind": "dir" },
            ],
            "count": 3,
            "failed": [
                {
                    "path": "/home/dev/proj/tmp/locked",
                    "reason": "permission denied",
                },
            ],
        })
    );
}

#[test]
fn delete_shapes_round_trip_through_the_wire() {
    let params = FsDeleteParams {
        path: "tmp".to_string(),
        recursive: Some(false),
        workspace: Some("proj".to_string()),
    };
    let text = serde_json::to_string(&params).expect("serialises");
    assert_eq!(
        serde_json::from_str::<FsDeleteParams>(&text).expect("parses"),
        params
    );
    // A bare request parses with every optional field absent.
    assert_eq!(
        serde_json::from_str::<FsDeleteParams>(r#"{"path":"/tmp/x"}"#).expect("parses"),
        FsDeleteParams {
            path: "/tmp/x".to_string(),
            recursive: None,
            workspace: None,
        }
    );

    let result = FsDeleteResult {
        path: "/home/dev/proj/tmp".to_string(),
        deleted: vec![DeletedEntry {
            path: "/home/dev/proj/tmp/a.txt".to_string(),
            kind: DeletedKind::File,
            bytes: Some(0),
        }],
        count: 1,
        failed: Vec::new(),
        workspace: Some("proj".to_string()),
    };
    let text = serde_json::to_string(&result).expect("serialises");
    assert_eq!(
        serde_json::from_str::<FsDeleteResult>(&text).expect("parses"),
        result
    );
}

#[test]
fn write_and_edit_carry_no_consent_field() {
    // A mutation is an ordinary write: nothing but the bytes and an optional
    // precondition travels, so an older caller's body is still exactly this.
    assert_eq!(
        to_json(FsWriteParams {
            path: "a.ts".to_string(),
            content: "x\n".to_string(),
            precondition: None,
            workspace: None,
            format: None,
        }),
        json!({ "path": "a.ts", "content": "x\n" })
    );
    assert_eq!(
        to_json(FsEditParams {
            path: "a.ts".to_string(),
            old_string: "x".to_string(),
            new_string: "y".to_string(),
            replace_all: false,
            precondition: None,
            workspace: None,
            format: None,
        }),
        json!({
            "path": "a.ts",
            "old_string": "x",
            "new_string": "y",
            "replace_all": false,
        })
    );

    // The exact key set, so a re-introduced consent field fails here.
    let written = to_json(FsWriteParams {
        path: "a.ts".to_string(),
        content: "x\n".to_string(),
        precondition: None,
        workspace: None,
        format: None,
    });
    assert_eq!(
        written.as_object().map(|map| map.len()),
        Some(2),
        "a write carries a path and its bytes only: {written}"
    );
    let result = to_json(FsWriteResult {
        path: "a.ts".to_string(),
        operation: WriteOperation::Created,
        version: "v1".to_string(),
        before: None,
        after: "x\n".to_string(),
        workspace: None,
        lsp: Vec::new(),
        format: None,
    });
    assert_eq!(
        result.as_object().map(|map| map.len()),
        Some(5),
        "a write result reports the path, the operation, both byte strings and the version"
    );
}

#[test]
fn payloads_round_trip_through_json() {
    let params = FsReadParams {
        path: "/tmp/a.txt".to_string(),
        selector_fallback: Some(":2-3".to_string()),
        selector: Some(vec!["2-3".to_string()]),
        max_bytes: Some(1024),
        workspace: Some("proj".to_string()),
    };
    let text = serde_json::to_string(&params).expect("serialises");
    assert_eq!(
        serde_json::from_str::<FsReadParams>(&text).expect("parses"),
        params
    );
    let precondition = Precondition::Version {
        version: "v9".to_string(),
    };
    let text = serde_json::to_string(&precondition).expect("serialises");
    assert_eq!(
        serde_json::from_str::<Precondition>(&text).expect("parses"),
        precondition
    );
    // The tag is the only discriminator: an unknown kind is not a precondition.
    assert!(serde_json::from_str::<Precondition>(r#"{"kind":"stale"}"#).is_err());
}

#[test]
fn enum_tables_match_their_wire_spelling() {
    for kind in EntryKind::ALL {
        assert_eq!(to_json(kind), json!(kind.as_str()));
    }
    for resolution in ReadResolution::ALL {
        assert_eq!(to_json(resolution), json!(resolution.as_str()));
    }
    for operation in WriteOperation::ALL {
        assert_eq!(to_json(operation), json!(operation.as_str()));
    }
    for shell in ShellKind::ALL {
        assert_eq!(to_json(shell), json!(shell.as_str()));
    }
    for status in WorkspaceStatus::ALL {
        assert_eq!(to_json(status), json!(status.as_str()));
    }
}
