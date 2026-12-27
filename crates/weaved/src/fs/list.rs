//! `fs.list`: one directory's immediate entries.
//!
//! Three rules shape this module:
//!
//! * **One level, no descent.** The listed directory is resolved and
//!   canonicalized like every other `fs.*` target, and only its own children are
//!   reported. A child that is a directory is one `dir` entry; listing it is the
//!   caller's next call.
//! * **The entry, never what it names.** The kind comes from the directory
//!   entry's own file type, so a symlink is reported as `link` and is never
//!   followed. A link to a directory is one entry, not a subtree.
//! * **Every entry, rendered once.** The whole directory is read and handed to the
//!   Markdown renderer, which orders it by name and lets the shared line core
//!   select the page. Nothing is dropped for being past a count: `total` is the
//!   directory, and a page shorter than it is the selector's doing.
//!
//! The `path` a caller sees is the model path of the listed directory: absolute
//! for a node call, workspace-root-relative for a call that named a workspace.

use std::path::Path;

use serde_json::json;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::fs::{FsListEntry, FsListParams, FsListResult, ListEntryKind};
use vfs_core::FS_LIST;

use super::path;
use super::program::{ProgramItems, finish_object};

/// `fs.list`: the immediate entries of one directory.
///
/// `workspace_root` is the registered root of the workspace the call named, when
/// it named one; every displayed path is relative to it.
pub fn list(
  params: &FsListParams,
  workspace_root: Option<&Path>,
) -> Result<FsListResult, ProtocolError> {
  path::validate(&params.path)?;
  let canonical = std::fs::canonicalize(&params.path)
    .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
  let display = path::display(&canonical);
  let metadata =
    std::fs::metadata(&canonical).map_err(|error| path::from_io(&display, "stat", &error))?;
  if !metadata.is_dir() {
    return Err(path::invalid(
      format!("not a directory on this node: {display}"),
      json!({ "reason": path::REASON_NOT_A_DIRECTORY, "path": display }),
    ));
  }

  let listing =
    std::fs::read_dir(&canonical).map_err(|error| path::from_io(&display, "list", &error))?;
  let mut entries: Vec<FsListEntry> = Vec::new();
  for item in listing {
    let item = item.map_err(|error| path::from_io(&display, "list", &error))?;
    let name = item.file_name().to_string_lossy().into_owned();
    let entry_path = canonical.join(&name);
    let file_type = item
      .file_type()
      .map_err(|error| path::from_io(&path::display(&entry_path), "stat", &error))?;
    entries.push(FsListEntry {
      name,
      kind: kind_of(&file_type),
      size: entry_size(&entry_path, &file_type)?,
    });
  }

  entries.sort_unstable_by(|left, right| left.name.cmp(&right.name));
  let total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
  let model = path::model(&canonical, workspace_root);
  // Match the replayable path the executor projects after this call: a link
  // that escaped a workspace keeps the workspace-relative spelling the caller
  // sent, so the program wrapper names the same root the page does.
  let shown = match workspace_root {
    Some(root) if Path::new(&model).is_absolute() => {
      path::model(Path::new(&params.path), Some(root))
    }
    _ => model,
  };
  let program = params.program_bytes.map(|max_bytes| {
    let mut items = ProgramItems::new(max_bytes);
    for entry in &entries {
      if !items.push(entry) {
        break;
      }
    }
    finish_object(items, max_bytes, |rows| {
      json!({
        "path": shown.as_str(),
        "entries": rows,
        "total": total,
      })
    })
  });
  let tokens = params.selector.clone().unwrap_or_default();
  let rendered = vfs_render::directory::read_directory(&entries, &tokens, FS_LIST)
    .map_err(|error| error.protocol(&FS_LIST.action))?;
  let served = rendered
    .entry_indices
    .iter()
    .map(|index| entries[*index].clone())
    .collect();
  Ok(FsListResult {
    path: shown,
    entries: served,
    total,
    page: rendered.page.into(),
    program,
  })
}

/// The wire kind of one entry, from its own file type.
///
/// The protocol has three kinds and a filesystem has more: anything that is
/// neither a directory nor a symlink is reported as `file`, which is the only
/// vocabulary the result has for "an entry to open".
fn kind_of(file_type: &std::fs::FileType) -> ListEntryKind {
  if file_type.is_dir() {
    ListEntryKind::Dir
  } else if file_type.is_symlink() {
    ListEntryKind::Link
  } else {
    ListEntryKind::File
  }
}

/// The entry's own byte length, for the entries the wire reports a size for.
///
/// A directory and a link carry none: a directory's `st_size` is a filesystem
/// artifact, and a link's length is its target string, not content. The metadata
/// call follows the entry for a regular file, which is safe because the kind was
/// already decided from the directory entry's own type.
fn entry_size(
  entry: &std::path::Path,
  file_type: &std::fs::FileType,
) -> Result<Option<u64>, ProtocolError> {
  if file_type.is_dir() || file_type.is_symlink() {
    return Ok(None);
  }
  let metadata = std::fs::symlink_metadata(entry)
    .map_err(|error| path::from_io(&path::display(entry), "stat", &error))?;
  Ok(Some(metadata.len()))
}

#[cfg(test)]
mod tests;
