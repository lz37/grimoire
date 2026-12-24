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
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::fs::{
  DeleteFailure, DeleteGuard, DeletedEntry, DeletedKind, FsDeleteParams, FsDeleteResult,
};
use sigil_protocol::rpc::shared::MAX_DELETE_ENTRIES;

use super::mutate::{Exclusive, stale_version};
use super::path;
use crate::observe::{Watch, not_observed};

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
  delete_ordered(params, None, &Watch::new(), &ordered)
}

/// `fs.delete` for a caller that already holds the mutation slot.
pub(crate) fn delete_ordered(
  params: &FsDeleteParams,
  model_root: Option<&Path>,
  watch: &Watch,
  _ordered: &Exclusive,
) -> Result<FsDeleteResult, ProtocolError> {
  let requested = path::validate(&params.path)?;
  let target = resolve(&requested)?;
  let display = path::display(&target.path);
  let expected = params
    .guard
    .as_ref()
    .and_then(|guard| guard.version.as_deref());
  if params.guard.is_some() && expected.is_none() && target.kind == DeletedKind::File {
    return Err(not_observed(&target.path));
  }
  if let Some(version) = expected
    && target.kind != DeletedKind::File
  {
    return Err(stale_version(&display, version, None));
  }
  let recursive = params.recursive.unwrap_or(false);
  let mut deleted = Vec::new();
  let mut failed = Vec::new();
  let mut changed = HashSet::new();

  if target.kind == DeletedKind::Dir && recursive {
    // Everything the call would remove, in post-order. The requested
    // directory itself is removed last, once everything inside it is gone.
    let members = plan(&target.path)?;
    let versions = params
      .guard
      .as_ref()
      .map(|guard| preflight(&target, &members, model_root, guard, watch))
      .transpose()?;
    let mut versions = versions.into_iter().flatten();
    for entry in members {
      let guard = versions.next().flatten().map(|version| RemovalProof {
        version,
        watch,
        preflighted: true,
      });
      record(entry, guard, &mut deleted, &mut failed, &mut changed)?;
    }
  } else if target.kind == DeletedKind::Dir {
    ensure_empty(&target.path, &display)?;
  }
  record(
    target,
    expected.map(|version| RemovalProof {
      version,
      watch,
      preflighted: false,
    }),
    &mut deleted,
    &mut failed,
    &mut changed,
  )?;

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
  let listing = std::fs::read_dir(dir).map_err(|error| path::from_io(&display, "list", &error))?;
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

/// Check the complete guarded plan before any entry is removed. Keep the proof
/// associated with its entry for a last check immediately before unlinking.
fn preflight<'a>(
  root: &Planned,
  members: &[Planned],
  model_root: Option<&Path>,
  guard: &'a DeleteGuard,
  watch: &Watch,
) -> Result<Vec<Option<&'a str>>, ProtocolError> {
  if still_planned(root).is_none() {
    return Err(plan_changed(&root.path));
  }
  members
    .iter()
    .map(|entry| {
      let current = still_planned(entry);
      if entry.kind == DeletedKind::File {
        let model = path::model(&entry.path, model_root);
        let version = guard
          .descendants
          .as_ref()
          .and_then(|versions| versions.get(&model))
          .ok_or_else(|| not_observed(&entry.path))?;
        confirm_version(entry, current.as_ref(), version, watch)?;
        Ok(Some(version.as_str()))
      } else if current.is_none() {
        Err(plan_changed(&entry.path))
      } else {
        Ok(None)
      }
    })
    .collect()
}

fn plan_changed(path: &Path) -> ProtocolError {
  let display = path::display(path);
  ProtocolError::precondition(REASON_CHANGED, format!("{display} changed before removal"))
    .with_data(json!({ "reason": REASON_CHANGED, "path": display }))
}

fn confirm_version(
  entry: &Planned,
  current: Option<&std::fs::Metadata>,
  version: &str,
  watch: &Watch,
) -> Result<(), ProtocolError> {
  let observed = current.filter(|meta| meta.is_file()).map(path::version);
  if observed.as_deref() != Some(version) {
    return Err(stale_version(
      &path::display(&entry.path),
      version,
      observed.as_deref(),
    ));
  }
  watch.confirm(&entry.path, version)
}

struct RemovalProof<'a> {
  version: &'a str,
  watch: &'a Watch,
  preflighted: bool,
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
  guard: Option<RemovalProof<'_>>,
  deleted: &mut Vec<DeletedEntry>,
  failed: &mut Vec<DeleteFailure>,
  changed: &mut HashSet<PathBuf>,
) -> Result<(), ProtocolError> {
  let display = path::display(&entry.path);
  let changed_below = entry.kind == DeletedKind::Dir
    && changed
      .iter()
      .any(|path| path != &entry.path && path.starts_with(&entry.path));
  let current = (!changed_below).then(|| still_planned(&entry)).flatten();
  let changed_reason = if let Some(guard) = guard {
    match confirm_version(&entry, current.as_ref(), guard.version, guard.watch) {
      Ok(()) => None,
      // A tree can still change after preflight. Keep any prior removal
      // receipts and do not unlink this entry or its ancestors.
      Err(error) if guard.preflighted => Some(error.message),
      Err(error) => return Err(error),
    }
  } else {
    current.is_none().then(|| REASON_CHANGED.to_string())
  };
  if let Some(reason) = changed_reason {
    changed.insert(entry.path);
    failed.push(DeleteFailure {
      path: display,
      reason,
    });
    return Ok(());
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
  Ok(())
}

/// Metadata for a path still matching the plan: the same kind, below
/// the same directory.
///
/// The parent check keeps the plan inside the approved tree. Planned paths are
/// built on a canonicalized root and the walk never descends into a link, so
/// every planned parent is its own canonical spelling; one that canonicalizes
/// somewhere else means an ancestor was swapped for a link after the walk, and
/// the name below it now names an entry outside the plan. A missing entry is the
/// same answer: what the plan approved is no longer there.
fn still_planned(entry: &Planned) -> Option<std::fs::Metadata> {
  let parent = entry.path.parent()?;
  match std::fs::canonicalize(parent) {
    Ok(canonical) if canonical == parent => {}
    _ => return None,
  }
  std::fs::symlink_metadata(&entry.path)
    .ok()
    .filter(|metadata| kind_of(metadata) == entry.kind)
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
mod tests;
