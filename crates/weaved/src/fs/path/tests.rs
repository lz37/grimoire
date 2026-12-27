use super::*;

#[test]
fn relative_empty_and_nul_paths_are_illegal() {
  for raw in ["", "src/a.ts", "./a.ts", "~/a.ts"] {
    let error = validate(raw).expect_err("must be rejected");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
  }
  let error = validate("/tmp/a\0b").expect_err("NUL must be rejected");
  assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
}

#[test]
fn the_windows_long_path_prefix_is_rejected_on_every_platform() {
  for raw in [r"\\?\C:\work\a.ts", "//?/C:/work/a.ts"] {
    let error = validate(raw).expect_err("must be rejected");
    assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
    assert!(error.message.contains("long-path"));
  }
}

#[cfg(unix)]
#[test]
fn absolute_paths_keep_their_tail_verbatim() {
  let raw = "/tmp/a b/c%20d/中文:1-2";
  let path = validate(raw).expect("valid");
  assert_eq!(path.to_string_lossy(), raw);
}

#[test]
fn a_missing_path_is_path_invalid_not_upstream() {
  let error = from_io(
    "/nope/x",
    "resolve",
    &std::io::Error::from(std::io::ErrorKind::NotFound),
  );
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(REASON_NOT_FOUND));
}

#[test]
fn other_io_failures_stay_upstream_with_the_errno() {
  let error = from_io(
    "/root/x",
    "open",
    &std::io::Error::from(std::io::ErrorKind::PermissionDenied),
  );
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some("io_error"));
  assert_eq!(
    error.data.as_ref().and_then(|data| data["kind"].as_str()),
    Some("permission_denied")
  );
}

#[test]
fn the_model_path_is_absolute_or_relative_to_a_root() {
  let root = Path::new("/work/proj");
  let nested = root.join("src").join("main.rs");
  // No workspace: the target's own absolute spelling, untouched.
  assert_eq!(model(&nested, None), display(&nested));
  // A workspace call: relative to the root, spelled the target's own way, so
  // the separators are whatever the target uses and this test says nothing
  // about `/`.
  let relative = nested.strip_prefix(root).expect("below the root");
  assert_eq!(model(&nested, Some(root)), display(relative));
  // The separator is the target's own, never a host `/` substituted for it.
  assert_eq!(
    model(&nested, Some(root)),
    format!("src{}main.rs", std::path::MAIN_SEPARATOR)
  );
  assert_eq!(model(root, Some(root)), ".", "the root itself is `.`");
  assert_eq!(display(root), model(root, None));
  // A path beside the root keeps its absolute spelling rather than a
  // fabricated relative one.
  let beside = Path::new("/elsewhere/a.rs");
  assert_eq!(model(beside, Some(root)), display(beside));
}

#[cfg(windows)]
#[test]
fn ordinary_lsp_paths_project_below_verbatim_workspace_roots() {
  let root = Path::new(r"\\?\C:\repo");
  assert_eq!(
    model(Path::new(r"C:\repo\src\lib.rs"), Some(root)),
    r"src\lib.rs"
  );
  assert_eq!(model(Path::new(r"C:\repo"), Some(root)), ".");
  let beside = r"C:\repository\src\lib.rs";
  assert_eq!(model(Path::new(beside), Some(root)), beside);
  let other_drive = r"D:\repo\src\lib.rs";
  assert_eq!(model(Path::new(other_drive), Some(root)), other_drive);

  let share = Path::new(r"\\?\UNC\server\share");
  assert_eq!(
    model(Path::new(r"\\server\share\src\lib.rs"), Some(share)),
    r"src\lib.rs"
  );
  let other_share = r"\\server\elsewhere\src\lib.rs";
  assert_eq!(model(Path::new(other_share), Some(share)), other_share);
}

#[test]
fn containment_is_component_wise() {
  assert!(within(Path::new("/srv/deny"), Path::new("/srv/deny")));
  assert!(within(Path::new("/srv/deny/a"), Path::new("/srv/deny")));
  assert!(!within(Path::new("/srv/deny2/a"), Path::new("/srv/deny")));
  assert!(!within(Path::new("/srv"), Path::new("/srv/deny")));
}

#[test]
fn verbatim_prefixes_are_stripped_for_display() {
  assert_eq!(strip_verbatim(r"\\?\C:\work\a.ts"), r"C:\work\a.ts");
  assert_eq!(
    strip_verbatim(r"\\?\UNC\nas\share\a.ts"),
    r"\\nas\share\a.ts"
  );
  assert_eq!(strip_verbatim("/home/dev/a.ts"), "/home/dev/a.ts");
}
