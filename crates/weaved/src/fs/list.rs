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
//! * **Bounded, and honest about it.** The answer is sorted by name and carries
//!   at most [`MAX_LIST_ENTRIES`] of them; `total` counts every entry, so
//!   `truncated` says exactly how much the caller did not see. The walk keeps
//!   only the names it will return, so a directory of a million entries costs
//!   the same memory as a directory of two thousand.

use std::collections::BTreeMap;

use serde_json::json;
use sigil_protocol::{
    FsListEntry, FsListParams, FsListResult, ListEntryKind, MAX_LIST_ENTRIES, ProtocolError,
};

use super::path;
use crate::selection::{FS_LIST, SliceItems, read_items};

/// `fs.list`: the immediate entries of one directory.
pub fn list(params: &FsListParams) -> Result<FsListResult, ProtocolError> {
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
    let cap = MAX_LIST_ENTRIES as usize;
    let mut total: u32 = 0;
    let mut kept: BTreeMap<String, FsListEntry> = BTreeMap::new();
    for item in listing {
        let item = item.map_err(|error| path::from_io(&display, "list", &error))?;
        total = total.saturating_add(1);
        let name = item.file_name().to_string_lossy().into_owned();
        // Bounded memory without changing the answer: the map holds the smallest
        // `cap` names seen so far, so a name that sorts after the current largest
        // one can be dropped unread. `total` above still counted it.
        if kept.len() >= cap && kept.keys().next_back().is_some_and(|last| *last <= name) {
            continue;
        }
        let entry_path = canonical.join(&name);
        let file_type = item
            .file_type()
            .map_err(|error| path::from_io(&path::display(&entry_path), "stat", &error))?;
        let entry = FsListEntry {
            name: name.clone(),
            kind: kind_of(&file_type),
            size: entry_size(&entry_path, &file_type)?,
        };
        if kept.len() >= cap {
            kept.pop_last();
        }
        kept.insert(name, entry);
    }

    let entries: Vec<FsListEntry> = kept.into_values().collect();
    let source = SliceItems {
        items: &entries,
        source_truncated: total as usize > entries.len(),
    };
    let page = read_items(
        &source,
        params.selector.as_deref().unwrap_or_default(),
        FS_LIST,
        MAX_LIST_ENTRIES as usize,
    )
    .map_err(|error| error.protocol(FS_LIST.action))?;
    Ok(FsListResult {
        path: display,
        truncated: page.truncated,
        total,
        entries: page.items.into_iter().cloned().collect(),
        next_selector: page.next_selector,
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

        let result = list(&params(&dir)).expect("list");
        // Sorted by name, and the entry inside `sub` is not listed: one level.
        assert_eq!(names(&result), vec!["a.txt", "b.txt", "sub"]);
        assert_eq!(result.total, 3);
        assert!(!result.truncated);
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
    fn a_selector_names_a_slice_of_the_sorted_entries() {
        let dir = temp_dir("list-selector");
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(dir.join(name), "").expect("write");
        }

        let mut chosen = params(&dir);
        chosen.selector = Some(vec!["2-2".to_string()]);
        let result = list(&chosen).expect("list");
        assert_eq!(names(&result), vec!["b.txt"]);
        assert_eq!(result.total, 3, "total counts the whole bounded source");
        assert!(!result.truncated);
        assert_eq!(result.next_selector, None);

        chosen.selector = Some(vec!["raw".to_string()]);
        let error = list(&chosen).expect_err("directory entries have no numbering");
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

        let result = list(&params(&dir)).expect("list");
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
    }

    #[test]
    fn more_entries_than_the_cap_is_truncated_to_the_first_names() {
        let dir = temp_dir("list-cap");
        // One more than the cap, named so the sort order and creation order differ.
        for index in 0..=MAX_LIST_ENTRIES {
            let name = format!("{:05}.txt", MAX_LIST_ENTRIES - index);
            std::fs::write(dir.join(name), "").expect("write");
        }

        let result = list(&params(&dir)).expect("list");
        assert_eq!(result.entries.len(), MAX_LIST_ENTRIES as usize);
        assert_eq!(result.total, MAX_LIST_ENTRIES + 1);
        assert!(result.truncated);
        // The kept names are the first ones in sort order, not the first seen and
        // not the first created.
        assert_eq!(
            result.entries.first().map(|entry| entry.name.as_str()),
            Some("00000.txt")
        );
        assert_eq!(
            result.entries.last().map(|entry| entry.name.as_str()),
            Some("01999.txt")
        );
        assert!(
            !names(&result).contains(&"02000.txt"),
            "the last name sorts past the cap"
        );
    }

    #[test]
    fn the_cap_keeps_the_smallest_names_whatever_order_they_arrive_in() {
        let dir = temp_dir("list-cap-order");
        // `zzz` arrives first and must be evicted once 2000 smaller names exist.
        std::fs::write(dir.join("zzz.txt"), "").expect("write");
        for index in 0..MAX_LIST_ENTRIES {
            std::fs::write(dir.join(format!("a{index:04}.txt")), "").expect("write");
        }

        let result = list(&params(&dir)).expect("list");
        assert_eq!(result.entries.len(), MAX_LIST_ENTRIES as usize);
        assert_eq!(result.total, MAX_LIST_ENTRIES + 1);
        assert!(result.truncated);
        assert!(
            !names(&result).contains(&"zzz.txt"),
            "the largest name is the one dropped"
        );
        assert!(names(&result).iter().all(|name| name.starts_with('a')));
    }

    #[test]
    fn an_empty_directory_lists_nothing() {
        let dir = temp_dir("list-empty");
        let result = list(&params(&dir)).expect("list");
        assert!(result.entries.is_empty());
        assert_eq!(result.total, 0);
        assert!(!result.truncated);
    }

    #[test]
    fn a_file_target_is_not_a_directory() {
        let dir = temp_dir("list-file");
        let file = dir.join("a.txt");
        std::fs::write(&file, "x").expect("write");
        let error = list(&params(&file)).expect_err("a file is not a directory");
        assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));
    }

    #[test]
    fn a_missing_target_is_not_found() {
        let dir = temp_dir("list-missing");
        let error = list(&params(&dir.join("absent"))).expect_err("missing");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    }

    #[test]
    fn a_relative_spelling_is_refused() {
        let error = list(&FsListParams {
            path: "relative/dir".to_string(),
            workspace: None,
            selector: None,
        })
        .expect_err("relative");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
    }
}
