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
  let root = Path::new(if cfg!(windows) {
    r"C:\work\proj"
  } else {
    "/work/proj"
  });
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
  let beside = Path::new(if cfg!(windows) {
    r"C:\elsewhere\a.rs"
  } else {
    "/elsewhere/a.rs"
  });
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

#[cfg(windows)]
#[test]
fn windows_paths_accept_native_roots_and_reject_dos_aliases() {
  for raw in [
    "C:/work\\\\has spaces/\u{4e2d}.rs",
    r"\\server\share\folder\main.rs",
    "//server/share",
    r"C:\src\console.txt",
  ] {
    assert_eq!(validate(raw).unwrap().as_os_str(), raw);
  }
  for raw in [
    r"C:work\a.rs",
    r"\work\a.rs",
    r"\\server",
    r"\\.\NUL",
    r"/\?/C:\work\a.rs",
    r"/\./NUL",
    r"\\server\PIPE\a",
    r"C:\work\NuL.txt",
    r"C:\work\AUX .txt",
    "C:/work/LpT\u{b2}.txt",
    r"C:\work\file.txt:stream",
    r"C:\work\folder.\file.txt",
    r"C:\work\file.txt ",
    r"C:\work\D:\elsewhere",
  ] {
    let error = validate(raw).expect_err(raw);
    assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET), "{raw}");
  }
}

#[cfg(windows)]
#[test]
fn a_canonical_long_windows_path_can_be_used_again_without_its_internal_prefix() {
  let root = crate::test_support::temp_dir("native-long-path");
  let mut dir = root.clone();
  for _ in 0..12 {
    dir.push("nested directory with spaces");
  }
  std::fs::create_dir_all(&dir).unwrap();
  let file = dir.join("\u{4e2d}.txt");
  std::fs::write(&file, "content").unwrap();
  let canonical = std::fs::canonicalize(&file).unwrap();
  let wire = display(&canonical);
  assert!(wire.encode_utf16().count() > 260);
  assert!(!wire.starts_with(r"\\?\"));
  let resolved = validate(&wire).unwrap();
  assert_eq!(std::fs::canonicalize(&resolved).unwrap(), canonical);
  assert_eq!(std::fs::read(resolved).unwrap(), b"content");
}

#[cfg(windows)]
#[test]
fn replacing_a_windows_file_changes_its_version_even_with_the_same_size_and_time() {
  use std::fs::{self, FileTimes, OpenOptions};
  use std::time::{Duration, UNIX_EPOCH};

  let root = crate::test_support::temp_dir("native-file-identity");
  let target = root.join("observed.txt");
  let replacement = root.join("replacement.txt");
  let modified = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
  for (file, bytes) in [(&target, b"old"), (&replacement, b"new")] {
    fs::write(file, bytes).unwrap();
    OpenOptions::new()
      .write(true)
      .open(file)
      .unwrap()
      .set_times(FileTimes::new().set_modified(modified))
      .unwrap();
  }
  let before = fs::metadata(&target).unwrap();
  // Keep the original file allocated, so its identity cannot be reused.
  fs::rename(&target, root.join("previous.txt")).unwrap();
  fs::rename(&replacement, &target).unwrap();
  let after = fs::metadata(&target).unwrap();
  assert_eq!(before.len(), after.len());
  assert_eq!(before.modified().unwrap(), after.modified().unwrap());
  assert_ne!(version(&before), version(&after));
}

#[cfg(windows)]
#[test]
fn canonical_windows_paths_do_not_fold_case_sensitive_components() {
  let root = Path::new(r"\\?\C:\Work\Repo");
  assert!(contains(root, Path::new(r"c:/Work/Repo/src/main.rs")));
  assert!(!contains(root, Path::new(r"C:\Work\repo\src\main.rs")));
  assert!(!contains(
    root,
    Path::new(r"C:\Work\Repository\src\main.rs")
  ));
}

#[test]
fn containment_is_component_wise() {
  let root = Path::new("/srv/deny");
  assert!(contains(root, root));
  assert!(contains(root, Path::new("/srv/deny/a")));
  assert!(!contains(root, Path::new("/srv/deny2/a")));
  assert!(!contains(root, Path::new("/srv")));
}

#[test]
fn verbatim_prefixes_are_stripped_for_display() {
  assert_eq!(strip_verbatim(r"\\?\C:\work\a.ts".into()), r"C:\work\a.ts");
  assert_eq!(
    strip_verbatim(r"\\?\UNC\nas\share\a.ts".into()),
    r"\\nas\share\a.ts"
  );
  assert_eq!(strip_verbatim("/home/dev/a.ts".into()), "/home/dev/a.ts");
  let unsupported = r"\\?\Volume{some-guid}\a.ts";
  assert_eq!(strip_verbatim(unsupported.into()), unsupported);
}
