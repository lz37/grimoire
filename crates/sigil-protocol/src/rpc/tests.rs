use serde_json::json;

use super::*;
use crate::error::{ErrorCode, ProtocolError};

fn to_json<T: Serialize>(value: T) -> serde_json::Value {
    serde_json::to_value(value).expect("sample serialises")
}

#[test]
fn method_names_are_the_frozen_rpc_surface() {
    assert_eq!(METHOD_NODE_PING, "node.ping");
    assert_eq!(METHOD_FS_STAT, "fs.stat");
    assert_eq!(METHOD_FS_READ, "fs.read");
    assert_eq!(METHOD_FS_WRITE, "fs.write");
    assert_eq!(METHOD_FS_EDIT, "fs.edit");
    assert_eq!(METHOD_FS_DELETE, "fs.delete");
    assert_eq!(METHOD_SHELL_RUN, "shell.run");
    assert_eq!(METHOD_WORKSPACE_OPEN, "workspace.open");
    assert_eq!(METHOD_WORKSPACE_CLOSE, "workspace.close");
    assert_eq!(METHOD_WORKSPACE_RELOAD, "workspace.reload");
    assert_eq!(METHOD_WORKSPACE_STATUS, "workspace.status");
    assert_eq!(METHOD_WORKSPACE_LIST, "workspace.list");
    assert_eq!(METHOD_SEARCH_GLOB, "search.glob");
    assert_eq!(METHOD_SEARCH_GREP, "search.grep");
    assert_eq!(METHOD_LSP_DIAGNOSTICS, "lsp.diagnostics");
    assert_eq!(METHOD_MCP_START, "mcp.start");
    assert_eq!(METHOD_MCP_STOP, "mcp.stop");
    assert_eq!(METHOD_MCP_RESTART, "mcp.restart");
    assert_eq!(METHOD_MCP_LIST, "mcp.list");
    assert_eq!(METHOD_MCP_DESCRIBE, "mcp.describe");
    assert_eq!(METHOD_MCP_CALL, "mcp.call");
    assert_eq!(MAX_SEARCH_RESULTS, 1_000);
}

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
        }),
        json!({ "path": "/home/dev/proj/src" })
    );
    assert_eq!(
        to_json(FsListParams {
            path: "src".to_string(),
            workspace: Some("proj".to_string()),
        }),
        json!({ "path": "src", "workspace": "proj" })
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
        }),
        json!({
            "path": "/home/dev/proj/src",
            "entries": [{ "name": "a.ts", "kind": "file", "size": 42 }],
            "total": 9,
            "truncated": true,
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
                error: None,
            },
            LspLocationsServer {
                server: "eslint".to_string(),
                locations: Vec::new(),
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
            cursor: None,
        }),
        json!({ "workspace": "proj" })
    );
    assert_eq!(
        to_json(McpResourcesParams {
            workspace: "proj".to_string(),
            servers: Some(vec!["docs".to_string()]),
            cursor: Some("page-2".to_string()),
        }),
        json!({ "workspace": "proj", "servers": ["docs"], "cursor": "page-2" })
    );
    assert_eq!(
        to_json(McpServerResources {
            server: "docs".to_string(),
            resources: vec![json!({ "uri": "file:///a", "name": "a" })],
            templates: vec![json!({ "uriTemplate": "file:///{p}", "name": "t" })],
            next_cursor: Some("page-3".to_string()),
            error: None,
        }),
        json!({
            "server": "docs",
            "resources": [{ "uri": "file:///a", "name": "a" }],
            "templates": [{ "uriTemplate": "file:///{p}", "name": "t" }],
            "next_cursor": "page-3",
        })
    );
    assert_eq!(
        to_json(McpResourceParams {
            workspace: "proj".to_string(),
            server: "docs".to_string(),
            uri: "file:///a".to_string(),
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
                text: Some("hi".to_string()),
            }],
        }),
        json!({
            "server": "docs",
            "contents": [{ "uri": "file:///a", "text": "hi" }],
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
fn shell_shapes_carry_a_tail_facts_and_an_optional_id() {
    assert_eq!(
        to_json(ShellRunParams {
            shell: Some(ShellKind::Bash),
            command: "pnpm build".to_string(),
            workdir: "/home/dev/proj".to_string(),
            timeout_ms: 120_000,
            workspace: None,
            max_bytes: None,
        }),
        json!({
            "shell": "bash",
            "command": "pnpm build",
            "workdir": "/home/dev/proj",
            "timeout_ms": 120_000,
        })
    );
    assert_eq!(to_json(ShellKind::Pwsh), json!("pwsh"));
    // A small result: two tails, the facts, and no id — there is nothing left
    // to read, so no name is handed out.
    let small = to_json(ShellRunResult {
        resolved_as: ShellKind::Bash,
        tail: ShellTail {
            stdout: "done\n".to_string(),
            stderr: String::new(),
        },
        id: None,
        facts: Facts {
            bytes_seen: 5,
            bytes_kept: 5,
            total_lines: 1,
            source_complete: true,
            exit_code: Some(0),
            ..Facts::default()
        },
    });
    assert_eq!(small["resolved_as"], json!("bash"));
    assert_eq!(small["tail"], json!({ "stdout": "done\n", "stderr": "" }));
    assert_eq!(small["facts"]["exit_code"], json!(0));
    assert_eq!(small["facts"]["source_complete"], json!(true));
    assert!(
        small.get("id").is_none(),
        "a small result carries no id: {small}"
    );
    assert!(
        small.get("stdout").is_none(),
        "the tails live under `tail`, not beside it"
    );

    // A large result: the id names the file, and the facts say what was given
    // up. `exit_code` stays absent for a signal.
    let large = to_json(ShellRunResult {
        resolved_as: ShellKind::Pwsh,
        tail: ShellTail {
            stdout: String::new(),
            stderr: String::new(),
        },
        id: Some("3-1k".to_string()),
        facts: Facts {
            bytes_seen: 70_000_000,
            bytes_kept: 16_777_216,
            total_lines: 24_188,
            head_dropped: true,
            source_complete: false,
            incomplete_reason: Some(IncompleteReason::Ceiling),
            signal: Some("SIGTERM".to_string()),
            duration_ms: Some(900),
            ..Facts::default()
        },
    });
    assert_eq!(large["id"], json!("3-1k"));
    assert_eq!(large["facts"]["incomplete_reason"], json!("ceiling"));
    assert_eq!(large["facts"]["head_dropped"], json!(true));
    assert_eq!(large["facts"]["signal"], json!("SIGTERM"));
    assert!(large["facts"].get("exit_code").is_none());
}

#[test]
fn an_omitted_shell_is_absent_from_the_wire_and_decodes_as_none() {
    let omitted = ShellRunParams {
        shell: None,
        command: "pnpm build".to_string(),
        workdir: "/home/dev/proj".to_string(),
        timeout_ms: 120_000,
        workspace: None,
        max_bytes: None,
    };
    assert_eq!(
        to_json(omitted.clone()),
        json!({
            "command": "pnpm build",
            "workdir": "/home/dev/proj",
            "timeout_ms": 120_000,
        }),
        "no default is invented on this side of the link"
    );
    let decoded: ShellRunParams = serde_json::from_value(json!({
        "command": "pnpm build",
        "workdir": "/home/dev/proj",
        "timeout_ms": 120_000,
    }))
    .expect("a request without a shell decodes");
    assert_eq!(decoded, omitted);

    let omitted = ShellStartParams {
        shell: None,
        command: "pnpm dev".to_string(),
        workdir: "/home/dev/proj".to_string(),
        workspace: None,
        max_bytes: None,
    };
    assert_eq!(
        to_json(omitted.clone()),
        json!({ "command": "pnpm dev", "workdir": "/home/dev/proj" })
    );
    let decoded: ShellStartParams = serde_json::from_value(json!({
        "command": "pnpm dev",
        "workdir": "/home/dev/proj",
    }))
    .expect("a start without a shell decodes");
    assert_eq!(decoded, omitted);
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
fn workspace_payloads_report_services_and_states() {
    assert_eq!(
        to_json(WorkspaceService {
            server: "rust-analyzer".to_string(),
            status: WorkspaceStatus::Running,
        }),
        json!({ "server": "rust-analyzer", "status": "running" })
    );
    assert_eq!(
        to_json(WorkspaceOpenParams {
            path: "/home/dev/proj".to_string(),
            name: None,
            direnv: None,
            timeout_ms: None,
        }),
        json!({ "path": "/home/dev/proj" })
    );
    assert_eq!(
        to_json(WorkspaceOpenParams {
            path: "/home/dev/proj".to_string(),
            name: Some("proj".to_string()),
            direnv: Some(false),
            timeout_ms: Some(5_000),
        }),
        json!({
            "path": "/home/dev/proj",
            "name": "proj",
            "direnv": false,
            "timeout_ms": 5000
        })
    );
    assert_eq!(
        to_json(WorkspaceNameParams {
            name: "proj".to_string(),
        }),
        json!({ "name": "proj" })
    );
    let info = WorkspaceInfo {
        name: "proj".to_string(),
        path: "/home/dev/proj".to_string(),
        status: WorkspaceStatus::Degraded,
        lsp: vec![WorkspaceService {
            server: "rust-analyzer".to_string(),
            status: WorkspaceStatus::Running,
        }],
        mcp: vec![WorkspaceService {
            server: "codegraph".to_string(),
            status: WorkspaceStatus::Stopped,
        }],
        environment: Some(WorkspaceEnvironment {
            direnv: false,
            status: EnvironmentStatus::Skipped,
        }),
    };
    assert_eq!(
        to_json(info.clone()),
        json!({
            "name": "proj",
            "path": "/home/dev/proj",
            "status": "degraded",
            "lsp": [{ "server": "rust-analyzer", "status": "running" }],
            "mcp": [{ "server": "codegraph", "status": "stopped" }],
            "environment": { "direnv": false, "status": "skipped" },
        })
    );
    assert_eq!(
        to_json(WorkspaceListResult {
            workspaces: vec![info],
        }),
        json!({
            "workspaces": [{
                "name": "proj",
                "path": "/home/dev/proj",
                "status": "degraded",
                "lsp": [{ "server": "rust-analyzer", "status": "running" }],
                "mcp": [{ "server": "codegraph", "status": "stopped" }],
                "environment": { "direnv": false, "status": "skipped" },
            }],
        })
    );
}

#[test]
fn absent_workspace_keeps_the_m1_json_byte_for_byte() {
    assert_eq!(
        serde_json::to_string(&FsStatParams {
            path: "/home/dev/proj/src/a.ts".to_string(),
            workspace: None,
        })
        .expect("serialises"),
        r#"{"path":"/home/dev/proj/src/a.ts"}"#
    );
    assert_eq!(
        serde_json::to_string(&ShellRunParams {
            shell: Some(ShellKind::Bash),
            command: "ls".to_string(),
            workdir: "/w".to_string(),
            timeout_ms: 1,
            workspace: None,
            max_bytes: None,
        })
        .expect("serialises"),
        r#"{"shell":"bash","command":"ls","workdir":"/w","timeout_ms":1}"#
    );
    assert_eq!(
        serde_json::to_string(&FsEditParams {
            path: "a.ts".to_string(),
            old_string: "42".to_string(),
            new_string: "43".to_string(),
            replace_all: false,
            precondition: None,
            workspace: None,
            format: None,
        })
        .expect("serialises"),
        r#"{"path":"a.ts","old_string":"42","new_string":"43","replace_all":false}"#
    );
}

#[test]
fn a_named_workspace_makes_paths_and_workdir_relative() {
    assert_eq!(
        to_json(ShellRunParams {
            shell: Some(ShellKind::Bash),
            command: "pnpm build".to_string(),
            workdir: "src".to_string(),
            timeout_ms: 120_000,
            workspace: Some("proj".to_string()),
            max_bytes: Some(65_536),
        }),
        json!({
            "shell": "bash",
            "command": "pnpm build",
            "workdir": "src",
            "timeout_ms": 120_000,
            "workspace": "proj",
            "max_bytes": 65_536,
        })
    );
    assert_eq!(
        to_json(FsWriteParams {
            path: "src/a.ts".to_string(),
            content: "hello\n".to_string(),
            precondition: None,
            workspace: Some("proj".to_string()),
            format: None,
        }),
        json!({
            "path": "src/a.ts",
            "content": "hello\n",
            "workspace": "proj",
        })
    );
}

#[test]
fn results_report_the_workspace_the_node_resolved() {
    assert_eq!(
        to_json(FsStatResult {
            path: "src/a.ts".to_string(),
            kind: EntryKind::File,
            size: 42,
            version: "v1".to_string(),
            mtime_ms: None,
            workspace: Some("proj".to_string()),
        }),
        json!({
            "path": "src/a.ts",
            "kind": "file",
            "size": 42,
            "version": "v1",
            "workspace": "proj",
        })
    );
    assert_eq!(
        to_json(FsReadResult {
            path: "src/a.ts".to_string(),
            text: String::new(),
            first_line: 1,
            last_line: 0,
            total_lines: 0,
            next_selector: None,
            truncated: false,
            version: "v1".to_string(),
            resolved_as: ReadResolution::Literal,
            workspace: Some("proj".to_string()),
        }),
        json!({
            "path": "src/a.ts",
            "text": "",
            "first_line": 1,
            "last_line": 0,
            "total_lines": 0,
            "truncated": false,
            "version": "v1",
            "resolved_as": "literal",
            "workspace": "proj",
        })
    );
    assert_eq!(
        to_json(FsEditResult {
            path: "src/a.ts".to_string(),
            version: "v2".to_string(),
            replacements: 1,
            before: "42".to_string(),
            after: "43".to_string(),
            workspace: Some("proj".to_string()),
            lsp: Vec::new(),
            format: None,
        }),
        json!({
            "path": "src/a.ts",
            "version": "v2",
            "replacements": 1,
            "before": "42",
            "after": "43",
            "workspace": "proj",
        })
    );
    // No associated workspace means no `workspace` key at all.
    assert!(
        to_json(FsWriteResult {
            path: "/tmp/new.txt".to_string(),
            operation: WriteOperation::Created,
            version: "v1".to_string(),
            before: None,
            after: "hello\n".to_string(),
            workspace: None,
            lsp: Vec::new(),
            format: None,
        })
        .get("workspace")
        .is_none()
    );
}

#[test]
fn workspace_is_optional_when_parsing() {
    let params: FsStatParams = serde_json::from_str(r#"{"path":"/tmp/a.txt"}"#).expect("parses");
    assert_eq!(params.workspace, None);
    let params: FsStatParams =
        serde_json::from_str(r#"{"path":"a.txt","workspace":"proj"}"#).expect("parses");
    assert_eq!(params.workspace.as_deref(), Some("proj"));
    let list: WorkspaceListResult = serde_json::from_str(r#"{"workspaces":[]}"#).expect("parses");
    assert!(list.workspaces.is_empty());
}

#[test]
fn search_params_carry_the_workspace_budget_and_case_switch() {
    assert_eq!(
        to_json(SearchGlobParams {
            path: "/home/dev/proj".to_string(),
            pattern: "src/**/*.ts".to_string(),
            workspace: None,
            max_results: 200,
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
        }),
        json!({
            "path": "src",
            "pattern": "TODO|FIXME",
            "include": "*.rs",
            "workspace": "proj",
            "max_results": 50,
            "ignore_case": true,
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
            truncated: true,
            workspace: Some("proj".to_string()),
        }),
        json!({
            "path": "/home/dev/proj",
            "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
            "truncated": true,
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
            truncated: false,
            workspace: None,
        }),
        json!({
            "path": "/home/dev/proj",
            "matches": [{
                "path": "/home/dev/proj/src/a.ts",
                "line": 7,
                "text": "  // TODO: drop this",
            }],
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
        }),
        json!({
            "path": "src/a.rs",
            "workspace": "proj",
            "server": "rust-analyzer",
            "version": 3,
            "wait_ms": 2_000,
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
                error: None,
            },
            LspServerDiagnostics {
                server: "typescript-language-server".to_string(),
                diagnostics: Vec::new(),
                error: Some(ProtocolError::new(
                    ErrorCode::LspUnavailable,
                    "server exited",
                )),
            },
        ],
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
                },
                {
                    "server": "typescript-language-server",
                    "diagnostics": [],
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
fn job_result_and_image_methods_and_limits_are_frozen() {
    assert_eq!(METHOD_SHELL_START, "shell.start");
    assert_eq!(METHOD_JOB_LIST, "job.list");
    assert_eq!(METHOD_JOB_GET, "job.get");
    assert_eq!(METHOD_JOB_KILL, "job.kill");
    assert_eq!(METHOD_RESULT_READ, "result.read");
    assert_eq!(METHOD_RESULT_LIST, "result.list");
    assert_eq!(METHOD_RESULT_RELEASE, "result.release");
    assert_eq!(METHOD_FS_IMAGE, "fs.image");
    assert_eq!(MAX_RETAINED_JOBS, 64);
    assert_eq!(MAX_IMAGE_BYTES, 8_388_608);
    assert_eq!(IMAGE_CHUNK_BYTES, 262_144);
    // One result's inline budget and one page's budget are separate numbers:
    // the first decides whether a result is stored at all, the second how much
    // of a stored result one read shows.
    assert_eq!(DEFAULT_RESULT_BYTES, 50 * 1024);
    assert_eq!(RESULT_PAGE_BYTES, 256 * 1024);
}

#[test]
fn shell_start_has_no_command_budget_and_answers_with_the_job() {
    assert_eq!(
        to_json(ShellStartParams {
            shell: Some(ShellKind::Bash),
            command: "pnpm dev".to_string(),
            workdir: "/home/dev/proj".to_string(),
            workspace: None,
            max_bytes: None,
        }),
        json!({
            "shell": "bash",
            "command": "pnpm dev",
            "workdir": "/home/dev/proj",
        })
    );
    assert_eq!(
        to_json(ShellStartParams {
            shell: Some(ShellKind::Pwsh),
            command: "Get-ChildItem".to_string(),
            workdir: "src".to_string(),
            workspace: Some("proj".to_string()),
            max_bytes: None,
        }),
        json!({
            "shell": "pwsh",
            "command": "Get-ChildItem",
            "workdir": "src",
            "workspace": "proj",
        })
    );
    assert_eq!(
        to_json(ShellStartResult {
            resolved_as: ShellKind::Bash,
            id: "3-1k".to_string(),
            workdir: "/home/dev/proj".to_string(),
        }),
        json!({
            "resolved_as": "bash",
            "id": "3-1k",
            "workdir": "/home/dev/proj",
        })
    );
}

#[test]
fn job_statuses_and_outcomes_use_the_frozen_spellings() {
    assert_eq!(
        JobStatus::ALL
            .iter()
            .map(|status| status.as_str())
            .collect::<Vec<_>>(),
        ["running", "stopping", "completed", "killed", "failed"]
    );
    assert_eq!(to_json(JobStatus::Stopping), json!("stopping"));
    assert!(!JobStatus::Running.is_terminal());
    assert!(
        !JobStatus::Stopping.is_terminal(),
        "stopping still drains output"
    );
    for status in [JobStatus::Completed, JobStatus::Killed, JobStatus::Failed] {
        assert!(status.is_terminal(), "{status:?} holds no live process");
    }
    assert_eq!(
        JobKillOutcome::ALL
            .iter()
            .map(|outcome| outcome.as_str())
            .collect::<Vec<_>>(),
        ["cancellation-requested", "already-finished"]
    );
    assert_eq!(
        to_json(JobKillOutcome::CancellationRequested),
        json!("cancellation-requested")
    );
    assert_eq!(
        to_json(JobKillOutcome::AlreadyFinished),
        json!("already-finished")
    );
}

#[test]
fn job_info_omits_what_a_live_job_does_not_have() {
    let live = JobInfo {
        id: "3-1k".to_string(),
        kind: ShellKind::Bash,
        label: "pnpm dev".to_string(),
        status: JobStatus::Running,
        detail: None,
        started_at: 1_761_800_000_000,
        finished_at: None,
        bytes: 0,
        lines: 0,
        exit_code: None,
    };
    assert_eq!(
        to_json(live.clone()),
        json!({
            "id": "3-1k",
            "kind": "bash",
            "label": "pnpm dev",
            "status": "running",
            "started_at": 1_761_800_000_000i64,
            "bytes": 0,
            "lines": 0,
        })
    );
    let settled = JobInfo {
        status: JobStatus::Failed,
        detail: Some("exit code 1".to_string()),
        finished_at: Some(1_761_800_012_345),
        bytes: 4096,
        lines: 42,
        exit_code: Some(1),
        ..live
    };
    assert_eq!(
        to_json(settled.clone()),
        json!({
            "id": "3-1k",
            "kind": "bash",
            "label": "pnpm dev",
            "status": "failed",
            "detail": "exit code 1",
            "started_at": 1_761_800_000_000i64,
            "finished_at": 1_761_800_012_345i64,
            "bytes": 4096,
            "lines": 42,
            "exit_code": 1,
        })
    );
    assert_eq!(
        to_json(JobListResult {
            jobs: vec![settled],
        }),
        json!({
            "jobs": [{
                "id": "3-1k",
                "kind": "bash",
                "label": "pnpm dev",
                "status": "failed",
                "detail": "exit code 1",
                "started_at": 1_761_800_000_000i64,
                "finished_at": 1_761_800_012_345i64,
                "bytes": 4096,
                "lines": 42,
                "exit_code": 1,
            }],
        })
    );
    assert_eq!(
        to_json(JobGetParams {
            id: "3-1k".to_string()
        }),
        json!({ "id": "3-1k" })
    );
}

#[test]
fn result_shapes_carry_a_page_its_facts_and_a_continuation() {
    // A page with no selector and no budget: both are the node's defaults.
    assert_eq!(
        serde_json::from_str::<ResultReadParams>(r#"{"id":"3-1k"}"#).expect("parses"),
        ResultReadParams {
            id: "3-1k".to_string(),
            selector: None,
            max_bytes: None,
        }
    );
    let full = ResultReadParams {
        id: "3-1k".to_string(),
        selector: Some(vec!["100-200".to_string(), "raw".to_string()]),
        max_bytes: Some(65_536),
    };
    let text = serde_json::to_string(&full).expect("serialises");
    assert_eq!(
        serde_json::from_str::<ResultReadParams>(&text).expect("parses"),
        full
    );

    let page = to_json(ResultReadResult {
        text: "12:ready".to_string(),
        first_line: 1,
        last_line: 12,
        total_lines: 24_188,
        next_selector: Some(vec!["13-300".to_string()]),
        truncated: true,
        closed: true,
        facts: Facts {
            bytes_seen: 70_000_000,
            bytes_kept: 16_777_216,
            total_lines: 24_188,
            head_dropped: true,
            source_complete: true,
            ..Facts::default()
        },
    });
    assert_eq!(page["text"], json!("12:ready"));
    assert_eq!(page["first_line"], json!(1));
    assert_eq!(page["last_line"], json!(12));
    assert_eq!(page["next_selector"], json!(["13-300"]));
    assert_eq!(page["truncated"], json!(true));
    assert_eq!(page["facts"]["head_dropped"], json!(true));

    // The listing names what can be read without reading the file.
    let listing = to_json(ResultListResult {
        results: vec![ResultInfo {
            id: "3-1k".to_string(),
            bytes: 4096,
            lines: 42,
            created_s: 1_762_761_600,
            last_read_s: 1_762_761_660,
            closed: true,
        }],
    });
    assert_eq!(
        listing,
        json!({
            "results": [{
                "id": "3-1k",
                "bytes": 4096,
                "lines": 42,
                "created_s": 1_762_761_600i64,
                "last_read_s": 1_762_761_660i64,
                "closed": true,
            }],
        })
    );
    assert_eq!(
        to_json(ResultReleaseParams {
            id: "3-1k".to_string(),
        }),
        json!({ "id": "3-1k" })
    );
    assert_eq!(
        to_json(ResultReleaseResult { released: false }),
        json!({ "released": false })
    );

    assert_eq!(
        to_json(JobKillParams {
            id: "3-1k".to_string(),
            reason: Some("user asked".to_string()),
        }),
        json!({ "id": "3-1k", "reason": "user asked" })
    );
    let kill: JobKillParams = serde_json::from_str(r#"{"id":"3-1k"}"#).expect("parses");
    assert_eq!(kill.reason, None);
}

#[test]
fn facts_name_every_reason_a_result_can_be_incomplete() {
    assert_eq!(
        IncompleteReason::ALL
            .iter()
            .map(|reason| reason.as_str())
            .collect::<Vec<_>>(),
        ["ceiling", "disconnect", "decode", "node-shutdown"]
    );
    for reason in IncompleteReason::ALL {
        assert_eq!(to_json(reason), json!(reason.as_str()));
    }
    assert_eq!(
        FactPartKind::ALL
            .iter()
            .map(|kind| kind.as_str())
            .collect::<Vec<_>>(),
        ["text", "structured", "image", "audio", "resource"]
    );
    // Absent parts and an absent reason stay off the wire, so a plain small
    // result is a few small numbers rather than a wall of nulls.
    let plain = to_json(Facts::default());
    assert_eq!(plain["bytes_seen"], json!(0));
    assert!(plain.get("parts").is_none(), "{plain}");
    assert!(plain.get("incomplete_reason").is_none(), "{plain}");
    let with_parts = to_json(Facts {
        parts: vec![FactPart {
            index: 0,
            kind: FactPartKind::Image,
            mime: Some("image/png".to_string()),
            bytes: 4096,
            stored: false,
        }],
        ..Facts::default()
    });
    assert_eq!(
        with_parts["parts"],
        json!([{
            "index": 0,
            "kind": "image",
            "mime": "image/png",
            "bytes": 4096,
            "stored": false,
        }])
    );
}

#[test]
fn fs_image_names_its_four_media_types() {
    assert_eq!(
        ImageMediaType::ALL
            .iter()
            .map(|media_type| media_type.as_str())
            .collect::<Vec<_>>(),
        ["image/png", "image/jpeg", "image/webp", "image/gif"]
    );
    for media_type in ImageMediaType::ALL {
        assert_eq!(
            to_json(media_type),
            json!(media_type.as_str()),
            "{media_type:?} must use its media type as the wire value"
        );
    }
    assert_eq!(
        to_json(FsImageParams {
            path: "/home/dev/proj/logo.png".to_string(),
            workspace: None,
        }),
        json!({ "path": "/home/dev/proj/logo.png" })
    );
    assert_eq!(
        to_json(FsImageParams {
            path: "assets/logo.png".to_string(),
            workspace: Some("proj".to_string()),
        }),
        json!({ "path": "assets/logo.png", "workspace": "proj" })
    );
    let result = FsImageResult {
        path: "/home/dev/proj/logo.png".to_string(),
        media_type: ImageMediaType::Webp,
        bytes: 5_242_880,
        chunks: 20,
        version: "v1".to_string(),
        workspace: Some("proj".to_string()),
    };
    assert_eq!(
        to_json(result.clone()),
        json!({
            "path": "/home/dev/proj/logo.png",
            "media_type": "image/webp",
            "bytes": 5_242_880u64,
            "chunks": 20,
            "version": "v1",
            "workspace": "proj",
        })
    );
    let text = serde_json::to_string(&result).expect("serialises");
    assert_eq!(
        serde_json::from_str::<FsImageResult>(&text).expect("parses"),
        result
    );
}

#[test]
fn mcp_selection_distinguishes_every_server_from_none() {
    assert_eq!(
        to_json(McpServersParams {
            workspace: "proj".to_string(),
            servers: None,
        }),
        json!({ "workspace": "proj" })
    );
    assert_eq!(
        to_json(McpServersParams {
            workspace: "proj".to_string(),
            servers: Some(Vec::new()),
        }),
        json!({ "workspace": "proj", "servers": [] })
    );
    assert_eq!(
        to_json(McpServersParams {
            workspace: "proj".to_string(),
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
            workspace: "proj".to_string(),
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
            workspace: "proj".to_string(),
            servers: Vec::new(),
        }),
        json!({ "workspace": "proj", "servers": [] })
    );
}

#[test]
fn mcp_catalog_passes_native_tool_objects_through() {
    let tool = json!({
        "name": "status",
        "description": "Show the working tree status",
        "inputSchema": {
            "type": "object",
            "properties": { "short": { "type": "boolean" } },
        },
        "outputSchema": { "type": "object" },
        "annotations": { "readOnlyHint": true },
        "futureField": { "kept": true },
    });
    assert_eq!(
        to_json(McpServerTools {
            server: "git".to_string(),
            tools: vec![tool.clone()],
        }),
        json!({ "server": "git", "tools": [tool] })
    );
    // An empty successful enumeration is a valid catalog.
    assert_eq!(
        to_json(McpListResult {
            workspace: "proj".to_string(),
            servers: vec![McpServerTools {
                server: "git".to_string(),
                tools: Vec::new(),
            }],
        }),
        json!({
            "workspace": "proj",
            "servers": [{ "server": "git", "tools": [] }],
        })
    );
}

#[test]
fn mcp_describe_and_call_name_one_tool_and_default_to_no_arguments() {
    assert_eq!(
        to_json(McpToolParams {
            workspace: "proj".to_string(),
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
        workspace: "proj".to_string(),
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
            workspace: "proj".to_string(),
            server: "docs".to_string(),
            uri: "file:///srv/a.md".to_string(),
            max_bytes: Some(1024),
        }),
        json!({
            "workspace": "proj",
            "server": "docs",
            "uri": "file:///srv/a.md",
            "max_bytes": 1024,
        })
    );
    let omitted: McpResourceParams =
        serde_json::from_str(r#"{"workspace":"proj","server":"docs","uri":"file:///srv/a.md"}"#)
            .expect("max_bytes is optional");
    assert_eq!(omitted.max_bytes, None);
}
