//! `fs.delete`: one entry, or one directory tree, removed from the node.
//!
//! The rules that shape this module:
//!
//! * **The entry, never what it names.** The target is read with
//!   `symlink_metadata`, so a symlink is removed as the entry it is and neither
//!   its content nor its target is touched. A tree walk never descends into a
//!   link either.
//! * **Plan first, mutate second.** Everything the call would remove is
//!   enumerated before the first unlink. A tree over [`MAX_DELETE_ENTRIES`], a
//!   protected entry and a non-empty directory without `recursive` are therefore
//!   refused with the tree exactly as it was.
//! * **A refusal says what it refused.** A protected entry is reported with the
//!   plan the call would have carried out, as `data.preview`: every member, the
//!   count, and one digest over the canonical member list. That holds for a
//!   protected descendant, and for the requested directory itself when a
//!   recursive removal names it: the human asked to approve the removal sees the
//!   scope, and nothing has been touched.
//! * **The approval names one scope.** `expected` is that digest, and when the
//!   caller supplies it the rebuilt plan has to still match it: a tree that grew
//!   or shrank since the preview is refused as `stale_preview` with nothing
//!   removed, because the approval was for what the human saw.
//! * **The plan is revalidated as it is carried out.** Between the walk and each
//!   unlink the entry is read again: a different kind, or a parent that now
//!   resolves somewhere else, is reported as `changed` and left in place, and a
//!   directory holding such an entry is reported rather than attempted.
//! * **Policy on every path.** The requested spelling is checked, then the
//!   canonical target, then every descendant: the request's grant roots, the
//!   configured deny roots, and the protected surface. A protected descendant
//!   refuses the whole call, not just that entry.
//! * **Bottom-up, one failure at a time.** Entries are removed children before
//!   parents, and a failure is reported next to the entries that are gone
//!   instead of aborting: a partly removed tree is described as it is.
//! * **Serialized.** The call holds the one mutation lock, so no write or edit
//!   of this process can observe the tree half removed.
//!
//! `approval` is the one exception to the protected-surface rule: when the caller
//! supplies the request id of an approval the plugin already obtained, the
//! protection refusal is skipped — grant roots and deny roots are not. The node
//! cannot verify that decision; see [`FsDeleteParams::approval`].

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::json;
use sha2::{Digest, Sha256};
use sigil_protocol::{
    DeleteFailure, DeletedEntry, DeletedKind, FsDeleteParams, FsDeleteResult, MAX_DELETE_ENTRIES,
    ProtocolError, encode_lower_hex,
};

use super::ensure_allowed;
use super::mutate::Exclusive;
use super::path::{self, DenyRoots};

/// `data.reason` for a directory that still holds entries and was not asked for
/// recursively.
pub const REASON_NOT_EMPTY: &str = "not_empty";
/// `data.reason` for a tree holding more than [`MAX_DELETE_ENTRIES`] entries.
pub const REASON_TOO_MANY_ENTRIES: &str = "too_many_entries";
/// `data.reason` for an `expected` digest that no longer describes the plan.
pub const REASON_STALE_PREVIEW: &str = "stale_preview";
/// `DeleteFailure::reason` for a planned entry that is not what was planned any
/// more: another kind, under a directory that now resolves elsewhere, or gone.
pub const REASON_CHANGED: &str = "changed";
/// Longest `approval` request id one call may carry, in characters.
pub const MAX_APPROVAL_CHARS: usize = 128;
/// Longest `expected` preview digest one call may carry, in characters.
pub const MAX_EXPECTED_CHARS: usize = 128;

/// `fs.delete` with the slot taken here, for a caller with no second effect to
/// order against it.
#[cfg(test)]
pub fn delete(params: &FsDeleteParams, deny: &DenyRoots) -> Result<FsDeleteResult, ProtocolError> {
    let ordered = super::mutate::exclusive();
    delete_ordered(params, deny, &ordered)
}

/// `fs.delete` for a caller that already holds the mutation slot.
pub(crate) fn delete_ordered(
    params: &FsDeleteParams,
    deny: &DenyRoots,
    _ordered: &Exclusive,
) -> Result<FsDeleteResult, ProtocolError> {
    let approval = checked_token(
        params.approval.as_deref(),
        "approval",
        &params.path,
        MAX_APPROVAL_CHARS,
    )?;
    let expected = checked_token(
        params.expected.as_deref(),
        "expected",
        &params.path,
        MAX_EXPECTED_CHARS,
    )?;
    let check_protection = approval.is_none();

    let requested = path::validate(&params.path)?;
    // The spelling is checked before resolution, like every other mutation: a
    // path that names a protected entry is refused even when it would resolve
    // somewhere ordinary. The refusal is captured rather than raised, because a
    // recursive removal still builds the plan below: walking is read-only, and
    // the refusal can then carry the same `preview` the approved retry will be
    // checked against. Nothing is removed either way.
    let mut protection = if check_protection {
        crate::protect::ensure_mutable(&requested).err()
    } else {
        None
    };
    let target = match resolve(&requested) {
        Ok(target) => target,
        // A protected spelling outranks what it names, exactly as before: the
        // request is refused for authority before its target is examined.
        Err(error) => return Err(protection.unwrap_or(error)),
    };
    if let Err(error) = ensure_allowed(&target.path, deny) {
        return Err(protection.unwrap_or(error));
    }
    if check_protection && protection.is_none() {
        protection = crate::protect::ensure_mutable(&target.path).err();
    }

    let display = path::display(&target.path);
    let recursive = params.recursive.unwrap_or(false);
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    let mut changed = HashSet::new();

    if target.kind == DeletedKind::Dir {
        if recursive {
            // A protected requested entry refuses the call too, but the plan is
            // the scope a human is asked to approve, so it is still built here.
            let planned = match plan(&target.path, deny, check_protection) {
                Ok(planned) => planned,
                // A walk that cannot be completed stands, except that protection
                // outranks it: the request is refused for authority, not size.
                Err(error) => return Err(protection.unwrap_or(error)),
            };
            let Plan { entries, refusal } = planned;
            // Everything the call would remove, in the same shape `data.preview`
            // describes: the descendants in post-order, then the requested
            // directory. The digest of this list is what `expected` approves.
            let mut members = entries;
            members.push(target.clone());
            if let Some(expected) = expected {
                ensure_scope(expected, &members, &display)?;
            }
            // The requested entry's own protection refuses the call as well, and
            // it is the entry the caller asked about, so it is the refusal the
            // error names.
            if let Some(refusal) = protection.or(refusal) {
                // Nothing has been removed: the plan is what would have been,
                // with the requested directory itself as its last member.
                return Err(with_preview(refusal, &members));
            }
            // The requested directory is the last member, and it is removed
            // below once everything inside it is gone.
            members.pop();
            for entry in members {
                record(entry, &mut deleted, &mut failed, &mut changed);
            }
        } else {
            // One entry is a scope of one: a protected target is refused before
            // it is examined further, and there is no plan to show.
            if let Some(refusal) = protection {
                return Err(refusal);
            }
            ensure_empty(&target.path, &display)?;
            if let Some(expected) = expected {
                ensure_scope(expected, std::slice::from_ref(&target), &display)?;
            }
        }
    } else {
        if let Some(refusal) = protection {
            return Err(refusal);
        }
        if let Some(expected) = expected {
            // One entry is a scope of one: the same digest rule applies, so a
            // caller that approves a single removal checks it the same way.
            ensure_scope(expected, std::slice::from_ref(&target), &display)?;
        }
    }
    record(target, &mut deleted, &mut failed, &mut changed);

    Ok(FsDeleteResult {
        path: display,
        count: deleted.len() as u32,
        deleted,
        failed,
        // The caller that owns the workspace registry fills this in.
        workspace: None,
        approved_by: approval.map(str::to_string),
    })
}

/// An opaque token from the request, after checking it is a plausible one.
///
/// Both `approval` and `expected` are opaque to the node, so only their
/// transport-level shape is checked: a non-empty string of at most `max`
/// characters with no NUL. Anything else is a broken request (`path_invalid` with
/// `illegal_on_target`), not a filesystem outcome.
fn checked_token<'a>(
    value: Option<&'a str>,
    detail: &str,
    requested: &str,
    max: usize,
) -> Result<Option<&'a str>, ProtocolError> {
    let Some(value) = value else {
        return Ok(None);
    };
    if !value.is_empty() && !value.contains('\0') && value.chars().count() <= max {
        return Ok(Some(value));
    }
    let display = path::display(Path::new(requested));
    Err(path::invalid(
        format!("{display}: {detail} must be 1 to {max} characters with no NUL"),
        json!({
            "reason": path::REASON_ILLEGAL_ON_TARGET,
            "detail": detail,
            "path": display,
        }),
    ))
}

/// Refuse a removal whose scope is not the one that was approved.
///
/// `expected` is the `data.preview.sha256` a previous refusal reported. The plan
/// is rebuilt from the tree as it is now, so a tree that grew or shrank since the
/// preview is a different scope: the approval covered what the human saw, and
/// carrying it out against another set of entries is the race this guard exists
/// to stop. A mismatch removes nothing.
fn ensure_scope(expected: &str, members: &[Planned], display: &str) -> Result<(), ProtocolError> {
    let digest = member_digest(members);
    if digest == expected {
        return Ok(());
    }
    Err(ProtocolError::precondition(
        REASON_STALE_PREVIEW,
        format!("{display} is not the scope that was previewed; nothing was removed"),
    )
    .with_data(json!({
        "reason": REASON_STALE_PREVIEW,
        "path": display,
        "expected": expected,
        "digest": digest,
    })))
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
                "detail": "not_a_file_name",
                "path": display,
            }),
        ));
    };
    let Some(parent) = requested.parent() else {
        return Err(path::invalid(
            format!("{display} does not name an entry inside a directory"),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": "not_a_file_name",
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

/// The whole recursive plan for one removal, and the first protected entry that
/// stops it from being carried out.
struct Plan {
    /// Every entry the call would remove, children before their parent.
    entries: Vec<Planned>,
    /// The protected-surface refusal for the first protected descendant.
    ///
    /// A protected entry does not stop the walk: the caller must be able to show
    /// the human exactly what the call would have removed, and walking a tree is
    /// read-only. The refusal keeps the error the protection check produced, so
    /// the message and `data` still name the entry that was refused.
    refusal: Option<ProtocolError>,
}

/// Every descendant of `root`, children before their parent, with the policy
/// applied to each entry.
///
/// The bound applies to the walk, not to the removals: reaching it is a refusal
/// of the whole call, so the tree is still intact when the caller reads the
/// error. A protected descendant is recorded rather than raised, for the same
/// reason: nothing is removed while the plan is still being built.
fn plan(root: &Path, deny: &DenyRoots, check_protection: bool) -> Result<Plan, ProtocolError> {
    let display = path::display(root);
    let mut entries = Vec::new();
    let mut refusal = None;
    let mut seen = 0usize;
    let mut stack: Vec<(Planned, bool)> = Vec::new();
    for child in children(
        root,
        &display,
        deny,
        check_protection,
        &mut refusal,
        &mut seen,
    )? {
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
        let mut below = children(
            &entry.path,
            &display,
            deny,
            check_protection,
            &mut refusal,
            &mut seen,
        )?;
        below.reverse();
        for child in below {
            stack.push((child, false));
        }
    }
    Ok(Plan { entries, refusal })
}

/// The direct children of one directory, sorted, with the policy applied and the
/// tree bound enforced before anything is returned.
fn children(
    dir: &Path,
    target: &str,
    deny: &DenyRoots,
    check_protection: bool,
    refusal: &mut Option<ProtocolError>,
    seen: &mut usize,
) -> Result<Vec<Planned>, ProtocolError> {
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
        ensure_allowed(&path, deny)?;
        // Only the first protected entry is kept, and only while no refusal is
        // recorded yet: the rest of the tree is still enumerated so the refusal
        // can carry the complete scope.
        if check_protection && refusal.is_none() {
            *refusal = crate::protect::ensure_mutable(&path).err();
        }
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

/// Attach the planned removal scope to a protected-surface refusal.
///
/// The refusal keeps the shape every `protected_config` failure has and gains one
/// field, `preview`: the post-order plan the call would have carried out. A human
/// asked to approve the removal can then see exactly what it covers, and the
/// `sha256` identifies that scope without the caller resending it.
///
/// Only the first protected entry is named by the error itself; the remaining
/// entries are still in the plan, because the walk that produced it is read-only
/// and kept going past the refusal. The members are everything the call would
/// have removed — the descendants in post-order, then the requested entry.
fn with_preview(mut refusal: ProtocolError, entries: &[Planned]) -> ProtocolError {
    let mut data = match refusal.data.take() {
        Some(serde_json::Value::Object(map)) => map,
        // The protection check always answers an object; a different shape is
        // replaced rather than nested, so `data.reason` keeps one spelling.
        _ => serde_json::Map::new(),
    };
    data.insert("preview".to_string(), preview(entries));
    refusal.data = Some(serde_json::Value::Object(data));
    refusal
}

/// The removal scope as the wire carries it: every member, the member count, and
/// one digest over the canonical member list.
fn preview(entries: &[Planned]) -> serde_json::Value {
    let members: Vec<serde_json::Value> = entries.iter().map(member).collect();
    json!({
        "entries": members,
        "count": entries.len() as u32,
        "sha256": member_digest(entries),
    })
}

/// One planned member in the same vocabulary as a removed [`DeletedEntry`].
fn member(entry: &Planned) -> serde_json::Value {
    let mut member = serde_json::Map::new();
    member.insert("path".to_string(), json!(path::display(&entry.path)));
    member.insert("kind".to_string(), json!(entry.kind.as_str()));
    if let Some(bytes) = entry.bytes {
        member.insert("bytes".to_string(), json!(bytes));
    }
    serde_json::Value::Object(member)
}

/// Digest of the canonical member list: every planned path, sorted, joined with
/// NUL, hashed as UTF-8 and written as lowercase hex.
///
/// The digest is over the sorted path order rather than the walk order, so two
/// plans covering the same members agree even if a walk met them in another
/// order — which is what makes it usable as the identity of an approval's scope.
fn member_digest(entries: &[Planned]) -> String {
    let mut paths: Vec<String> = entries
        .iter()
        .map(|entry| path::display(&entry.path))
        .collect();
    paths.sort();
    let joined = paths.join("\0");
    encode_lower_hex(&Sha256::digest(joined.as_bytes()))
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
            approval: None,
            expected: None,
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

        let result = delete(&params(&file, false), &DenyRoots::default()).expect("delete");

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
        assert_eq!(result.approved_by, None);
    }

    #[test]
    fn a_missing_target_is_not_found_and_nothing_is_created() {
        let dir = temp_dir("delete-missing");
        let missing = dir.join("nope.txt");

        let error = failed_with(
            delete(&params(&missing, false), &DenyRoots::default()),
            "path_invalid",
        );
        assert_eq!(data(&error)["reason"], path::REASON_NOT_FOUND, "{error:?}");
        assert!(!exists(&missing));
        // A missing parent is the same answer: there is nothing to delete.
        let orphan = dir.join("gone/nope.txt");
        let error = failed_with(
            delete(&params(&orphan, false), &DenyRoots::default()),
            "path_invalid",
        );
        assert_eq!(data(&error)["reason"], path::REASON_NOT_FOUND);
    }

    #[test]
    fn a_non_empty_directory_is_refused_without_recursive() {
        let dir = temp_dir("delete-not-empty");
        let target = dir.join("tree");
        std::fs::create_dir(&target).expect("dir");
        std::fs::write(target.join("a.txt"), b"a").expect("seed");

        let error = failed_with(
            delete(&params(&target, false), &DenyRoots::default()),
            "path_invalid",
        );
        assert_eq!(data(&error)["reason"], REASON_NOT_EMPTY, "{error:?}");
        assert!(exists(&target));
        assert!(exists(&target.join("a.txt")));
    }

    #[test]
    fn an_empty_directory_is_removed_without_recursive() {
        let dir = temp_dir("delete-empty");
        let target = dir.join("empty");
        std::fs::create_dir(&target).expect("dir");

        let result = delete(&params(&target, false), &DenyRoots::default()).expect("delete");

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

        let result = delete(&params(&target, true), &DenyRoots::default()).expect("delete");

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

        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_invalid",
        );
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
        let result = delete(&params(&link, true), &DenyRoots::default()).expect("delete");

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
        let Plan { entries, refusal } =
            plan(&root.path, &DenyRoots::default(), true).expect("plan");
        assert!(refusal.is_none(), "nothing is protected in this tree");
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
    fn a_protected_target_is_refused_before_anything_is_removed() {
        let dir = temp_dir("delete-protected");
        let policy = dir.join(".weaved.toml");
        std::fs::write(&policy, b"original\n").expect("seed");

        let error = failed_with(
            delete(&params(&policy, false), &DenyRoots::default()),
            "path_denied",
        );
        assert_eq!(data(&error)["reason"], "protected_config", "{error:?}");
        assert!(exists(&policy));
        assert_eq!(std::fs::read(&policy).expect("read"), b"original\n");
    }

    #[test]
    fn a_protected_descendant_refuses_the_whole_tree_with_its_plan() {
        let dir = temp_dir("delete-protected-tree");
        let target = dir.join("tree");
        std::fs::create_dir_all(target.join(".agents/skills")).expect("tree");
        std::fs::write(
            target.join(".agents/skills/SKILL.md"),
            b"original
",
        )
        .expect("seed");
        std::fs::write(target.join("a.txt"), b"a").expect("seed");

        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        assert_eq!(data(&error)["reason"], "protected_config");
        assert!(
            exists(&target.join("a.txt")),
            "nothing may be removed first"
        );
        assert!(exists(&target.join(".agents/skills/SKILL.md")));

        // The refusal names the protected entry it stopped on and carries the
        // whole post-order plan, so a human can see the scope being approved.
        let canonical = path::display(&std::fs::canonicalize(&target).expect("canonical"));
        assert_eq!(data(&error)["path"], json!(format!("{canonical}/.agents")));
        // The original refusal body survives the merge: only `preview` is added.
        assert!(
            data(&error)["hint"].is_string(),
            "the existing hint must stay: {error:?}"
        );
        let preview = &data(&error)["preview"];
        assert_eq!(preview["count"], json!(5u32), "{preview}");
        let entries = preview["entries"].as_array().expect("entries");
        let names: Vec<String> = entries
            .iter()
            .map(|entry| {
                entry["path"]
                    .as_str()
                    .expect("path")
                    .trim_start_matches(&canonical)
                    .trim_start_matches('/')
                    .to_string()
            })
            .collect();
        assert_eq!(
            names,
            vec![
                ".agents/skills/SKILL.md",
                ".agents/skills",
                ".agents",
                "a.txt",
                ""
            ]
        );
        let kinds: Vec<&str> = entries
            .iter()
            .map(|entry| entry["kind"].as_str().expect("kind"))
            .collect();
        assert_eq!(kinds, vec!["file", "dir", "dir", "file", "dir"]);
        assert_eq!(entries[3]["bytes"], json!(1u64));
        let digest = preview["sha256"].as_str().expect("sha256").to_string();
        assert_eq!(digest.len(), 64);
        assert!(
            digest
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase()),
            "{digest}"
        );
        assert!(exists(&target), "a refused plan removes nothing");

        // The same tree produces the same scope: the digest identifies the plan,
        // not one walk of it.
        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        assert_eq!(data(&error)["preview"]["sha256"], json!(digest));
    }

    #[test]
    fn a_protected_target_is_refused_without_a_preview() {
        // One entry is a scope of one, so a non-recursive refusal has no plan to
        // show: it keeps exactly the shape `fs.write` and `fs.edit` use.
        let dir = temp_dir("delete-protected-target-plan");
        let target = dir.join("tree");
        std::fs::create_dir(&target).expect("dir");
        std::fs::write(target.join("a.txt"), b"a").expect("seed");
        let policy = target.join(".weaved.toml");
        std::fs::write(
            &policy,
            b"original
",
        )
        .expect("seed");

        let error = failed_with(
            delete(&params(&policy, false), &DenyRoots::default()),
            "path_denied",
        );
        assert_eq!(data(&error)["reason"], "protected_config");
        assert!(data(&error).get("preview").is_none(), "{error:?}");
        assert!(exists(&policy));
    }

    #[test]
    fn a_protected_target_refused_recursively_carries_the_plan_it_would_remove() {
        // The requested directory is itself protected, so the call is refused —
        // but a recursive removal still walks (read-only) and reports the scope,
        // which is the digest the approved retry is held to.
        let dir = temp_dir("delete-protected-target-recursive");
        let target = dir.join(".agents");
        std::fs::create_dir_all(target.join("skills")).expect("tree");
        std::fs::write(target.join("skills/SKILL.md"), b"rules\n").expect("seed");
        std::fs::write(target.join("notes.txt"), b"n").expect("seed");
        let canonical = path::display(&std::fs::canonicalize(&target).expect("canonical"));

        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        assert_eq!(data(&error)["reason"], "protected_config", "{error:?}");
        // The refusal names the entry the caller asked about, not a descendant.
        assert_eq!(data(&error)["path"], json!(canonical));
        let preview = &data(&error)["preview"];
        assert_eq!(preview["count"], json!(4u32), "{preview}");
        let entries = preview["entries"].as_array().expect("entries");
        let names: Vec<String> = entries
            .iter()
            .map(|entry| {
                entry["path"]
                    .as_str()
                    .expect("path")
                    .trim_start_matches(&canonical)
                    .trim_start_matches('/')
                    .to_string()
            })
            .collect();
        // Children before their parent, the requested directory last.
        assert_eq!(
            names,
            vec!["notes.txt", "skills/SKILL.md", "skills", ""],
            "{preview}"
        );
        let stale = preview["sha256"].as_str().expect("sha256").to_string();
        assert_eq!(stale.len(), 64);
        assert!(
            exists(&target.join("notes.txt")),
            "a refusal removes nothing"
        );
        assert!(exists(&target.join("skills/SKILL.md")));
        assert!(exists(&target));

        // The tree grows after the preview, so an approval for that scope is
        // carrying out something else and removes nothing.
        std::fs::write(target.join("late.txt"), b"late").expect("seed");
        let mut changed = params(&target, true);
        changed.approval = Some("req-11".to_string());
        changed.expected = Some(stale.clone());
        let error = failed_with(
            delete(&changed, &DenyRoots::default()),
            "precondition_failed",
        );
        assert_eq!(data(&error)["reason"], REASON_STALE_PREVIEW, "{error:?}");
        assert!(exists(&target.join("late.txt")));
        assert!(exists(&target.join("notes.txt")));

        // Asking again reports the new scope, and that approval is carried out.
        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        let expected = data(&error)["preview"]["sha256"]
            .as_str()
            .expect("sha256")
            .to_string();
        assert_ne!(expected, stale, "the scope grew with the tree");

        let mut approved = params(&target, true);
        approved.approval = Some("req-12".to_string());
        approved.expected = Some(expected);
        let result = delete(&approved, &DenyRoots::default()).expect("approved delete");

        assert!(!exists(&target));
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(result.count, 5);
        assert_eq!(result.approved_by.as_deref(), Some("req-12"));
    }

    #[test]
    fn an_over_bound_tree_reports_the_bound_and_no_preview() {
        let dir = temp_dir("delete-bound-preview");
        let target = dir.join("tree");
        std::fs::create_dir(&target).expect("dir");
        for index in 0..=MAX_DELETE_ENTRIES {
            std::fs::write(target.join(format!("{index:05}.txt")), b"").expect("seed");
        }

        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_invalid",
        );
        assert_eq!(data(&error)["reason"], REASON_TOO_MANY_ENTRIES);
        assert!(data(&error).get("preview").is_none(), "{error:?}");
    }

    #[test]
    fn the_plan_digest_is_the_standard_sha256_of_the_sorted_members() {
        let file = |path: &str| Planned {
            path: PathBuf::from(path),
            kind: DeletedKind::File,
            bytes: Some(1),
        };
        // Sorted and NUL-joined, independent of the order the walk produced.
        assert_eq!(
            member_digest(&[file("/a/b"), file("/a")]),
            "4046d72f6c0882b7447283aad1072976544236bf7e8fa7ef6ceac30868ecf257"
        );
        assert_eq!(
            member_digest(&[file("/a")]),
            "6a50dc8584134c7de537c0052ff6d236bf874355e050c90523e0c5ff2a543a28"
        );
    }

    #[test]
    fn an_approval_skips_only_the_protected_surface() {
        let dir = temp_dir("delete-approval");
        let policy = dir.join("AGENTS.md");
        std::fs::write(&policy, b"instructions\n").expect("seed");

        let mut requested = params(&policy, false);
        requested.approval = Some("req-9".to_string());
        let result = delete(&requested, &DenyRoots::default()).expect("approved delete");

        assert!(!exists(&policy));
        assert_eq!(result.approved_by.as_deref(), Some("req-9"));
        assert_eq!(result.count, 1);
    }

    #[test]
    fn an_invalid_approval_is_a_broken_path_value() {
        let dir = temp_dir("delete-approval-invalid");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").expect("seed");
        let long = "x".repeat(MAX_APPROVAL_CHARS + 1);
        for approval in [String::new(), long, "req\0".to_string()] {
            let mut requested = params(&file, false);
            requested.approval = Some(approval);
            let error = failed_with(delete(&requested, &DenyRoots::default()), "path_invalid");
            assert_eq!(data(&error)["reason"], path::REASON_ILLEGAL_ON_TARGET);
        }
        assert!(exists(&file), "a refused approval removes nothing");
    }

    #[test]
    fn an_expected_digest_that_matches_carries_the_removal_out() {
        let dir = temp_dir("delete-expected-match");
        let target = dir.join("tree");
        std::fs::create_dir_all(target.join(".agents/skills")).expect("tree");
        std::fs::write(target.join(".agents/skills/SKILL.md"), b"rules\n").expect("seed");
        std::fs::write(target.join("a.txt"), b"a").expect("seed");

        // The refusal reports the scope a human is asked to approve.
        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        let expected = data(&error)["preview"]["sha256"]
            .as_str()
            .expect("sha256")
            .to_string();

        // The approval carries that scope back, and the tree has not changed.
        let mut approved = params(&target, true);
        approved.approval = Some("req-7".to_string());
        approved.expected = Some(expected);
        let result = delete(&approved, &DenyRoots::default()).expect("approved delete");

        assert!(!exists(&target));
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(result.approved_by.as_deref(), Some("req-7"));
    }

    #[test]
    fn a_stale_expected_digest_removes_nothing() {
        let dir = temp_dir("delete-expected-stale");
        let target = dir.join("tree");
        std::fs::create_dir_all(target.join(".agents")).expect("tree");
        std::fs::write(target.join(".agents/SKILL.md"), b"rules\n").expect("seed");
        std::fs::write(target.join("a.txt"), b"a").expect("seed");

        let error = failed_with(
            delete(&params(&target, true), &DenyRoots::default()),
            "path_denied",
        );
        let expected = data(&error)["preview"]["sha256"]
            .as_str()
            .expect("sha256")
            .to_string();

        // The tree grows after the preview, so the approval names another scope.
        std::fs::write(target.join("late.txt"), b"late").expect("seed");

        let mut approved = params(&target, true);
        approved.approval = Some("req-7".to_string());
        approved.expected = Some(expected.clone());
        let error = failed_with(
            delete(&approved, &DenyRoots::default()),
            "precondition_failed",
        );
        assert_eq!(data(&error)["reason"], REASON_STALE_PREVIEW, "{error:?}");
        assert_eq!(data(&error)["expected"], json!(expected));
        for path in ["a.txt", "late.txt", ".agents/SKILL.md"] {
            assert!(exists(&target.join(path)), "{path} must stay in place");
        }
        // The current scope is reported, so the caller can ask again for it.
        let digest = data(&error)["digest"].as_str().expect("digest");
        assert_ne!(digest, expected);
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn an_invalid_expected_is_a_broken_path_value() {
        let dir = temp_dir("delete-expected-invalid");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").expect("seed");
        let long = "x".repeat(MAX_EXPECTED_CHARS + 1);
        for expected in [String::new(), long, "digest\0half".to_string()] {
            let mut requested = params(&file, false);
            requested.expected = Some(expected);
            let error = failed_with(delete(&requested, &DenyRoots::default()), "path_invalid");
            assert_eq!(data(&error)["reason"], path::REASON_ILLEGAL_ON_TARGET);
            assert_eq!(data(&error)["detail"], "expected");
        }
        assert!(exists(&file), "a refused expected removes nothing");
    }

    #[test]
    fn a_denied_root_is_refused_even_with_an_approval() {
        let dir = temp_dir("delete-denied");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").expect("seed");
        let deny = DenyRoots::new([text(&dir)]);

        let mut requested = params(&file, false);
        requested.approval = Some("req-9".to_string());
        let error = failed_with(delete(&requested, &deny), "path_denied");
        assert_eq!(data(&error)["reason"], "deny_root", "{error:?}");
        assert!(exists(&file));
    }

    #[test]
    fn a_target_outside_every_grant_root_is_refused() {
        let dir = temp_dir("delete-grant");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"a").expect("seed");
        let scoped = DenyRoots::default().scoped([text(&dir.join("other"))]);

        let error = failed_with(delete(&params(&file, false), &scoped), "grant_denied");
        assert_eq!(data(&error)["reason"], "grant_root", "{error:?}");
        assert!(exists(&file));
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

        let result = delete(&params(&target, true), &DenyRoots::default()).expect("partial delete");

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
            approval: None,
            expected: None,
        };
        let error = failed_with(delete(&requested, &DenyRoots::default()), "path_invalid");
        assert_eq!(data(&error)["reason"], path::REASON_ILLEGAL_ON_TARGET);
        assert!(exists(&dir));
    }
}
