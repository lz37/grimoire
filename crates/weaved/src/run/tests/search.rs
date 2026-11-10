use super::*;

/// The `search.*` pair over a real socket: an absolute root and a
/// workspace-relative one, the same filters `fs.*` applies, the basename rule,
/// truncation, and a closed workspace.
#[tokio::test]
async fn searches_walk_a_real_tree_for_both_roots_and_budgets() {
    let (listener, address) = bind().await;
    let node_id = node_id();
    let parent = temp_dir("wire-search");
    let root = parent.join("proj");
    let fixtures: [(&str, &[u8]); 7] = [
        ("a.rs", b"fn a() {}\n"),
        ("src/c.rs", b"fn c() {}\n"),
        ("src/deep/d.rs", b"fn d() {}\n"),
        (".hidden/h.rs", b"fn h() {}\n"),
        ("ignored/i.rs", b"fn i() {}\n"),
        ("crlf.txt", b"one\r\nfn two\r\n"),
        ("binary.dat", b"\x00\x00fn bin\n"),
    ];
    for (relative, bytes) in fixtures {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("create dir");
        std::fs::write(&path, bytes).expect("write fixture file");
    }
    std::fs::write(root.join(".gitignore"), "ignored/\n").expect("write ignore file");

    let canonical = std::fs::canonicalize(&root).expect("canonical root");
    let served = canonical.to_string_lossy().into_owned();
    let name = canonical
        .file_name()
        .expect("basename")
        .to_string_lossy()
        .into_owned();
    let crlf = canonical.join("crlf.txt").to_string_lossy().into_owned();
    let src_root = canonical.join("src").to_string_lossy().into_owned();
    let config = config_for(address);

    let server = tokio::spawn(async move {
        let mut socket = handshake(&listener, &node_id).await;
        let relative = |path: &str| {
            path.strip_prefix(&served)
                .unwrap_or_else(|| panic!("{path} must be below {served}"))
                .trim_start_matches('/')
                .to_string()
        };

        let opened = workspace_call(
            &mut socket,
            "o1",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": served }),
        )
        .await
        .expect("opening the tree must succeed");
        assert_eq!(opened.name, name);

        // An absolute root: hidden and ignored entries are pruned, and
        // `*.rs` reaches every depth because it names no directory.
        let glob: SearchGlobResult = decoded_call(
            &mut socket,
            "g1",
            METHOD_SEARCH_GLOB,
            serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 100 }),
        )
        .await
        .expect("an absolute glob must succeed");
        assert_eq!(glob.path, served);
        assert!(!glob.truncated);
        assert_eq!(
            glob.matches
                .iter()
                .map(|entry| relative(&entry.path))
                .collect::<Vec<_>>(),
            ["a.rs", "src/c.rs", "src/deep/d.rs"],
            "hidden and ignored entries must not be visited"
        );
        assert_eq!(
            glob.workspace.as_deref(),
            Some(name.as_str()),
            "an absolute search of an open root is associated with it"
        );

        // The same tree through the workspace, scoped by a directory pattern.
        let scoped: SearchGlobResult = decoded_call(
            &mut socket,
            "g2",
            METHOD_SEARCH_GLOB,
            serde_json::json!({
                "path": "src",
                "pattern": "**/*.rs",
                "workspace": name,
                "max_results": 100,
            }),
        )
        .await
        .expect("a workspace-relative glob must succeed");
        assert_eq!(
            scoped.path, src_root,
            "the result names the resolved root the walk started at"
        );
        assert_eq!(
            scoped
                .matches
                .iter()
                .map(|entry| relative(&entry.path))
                .collect::<Vec<_>>(),
            ["src/c.rs", "src/deep/d.rs"]
        );
        assert_eq!(scoped.workspace.as_deref(), Some(name.as_str()));

        // Reaching the budget stops the walk and says so.
        let limited: SearchGlobResult = decoded_call(
            &mut socket,
            "g3",
            METHOD_SEARCH_GLOB,
            serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1 }),
        )
        .await
        .expect("a limited glob must succeed");
        assert_eq!(limited.matches.len(), 1);
        assert!(limited.truncated);

        // Every matching line, ordered by path and line: the CRLF file's `\r`
        // is not part of the text and the binary file is not read at all.
        let grep: SearchGrepResult = decoded_call(
            &mut socket,
            "p1",
            METHOD_SEARCH_GREP,
            serde_json::json!({ "path": served, "pattern": "fn", "max_results": 100 }),
        )
        .await
        .expect("an absolute grep must succeed");
        assert_eq!(grep.path, served);
        assert!(!grep.truncated);
        assert_eq!(
            grep.matches
                .iter()
                .map(|hit| (relative(&hit.path), hit.line, hit.text.clone()))
                .collect::<Vec<_>>(),
            [
                ("a.rs".to_string(), 1, "fn a() {}".to_string()),
                ("crlf.txt".to_string(), 2, "fn two".to_string()),
                ("src/c.rs".to_string(), 1, "fn c() {}".to_string()),
                ("src/deep/d.rs".to_string(), 1, "fn d() {}".to_string()),
            ]
        );

        // `include` is a positive root-relative glob filter.
        let narrowed: SearchGrepResult = decoded_call(
            &mut socket,
            "p2",
            METHOD_SEARCH_GREP,
            serde_json::json!({
                "path": ".",
                "pattern": "fn",
                "include": "*.txt",
                "workspace": name,
                "max_results": 100,
            }),
        )
        .await
        .expect("an include-filtered grep must succeed");
        assert_eq!(
            narrowed
                .matches
                .iter()
                .map(|hit| relative(&hit.path))
                .collect::<Vec<_>>(),
            ["crlf.txt"]
        );

        // A single file is a root of its own, hidden or not.
        let single: SearchGrepResult = decoded_call(
            &mut socket,
            "p3",
            METHOD_SEARCH_GREP,
            serde_json::json!({ "path": crlf, "pattern": "two", "max_results": 10 }),
        )
        .await
        .expect("a single-file grep must succeed");
        assert_eq!(single.path, crlf);
        assert_eq!(single.matches.len(), 1);
        assert_eq!(single.matches[0].line, 2);
        assert_eq!(single.matches[0].text, "fn two");
        assert_eq!(single.workspace.as_deref(), Some(name.as_str()));

        // A broken request is `bad_frame`, naming the field to fix.
        for (id, method, params, field) in [
            (
                "e1",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "", "max_results": 10 }),
                "pattern",
            ),
            (
                "e2",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 0 }),
                "max_results",
            ),
            (
                "e3",
                METHOD_SEARCH_GLOB,
                serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 1_001 }),
                "max_results",
            ),
            (
                "e4",
                METHOD_SEARCH_GREP,
                serde_json::json!({ "path": served, "pattern": "(", "max_results": 10 }),
                "pattern",
            ),
            (
                "e5",
                METHOD_SEARCH_GREP,
                serde_json::json!({
                    "path": served,
                    "pattern": "fn",
                    "include": "!*.rs",
                    "max_results": 10,
                }),
                "include",
            ),
        ] {
            let Response::Err { error, .. } = call(&mut socket, id, method, params).await else {
                panic!("{field}: a broken request must be refused");
            };
            assert_eq!(error.code.as_str(), "bad_frame", "{field}");
            assert_eq!(error.data.expect("structured data")["field"], field);
        }

        // A closed workspace no longer resolves a relative root, while the same
        // tree stays searchable by absolute path.
        workspace_call(
            &mut socket,
            "c1",
            METHOD_WORKSPACE_CLOSE,
            serde_json::json!({ "name": name }),
        )
        .await
        .expect("close must succeed");
        let Response::Err { error, .. } = call(
            &mut socket,
            "g4",
            METHOD_SEARCH_GLOB,
            serde_json::json!({
                "path": "src",
                "pattern": "*.rs",
                "workspace": name,
                "max_results": 10,
            }),
        )
        .await
        else {
            panic!("a closed workspace must not resolve a search root");
        };
        assert_eq!(error.code.as_str(), "ws_unknown");

        let after: SearchGlobResult = decoded_call(
            &mut socket,
            "g5",
            METHOD_SEARCH_GLOB,
            serde_json::json!({ "path": served, "pattern": "*.rs", "max_results": 100 }),
        )
        .await
        .expect("the tree stays reachable by absolute path");
        assert_eq!(after.matches.len(), 3);
        assert_eq!(
            after.workspace, None,
            "a closed workspace is not associated"
        );

        close(&mut socket).await;
    });

    let end = drive(&config).await;
    assert!(!end.reconnects());
    server.await.expect("server task");
}
