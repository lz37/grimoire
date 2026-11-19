//! `read` on a directory: one row per immediate entry.
//!
//! The document is a table: the entry's own name, the kind the listing reports
//! (a link is never followed), and the size the wire carries for a regular file.
//! Names go through the identity cell so a listed name is copyable as the path
//! component it is; the kind and the size are generated structure and take the
//! prose cell. Rows are ordered by name in code-point order, so the same
//! directory renders the same page on every target.
//!
//! The page is selected by the shared line core before anything is sent: the
//! caller gets the page and the input rows it served, and no row is clipped for
//! its own length — a long name folds into as many lines as it needs.

use std::fmt::Write;

use sigil_protocol::rpc::fs::FsListEntry;
use vfs_core::{Capability, LineError, LinePage};

use crate::markdown::{push_cell, push_identity_cell, read_view, selected_rows};

/// The two table header lines, before the first entry row.
const HEADER: [&str; 2] = ["| Name | Kind | Size |", "| --- | --- | --- |"];
/// The document an empty directory renders instead of a header with no rows.
const EMPTY: &str = "No entries.";

/// One page of a directory listing and the entries it served.
pub struct DirectoryPage {
  pub page: LinePage,
  /// Served entries as indices into the input, in document order.
  pub entry_indices: Vec<usize>,
}

/// Render one directory listing and select the requested page.
///
/// # Errors
///
/// Returns the selector error when the token list is not valid for the target.
pub fn read_directory(
  entries: &[FsListEntry],
  tokens: &[String],
  capability: Capability,
) -> Result<DirectoryPage, LineError> {
  let mut order: Vec<usize> = (0..entries.len()).collect();
  order.sort_unstable_by(|left, right| entries[*left].name.cmp(&entries[*right].name));
  if order.is_empty() {
    let page = read_view(1, |_, out| out.push_str(EMPTY), tokens, capability)?;
    return Ok(DirectoryPage {
      page,
      entry_indices: Vec::new(),
    });
  }
  let page = read_view(
    HEADER.len() + order.len(),
    |index, out| match HEADER.get(index) {
      Some(header) => out.push_str(header),
      None => write_entry(out, &entries[order[index - HEADER.len()]]),
    },
    tokens,
    capability,
  )?;
  let entry_indices = selected_rows(&page, HEADER.len(), order.len())
    .map(|row| order[row])
    .collect();
  Ok(DirectoryPage {
    page,
    entry_indices,
  })
}

/// One entry row. The size is digits and a unit, so it needs no escaping and is
/// written straight into the cell frame.
fn write_entry(out: &mut String, entry: &FsListEntry) {
  out.push('|');
  push_identity_cell(out, &entry.name);
  push_cell(out, entry.kind.as_str());
  match entry.size {
    Some(size) => {
      out.push(' ');
      let _ = write!(out, "{size} B |");
    }
    None => push_cell(out, ""),
  }
}
