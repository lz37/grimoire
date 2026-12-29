use std::path::{Path, PathBuf};
use std::sync::Arc;

use sigil_protocol::rpc::fs::{FsReadParams, FsStatParams};

use super::*;
use crate::observe::Watch;
use crate::test_support::temp_dir;

fn workspace(label: &str) -> PathBuf {
  std::fs::canonicalize(temp_dir(label)).expect("canonical workspace")
}

fn observe(path: &Path, watch: &Watch) -> String {
  crate::fs::read(
    &FsReadParams {
      path: path::display(path),
      selector_fallback: None,
      selector: None,
      workspace: None,
      program_bytes: None,
    },
    watch,
  )
  .expect("read")
  .version
}

fn version_of(path: &Path) -> String {
  crate::fs::stat(&FsStatParams {
    path: path::display(path),
    workspace: None,
  })
  .expect("stat")
  .version
}

fn bytes(path: &Path) -> Vec<u8> {
  std::fs::read(path).expect("read file")
}

fn names(dir: &Path) -> Vec<String> {
  let mut names: Vec<String> = std::fs::read_dir(dir)
    .expect("read dir")
    .map(|entry| {
      entry
        .expect("entry")
        .file_name()
        .to_string_lossy()
        .into_owned()
    })
    .collect();
  names.sort();
  names
}

fn failure<T>(result: Result<T, ProtocolError>, code: &str) -> ProtocolError {
  let error = match result {
    Ok(_) => panic!("the operation must fail with {code}"),
    Err(error) => error,
  };
  assert_eq!(error.code.as_str(), code, "{error:?}");
  error
}

fn reason(error: &ProtocolError) -> &str {
  error
    .data
    .as_ref()
    .and_then(|data| data.get("reason"))
    .and_then(|reason| reason.as_str())
    .expect("structured reason")
}

#[test]
fn applies_add_update_move_and_delete_across_files_in_workspace_form() {
  let root = workspace("patch-multi");
  let update = root.join("a.txt");
  let old = root.join("old.txt");
  let gone = root.join("gone.txt");
  std::fs::write(&update, "one\ntwo\nthree\n").expect("write");
  std::fs::write(&old, "before\n").expect("write");
  std::fs::write(&gone, "bye\n").expect("write");
  let watch = Watch::default();
  observe(&update, &watch);
  observe(&old, &watch);
  observe(&gone, &watch);

  let input = "\
*** Begin Patch
*** Add File: new.txt
+hello
+world
*** Update File: a.txt
@@ section
 one
-two
+TWO
@@
 three
+four
*** Update File: old.txt
*** Move to: moved.txt
@@
-before
+after
*** Delete File: gone.txt
*** End Patch
";
  let report = apply_patch(input, Some(&root), &watch).expect("apply patch");

  assert!(report.failed.is_none());
  assert!(report.unattempted.is_empty());
  assert_eq!(report.applied.len(), 4);

  assert_eq!(report.applied[0].operation, PatchOperation::Add);
  assert_eq!(report.applied[0].path, "new.txt");
  assert_eq!(report.applied[0].from, None);
  assert_eq!(bytes(&root.join("new.txt")), b"hello\nworld\n".to_vec());
  assert_eq!(
    report.applied[0].version.as_deref(),
    Some(version_of(&root.join("new.txt")).as_str())
  );

  assert_eq!(report.applied[1].operation, PatchOperation::Update);
  assert_eq!(report.applied[1].path, "a.txt");
  assert_eq!(bytes(&update), b"one\nTWO\nthree\nfour\n".to_vec());
  assert_eq!(
    report.applied[1].version.as_deref(),
    Some(version_of(&update).as_str())
  );

  assert_eq!(report.applied[2].operation, PatchOperation::Move);
  assert_eq!(report.applied[2].path, "moved.txt");
  assert_eq!(report.applied[2].from.as_deref(), Some("old.txt"));
  assert!(!old.exists());
  assert_eq!(bytes(&root.join("moved.txt")), b"after\n".to_vec());
  assert_eq!(
    report.applied[2].version.as_deref(),
    Some(version_of(&root.join("moved.txt")).as_str())
  );

  assert_eq!(report.applied[3].operation, PatchOperation::Delete);
  assert_eq!(report.applied[3].path, "gone.txt");
  assert_eq!(report.applied[3].version, None);
  assert!(!gone.exists());

  assert_eq!(
    names(&root),
    vec!["a.txt", "moved.txt", "new.txt"],
    "no temp files survive"
  );
}

#[test]
fn preserves_trailing_newline_state_and_crlf_style() {
  let root = workspace("patch-newlines");
  let unterminated = root.join("u.txt");
  let terminated = root.join("t.txt");
  let crlf = root.join("c.txt");
  std::fs::write(&unterminated, "a\nb").expect("write");
  std::fs::write(&terminated, "a\nb\n").expect("write");
  std::fs::write(&crlf, "a\r\nb\r\n").expect("write");
  let watch = Watch::default();
  observe(&unterminated, &watch);
  observe(&terminated, &watch);
  observe(&crlf, &watch);

  let input = "\
*** Begin Patch
*** Update File: u.txt
@@
 a
 b
+c
*** Update File: t.txt
@@
 a
-b
+B
*** Update File: c.txt
@@
 a
-b
+B
*** End Patch
";
  apply_patch(input, Some(&root), &watch).expect("apply patch");

  assert_eq!(bytes(&unterminated), b"a\nb\nc".to_vec());
  assert_eq!(bytes(&terminated), b"a\nB\n".to_vec());
  assert_eq!(bytes(&crlf), b"a\r\nB\r\n".to_vec());
}

#[test]
fn deleting_the_unterminated_last_line_leaves_the_previous_terminator() {
  let root = workspace("patch-tail-delete");
  let path = root.join("a.txt");
  std::fs::write(&path, "a\nb").expect("write");
  let watch = Watch::default();
  observe(&path, &watch);

  apply_patch(
    "*** Begin Patch\n*** Update File: a.txt\n@@\n a\n-b\n*** End Patch\n",
    Some(&root),
    &watch,
  )
  .expect("apply patch");

  assert_eq!(bytes(&path), b"a\n".to_vec());
}

#[test]
fn a_later_bad_hunk_writes_nothing() {
  let root = workspace("patch-bad-hunk");
  let first = root.join("first.txt");
  let second = root.join("second.txt");
  std::fs::write(&first, "one\n").expect("write");
  std::fs::write(&second, "alpha\nbeta\n").expect("write");
  let watch = Watch::default();
  let first_version = observe(&first, &watch);
  let second_version = observe(&second, &watch);

  let input = "\
*** Begin Patch
*** Update File: first.txt
@@
-one
+TWO
*** Update File: second.txt
@@
 alpha
-gamma
+gamma
*** End Patch
";
  let error = failure(apply_patch(input, Some(&root), &watch), "edit_no_match");
  assert_eq!(reason(&error), REASON_HUNK_NO_MATCH);
  assert_eq!(bytes(&first), b"one\n".to_vec());
  assert_eq!(bytes(&second), b"alpha\nbeta\n".to_vec());
  assert_eq!(version_of(&first), first_version);
  assert_eq!(version_of(&second), second_version);
  assert_eq!(names(&root), vec!["first.txt", "second.txt"]);
}

#[test]
fn ambiguous_hunk_writes_nothing() {
  let root = workspace("patch-ambiguous");
  let path = root.join("a.txt");
  std::fs::write(&path, "x\nsame\nx\nsame\n").expect("write");
  let watch = Watch::default();
  let before = observe(&path, &watch);

  let error = failure(
    apply_patch(
      "*** Begin Patch\n*** Update File: a.txt\n@@\n x\n-same\n+new\n*** End Patch\n",
      Some(&root),
      &watch,
    ),
    "edit_ambiguous",
  );
  assert_eq!(reason(&error), REASON_HUNK_AMBIGUOUS);
  assert_eq!(bytes(&path), b"x\nsame\nx\nsame\n".to_vec());
  assert_eq!(version_of(&path), before);
}

#[test]
fn move_collision_and_duplicate_targets_are_refused_before_writes() {
  let root = workspace("patch-collision");
  let source = root.join("source.txt");
  let occupied = root.join("occupied.txt");
  std::fs::write(&source, "s\n").expect("write");
  std::fs::write(&occupied, "o\n").expect("write");
  let watch = Watch::default();
  observe(&source, &watch);
  observe(&occupied, &watch);

  let collision = "\
*** Begin Patch
*** Update File: source.txt
*** Move to: occupied.txt
*** End Patch
";
  let error = failure(
    apply_patch(collision, Some(&root), &watch),
    "precondition_failed",
  );
  assert_eq!(reason(&error), "already_exists");
  assert_eq!(bytes(&source), b"s\n".to_vec());
  assert_eq!(bytes(&occupied), b"o\n".to_vec());

  let duplicate = "\
*** Begin Patch
*** Update File: source.txt
@@
-s
+a
*** Add File: source.txt
+x
*** End Patch
";
  let error = failure(apply_patch(duplicate, Some(&root), &watch), "bad_frame");
  assert_eq!(reason(&error), "invalid_params");
  assert_eq!(bytes(&source), b"s\n".to_vec());

  let move_onto_patch_destination = "\
*** Begin Patch
*** Update File: source.txt
*** Move to: fresh.txt
*** Add File: fresh.txt
+x
*** End Patch
";
  let error = failure(
    apply_patch(move_onto_patch_destination, Some(&root), &watch),
    "bad_frame",
  );
  assert_eq!(reason(&error), "invalid_params");
  assert_eq!(bytes(&source), b"s\n".to_vec());
  assert!(!root.join("fresh.txt").exists());
}

#[test]
fn unobserved_or_stale_files_write_nothing() {
  let root = workspace("patch-observation");
  let a = root.join("a.txt");
  let b = root.join("b.txt");
  std::fs::write(&a, "a\n").expect("write");
  std::fs::write(&b, "b\n").expect("write");
  let watch = Watch::default();

  let input = "\
*** Begin Patch
*** Add File: created.txt
+x
*** Update File: a.txt
@@
-a
+A
*** End Patch
";
  let error = failure(
    apply_patch(input, Some(&root), &watch),
    "precondition_failed",
  );
  assert_eq!(reason(&error), "not_observed");
  assert!(!root.join("created.txt").exists());
  assert_eq!(bytes(&a), b"a\n".to_vec());

  observe(&a, &watch);
  observe(&b, &watch);
  std::fs::write(&a, "changed elsewhere\n").expect("write");
  let error = failure(
    apply_patch(
      "*** Begin Patch\n*** Update File: a.txt\n@@\n-changed elsewhere\n+ok\n*** Update File: b.txt\n@@\n-b\n+B\n*** End Patch\n",
      Some(&root),
      &watch,
    ),
    "precondition_failed",
  );
  assert_eq!(reason(&error), "stale_version");
  assert_eq!(bytes(&a), b"changed elsewhere\n".to_vec());
  assert_eq!(bytes(&b), b"b\n".to_vec());
  assert!(!root.join("created.txt").exists());
}

#[test]
fn delete_still_requires_utf8_text() {
  let root = workspace("patch-binary-delete");
  let path = root.join("bin.dat");
  std::fs::write(&path, [0xff, 0xfe, 0x00]).expect("write");
  let watch = Watch::default();
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  let version = version_of(&canonical);
  watch.record(&canonical, &version);

  let error = failure(
    apply_patch(
      "*** Begin Patch\n*** Delete File: bin.dat\n*** End Patch\n",
      Some(&root),
      &watch,
    ),
    "path_invalid",
  );
  assert_eq!(reason(&error), "illegal_on_target");
  assert_eq!(bytes(&path), vec![0xff, 0xfe, 0x00]);
}

#[test]
fn workspace_paths_cannot_escape_while_node_paths_must_be_absolute() {
  let root = workspace("patch-paths");
  let watch = Watch::default();

  for (bad, expected) in [
    (
      "*** Begin Patch\n*** Add File: ../outside.txt\n+x\n*** End Patch\n",
      "escapes_workspace",
    ),
    (
      "*** Begin Patch\n*** Add File: /absolute.txt\n+x\n*** End Patch\n",
      "illegal_on_target",
    ),
  ] {
    let error = failure(apply_patch(bad, Some(&root), &watch), "path_invalid");
    assert_eq!(reason(&error), expected);
  }

  let error = failure(
    apply_patch(
      "*** Begin Patch\n*** Add File: relative.txt\n+x\n*** End Patch\n",
      None,
      &watch,
    ),
    "path_invalid",
  );
  assert_eq!(reason(&error), "illegal_on_target");
  assert!(!root.join("relative.txt").exists());
}

#[test]
fn malformed_input_is_rejected_without_writes() {
  let root = workspace("patch-malformed");
  let watch = Watch::default();
  for bad in [
    "*** Add File: a.txt\n+x\n*** End Patch\n",
    "*** Begin Patch\n*** Add File: a.txt\nx\n*** End Patch\n",
    "*** Begin Patch\n*** Add File: a.txt\n+x\n",
    "*** Begin Patch\n*** Update File: a.txt\n@@\nbadprefix\n*** End Patch\n",
    "*** Begin Patch\n*** Delete File: a.txt\n+body\n*** End Patch\n",
    "*** Begin Patch\n*** End Patch\n",
  ] {
    failure(apply_patch(bad, Some(&root), &watch), "bad_frame");
  }
  assert!(names(&root).is_empty());
}

#[test]
fn partial_application_reports_applied_failed_and_unattempted() {
  #[cfg(unix)]
  use std::os::unix::fs::PermissionsExt;
  #[cfg(windows)]
  use std::os::windows::fs::OpenOptionsExt;

  let root = workspace("patch-partial");
  let first = root.join("first.txt");
  let locked_dir = root.join("locked");
  let second = locked_dir.join("second.txt");
  let third = root.join("third.txt");
  std::fs::create_dir(&locked_dir).expect("mkdir");
  std::fs::write(&first, "one\n").expect("write");
  std::fs::write(&second, "two\n").expect("write");
  std::fs::write(&third, "three\n").expect("write");
  let watch = Watch::default();
  observe(&first, &watch);
  observe(&second, &watch);
  observe(&third, &watch);
  let first_old = version_of(&first);
  let second_old = version_of(&second);
  let third_old = version_of(&third);

  let input = "\
*** Begin Patch
*** Update File: first.txt
@@
-one
+ONE
*** Update File: locked/second.txt
@@
-two
+TWO
*** Update File: third.txt
@@
-three
+THREE
*** End Patch
";
  #[cfg(windows)]
  let lock = std::fs::OpenOptions::new()
    .read(true)
    .share_mode(1)
    .open(&second)
    .expect("deny file replacement");
  #[cfg(unix)]
  std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o555)).expect("lock");
  let result = apply_patch(input, Some(&root), &watch);
  #[cfg(windows)]
  drop(lock);
  #[cfg(unix)]
  std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755)).expect("unlock");

  let report = result.expect("partial patch returns a report");
  assert_eq!(report.applied.len(), 1);
  assert_eq!(report.applied[0].path, "first.txt");
  assert_eq!(bytes(&first), b"ONE\n".to_vec());
  assert_ne!(version_of(&first), first_old);
  assert_eq!(
    report.applied[0].version.as_deref(),
    Some(version_of(&first).as_str())
  );

  let failed = report.failed.expect("second file failed");
  assert_eq!(failed.operation, PatchOperation::Update);
  assert_eq!(
    failed.path,
    format!("locked{}second.txt", std::path::MAIN_SEPARATOR)
  );
  assert_eq!(failed.error.code.as_str(), "upstream_error");
  assert_eq!(bytes(&second), b"two\n".to_vec());
  assert_eq!(version_of(&second), second_old);

  assert_eq!(report.unattempted.len(), 1);
  assert_eq!(report.unattempted[0].operation, PatchOperation::Update);
  assert_eq!(report.unattempted[0].path, "third.txt");
  assert_eq!(bytes(&third), b"three\n".to_vec());
  assert_eq!(version_of(&third), third_old);
  assert_eq!(
    names(&locked_dir),
    vec!["second.txt"],
    "failed commit leaves no temp file"
  );
}

#[test]
fn concurrent_patches_serialize_and_the_stale_one_writes_nothing() {
  let root = Arc::new(workspace("patch-concurrent"));
  let shared = root.join("shared.txt");
  std::fs::write(&shared, "value\n").expect("write");
  let watch_a = Arc::new(Watch::default());
  let watch_b = Arc::new(Watch::default());
  observe(&shared, &watch_a);
  observe(&shared, &watch_b);

  let first_input = "\
*** Begin Patch
*** Update File: shared.txt
@@
-value
+from-a
*** Add File: a.txt
+a
*** End Patch
";
  let second_input = "\
*** Begin Patch
*** Update File: shared.txt
@@
-value
+from-b
*** Add File: b.txt
+b
*** End Patch
";

  let spawn = |root: Arc<PathBuf>, watch: Arc<Watch>, input: &'static str| {
    std::thread::spawn(move || apply_patch(input, Some(root.as_path()), &watch))
  };
  let handle_a = spawn(Arc::clone(&root), Arc::clone(&watch_a), first_input);
  let handle_b = spawn(Arc::clone(&root), Arc::clone(&watch_b), second_input);
  let result_a = handle_a.join().expect("thread a");
  let result_b = handle_b.join().expect("thread b");

  let (winner, loser, winner_letter) = match (result_a, result_b) {
    (Ok(a), Err(b)) => (a, b, "a"),
    (Err(a), Ok(b)) => (b, a, "b"),
    other => panic!("exactly one patch must win: {other:?}"),
  };
  assert_eq!(winner.applied.len(), 2);
  assert_eq!(loser.code.as_str(), "precondition_failed");
  assert_eq!(reason(&loser), "stale_version");
  assert_eq!(
    bytes(&shared),
    format!("from-{winner_letter}\n").into_bytes(),
    "the loser must not overwrite the winner"
  );
  assert_eq!(names(&root), {
    let mut expected = vec!["shared.txt".to_string()];
    expected.push(format!("{winner_letter}.txt"));
    expected.sort();
    expected
  });
}

#[test]
fn pure_move_without_hunks_preserves_bytes() {
  let root = workspace("patch-pure-move");
  let source = root.join("a.txt");
  std::fs::write(&source, "same\r\nbytes\r\n").expect("write");
  let watch = Watch::default();
  observe(&source, &watch);

  let report = apply_patch(
    "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n*** End Patch\n",
    Some(&root),
    &watch,
  )
  .expect("move");
  assert_eq!(report.applied.len(), 1);
  assert_eq!(report.applied[0].operation, PatchOperation::Move);
  assert_eq!(report.applied[0].from.as_deref(), Some("a.txt"));
  assert_eq!(report.applied[0].path, "b.txt");
  assert!(!source.exists());
  assert_eq!(bytes(&root.join("b.txt")), b"same\r\nbytes\r\n".to_vec());
}
