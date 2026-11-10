//! `fs.delete`: one entry, or one directory tree, removed from the node.
//!
//! The rules that shape this module:
//!
//! * **The entry, never what it names.** The target is read with
//!   `symlink_metadata`, so a symlink is removed as the entry it is and neither
//!   its content nor its target is touched. A tree walk never descends into a
//!   link either.
//! * **Plan first, mutate second.** Everything the call would remove is
//!   enumerated before the first unlink, so a tree over [`MAX_DELETE_ENTRIES`]
//!   and a non-empty directory without `recursive` are refused with the tree
//!   exactly as it was.
//! * **The plan is revalidated as it is carried out.** Between the walk and each
//!   unlink the entry is read again: a different kind, or a parent that now
//!   resolves somewhere else, is reported as `changed` and left in place, and a
//!   directory holding such an entry is reported rather than attempted.
//! * **Bottom-up, one failure at a time.** Entries are removed children before
//!   parents, and a failure is reported next to the entries that are gone
//!   instead of aborting: a partly removed tree is described as it is.
//! * **Serialized.** The call holds the one mutation lock, so no write or edit
//!   of this process can observe the tree half removed.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::json;
use sigil_protocol::{
    DeleteFailure, DeletedEntry, DeletedKind, FsDeleteParams, FsDeleteResult, MAX_DELETE_ENTRIES,
    ProtocolError,
};

use super::mutate::Exclusive;
use super::path;

/// `data.reason` for a directory that still holds entries and was not asked for
/// recursively.
pub const REASON_NOT_EMPTY: &str = "not_empty";
/// `data.reason` for a tree holding more than [`MAX_DELETE_ENTRIES`] entries.
pub const REASON_TOO_MANY_ENTRIES: &str = "too_many_entries";
/// `DeleteFailure::reason` for a planned entry that is not what was planned any
/// more: another kind, under a directory that now resolves elsewhere, or gone.
pub const REASON_CHANGED: &str = "changed";
/// `data.detail` for a path whose last component is not a file name (a root).
pub const DETAIL_NOT_A_FILE_NAME: &str = "not_a_file_name";

/// `fs.delete` with the slot taken here, for a caller with no second effect to
/// order against it.
#[cfg(test)]
pub fn delete(params: &FsDeleteParams) -> Result<FsDeleteResult, ProtocolError> {
    let ordered = super::mutate::exclusive();
    delete_ordered(params, &ordered)
}

/// `fs.delete` for a caller that already holds the mutation slot.
pub(crate) fn delete_ordered(
    params: &FsDeleteParams,
    _ordered: &Exclusive,
) -> Result<FsDeleteResult, ProtocolError> {
    let requested = path::validate(&params.path)?;
    let target = resolve(&requested)?;
    let display = path::display(&target.path);
    let recursive = params.recursive.unwrap_or(false);
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut changed = HashSet::new();

    if target.kind == DeletedKind::Dir && recursive {
        // Everything the call would remove, in post-order. The requested
        // directory itself is removed last, once everything inside it is gone.
        let members = plan(&target.path)?;
        for entry in members {
            record(entry, &mut deleted, &mut failed, &mut changed);
        }
    } else if target.kind == DeletedKind::Dir {
        ensure_empty(&target.path, &display)?;
    }
    record(target, &mut deleted, &mut failed, &mut changed);

    Ok(FsDeleteResult {
        path: display,
        count: deleted.len() as u32,
        deleted,
        failed,
        // The caller that owns the workspace registry fills this in.
        workspace: None,
    })
}

/// One entry the call would remove.
#[derive(Debug, Clone)]
struct Planned {
    path: PathBuf,
    kind: DeletedKind,
    bytes: Option<u64>,
}

/// Resolve the requested path to the entry it names, without following that
/// entry's own symlink.
///
/// The parent is canonicalized, which is what applies the policy to the real
/// directory, and the file name is appended to it. The last component is then
/// inspected with `symlink_metadata`: a link is the entry, so deleting it never
/// resolves through it. A missing parent or a missing entry is `not_found`; a
/// path with no file name at all — a filesystem root — is not something a delete
/// can name.
fn resolve(requested: &Path) -> Result<Planned, ProtocolError> {
    let display = path::display(requested);
    let Some(name) = requested.file_name() else {
        return Err(path::invalid(
            format!("{display} does not name an entry inside a directory"),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": DETAIL_NOT_A_FILE_NAME,
                "path": display,
            }),
        ));
    };
    let Some(parent) = requested.parent() else {
        return Err(path::invalid(
            format!("{display} does not name an entry inside a directory"),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": DETAIL_NOT_A_FILE_NAME,
                "path": display,
            }),
        ));
    };
    let canonical_parent = match std::fs::canonicalize(parent) {
        Ok(canonical) => canonical,
        Err(error) if path::is_missing(&error) => return Err(path::not_found(&[display])),
        Err(error) => return Err(path::from_io(&path::display(parent), "resolve", &error)),
    };
    let entry = canonical_parent.join(name);
    let entry_display = path::display(&entry);
    let metadata = match std::fs::symlink_metadata(&entry) {
        Ok(metadata) => metadata,
        Err(error) if path::is_missing(&error) => return Err(path::not_found(&[display])),
        Err(error) => return Err(path::from_io(&entry_display, "stat", &error)),
    };
    Ok(observed(entry, &metadata))
}

/// What one entry is, as the wire reports it.
///
/// The wire has three kinds, and a node may hold more: anything that is neither a
/// directory nor a symlink is removed as one `file` entry, which is the only
/// vocabulary the result has for "not a directory, not a link".
fn observed(path: PathBuf, metadata: &std::fs::Metadata) -> Planned {
    let kind = kind_of(metadata);
    let bytes = (kind == DeletedKind::File).then_some(metadata.len());
    Planned { path, kind, bytes }
}

/// The wire kind of one entry read with `symlink_metadata`.
fn kind_of(metadata: &std::fs::Metadata) -> DeletedKind {
    let file_type = metadata.file_type();
    if file_type.is_dir() {
        DeletedKind::Dir
    } else if file_type.is_symlink() {
        DeletedKind::Link
    } else {
        DeletedKind::File
    }
}

/// Every entry a recursive removal would remove, children before their parent.
///
/// The bound applies to the walk, not to the removals: reaching it is a refusal
/// of the whole call, so the tree is still intact when the caller reads the
/// error.
fn plan(root: &Path) -> Result<Vec<Planned>, ProtocolError> {
    let display = path::display(root);
    let mut entries = Vec::new();
    let mut seen = 0usize;
    let mut stack: Vec<(Planned, bool)> = Vec::new();
    for child in children(root, &display, &mut seen)? {
        stack.push((child, false));
    }
    // `pop` walks the stack from the end, so pushing the children in reverse
    // removes siblings in name order.
    stack.reverse();

    while let Some((entry, expanded)) = stack.pop() {
        if entry.kind != DeletedKind::Dir || expanded {
            entries.push(entry);
            continue;
        }
        // A directory is emitted after everything below it, so the removal
        // happens bottom-up and a non-empty directory is never attempted.
        stack.push((entry.clone(), true));
        let mut below = children(&entry.path, &display, &mut seen)?;
        below.reverse();
        for child in below {
            stack.push((child, false));
        }
    }
    Ok(entries)
}

/// The direct children of one directory, sorted, with the tree bound enforced
/// before anything is returned.
fn children(dir: &Path, target: &str, seen: &mut usize) -> Result<Vec<Planned>, ProtocolError> {
    let display = path::display(dir);
    let listing =
        std::fs::read_dir(dir).map_err(|error| path::from_io(&display, "list", &error))?;
    let mut paths: Vec<PathBuf> = Vec::new();
    for item in listing {
        let item = item.map_err(|error| path::from_io(&display, "list", &error))?;
        paths.push(item.path());
    }
    paths.sort();
    *seen += paths.len();
    if *seen > MAX_DELETE_ENTRIES as usize {
        return Err(path::invalid(
            format!("{target} holds more entries than one fs.delete may remove"),
            json!({
                "reason": REASON_TOO_MANY_ENTRIES,
                "path": target,
                "limit": MAX_DELETE_ENTRIES,
            }),
        ));
    }

    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        let entry_display = path::display(&path);
        let metadata = std::fs::symlink_metadata(&path)
            .map_err(|error| path::from_io(&entry_display, "stat", &error))?;
        out.push(observed(path, &metadata));
    }
    Ok(out)
}

/// Refuse a directory that still holds entries when the call did not ask for a
/// recursive removal. Nothing is removed in that case, including the entries the
/// check found.
fn ensure_empty(dir: &Path, display: &str) -> Result<(), ProtocolError> {
    let mut listing =
        std::fs::read_dir(dir).map_err(|error| path::from_io(display, "list", &error))?;
    match listing.next() {
        None => Ok(()),
        Some(Ok(_)) => Err(path::invalid(
            format!("{display} is not empty; pass recursive to remove it and everything below it"),
            json!({ "reason": REASON_NOT_EMPTY, "path": display }),
        )),
        Some(Err(error)) => Err(path::from_io(display, "list", &error)),
    }
}

/// Remove one planned entry, reporting the removal or the reason it stayed.
///
/// The plan was built before the first unlink, so the entry has to still be the
/// entry that was planned. A different kind, a name that now resolves through a
/// link, or a name that is gone is reported as [`REASON_CHANGED`] and left
/// alone; a directory holding such an entry is reported the same way without
/// being attempted, because removing it would either fail or take a tree the
/// plan no longer describes.
fn record(
    entry: Planned,
    deleted: &mut Vec<DeletedEntry>,
    failed: &mut Vec<DeleteFailure>,
    changed: &mut HashSet<PathBuf>,
) {
    let display = path::display(&entry.path);
    let changed_below = entry.kind == DeletedKind::Dir
        && changed
            .iter()
            .any(|path| path != &entry.path && path.starts_with(&entry.path));
    if changed_below || !still_planned(&entry) {
        changed.insert(entry.path);
        failed.push(DeleteFailure {
            path: display,
            reason: REASON_CHANGED.to_string(),
        });
        return;
    }
    match unlink(&entry.path, entry.kind) {
        Ok(()) => deleted.push(DeletedEntry {
            path: display,
            kind: entry.kind,
            bytes: entry.bytes,
        }),
        Err(error) => failed.push(DeleteFailure {
            path: display,
            reason: error.to_string(),
        }),
    }
}

/// Whether the entry is still the entry the plan approved: the same kind, below
/// the same directory.
///
/// The parent check keeps the plan inside the approved tree. Planned paths are
/// built on a canonicalized root and the walk never descends into a link, so
/// every planned parent is its own canonical spelling; one that canonicalizes
/// somewhere else means an ancestor was swapped for a link after the walk, and
/// the name below it now names an entry outside the plan. A missing entry is the
/// same answer: what the plan approved is no longer there.
fn still_planned(entry: &Planned) -> bool {
    let Some(parent) = entry.path.parent() else {
        return false;
    };
    match std::fs::canonicalize(parent) {
        Ok(canonical) if canonical == parent => {}
        _ => return false,
    }
    match std::fs::symlink_metadata(&entry.path) {
        Ok(metadata) => kind_of(&metadata) == entry.kind,
        Err(_) => false,
    }
}

/// Remove the entry itself: `remove_dir` for a directory, `remove_file` for
/// everything else.
///
/// A symlink to a directory is still a link; on Windows `remove_file` refuses it,
/// so the directory form is the one fallback. Neither call follows the link.
fn unlink(path: &Path, kind: DeletedKind) -> std::io::Result<()> {
    match kind {
        DeletedKind::Dir => std::fs::remove_dir(path),
        DeletedKind::Link => std::fs::remove_file(path).or_else(|error| {
            if error.kind() == std::io::ErrorKind::IsADirectory {
                std::fs::remove_dir(path)
            } else {
                Err(error)
            }
        }),
        DeletedKind::File => std::fs::remove_file(path),
    }
}

#[cfg(test)]
mod tests {
    use crate::test_support::temp_dir;

    use super::*;

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn params(path: &Path, recursive: bool) -> FsDeleteParams {
        FsDeleteParams {
            path: text(path),
            recursive: Some(recursive),
            workspace: None,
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
            record(entry, &mut deleted, &mut failed, &mut changed);
        }
        record(root, &mut deleted, &mut failed, &mut changed);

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
        };
        let error = failed_with(delete(&requested), "path_invalid");
        assert_eq!(data(&error)["reason"], path::REASON_ILLEGAL_ON_TARGET);
        assert!(exists(&dir));
    }
}
