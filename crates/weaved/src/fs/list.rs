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
mod tests {
  use super::*;
  use crate::test_support::temp_dir;

  fn params(dir: &std::path::Path) -> FsListParams {
    FsListParams {
      path: path::display(dir),
      workspace: None,
      selector: None,
      program_bytes: None,
    }
  }

  fn names(result: &FsListResult) -> Vec<&str> {
    result
      .entries
      .iter()
      .map(|entry| entry.name.as_str())
      .collect()
  }

  fn entry<'a>(result: &'a FsListResult, name: &str) -> &'a FsListEntry {
    result
      .entries
      .iter()
      .find(|entry| entry.name == name)
      .unwrap_or_else(|| panic!("{name} is listed"))
  }

  #[test]
  fn a_directory_lists_its_immediate_entries_in_name_order() {
    let dir = temp_dir("list-order");
    std::fs::write(dir.join("b.txt"), "12").expect("write");
    std::fs::write(dir.join("a.txt"), "1").expect("write");
    std::fs::create_dir(dir.join("sub")).expect("mkdir");
    std::fs::create_dir(dir.join("sub").join("deep.txt")).expect("write");

    let result = list(&params(&dir), None).expect("list");
    // Sorted by name, and the entry inside `sub` is not listed: one level.
    assert_eq!(names(&result), vec!["a.txt", "b.txt", "sub"]);
    assert_eq!(result.total, 3);
    assert_eq!(
      result.path,
      path::display(&std::fs::canonicalize(&dir).unwrap())
    );
    assert_eq!(entry(&result, "a.txt").kind, ListEntryKind::File);
    assert_eq!(entry(&result, "a.txt").size, Some(1));
    assert_eq!(entry(&result, "sub").kind, ListEntryKind::Dir);
    assert_eq!(entry(&result, "sub").size, None);
  }

  #[test]
  fn the_document_is_a_table_of_every_entry() {
    let dir = temp_dir("list-document");
    std::fs::write(dir.join("a.txt"), "1").expect("write");
    std::fs::create_dir(dir.join("sub")).expect("mkdir");

    let result = list(&params(&dir), None).expect("list");
    assert_eq!(
      result.page.text,
      "1:| Name | Kind | Size |\n2:| --- | --- | --- |\n3:| a.txt | file | 1 B |\n\
       4:| sub | dir |  |"
    );
    assert_eq!(result.page.first_line, 1);
    assert_eq!(result.page.last_line, 4);
    assert_eq!(result.page.total_lines, 4);
    assert!(!result.page.truncated);
    assert_eq!(result.page.next_selector, None);
  }

  #[test]
  fn a_selector_windows_the_document_by_its_logical_lines() {
    let dir = temp_dir("list-selector");
    for name in ["a.txt", "b.txt", "c.txt"] {
      std::fs::write(dir.join(name), "").expect("write");
    }

    let mut chosen = params(&dir);
    // Rows start after the two header lines, so line 4 is the second entry.
    chosen.selector = Some(vec!["4-4".to_string()]);
    let result = list(&chosen, None).expect("list");
    assert_eq!(names(&result), vec!["b.txt"]);
    assert_eq!(result.total, 3, "total counts the whole directory");
    assert!(result.page.truncated);
    assert_eq!(result.page.next_selector, Some(vec!["5-5".to_string()]));

    chosen.selector = Some(vec!["folded:1-3".to_string()]);
    let folded = list(&chosen, None).expect("a folded page");
    assert_eq!(folded.page.last_line, 3);
    assert_eq!(
      folded.page.next_selector,
      Some(vec!["folded:4-5".to_string()])
    );

    // `raw` drops the numbering and keeps the rows.
    chosen.selector = Some(vec!["4".to_string(), "raw".to_string()]);
    let raw = list(&chosen, None).expect("a raw page");
    assert_eq!(raw.page.text, "| b.txt | file | 0 B |");

    chosen.selector = Some(vec!["9-9".to_string()]);
    let beyond = list(&chosen, None).expect("a page past the end is empty");
    assert_eq!(beyond.page.text, "");
    assert_eq!(beyond.page.total_lines, 5);
    assert!(beyond.page.next_selector.is_none());
    assert!(beyond.entries.is_empty());

    chosen.selector = Some(vec!["1-100".to_string(), "folded:1-2".to_string()]);
    let error = list(&chosen, None).expect_err("tokens from two coordinates mix");
    assert_eq!(error.reason(), Some("selector_unsupported"));
  }

  #[cfg(unix)]
  #[test]
  fn a_symlink_is_reported_as_the_link_it_is() {
    let dir = temp_dir("list-link");
    let real = dir.join("real");
    std::fs::create_dir(&real).expect("mkdir");
    std::fs::write(real.join("inside.txt"), "x").expect("write");
    std::fs::write(dir.join("file.txt"), "abc").expect("write");
    std::os::unix::fs::symlink(&real, dir.join("dir-link")).expect("symlink");
    std::os::unix::fs::symlink(dir.join("file.txt"), dir.join("file-link")).expect("symlink");
    std::os::unix::fs::symlink(dir.join("absent"), dir.join("dangling")).expect("symlink");

    let result = list(&params(&dir), None).expect("list");
    // Neither link is followed: a link to a directory is one `link` entry and
    // the tree behind it is not listed.
    assert_eq!(
      names(&result),
      vec!["dangling", "dir-link", "file-link", "file.txt", "real"]
    );
    for link in ["dir-link", "file-link", "dangling"] {
      assert_eq!(entry(&result, link).kind, ListEntryKind::Link, "{link}");
      assert_eq!(entry(&result, link).size, None, "{link}");
    }
    assert_eq!(entry(&result, "real").kind, ListEntryKind::Dir);
    assert_eq!(entry(&result, "file.txt").size, Some(3));

    // The document names the link as a link and reports no size for it.
    assert!(
      result.page.text.contains("| dir-link | link |  |"),
      "{}",
      result.page.text
    );
  }

  #[test]
  fn more_entries_than_the_old_cap_are_all_listed_and_all_counted() {
    let dir = temp_dir("list-past-cap");
    let count = 2_001_u32;
    for index in 0..count {
      std::fs::write(dir.join(format!("{index:05}.txt")), "").expect("write");
    }

    // Two header lines, so entry index `n` is document line `n + 3`.
    let mut chosen = params(&dir);
    chosen.selector = Some(vec!["folded:2000-2001".to_string()]);
    let result = list(&chosen, None).expect("list");
    assert_eq!(result.total, count);
    assert_eq!(result.page.total_lines, u64::from(count) + 2);
    assert_eq!(
      result.page.next_selector,
      Some(vec!["folded:2002-2003".to_string()]),
      "the document continues past the old entry cap"
    );
    assert_eq!(names(&result), vec!["01997.txt", "01998.txt"]);

    // The last entry is reachable, which a 2000-entry cap made impossible.
    chosen.selector = Some(vec!["folded:2003".to_string()]);
    let last = list(&chosen, None).expect("the final row");
    assert_eq!(names(&last), vec!["02000.txt"]);
    assert_eq!(last.page.next_selector, None);
  }

  #[test]
  fn an_empty_directory_listed_nothing() {
    let dir = temp_dir("list-empty");
    let result = list(&params(&dir), None).expect("list");
    assert!(result.entries.is_empty());
    assert_eq!(result.total, 0);
    assert_eq!(result.page.text, "1:No entries.");
    assert_eq!(result.page.total_lines, 1);
    assert!(!result.page.truncated);
  }

  #[test]
  fn a_workspace_call_answers_a_root_relative_path() {
    let dir = temp_dir("list-workspace");
    let root = std::fs::canonicalize(&dir).expect("canonical root");
    let nested = root.join("src");
    std::fs::create_dir(&nested).expect("mkdir");

    let mut chosen = params(&nested);
    chosen.workspace = Some("proj".to_string());
    let listed = list(&chosen, Some(&root)).expect("list");
    assert_eq!(
      listed.path, "src",
      "the root is the workspace, not the call"
    );

    let at_root = list(&params(&root), Some(&root)).expect("list the root");
    assert_eq!(at_root.path, ".");

    // A path beside the root keeps its absolute spelling.
    let beside = list(&params(&dir), Some(std::path::Path::new("/nowhere"))).expect("list");
    assert_eq!(beside.path, path::display(&root));
  }

  #[test]
  fn a_file_target_is_not_a_directory() {
    let dir = temp_dir("list-file");
    let file = dir.join("a.txt");
    std::fs::write(&file, "x").expect("write");
    let error = list(&params(&file), None).expect_err("a file is not a directory");
    assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));
  }

  #[test]
  fn a_missing_target_is_not_found() {
    let dir = temp_dir("list-missing");
    let error = list(&params(&dir.join("absent")), None).expect_err("missing");
    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
  }

  #[test]
  fn a_relative_spelling_is_refused() {
    let error = list(
      &FsListParams {
        path: "relative/dir".to_string(),
        workspace: None,
        selector: None,
        program_bytes: None,
      },
      None,
    )
    .expect_err("relative");
    assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  }

  #[test]
  fn program_list_returns_every_entry_unpaged_with_the_same_model_path() {
    use sigil_protocol::rpc::shared::ProgramStatus;

    let dir = temp_dir("list-program");
    std::fs::write(dir.join("b.txt"), "12").expect("write");
    std::fs::write(dir.join("a.txt"), "1").expect("write");
    std::fs::create_dir(dir.join("sub")).expect("mkdir");

    let mut chosen = params(&dir);
    chosen.selector = Some(vec!["3-3".to_string()]);
    chosen.program_bytes = Some(4_096);
    let listed = list(&chosen, None).expect("list");
    assert_eq!(names(&listed), vec!["a.txt"]);
    assert!(listed.page.truncated);
    let program = listed.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Complete);
    let root = path::display(&std::fs::canonicalize(&dir).expect("canonical"));
    assert_eq!(
      program.value,
      Some(json!({
          "path": root,
          "entries": [
              { "name": "a.txt", "kind": "file", "size": 1 },
              { "name": "b.txt", "kind": "file", "size": 2 },
              { "name": "sub", "kind": "dir" },
          ],
          "total": 3,
      }))
    );

    // The workspace spelling in program.value matches the page's path.
    let root_path = std::fs::canonicalize(&dir).expect("canonical root");
    let nested = root_path.join("sub");
    let mut chosen = params(&nested);
    chosen.workspace = Some("proj".to_string());
    chosen.program_bytes = Some(4_096);
    let listed = list(&chosen, Some(&root_path)).expect("list workspace");
    assert_eq!(listed.path, "sub");
    assert_eq!(
      listed
        .program
        .and_then(|program| program.value)
        .and_then(|value| value["path"].as_str().map(str::to_string)),
      Some("sub".to_string())
    );

    // An empty directory is a complete empty array.
    let empty = temp_dir("list-program-empty");
    let mut chosen = params(&empty);
    chosen.program_bytes = Some(4_096);
    let listed = list(&chosen, None).expect("list empty");
    let program = listed.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Complete);
    assert_eq!(
      program
        .value
        .and_then(|value| value["entries"].as_array().map(Vec::len)),
      Some(0)
    );

    // A budget that cannot hold the wrapper answers limit with no value.
    let mut small = params(&dir);
    small.program_bytes = Some(10);
    let limited = list(&small, None).expect("list limited");
    let program = limited.program.expect("program data");
    assert_eq!(program.status, ProgramStatus::Limit);
    assert!(program.value.is_none());
    assert_eq!(program.reason.as_deref(), Some("program_bytes"));

    // No opt-in carries no program field.
    let plain = list(&params(&dir), None).expect("list plain");
    assert!(plain.program.is_none());
  }

  #[cfg(unix)]
  #[test]
  fn program_list_reports_links_as_links_without_a_size() {
    let dir = temp_dir("list-program-links");
    std::fs::write(dir.join("real.txt"), "abc").expect("write");
    std::os::unix::fs::symlink(dir.join("real.txt"), dir.join("link")).expect("symlink");
    let mut chosen = params(&dir);
    chosen.program_bytes = Some(4_096);
    let listed = list(&chosen, None).expect("list");
    let entries = listed.program.unwrap().value.unwrap()["entries"]
      .as_array()
      .expect("entries")
      .clone();
    let link = entries
      .iter()
      .find(|entry| entry["name"] == "link")
      .expect("the link entry");
    assert_eq!(link["kind"], json!("link"));
    assert!(link.get("size").is_none());
  }
}
