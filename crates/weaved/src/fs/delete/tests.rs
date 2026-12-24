use super::*;
use crate::test_support::temp_dir;

fn text(path: &Path) -> String {
  path.to_string_lossy().into_owned()
}

fn params(path: &Path, recursive: bool) -> FsDeleteParams {
  FsDeleteParams {
    path: text(path),
    recursive: Some(recursive),
    workspace: None,
    guard: None,
  }
}

fn failed_with(result: Result<FsDeleteResult, ProtocolError>, code: &str) -> ProtocolError {
  let error = match result {
    Ok(_) => panic!("the call must fail with {code}"),
    Err(error) => error,
  };
  assert_eq!(error.code.as_str(), code, "{error:?}");
  error
}

fn data(error: &ProtocolError) -> &serde_json::Value {
  error.data.as_ref().expect("structured data")
}

fn exists(path: &Path) -> bool {
  std::fs::symlink_metadata(path).is_ok()
}

#[test]
fn removes_one_file_and_reports_its_size() {
  let dir = temp_dir("delete-file");
  let file = dir.join("a.txt");
  std::fs::write(&file, b"hello").expect("seed");

  let result = delete(&params(&file, false)).expect("delete");

  assert!(!exists(&file));
  assert_eq!(
    result.path,
    path::display(&std::fs::canonicalize(&dir).unwrap().join("a.txt"))
  );
  assert_eq!(result.count, 1);
  assert_eq!(
    result.deleted,
    vec![DeletedEntry {
      path: result.path.clone(),
      kind: DeletedKind::File,
      bytes: Some(5),
    }]
  );
  assert!(result.failed.is_empty());
}

#[test]
fn a_guarded_removal_requires_a_current_file_observation() {
  let dir = temp_dir("delete-guarded");
  let file = dir.join("a.txt");
  std::fs::write(&file, b"first").expect("seed");
  let file = file.canonicalize().expect("canonical file");
  let watch = Watch::new();
  let ordered = super::super::mutate::exclusive();
  let mut request = params(&file, false);
  request.guard = Some(DeleteGuard {
    version: None,
    descendants: None,
  });
  let missing = failed_with(
    delete_ordered(&request, None, &watch, &ordered),
    "precondition_failed",
  );
  assert_eq!(data(&missing)["reason"], "not_observed");

  let first = path::version(&file.metadata().expect("stat"));
  request.guard = Some(DeleteGuard {
    version: Some(first.clone()),
    descendants: None,
  });
  let unproven = failed_with(
    delete_ordered(&request, None, &watch, &ordered),
    "precondition_failed",
  );
  assert_eq!(data(&unproven)["reason"], "not_observed");
  watch.record_program(&file, &first);
  std::fs::write(&file, b"different bytes").expect("external replacement");
  let stale = failed_with(
    delete_ordered(&request, None, &watch, &ordered),
    "precondition_failed",
  );
  assert_eq!(data(&stale)["reason"], "stale_version");
  assert_eq!(std::fs::read(&file).expect("preserved"), b"different bytes");

  let second = path::version(&file.metadata().expect("stat"));
  watch.record_program(&file, &second);
  request.guard = Some(DeleteGuard {
    version: Some(second),
    descendants: None,
  });
  assert_eq!(
    delete_ordered(&request, None, &watch, &ordered)
      .expect("remove")
      .count,
    1
  );
  assert!(!exists(&file));
}

#[test]
fn guarded_tree_checks_every_file_before_removing_any() {
  let workspace = temp_dir("delete-guarded-tree")
    .canonicalize()
    .expect("workspace");
  let tree = workspace.join("tree");
  std::fs::create_dir(&tree).expect("tree");
  let a = tree.join("a.txt");
  let b = tree.join("b.txt");
  std::fs::write(&a, b"a").expect("seed a");
  std::fs::write(&b, b"b").expect("seed b");
  let watch = Watch::new();
  let ordered = super::super::mutate::exclusive();
  let a_version = path::version(&a.metadata().expect("stat a"));
  let b_version = path::version(&b.metadata().expect("stat b"));
  let a_key = path::model(&a, Some(&workspace));
  let b_key = path::model(&b, Some(&workspace));
  watch.record_program(&a, &a_version);
  watch.record_program(&b, &b_version);
  let mut request = params(&tree, true);
  request.guard = Some(DeleteGuard {
    version: None,
    descendants: Some([(a_key, a_version)].into()),
  });
  let remove =
    |request: &FsDeleteParams| delete_ordered(request, Some(&workspace), &watch, &ordered);
  let missing = failed_with(remove(&request), "precondition_failed");
  assert_eq!(data(&missing)["reason"], "not_observed");
  assert!(exists(&a) && exists(&b));

  let guard = request.guard.as_mut().expect("guard");
  let versions = guard.descendants.as_mut().expect("evidence");
  versions.insert(b_key.clone(), b_version);
  std::fs::write(&b, b"changed after the read").expect("external change");
  let stale = failed_with(remove(&request), "precondition_failed");
  assert_eq!(data(&stale)["reason"], "stale_version");
  assert!(exists(&a) && exists(&b));

  let current = path::version(&b.metadata().expect("stat b again"));
  watch.record_program(&b, &current);
  request
    .guard
    .as_mut()
    .unwrap()
    .descendants
    .as_mut()
    .unwrap()
    .insert(b_key, current);
  assert_eq!(remove(&request).expect("remove all").count, 3);
  assert!(!exists(&tree));
}

#[test]
fn a_missing_target_is_not_found_and_nothing_is_created() {
  let dir = temp_dir("delete-missing");
  let missing = dir.join("nope.txt");

  let error = failed_with(delete(&params(&missing, false)), "path_invalid");
  assert_eq!(data(&error)["reason"], path::REASON_NOT_FOUND, "{error:?}");
  assert!(!exists(&missing));
  // A missing parent is the same answer: there is nothing to delete.
  let orphan = dir.join("gone/nope.txt");
  let error = failed_with(delete(&params(&orphan, false)), "path_invalid");
  assert_eq!(data(&error)["reason"], path::REASON_NOT_FOUND);
}

#[test]
fn a_non_empty_directory_is_refused_without_recursive() {
  let dir = temp_dir("delete-not-empty");
  let target = dir.join("tree");
  std::fs::create_dir(&target).expect("dir");
  std::fs::write(target.join("a.txt"), b"a").expect("seed");

  let error = failed_with(delete(&params(&target, false)), "path_invalid");
  assert_eq!(data(&error)["reason"], REASON_NOT_EMPTY, "{error:?}");
  assert!(exists(&target));
  assert!(exists(&target.join("a.txt")));
}

#[test]
fn an_empty_directory_is_removed_without_recursive() {
  let dir = temp_dir("delete-empty");
  let target = dir.join("empty");
  std::fs::create_dir(&target).expect("dir");

  let result = delete(&params(&target, false)).expect("delete");

  assert!(!exists(&target));
  assert_eq!(result.count, 1);
  assert_eq!(result.deleted[0].kind, DeletedKind::Dir);
  assert_eq!(result.deleted[0].bytes, None);
}

#[test]
fn a_recursive_delete_reports_children_before_their_parent() {
  let dir = temp_dir("delete-tree");
  let target = dir.join("tree");
  std::fs::create_dir_all(target.join("sub/deep")).expect("tree");
  std::fs::write(target.join("a.txt"), b"a").expect("seed");
  std::fs::write(target.join("sub/deep/b.txt"), b"bb").expect("seed");

  let result = delete(&params(&target, true)).expect("delete");

  assert!(!exists(&target));
  assert!(result.failed.is_empty(), "{:?}", result.failed);
  assert_eq!(result.count as usize, result.deleted.len());
  let names: Vec<String> = result
    .deleted
    .iter()
    .map(|entry| {
      let root = path::display(&std::fs::canonicalize(&dir).unwrap());
      entry
        .path
        .trim_start_matches(&root)
        .trim_start_matches('/')
        .to_string()
    })
    .collect();
  // Deepest first: a directory is only attempted once it is empty.
  assert_eq!(
    names,
    vec![
      "tree/a.txt",
      "tree/sub/deep/b.txt",
      "tree/sub/deep",
      "tree/sub",
      "tree",
    ]
  );
  let kinds: Vec<DeletedKind> = result.deleted.iter().map(|entry| entry.kind).collect();
  assert_eq!(
    kinds,
    vec![
      DeletedKind::File,
      DeletedKind::File,
      DeletedKind::Dir,
      DeletedKind::Dir,
      DeletedKind::Dir,
    ]
  );
}

#[test]
fn a_tree_over_the_bound_is_refused_and_nothing_is_removed() {
  let dir = temp_dir("delete-bound");
  let target = dir.join("tree");
  std::fs::create_dir(&target).expect("dir");
  for index in 0..=MAX_DELETE_ENTRIES {
    std::fs::write(target.join(format!("{index:05}.txt")), b"").expect("seed");
  }

  let error = failed_with(delete(&params(&target, true)), "path_invalid");
  assert_eq!(data(&error)["reason"], REASON_TOO_MANY_ENTRIES, "{error:?}");
  assert_eq!(data(&error)["limit"], serde_json::json!(MAX_DELETE_ENTRIES));
  assert!(exists(&target));
  assert_eq!(
    std::fs::read_dir(&target).expect("read").count(),
    MAX_DELETE_ENTRIES as usize + 1,
    "a refused call must leave every entry in place"
  );
}

#[cfg(unix)]
#[test]
fn a_symlink_is_removed_without_touching_its_target() {
  let dir = temp_dir("delete-symlink");
  let real = dir.join("real");
  std::fs::create_dir(&real).expect("dir");
  std::fs::write(real.join("a.txt"), b"a").expect("seed");
  let link = dir.join("link");
  std::os::unix::fs::symlink(&real, &link).expect("symlink");

  // Even with `recursive`, a link is one entry: resolving it would delete
  // a tree outside the path the caller named.
  let result = delete(&params(&link, true)).expect("delete");

  assert!(!exists(&link));
  assert!(exists(&real));
  assert!(exists(&real.join("a.txt")));
  assert_eq!(result.count, 1);
  assert_eq!(result.deleted[0].kind, DeletedKind::Link);
  assert_eq!(result.deleted[0].bytes, None);
}

#[cfg(unix)]
#[test]
fn a_planned_directory_swapped_for_a_link_is_not_removed_through() {
  let dir = temp_dir("delete-swapped");
  let target = dir.join("tree");
  let sub = target.join("sub");
  std::fs::create_dir_all(&sub).expect("tree");
  std::fs::write(sub.join("a.txt"), b"a").expect("seed");
  std::fs::write(target.join("b.txt"), b"b").expect("seed");
  let outside = dir.join("outside");
  std::fs::create_dir(&outside).expect("outside");
  std::fs::write(outside.join("a.txt"), b"keep").expect("keep");
  std::fs::write(outside.join("victim.txt"), b"keep").expect("keep");

  // The plan the call approved, built while `sub` was a directory.
  let root = resolve(&path::validate(&text(&target)).expect("valid")).expect("resolve");
  let entries = plan(&root.path).expect("plan");
  assert_eq!(entries.len(), 3);

  // Between the plan and the removal the directory is swapped for a link
  // to a tree outside the approved scope.
  std::fs::remove_dir_all(&sub).expect("remove");
  std::os::unix::fs::symlink(&outside, &sub).expect("symlink");

  let mut deleted = Vec::new();
  let mut failed = Vec::new();
  let mut changed = HashSet::new();
  for entry in entries {
    record(entry, None, &mut deleted, &mut failed, &mut changed).expect("record");
  }
  record(root, None, &mut deleted, &mut failed, &mut changed).expect("record root");

  // Nothing outside the approved tree is touched, even though the planned
  // name now resolves there.
  assert!(exists(&outside.join("a.txt")));
  assert!(exists(&outside.join("victim.txt")));
  assert!(exists(&sub), "the swapped entry stays as it is");
  // The sibling that was still what the plan said is removed.
  assert!(!exists(&target.join("b.txt")));
  assert_eq!(deleted.len(), 1, "{deleted:?}");
  // Everything the swap made unreachable is reported, the directory and
  // the requested root included.
  assert!(
    failed
      .iter()
      .all(|failure| failure.reason == REASON_CHANGED),
    "{failed:?}"
  );
  let names: Vec<&str> = failed.iter().map(|failure| failure.path.as_str()).collect();
  assert!(
    names.iter().any(|name| name.ends_with("sub/a.txt")),
    "{names:?}"
  );
  assert!(names.iter().any(|name| name.ends_with("sub")), "{names:?}");
  assert!(names.iter().any(|name| name.ends_with("tree")), "{names:?}");
  assert_eq!(failed.len(), 3, "{failed:?}");
}

#[test]
fn an_over_bound_tree_reports_the_bound() {
  let dir = temp_dir("delete-bound");
  let target = dir.join("tree");
  std::fs::create_dir(&target).expect("dir");
  for index in 0..=MAX_DELETE_ENTRIES {
    std::fs::write(target.join(format!("{index:05}.txt")), b"").expect("seed");
  }

  let error = failed_with(delete(&params(&target, true)), "path_invalid");
  assert_eq!(data(&error)["reason"], REASON_TOO_MANY_ENTRIES);
}

#[cfg(unix)]
#[test]
fn a_removal_that_fails_is_reported_next_to_the_ones_that_worked() {
  use std::os::unix::fs::PermissionsExt;

  // A read-only directory cannot lose its children, so the tree below it
  // stays and the sibling is removed. Root bypasses the permission, and
  // there is nothing to observe then.
  if unsafe { libc::geteuid() } == 0 {
    return;
  }
  let dir = temp_dir("delete-partial");
  let target = dir.join("tree");
  let locked = target.join("locked");
  std::fs::create_dir_all(&locked).expect("tree");
  std::fs::write(locked.join("kept.txt"), b"kept").expect("seed");
  std::fs::write(target.join("gone.txt"), b"gone").expect("seed");
  std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).expect("chmod");

  let result = delete(&params(&target, true)).expect("partial delete");

  // Whatever the platform lets the removal attempt do, the two sides of the
  // result always describe the same tree: every entry is either in
  // `deleted` or in `failed`, and `count` is exactly the removed ones.
  std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).expect("restore");
  assert_eq!(result.count as usize, result.deleted.len());
  assert!(
    result
      .deleted
      .iter()
      .any(|entry| entry.path.ends_with("gone.txt")),
    "{:?}",
    result.deleted
  );
  assert!(
    result
      .failed
      .iter()
      .any(|entry| entry.path.ends_with("kept.txt")),
    "{:?}",
    result.failed
  );
  assert!(exists(&locked.join("kept.txt")), "the refused entry stays");
  assert!(
    result
      .failed
      .iter()
      .all(|failure| !failure.reason.is_empty()),
    "a failure always says why"
  );
}

#[test]
fn a_filesystem_root_cannot_be_deleted() {
  let dir = temp_dir("delete-root");
  let requested = FsDeleteParams {
    path: "/".to_string(),
    recursive: Some(true),
    workspace: None,
    guard: None,
  };
  let error = failed_with(delete(&requested), "path_invalid");
  assert_eq!(data(&error)["reason"], path::REASON_ILLEGAL_ON_TARGET);
  assert!(exists(&dir));
}
