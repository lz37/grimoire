use std::time::Duration;

use sigil_protocol::frame::Request;
use sigil_protocol::rpc::methods::{METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP};
use sigil_protocol::rpc::search::{SearchGlobParams, SearchGrepParams};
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

fn glob_params(root: &Path, pattern: &str) -> SearchGlobParams {
  SearchGlobParams {
    path: Some(path::display(root)),
    pattern: pattern.to_string(),
    workspace: None,
    max_results: None,
    selector: None,
    program_bytes: None,
  }
}

fn grep_params(root: &Path, pattern: &str) -> SearchGrepParams {
  SearchGrepParams {
    path: Some(path::display(root)),
    pattern: pattern.to_string(),
    include: None,
    workspace: None,
    mode: None,
    ignore_case: None,
    selector: None,
    program_bytes: None,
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

/// The served matching lines of a `content` document.
fn lines(result: &SearchGrepResult) -> &[SearchLineMatch] {
  match &result.rows {
    SearchGrepRows::Content { matches } => matches,
    SearchGrepRows::Count { .. } => panic!("a content document, not counts"),
  }
}

/// The served per-file counts of a `count` document.
fn counts(result: &SearchGrepResult) -> &[SearchFileCount] {
  match &result.rows {
    SearchGrepRows::Count { counts } => counts,
    SearchGrepRows::Content { .. } => panic!("a count document, not lines"),
  }
}

/// Compare fixtures in their portable spelling only after checking that the
/// actual absolute response is below the requested root by path components.
fn fixture_relative(root: &str, shown: &str) -> String {
  let relative = Path::new(shown)
    .strip_prefix(root)
    .expect("the absolute match is below the root")
    .to_string_lossy();
  #[cfg(windows)]
  {
    relative.replace('\\', "/")
  }
  #[cfg(not(windows))]
  {
    relative.into_owned()
  }
}

fn glob_paths(root: &Path, result: &SearchGlobResult) -> Vec<String> {
  let root = path::display(root);
  result
    .matches
    .iter()
    .map(|entry| fixture_relative(&root, &entry.path))
    .collect()
}

fn grep_paths(root: &Path, result: &SearchGrepResult) -> Vec<(String, u64, String)> {
  let root = path::display(root);
  lines(result)
    .iter()
    .map(|entry| {
      (
        fixture_relative(&root, &entry.path),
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
  let result = run_glob(&glob_params(&root, "*.rs")).expect("a walk");
  assert_eq!(
    glob_paths(&root, &result),
    vec!["a.rs", "src/c.rs", "src/deep/d.rs"],
    "`*.rs` must reach every depth, and only the Rust files"
  );
  assert_eq!(result.path, path::display(&root));
  assert_eq!(result.total, 3);
  assert_eq!(
    result.page.total_lines, 5,
    "two header lines and three rows"
  );
  assert!(!result.page.truncated);
  assert_eq!(
    result.matches.first().map(|entry| entry.kind),
    Some(EntryKind::File)
  );
}

#[test]
fn the_glob_document_is_a_table_of_every_matched_path() {
  let root = tree("search-glob-document");
  let result = run_glob(&glob_params(&root, "a.rs")).expect("a walk");
  let served = result.matches[0].path.clone();
  assert_eq!(
    result.page.text,
    format!("1:| Path | Kind |\n2:| --- | --- |\n3:| {served} | file |")
  );
  assert_eq!(result.page.first_line, 1);
  assert_eq!(result.page.last_line, 3);
}

#[test]
fn a_pattern_with_a_slash_matches_the_root_relative_path() {
  let root = tree("search-glob-relative");
  let one_level = run_glob(&glob_params(&root, "src/*.rs")).expect("a walk");
  assert_eq!(glob_paths(&root, &one_level), vec!["src/c.rs"]);
  let deep = run_glob(&glob_params(&root, "src/**/*.rs")).expect("a walk");
  assert_eq!(glob_paths(&root, &deep), vec!["src/c.rs", "src/deep/d.rs"]);
  // A basename pattern is never applied to the absolute path, so it cannot
  // accidentally match a directory prefix.
  let directory = run_glob(&glob_params(&root, "src")).expect("a walk");
  assert_eq!(glob_paths(&root, &directory), vec!["src"]);
  assert_eq!(
    directory.matches.first().map(|entry| entry.kind),
    Some(EntryKind::Directory)
  );
}

#[test]
fn hidden_and_ignored_entries_are_skipped() {
  let root = tree("search-glob-filters");
  let result = run_glob(&glob_params(&root, "*.rs")).expect("a walk");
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
    let error =
      run_glob(&glob_params(&root, pattern)).expect_err("a broken pattern must be refused");
    assert_bad_frame(&error, "pattern");
  }
  // A leading `!` names a file, so a glob keeps it; only `include` reads it
  // as a negation it must refuse.
  let literal =
    run_glob(&glob_params(&root, "!*.rs")).expect("`!` is an ordinary character in a glob");
  assert!(literal.matches.is_empty());
  for limit in [0, MAX_SEARCH_RESULTS + 1] {
    let mut params = glob_params(&root, "*.rs");
    params.max_results = Some(limit);
    let error = run_glob(&params).expect_err("a bound outside the protocol range must be refused");
    assert_bad_frame(&error, "max_results");
  }
  // The extremes of the allowed range are accepted.
  for limit in [1, MAX_SEARCH_RESULTS] {
    let mut params = glob_params(&root, "*.rs");
    params.max_results = Some(limit);
    let result = run_glob(&params).expect("a walk");
    assert!(result.matches.len() <= limit as usize);
  }
}

#[test]
fn a_bounded_scan_stops_at_max_results_and_the_selector_still_pages() {
  let root = tree("search-glob-limit");
  let mut params = glob_params(&root, "*.rs");
  params.max_results = Some(2);
  let limited = run_glob(&params).expect("a walk");
  assert_eq!(glob_paths(&root, &limited), vec!["a.rs", "src/c.rs"]);
  assert_eq!(limited.total, 2, "total counts the matches the walk kept");

  let ample = run_glob(&glob_params(&root, "*.rs")).expect("a walk");
  assert_eq!(ample.total, 3, "an unbounded scan keeps every match");
  assert!(!ample.page.truncated);
}

#[test]
fn a_selector_pages_the_rendered_document() {
  let root = tree("search-selector");
  let mut params = glob_params(&root, "*.rs");
  // Rows start after the two header lines.
  params.selector = Some(vec!["3-3".to_string()]);
  let result = run_glob(&params).expect("a walk");
  assert_eq!(glob_paths(&root, &result), vec!["a.rs"]);
  assert_eq!(result.total, 3);
  assert_eq!(result.page.total_lines, 5);
  assert!(result.page.truncated);
  assert_eq!(result.page.next_selector, Some(vec!["4-4".to_string()]));
  assert_eq!(
    result.page.text,
    format!("3:| {} | file |", result.matches[0].path)
  );

  params.selector = Some(vec!["3-4".to_string()]);
  let two = run_glob(&params).expect("a walk");
  assert_eq!(two.matches.len(), 2);
  assert_eq!(two.page.next_selector, Some(vec!["5-5".to_string()]));
  assert!(two.page.truncated);

  params.selector = Some(vec!["3-3".to_string(), "raw".to_string()]);
  let raw = run_glob(&params).expect("a raw page drops the numbering");
  assert_eq!(raw.page.text, format!("| {} | file |", raw.matches[0].path));

  params.selector = Some(vec!["9-9".to_string()]);
  let beyond = run_glob(&params).expect("a page past the end is empty");
  assert_eq!(beyond.page.text, "");
  assert_eq!(beyond.page.total_lines, 5);
  assert!(beyond.matches.is_empty());
}

#[test]
fn glob_needs_a_directory_root() {
  let root = tree("search-glob-file-root");
  let params = glob_params(&root.join("a.rs"), "*.rs");
  let error = run_glob(&params).expect_err("a file is not a root");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));
}

#[test]
fn grep_reports_stable_ordered_lines_without_terminators() {
  let root = tree("search-grep-order");
  let result = run_grep(&grep_params(&root, "two|fn a")).expect("a walk");
  assert_eq!(
    grep_paths(&root, &result),
    vec![
      ("a.rs".to_string(), 1, "fn a() {}".to_string()),
      // The CRLF file reports the line without its `\r`.
      ("crlf.txt".to_string(), 2, "two".to_string()),
    ]
  );
  assert_eq!(result.path, path::display(&root));
  assert_eq!(result.total, 2);
  assert_eq!(result.page.total_lines, 2, "one row per matching line");
  let served = lines(&result);
  assert_eq!(
    result.page.text,
    format!(
      "1:    {}:1: fn a() {{}}\n2:    {}:2: two",
      served[0].path, served[1].path
    ),
    "a matching line is its own bytes, never escaped"
  );
}

#[test]
fn grep_skips_binary_and_non_utf8_files() {
  let root = tree("search-grep-binary");
  let result = run_grep(&grep_params(&root, "fn")).expect("a walk");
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
  let mut params = grep_params(&root, "fn");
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
fn grep_filters_basename_and_braces_before_counting() {
  let root = tree("search-include-extensions");
  for file in ["first.ts", "src/a.js", "src/deep/b.jsx", "other.tsx"] {
    write(root.join(file), "selected\n");
  }
  let mut params = grep_params(&root, "selected");
  for (pattern, expected) in [
    ("*.ts", vec!["first.ts"]),
    ("*.{js,jsx}", vec!["src/a.js", "src/deep/b.jsx"]),
    ("*.none", vec![]),
  ] {
    params.include = Some(pattern.into());
    let result = run_grep(&params).expect("valid include");
    let files: Vec<_> = grep_paths(&root, &result)
      .into_iter()
      .map(|row| row.0)
      .collect();
    assert_eq!(files, expected);
  }
  params.include = Some("!*.js".into());
  assert_bad_frame(&run_grep(&params).expect_err("negative include"), "include");
}

#[test]
fn grep_reads_one_named_file_even_when_it_is_hidden() {
  let root = tree("search-grep-single");
  let file = root.join(".hidden/h.rs");
  let params = grep_params(&file, "fn h");
  let result = run_grep(&params).expect("a walk");
  assert_eq!(result.path, path::display(&file));
  assert_eq!(
    grep_paths(&file, &result),
    vec![("".to_string(), 1, "fn h() {}".to_string())]
  );
  // A rooted glob sees the explicitly named file by its own basename.
  let mut included = grep_params(&file, "fn h");
  included.include = Some("**/*.rs".to_string());
  let included = run_grep(&included).expect("a walk");
  assert_eq!(lines(&included).len(), 1);
  // An `include` that cannot match the file's own name filters it out.
  let mut filtered = grep_params(&file, "fn h");
  filtered.include = Some("*.txt".to_string());
  let empty = run_grep(&filtered).expect("a walk");
  assert!(lines(&empty).is_empty());
  assert_eq!(empty.page.text, "1:No matches.");
  assert!(!empty.page.truncated);
}

#[test]
fn grep_refuses_a_broken_regex_or_include() {
  let root = tree("search-grep-invalid");
  for pattern in ["", "(", "a{2,1}"] {
    let error = run_grep(&grep_params(&root, pattern)).expect_err("a broken regex must be refused");
    assert_bad_frame(&error, "pattern");
  }
  for include in ["", "!*.rs", "../*.rs", "src/[", "C:/x"] {
    let mut params = grep_params(&root, "fn");
    params.include = Some(include.to_string());
    let error = run_grep(&params).expect_err("a broken include must be refused");
    assert_bad_frame(&error, "include");
  }
}

#[test]
fn grep_ignores_case_only_when_asked() {
  let root = tree("search-grep-case");
  let sensitive = run_grep(&grep_params(&root, "TWO")).expect("a walk");
  assert!(lines(&sensitive).is_empty());
  let mut params = grep_params(&root, "TWO");
  params.ignore_case = Some(true);
  let insensitive = run_grep(&params).expect("a walk");
  assert_eq!(
    grep_paths(&root, &insensitive),
    vec![("crlf.txt".to_string(), 2, "two".to_string())]
  );

  let unicode = root.join("unicode.txt");
  std::fs::write(&unicode, "ſ\n").expect("write Unicode case sample");
  let sensitive = run_grep(&grep_params(&unicode, "s")).expect("case-sensitive Unicode control");
  assert!(lines(&sensitive).is_empty());
  let mut params = grep_params(&unicode, "s");
  params.ignore_case = Some(true);
  let folded = run_grep(&params).expect("Unicode simple case folding");
  assert_eq!(lines(&folded).len(), 1);
}

#[test]
fn grep_count_counts_every_matching_line_and_keeps_no_text() {
  let root = temp_dir("search-grep-count");
  let root = std::fs::canonicalize(root).expect("canonical root");
  write(root.join("a.rs"), "fn a() {}\nfn b() {}\nlet x = 1;\n");
  write(root.join("b.rs"), "fn c() {}\n");
  write(root.join("none.txt"), "plain\n");

  let mut params = grep_params(&root, "fn");
  params.mode = Some(GrepMode::Count);
  let result = run_grep(&params).expect("a walk");
  let served = counts(&result);
  assert_eq!(served.len(), 2, "one row per file with at least one match");
  assert_eq!(served[0].count, 2, "a.rs matches two lines");
  assert_eq!(served[1].count, 1, "b.rs matches one");
  assert_eq!(result.total, 2);
  assert_eq!(
    result.page.text,
    format!("1:- {}: 2\n2:- {}: 1", served[0].path, served[1].path)
  );

  // The count document pages by file, not by matching line.
  params.selector = Some(vec!["2".to_string()]);
  let second = run_grep(&params).expect("a walk");
  assert_eq!(counts(&second).len(), 1);
  assert_eq!(counts(&second)[0].count, 1);
  assert_eq!(second.page.total_lines, 2);

  // The count is the complete count even when the file matches far more often
  // than one page of lines would hold.
  let many = root.join("many.txt");
  let body: String = (0..5_000)
    .map(|index| format!("fn n{index}() {{}}\n"))
    .collect();
  std::fs::write(&many, body).expect("write many matches");
  let mut params = grep_params(&root, "fn");
  params.mode = Some(GrepMode::Count);
  let counted = run_grep(&params).expect("a walk");
  let many_row = counts(&counted)
    .iter()
    .find(|row| row.count == 5_000)
    .expect("the whole file is counted");
  assert_eq!(many_row.path, path::display(&many));
}

#[test]
fn a_search_answers_every_match_past_the_old_thousand_result_budget() {
  let root = temp_dir("search-past-budget");
  let root = std::fs::canonicalize(root).expect("canonical root");
  let count = 1_200_u64;
  for index in 0..count {
    write(root.join(format!("f{index:04}.rs")), "fn one() {}\n");
  }

  let globbed = run_glob(&glob_params(&root, "*.rs")).expect("a walk");
  assert_eq!(globbed.total, 1_200, "the walk keeps every match");
  assert_eq!(globbed.matches.len(), 1_200, "the default page serves them");
  assert_eq!(globbed.page.total_lines, 1_202);
  assert!(!globbed.page.truncated);

  let mut params = grep_params(&root, "fn");
  params.mode = Some(GrepMode::Count);
  let counted = run_grep(&params).expect("a walk");
  assert_eq!(counted.total, 1_200, "one row per file with a match");
  assert_eq!(counts(&counted).len(), 1_200);
  assert!(
    counts(&counted).iter().all(|row| row.count == 1),
    "each file's complete count"
  );
}

#[test]
fn a_missing_root_is_path_invalid() {
  let root = tree("search-missing");
  let missing = root.join("nope");
  let error =
    run_grep(&grep_params(&missing, "fn")).expect_err("a missing root cannot be searched");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
  let error =
    run_glob(&glob_params(&missing, "*.rs")).expect_err("a missing root cannot be walked");
  assert_eq!(error.code.as_str(), "path_invalid");
}

fn stream_task(
  id: &str,
  method: &str,
  params: serde_json::Value,
  stop: StopSignal,
) -> (
  StreamTask,
  mpsc::Receiver<sigil_protocol::frame::WeavedToSigil>,
) {
  let (out, rx) = mpsc::channel(4);
  let task = StreamTask {
    request: Request {
      id: id.to_string(),
      method: method.to_string(),
      params,
      agent: None,
      session: None,
      deadline_ms: 5_000,
      binding: None,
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
  let params = serde_json::to_value(glob_params(&root, "*.rs")).expect("params encode");
  let stop = StopSignal::new();
  stop.stop();
  let (task, _rx) = stream_task("g1", METHOD_SEARCH_GLOB, params, stop);
  let terminal = glob(task, Arc::new(Registry::new()), NodeCwd::default()).await;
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
  let params = serde_json::to_value(grep_params(&root, "fn")).expect("params encode");
  let stop = StopSignal::new();
  stop.stop();
  let (task, _rx) = stream_task("g2", METHOD_SEARCH_GREP, params, stop);
  let terminal = grep(task, Arc::new(Registry::new()), NodeCwd::default()).await;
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

#[cfg(unix)]
#[test]
fn a_linked_search_root_keeps_the_workspace_spelling_it_was_given() {
  use sigil_protocol::rpc::workspace::WorkspaceOpenParams;

  let root = std::fs::canonicalize(temp_dir("search-linked-root")).expect("canonical root");
  let outside = std::fs::canonicalize(temp_dir("search-linked-target")).expect("canonical target");
  write(outside.join("x.rs"), "fn x() {}\n");
  write(outside.join("sub").join("y.rs"), "fn y() {}\n");
  std::os::unix::fs::symlink(&outside, root.join("linkdir")).expect("link the target");

  let registry = Registry::new();
  let name = "proj".to_string();
  registry
    .open(&WorkspaceOpenParams {
      path: path::display(&root),
      name: Some(name.clone()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the workspace");

  // The caller names the link; routing accepts it, and the walk visits the
  // canonical directory it resolves to.
  let accepted = registry.resolve(&name, "linkdir").expect("the link routes");
  let params = SearchGlobParams {
    path: Some(path::display(&accepted)),
    pattern: "*.rs".to_string(),
    workspace: Some(name.clone()),
    max_results: None,
    selector: None,
    program_bytes: None,
  };
  let plan = plan_glob(&params, &Some(name.clone()), &registry).expect("plan");
  assert_eq!(plan.root, outside);
  let result = walk_glob(&plan, &StopSignal::new()).expect("walk");

  // Both the root and every row keep the spelling the same workspace accepts
  // back: the canonical suffix rebased on the accepted root.
  assert_eq!(result.path, path::display(Path::new("linkdir")));
  let mut rows: Vec<String> = result
    .matches
    .iter()
    .map(|entry| entry.path.clone())
    .collect();
  rows.sort();
  let mut copyable = vec![
    path::display(&Path::new("linkdir").join("sub").join("y.rs")),
    path::display(&Path::new("linkdir").join("x.rs")),
  ];
  copyable.sort();
  assert_eq!(rows, copyable);
  // Reading a reported row back through the same workspace reaches the file the
  // walk actually visited.
  let mut read_back: Vec<String> = rows
    .iter()
    .map(|row| {
      path::display(
        &std::fs::canonicalize(registry.resolve(&name, row).expect("the row routes back"))
          .expect("canonical row"),
      )
    })
    .collect();
  read_back.sort();
  let mut reached = vec![
    path::display(&outside.join("sub").join("y.rs")),
    path::display(&outside.join("x.rs")),
  ];
  reached.sort();
  assert_eq!(read_back, reached);

  // A grep row uses the same rebased spelling as the glob row.
  let params = SearchGrepParams {
    path: Some(path::display(
      &registry.resolve(&name, "linkdir").expect("the link routes"),
    )),
    pattern: "fn ".to_string(),
    include: None,
    workspace: Some(name.clone()),
    mode: None,
    ignore_case: None,
    selector: None,
    program_bytes: None,
  };
  let plan = plan_grep(&params, &Some(name.clone()), &registry).expect("plan");
  let result = walk_grep(&plan, &StopSignal::new()).expect("walk");
  assert_eq!(result.path, path::display(Path::new("linkdir")));
  let mut matched: Vec<String> = lines(&result)
    .iter()
    .map(|entry| entry.path.clone())
    .collect();
  matched.sort();
  assert_eq!(matched, copyable);

  // An ordinary subdirectory is unchanged: it is already inside the root.
  std::fs::create_dir_all(root.join("src")).expect("create src");
  write(root.join("src").join("y.rs"), "fn y() {}\n");
  let accepted = registry
    .resolve(&name, "src")
    .expect("the subdirectory routes");
  let params = SearchGlobParams {
    path: Some(path::display(&accepted)),
    pattern: "*.rs".to_string(),
    workspace: Some(name.clone()),
    max_results: None,
    selector: None,
    program_bytes: None,
  };
  let plan = plan_glob(&params, &Some(name), &registry).expect("plan");
  let result = walk_glob(&plan, &StopSignal::new()).expect("walk");
  assert_eq!(result.path, "src");
}

#[test]
fn program_glob_returns_every_match_unpaged() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = tree("search-program-glob");
  let mut params = glob_params(&root, "*.rs");
  params.selector = Some(vec!["3-3".to_string()]);
  params.program_bytes = Some(4_096);
  let result = run_glob(&params).expect("walk");
  assert_eq!(result.matches.len(), 1, "the display page serves one row");
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Complete);
  let value = program.value.expect("value");
  assert_eq!(value["path"], serde_json::json!(path::display(&root)));
  assert_eq!(value["total"], 3);
  let matches = value["matches"].as_array().expect("matches");
  assert_eq!(matches.len(), 3);
  let expected = [
    path::display(&root.join("a.rs")),
    path::display(&root.join("src").join("c.rs")),
    path::display(&root.join("src").join("deep").join("d.rs")),
  ];
  for (row, path) in matches.iter().zip(expected) {
    assert_eq!(row["path"], path);
    assert_eq!(row["kind"], "file");
  }

  let mut limited = glob_params(&root, "*.rs");
  limited.program_bytes = Some(8);
  let program = run_glob(&limited).expect("walk").program.expect("program");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());
  assert_eq!(program.reason.as_deref(), Some("program_bytes"));

  let mut stopped = glob_params(&root, "*.rs");
  stopped.program_bytes = Some(4_096);
  stopped.max_results = Some(1);
  let program = run_glob(&stopped)
    .expect("bounded scan")
    .program
    .expect("program");
  assert_eq!(program.status, ProgramStatus::Partial);
  assert_eq!(program.reason.as_deref(), Some("max_results"));
  assert_eq!(program.value.expect("one match")["total"], 1);
  let mut empty = glob_params(&root, "*.nothing");
  empty.program_bytes = Some(4_096);
  let program = run_glob(&empty).expect("walk").program.expect("program");
  assert_eq!(program.status, ProgramStatus::Complete);
  assert_eq!(
    program.value,
    Some(serde_json::json!({
        "path": path::display(&root),
        "matches": [],
        "total": 0,
    }))
  );

  assert!(
    run_glob(&glob_params(&root, "*.rs"))
      .expect("walk")
      .program
      .is_none()
  );
}

#[test]
fn program_grep_content_carries_positions_and_one_line_context() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = std::fs::canonicalize(temp_dir("search-program-grep")).expect("canonical root");
  let file = root.join("a.txt");
  write(
    file.clone(),
    "match first\nbefore\n中文match x\r\n\n  match again",
  );
  let mut params = grep_params(&root, "match");
  params.selector = Some(vec!["1-1".to_string()]);
  params.program_bytes = Some(8_192);
  let result = run_grep(&params).expect("walk");
  assert_eq!(lines(&result).len(), 1, "the page serves one matching line");
  assert_eq!(result.total, 3);
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Complete);
  let value = program.value.expect("value");
  let shown = path::display(&file);
  assert_eq!(value["path"], serde_json::json!(path::display(&root)));
  assert_eq!(value["total"], 3);
  assert_eq!(
    value["matches"],
    serde_json::json!([
        {
            "path": shown,
            "line": 1,
            "column": 1,
            "text": "match first",
            "after": ["before"],
        },
        {
            "path": shown,
            "line": 3,
            "column": 3,
            "text": "中文match x",
            "before": ["before"],
            "after": [""],
        },
        {
            "path": shown,
            "line": 5,
            "column": 3,
            "text": "  match again",
            "before": [""],
        },
    ])
  );

  // A matching pattern with no rows is a complete empty array.
  let mut none = grep_params(&root, "nothing-matches");
  none.program_bytes = Some(4_096);
  let program = run_grep(&none).expect("walk").program.expect("program");
  assert_eq!(program.status, ProgramStatus::Complete);
  assert_eq!(
    program.value,
    Some(serde_json::json!({
        "path": path::display(&root),
        "matches": [],
        "total": 0,
    }))
  );

  let mut limited = grep_params(&root, "match");
  limited.program_bytes = Some(8);
  let program = run_grep(&limited).expect("walk").program.expect("program");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());
  assert!(
    run_grep(&grep_params(&root, "match"))
      .expect("walk")
      .program
      .is_none()
  );
}

#[test]
fn program_grep_discards_rows_from_a_file_that_turns_out_binary() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = std::fs::canonicalize(temp_dir("search-program-rollback")).expect("canonical root");
  write(root.join("a.txt"), b"match\nsecond\n\xff\n");
  write(root.join("b.txt"), b"match\n");
  let mut params = grep_params(&root, "match");
  params.program_bytes = Some(4_096);
  let result = run_grep(&params).expect("walk");
  assert_eq!(
    result.total, 1,
    "the binary file is skipped as display data"
  );
  let program = result.program.expect("program data");
  assert_eq!(
    program.status,
    ProgramStatus::Complete,
    "skipping a binary file is not an I/O failure"
  );
  let value = program.value.expect("value");
  assert_eq!(
    value["matches"],
    serde_json::json!([{
        "path": path::display(&root.join("b.txt")),
        "line": 1,
        "column": 1,
        "text": "match",
    }])
  );
  assert_eq!(value["total"], 1);
}

#[test]
fn program_grep_count_returns_every_count_unpaged() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = tree("search-program-count");
  let mut params = grep_params(&root, "fn");
  params.mode = Some(GrepMode::Count);
  params.selector = Some(vec!["1-1".to_string()]);
  params.program_bytes = Some(4_096);
  let result = run_grep(&params).expect("walk");
  assert_eq!(counts(&result).len(), 1, "the page serves one count");
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Complete);
  assert_eq!(
    program.value,
    Some(serde_json::json!({
        "path": path::display(&root),
        "counts": [
            { "path": path::display(&root.join("a.rs")), "count": 1 },
            {
                "path": path::display(&root.join("src").join("c.rs")),
                "count": 1,
            },
            {
                "path": path::display(&root.join("src").join("deep").join("d.rs")),
                "count": 1,
            },
        ],
        "total": 3,
    }))
  );

  let mut limited = grep_params(&root, "fn");
  limited.mode = Some(GrepMode::Count);
  limited.program_bytes = Some(8);
  let program = run_grep(&limited).expect("walk").program.expect("program");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());
}

#[tokio::test]
async fn a_streamed_glob_without_a_path_uses_the_node_default_and_returns_program() {
  let root = std::fs::canonicalize(temp_dir("search-program-default")).expect("canonical root");
  write(root.join("a.rs"), "fn a() {}\n");
  // The node default must be an explicit usable directory, never the host cwd.
  let configured_path = path::display(&root);
  let configured = NodeCwd::for_test(Some(&configured_path), None, None);
  let params = serde_json::json!({
      "pattern": "*.rs",
      "program_bytes": 4096,
  });
  let (task, _rx) = stream_task("g3", METHOD_SEARCH_GLOB, params, StopSignal::new());
  let terminal = glob(task, Arc::new(Registry::new()), configured).await;
  let Terminal::Ok(value) = terminal else {
    panic!("a search with the node default must succeed");
  };
  assert_eq!(value["path"], path::display(&root));
  assert_eq!(value["total"], 1);
  assert_eq!(value["program"]["status"], "complete");
  assert_eq!(
    value["program"]["value"]["matches"][0]["path"],
    path::display(&root.join("a.rs"))
  );

  // Without a configured default or a trusted startup directory, omission is a
  // field-labelled bad_frame rather than a fallback to `/`.
  let params = serde_json::json!({ "pattern": "*.rs" });
  let (task, _rx) = stream_task("g4", METHOD_SEARCH_GLOB, params, StopSignal::new());
  let terminal = glob(task, Arc::new(Registry::new()), NodeCwd::default()).await;
  let Terminal::Err(error) = terminal else {
    panic!("an unavailable default must fail");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  let data = error.data.expect("structured data");
  assert_eq!(data["reason"], "invalid_params");
  assert_eq!(data["field"], "path");

  // An explicit empty path is still refused by path validation.
  let mut params = glob_params(&root, "*.rs");
  params.path = Some(String::new());
  let error = run_glob(&params).expect_err("empty path");
  assert_eq!(error.code.as_str(), "path_invalid");
}

#[tokio::test]
async fn explicit_null_search_path_is_rejected_before_default_resolution() {
  let root = std::fs::canonicalize(temp_dir("search-null-path")).expect("canonical root");
  write(root.join("a.rs"), "fn a() {}\n");
  let configured = NodeCwd::for_test(Some(&path::display(&root)), None, None);

  let (task, _rx) = stream_task(
    "n1",
    METHOD_SEARCH_GLOB,
    serde_json::json!({ "path": null, "pattern": "*.rs" }),
    StopSignal::new(),
  );
  let terminal = glob(task, Arc::new(Registry::new()), configured.clone()).await;
  let Terminal::Err(error) = terminal else {
    panic!("a null glob path must not use the node default");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(error.reason(), Some("invalid_params"));

  let (task, _rx) = stream_task(
    "n2",
    METHOD_SEARCH_GREP,
    serde_json::json!({ "path": null, "pattern": "fn" }),
    StopSignal::new(),
  );
  let terminal = grep(task, Arc::new(Registry::new()), configured).await;
  let Terminal::Err(error) = terminal else {
    panic!("a null grep path must not use the node default");
  };
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(error.reason(), Some("invalid_params"));

  let mut params = grep_params(&root, "fn");
  params.path = Some(String::new());
  let error = run_grep(&params).expect_err("an explicit empty grep path is invalid");
  assert_eq!(error.code.as_str(), "path_invalid");
}

#[test]
fn program_grep_treats_binary_skips_as_complete_zero_not_io_errors() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = std::fs::canonicalize(temp_dir("search-program-binary-only")).expect("canonical root");
  write(root.join("mixed.dat"), b"match\n\xff\n");
  for mode in [None, Some(GrepMode::Count)] {
    let mut params = grep_params(&root, "match");
    params.mode = mode;
    params.program_bytes = Some(4_096);
    let result = run_grep(&params).expect("walk");
    assert_eq!(result.total, 0, "binary content is skipped");
    let program = result.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Complete);
    assert_eq!(program.value.expect("value")["total"], 0);
  }
}

#[test]
fn program_glob_marks_a_vanished_directory_walk_partial() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = tree("search-program-glob-io");
  let registry = Registry::new();
  let mut params = glob_params(&root, "*.rs");
  params.program_bytes = Some(4_096);
  let plan = plan_glob(&params, &None, &registry).expect("plan");
  std::fs::remove_dir_all(&root).expect("remove the root before walking");
  let result = walk_glob(&plan, &StopSignal::new()).expect("walk");
  assert!(result.matches.is_empty());
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Partial);
  assert_eq!(program.reason.as_deref(), Some("io_error"));
  assert_eq!(program.value.expect("value")["total"], 0);
}

#[test]
fn program_grep_directory_errors_are_partial_for_content_and_count() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root = tree("search-program-grep-dir-io");
  let registry = Registry::new();
  let mut content = grep_params(&root, "fn");
  content.program_bytes = Some(4_096);
  let content_plan = plan_grep(&content, &None, &registry).expect("content plan");
  let mut count = grep_params(&root, "fn");
  count.mode = Some(GrepMode::Count);
  count.program_bytes = Some(4_096);
  let count_plan = plan_grep(&count, &None, &registry).expect("count plan");
  std::fs::remove_dir_all(&root).expect("remove the root before walking");

  for result in [
    walk_grep(&content_plan, &StopSignal::new()).expect("content walk"),
    walk_grep(&count_plan, &StopSignal::new()).expect("count walk"),
  ] {
    assert_eq!(result.total, 0);
    let program = result.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Partial);
    assert_eq!(program.reason.as_deref(), Some("io_error"));
    assert_eq!(program.value.expect("value")["total"], 0);
  }
}

#[test]
fn program_grep_file_errors_are_partial_for_content_and_count() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let root =
    std::fs::canonicalize(temp_dir("search-program-grep-file-io")).expect("canonical root");
  let file = root.join("a.txt");
  write(file.clone(), "match\n");
  let registry = Registry::new();
  let mut content = grep_params(&file, "match");
  content.program_bytes = Some(4_096);
  let content_plan = plan_grep(&content, &None, &registry).expect("content plan");
  let mut count = grep_params(&file, "match");
  count.mode = Some(GrepMode::Count);
  count.program_bytes = Some(4_096);
  let count_plan = plan_grep(&count, &None, &registry).expect("count plan");
  std::fs::remove_file(&file).expect("remove the file before scanning");

  for result in [
    walk_grep(&content_plan, &StopSignal::new()).expect("content walk"),
    walk_grep(&count_plan, &StopSignal::new()).expect("count walk"),
  ] {
    assert_eq!(result.total, 0);
    let program = result.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Partial);
    assert_eq!(program.reason.as_deref(), Some("io_error"));
    assert_eq!(program.value.expect("value")["total"], 0);
  }
}
