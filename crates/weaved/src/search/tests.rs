use std::time::Duration;

use sigil_protocol::{
    METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, Request, SearchGlobParams, SearchGrepParams,
};
use tokio::sync::mpsc;

use super::*;
use crate::test_support::temp_dir;

fn write(path: PathBuf, bytes: impl AsRef<[u8]>) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create parent");
    }
    std::fs::write(&path, bytes).expect("write fixture file");
}

/// One tree that carries every case a search has to tell apart: two depths of
/// the same extension, a hidden directory, an ignore-file exclusion, a binary
/// file, a CRLF file and a non-Rust file.
fn tree(label: &str) -> PathBuf {
    let root = std::fs::canonicalize(temp_dir(label)).expect("canonical root");
    write(root.join("a.rs"), "fn a() {}\n");
    write(root.join("b.txt"), "hello\n");
    write(root.join("src/c.rs"), "fn c() {}\n");
    write(root.join("src/deep/d.rs"), "fn d() {}\n");
    write(root.join(".hidden/h.rs"), "fn h() {}\n");
    write(root.join("ignored/i.rs"), "fn i() {}\n");
    write(root.join(".gitignore"), "ignored/\n");
    write(root.join("binary.dat"), b"\x00\x00fn b\n");
    write(root.join("latin1.dat"), b"fn \xff\n");
    write(root.join("crlf.txt"), "one\r\ntwo\r\n");
    root
}

fn glob_params(root: &Path, pattern: &str, limit: u64) -> SearchGlobParams {
    SearchGlobParams {
        path: path::display(root),
        pattern: pattern.to_string(),
        workspace: None,
        max_results: limit,
        selector: None,
    }
}

fn grep_params(root: &Path, pattern: &str, limit: u64) -> SearchGrepParams {
    SearchGrepParams {
        path: path::display(root),
        pattern: pattern.to_string(),
        include: None,
        workspace: None,
        max_results: limit,
        ignore_case: None,
        selector: None,
    }
}

fn run_glob(params: &SearchGlobParams) -> Result<SearchGlobResult, ProtocolError> {
    let registry = Registry::new();
    let plan = plan_glob(params, &None, &registry)?;
    walk_glob(&plan, &StopSignal::new())
}

fn run_grep(params: &SearchGrepParams) -> Result<SearchGrepResult, ProtocolError> {
    let registry = Registry::new();
    let plan = plan_grep(params, &None, &registry)?;
    walk_grep(&plan, &StopSignal::new())
}

fn glob_paths(root: &Path, result: &SearchGlobResult) -> Vec<String> {
    result
        .matches
        .iter()
        .map(|entry| {
            entry
                .path
                .strip_prefix(&path::display(root))
                .expect("a match is below the root")
                .trim_start_matches('/')
                .to_string()
        })
        .collect()
}

fn grep_paths(root: &Path, result: &SearchGrepResult) -> Vec<(String, u64, String)> {
    result
        .matches
        .iter()
        .map(|entry| {
            (
                entry
                    .path
                    .strip_prefix(&path::display(root))
                    .expect("a match is below the root")
                    .trim_start_matches('/')
                    .to_string(),
                entry.line,
                entry.text.clone(),
            )
        })
        .collect()
}

fn assert_bad_frame(error: &ProtocolError, field: &str) {
    assert_eq!(error.code.as_str(), "bad_frame", "{}", error.message);
    let data = error.data.as_ref().expect("structured data");
    assert_eq!(data["reason"], "invalid_params");
    assert_eq!(data["field"], field);
}

#[test]
fn a_pattern_without_a_slash_matches_the_basename_at_any_depth() {
    let root = tree("search-glob-basename");
    let result = run_glob(&glob_params(&root, "*.rs", 100)).expect("a walk");
    assert_eq!(
        glob_paths(&root, &result),
        vec!["a.rs", "src/c.rs", "src/deep/d.rs"],
        "`*.rs` must reach every depth, and only the Rust files"
    );
    assert!(!result.truncated);
    assert_eq!(result.path, path::display(&root));
    assert_eq!(
        result.matches.first().map(|entry| entry.kind),
        Some(EntryKind::File)
    );
}

#[test]
fn a_pattern_with_a_slash_matches_the_root_relative_path() {
    let root = tree("search-glob-relative");
    let one_level = run_glob(&glob_params(&root, "src/*.rs", 100)).expect("a walk");
    assert_eq!(glob_paths(&root, &one_level), vec!["src/c.rs"]);
    let deep = run_glob(&glob_params(&root, "src/**/*.rs", 100)).expect("a walk");
    assert_eq!(glob_paths(&root, &deep), vec!["src/c.rs", "src/deep/d.rs"]);
    // A basename pattern is never applied to the absolute path, so it cannot
    // accidentally match a directory prefix.
    let directory = run_glob(&glob_params(&root, "src", 100)).expect("a walk");
    assert_eq!(glob_paths(&root, &directory), vec!["src"]);
    assert_eq!(
        directory.matches.first().map(|entry| entry.kind),
        Some(EntryKind::Directory)
    );
}

#[test]
fn hidden_and_ignored_entries_are_skipped() {
    let root = tree("search-glob-filters");
    let result = run_glob(&glob_params(&root, "*.rs", 100)).expect("a walk");
    let found = glob_paths(&root, &result);
    for skipped in [".hidden/h.rs", "ignored/i.rs", "binary.dat", "crlf.txt"] {
        assert!(
            !found.iter().any(|entry| entry == skipped),
            "{skipped} must not be visited: {found:?}"
        );
    }
}

#[test]
fn a_broken_pattern_or_budget_is_a_bad_frame() {
    let root = tree("search-glob-invalid");
    for pattern in ["", "/etc/*", "../x", "src/../x", "a\0b", "C:/x"] {
        let error = run_glob(&glob_params(&root, pattern, 10))
            .expect_err("a broken pattern must be refused");
        assert_bad_frame(&error, "pattern");
    }
    // A leading `!` names a file, so a glob keeps it; only `include` reads it
    // as a negation it must refuse.
    let literal =
        run_glob(&glob_params(&root, "!*.rs", 10)).expect("`!` is an ordinary character in a glob");
    assert!(literal.matches.is_empty());
    for limit in [0, MAX_SEARCH_RESULTS + 1] {
        let error = run_glob(&glob_params(&root, "*.rs", limit))
            .expect_err("a budget outside the protocol range must be refused");
        assert_bad_frame(&error, "max_results");
    }
    // The extremes of the allowed range are accepted.
    for limit in [1, MAX_SEARCH_RESULTS] {
        let result = run_glob(&glob_params(&root, "*.rs", limit)).expect("a walk");
        assert!(result.matches.len() <= limit as usize);
    }
}

#[test]
fn glob_stops_at_the_limit_and_says_so() {
    let root = tree("search-glob-limit");
    let limited = run_glob(&glob_params(&root, "*.rs", 2)).expect("a walk");
    assert_eq!(glob_paths(&root, &limited), vec!["a.rs", "src/c.rs"]);
    assert!(limited.truncated, "reaching the budget must be reported");

    let ample = run_glob(&glob_params(&root, "*.rs", 50)).expect("a walk");
    assert!(!ample.truncated);
}

#[test]
fn a_search_selector_windows_the_bounded_matches() {
    let root = tree("search-selector");
    let mut params = glob_params(&root, "*.rs", 100);
    params.selector = Some(vec!["2-2".to_string()]);
    let result = run_glob(&params).expect("a walk");
    assert_eq!(glob_paths(&root, &result), vec!["src/c.rs"]);
    assert_eq!(result.total, 3);
    assert!(!result.truncated);
    assert_eq!(result.next_selector, None);

    params.selector = Some(vec!["raw".to_string()]);
    let error = run_glob(&params).expect_err("matches are items, not numbered lines");
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(
        error.data.as_ref().map(|data| data["reason"].clone()),
        Some(serde_json::json!("selector_unsupported"))
    );
}

#[test]
fn glob_needs_a_directory_root() {
    let root = tree("search-glob-file-root");
    let params = glob_params(&root.join("a.rs"), "*.rs", 10);
    let error = run_glob(&params).expect_err("a file is not a root");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));
}

#[test]
fn grep_reports_stable_ordered_lines_without_terminators() {
    let root = tree("search-grep-order");
    let result = run_grep(&grep_params(&root, "two|fn a", 100)).expect("a walk");
    assert_eq!(
        grep_paths(&root, &result),
        vec![
            ("a.rs".to_string(), 1, "fn a() {}".to_string()),
            // The CRLF file reports the line without its `\r`.
            ("crlf.txt".to_string(), 2, "two".to_string()),
        ]
    );
    assert!(!result.truncated);
    assert_eq!(result.path, path::display(&root));
}

#[test]
fn grep_skips_binary_and_non_utf8_files() {
    let root = tree("search-grep-binary");
    let result = run_grep(&grep_params(&root, "fn", 100)).expect("a walk");
    let found: Vec<String> = grep_paths(&root, &result)
        .into_iter()
        .map(|(path, _, _)| path)
        .collect();
    assert!(!found.iter().any(|path| path == "binary.dat"));
    assert!(!found.iter().any(|path| path == "latin1.dat"));
    assert!(found.iter().any(|path| path == "a.rs"));
}

#[test]
fn grep_include_narrows_the_files_it_reads() {
    let root = tree("search-grep-include");
    let mut params = grep_params(&root, "fn", 100);
    params.include = Some("*.rs".to_string());
    let basename = run_grep(&params).expect("a walk");
    assert_eq!(
        grep_paths(&root, &basename)
            .into_iter()
            .map(|(path, _, _)| path)
            .collect::<Vec<_>>(),
        vec!["a.rs", "src/c.rs", "src/deep/d.rs"]
    );

    params.include = Some("src/*.rs".to_string());
    let scoped = run_grep(&params).expect("a walk");
    assert_eq!(
        grep_paths(&root, &scoped)
            .into_iter()
            .map(|(path, _, _)| path)
            .collect::<Vec<_>>(),
        vec!["src/c.rs"]
    );
}

#[test]
fn grep_reads_one_named_file_even_when_it_is_hidden() {
    let root = tree("search-grep-single");
    let file = root.join(".hidden/h.rs");
    let params = grep_params(&file, "fn h", 10);
    let result = run_grep(&params).expect("a walk");
    assert_eq!(result.path, path::display(&file));
    assert_eq!(
        grep_paths(&file, &result),
        vec![("".to_string(), 1, "fn h() {}".to_string())]
    );
    // A rooted glob sees the explicitly named file by its own basename.
    let mut included = grep_params(&file, "fn h", 10);
    included.include = Some("**/*.rs".to_string());
    let included = run_grep(&included).expect("a walk");
    assert_eq!(included.matches.len(), 1);
    // An `include` that cannot match the file's own name filters it out.
    let mut filtered = grep_params(&file, "fn h", 10);
    filtered.include = Some("*.txt".to_string());
    let empty = run_grep(&filtered).expect("a walk");
    assert!(empty.matches.is_empty());
    assert!(!empty.truncated);
}

#[test]
fn grep_refuses_a_broken_regex_or_include() {
    let root = tree("search-grep-invalid");
    for pattern in ["", "(", "a{2,1}"] {
        let error =
            run_grep(&grep_params(&root, pattern, 10)).expect_err("a broken regex must be refused");
        assert_bad_frame(&error, "pattern");
    }
    for include in ["", "!*.rs", "../*.rs", "src/[", "C:/x"] {
        let mut params = grep_params(&root, "fn", 10);
        params.include = Some(include.to_string());
        let error = run_grep(&params).expect_err("a broken include must be refused");
        assert_bad_frame(&error, "include");
    }
    let error = run_grep(&grep_params(&root, "fn", 0)).expect_err("a zero budget must be refused");
    assert_bad_frame(&error, "max_results");
}

#[test]
fn grep_ignores_case_only_when_asked() {
    let root = tree("search-grep-case");
    let sensitive = run_grep(&grep_params(&root, "TWO", 10)).expect("a walk");
    assert!(sensitive.matches.is_empty());
    let mut params = grep_params(&root, "TWO", 10);
    params.ignore_case = Some(true);
    let insensitive = run_grep(&params).expect("a walk");
    assert_eq!(
        grep_paths(&root, &insensitive),
        vec![("crlf.txt".to_string(), 2, "two".to_string())]
    );

    let unicode = root.join("unicode.txt");
    std::fs::write(&unicode, "ſ\n").expect("write Unicode case sample");
    let sensitive =
        run_grep(&grep_params(&unicode, "s", 10)).expect("case-sensitive Unicode control");
    assert!(sensitive.matches.is_empty());
    let mut params = grep_params(&unicode, "s", 10);
    params.ignore_case = Some(true);
    let folded = run_grep(&params).expect("Unicode simple case folding");
    assert_eq!(folded.matches.len(), 1);
}

#[test]
fn grep_stops_at_the_limit_and_says_so() {
    let root = tree("search-grep-limit");
    let limited = run_grep(&grep_params(&root, "fn", 2)).expect("a walk");
    assert_eq!(limited.matches.len(), 2);
    assert!(limited.truncated);
    // Still ordered by path even though the walk stopped early.
    let paths: Vec<String> = grep_paths(&root, &limited)
        .into_iter()
        .map(|(path, _, _)| path)
        .collect();
    let mut sorted = paths.clone();
    sorted.sort();
    assert_eq!(paths, sorted);
}

#[test]
fn a_missing_root_is_path_invalid() {
    let root = tree("search-missing");
    let missing = root.join("nope");
    let error =
        run_grep(&grep_params(&missing, "fn", 10)).expect_err("a missing root cannot be searched");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    let error =
        run_glob(&glob_params(&missing, "*.rs", 10)).expect_err("a missing root cannot be walked");
    assert_eq!(error.code.as_str(), "path_invalid");
}

fn stream_task(
    id: &str,
    method: &str,
    params: serde_json::Value,
    stop: StopSignal,
) -> (StreamTask, mpsc::Receiver<sigil_protocol::WeavedToSigil>) {
    let (out, rx) = mpsc::channel(4);
    let task = StreamTask {
        request: Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms: 5_000,
        },
        out,
        stop,
        watch: crate::observe::Watch::new(),
    };
    (task, rx)
}

#[tokio::test]
async fn a_pre_cancelled_search_answers_cancelled_without_planning_or_walking() {
    let root = tree("search-cancel").join("missing");
    let params = serde_json::to_value(glob_params(&root, "*.rs", 100)).expect("params encode");
    let stop = StopSignal::new();
    stop.stop();
    let (task, _rx) = stream_task("g1", METHOD_SEARCH_GLOB, params, stop);
    let terminal = glob(task, Arc::new(Registry::new())).await;
    match terminal {
        Terminal::Err(error) => {
            assert_eq!(error.code.as_str(), "cancelled");
            assert_eq!(error.reason(), Some("cancelled"));
        }
        Terminal::Ok(result) => panic!("a cancelled search must not answer results: {result}"),
    }
}

#[tokio::test]
async fn a_cancelled_grep_answering_mid_walk_is_also_cancelled() {
    let root = tree("search-cancel-grep");
    let params = serde_json::to_value(grep_params(&root, "fn", 100)).expect("params encode");
    let stop = StopSignal::new();
    stop.stop();
    let (task, _rx) = stream_task("g2", METHOD_SEARCH_GREP, params, stop);
    let terminal = grep(task, Arc::new(Registry::new())).await;
    match terminal {
        Terminal::Err(error) => assert_eq!(error.code.as_str(), "cancelled"),
        Terminal::Ok(result) => panic!("a cancelled search must not answer results: {result}"),
    }
}

#[tokio::test]
async fn a_missed_deadline_answers_timeout_and_stops_the_walk() {
    let stop = StopSignal::new();
    let terminal = run_bounded(Duration::from_millis(20), stop.clone(), |stop| {
        // A walk that would take far longer than the deadline, and that only
        // ends because the latch is set for it.
        while !stop.is_stopped() {
            std::thread::sleep(Duration::from_millis(1));
        }
        Ok(())
    })
    .await;
    match terminal {
        Terminal::Err(error) => {
            assert_eq!(error.code.as_str(), "timeout");
            let data = error.data.expect("structured data");
            assert_eq!(data["reason"], "deadline");
            assert_eq!(data["deadline_ms"], 20);
        }
        Terminal::Ok(result) => panic!("a missed deadline must not answer results: {result}"),
    }
    assert!(
        stop.is_stopped(),
        "answering `timeout` must also stop the work behind it"
    );
}

#[test]
fn a_walked_path_is_root_relative_and_slash_separated() {
    let root = Path::new("/work/proj");
    assert_eq!(
        relative_of(root, &root.join("src").join("deep").join("a.rs")).as_deref(),
        Some("src/deep/a.rs")
    );
    assert_eq!(relative_of(root, root).as_deref(), Some(""));
    assert_eq!(relative_of(root, Path::new("/other/a.rs")), None);
}

#[test]
fn an_absolute_glob_names_something_beside_the_root() {
    for pattern in ["/etc/passwd", "\\windows", "C:/Users", "c:relative"] {
        assert!(is_absolute_pattern(pattern), "{pattern}");
    }
    for pattern in ["src/a.rs", "*.rs", "note:todo", "src/C:/x"] {
        assert!(!is_absolute_pattern(pattern), "{pattern}");
    }
}
