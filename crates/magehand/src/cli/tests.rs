use std::sync::atomic::{AtomicU64, Ordering};

use super::normalize;

static NEXT_FILE: AtomicU64 = AtomicU64::new(0);

fn args(items: &[&str]) -> Vec<String> {
  items.iter().map(|item| (*item).to_string()).collect()
}

fn read_strings(items: &[&str]) -> Vec<String> {
  normalize("toolcall", args(items)).unwrap()
}

fn temp_input(contents: &str) -> (std::path::PathBuf, String) {
  let id = NEXT_FILE.fetch_add(1, Ordering::Relaxed);
  let path = std::env::temp_dir().join(format!(
    "magehand-core-cli-{}-{id}.json",
    std::process::id()
  ));
  std::fs::write(&path, contents).unwrap();
  let marker = format!("@{}", path.display());
  (path, marker)
}

#[test]
fn expands_business_file_markers_and_explicit_json_input() {
  let (path, marker) = temp_input("{}");
  let bare = vec![
    "lsp".to_string(),
    "request".to_string(),
    "--json".to_string(),
    marker.clone(),
  ];
  assert_eq!(
    normalize("toolcall", bare).unwrap(),
    args(&["lsp", "request", "--json", "-j", "{}"])
  );
  let explicit = vec![
    "lsp".to_string(),
    "request".to_string(),
    "-j".to_string(),
    marker.clone(),
  ];
  assert_eq!(
    normalize("toolcall", explicit).unwrap(),
    args(&["lsp", "request", "-j", "{}"])
  );
  assert_eq!(
    normalize("lsp_request", vec!["--json".to_string(), marker]).unwrap(),
    args(&["--json", "-j", "{}"])
  );
  std::fs::remove_file(path).unwrap();
}

#[test]
fn keeps_route_operands_and_ignored_operands_untouched() {
  assert_eq!(
    read_strings(&["mcp", "global", "server", "@missing-route-operand"]),
    args(&["mcp", "global", "server", "@missing-route-operand"])
  );
  assert_eq!(
    read_strings(&["lsp", "request", "--help", "@missing-after-help"]),
    args(&["lsp", "request", "--help", "@missing-after-help"])
  );
  assert_eq!(
    read_strings(&["lsp", "request", "--", "@missing-after-stop"]),
    args(&["lsp", "request", "--", "@missing-after-stop"])
  );
  assert_eq!(
    read_strings(&["lsp", "request", "--path", "@literal"]),
    args(&["lsp", "request", "--path", "@literal"])
  );
  assert_eq!(
    read_strings(&["lsp", "request", "--path", "-"]),
    args(&["lsp", "request", "--path", "-"])
  );
  assert_eq!(
    normalize("mcp__ws__s_t", args(&["--json", "--path", "@literal"])).unwrap(),
    args(&["--json", "--path", "@literal"])
  );
  for items in [
    &["lsp", "request", "--path", "x", "@missing-after-named"][..],
    &["lsp", "request", "-j", "{}", "@missing-after-input"][..],
    &["lsp", "request", "-j", "{}", "-j", "@missing-repeat"][..],
  ] {
    assert_eq!(read_strings(items), args(items));
  }
}

#[test]
fn malformed_routes_and_builtin_topics_do_not_read_paths() {
  for items in [
    &["mcp", "global", "--file", "@missing-before-options"][..],
    &["ls", "@missing-ls"][..],
    &["help", "ls", "extra", "@missing-help"][..],
    &["--bogus", "@missing-unknown"][..],
    &["--json", "--help", "@missing-main-help"][..],
  ] {
    let original = args(items);
    assert_eq!(normalize("toolcall", original.clone()).unwrap(), original);
  }
}
