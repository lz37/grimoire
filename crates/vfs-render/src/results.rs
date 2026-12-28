use std::fmt::Write;

use sigil_protocol::rpc::result::{ResultInfo, ResultListResult};
use vfs_core::{LineError, RESULT_LIST};

use crate::markdown::{push_identity_cell, read_view, selected_rows};

const HEADER: [&str; 2] = [
  "| Result | Status | Lines | Bytes |",
  "| --- | --- | --- | --- |",
];

/// Read one page of the retained result catalogue.
///
/// # Errors
/// Returns an invalid selector error from the line core.
pub fn read_results(
  mut results: Vec<ResultInfo>,
  tokens: &[String],
) -> Result<ResultListResult, LineError> {
  results.sort_unstable_by(|left, right| left.id.cmp(&right.id));
  let total = results.len();
  let page = read_view(
    if total == 0 { 1 } else { HEADER.len() + total },
    |line, out| {
      if results.is_empty() {
        out.push_str("No results.");
      } else if let Some(header) = HEADER.get(line) {
        out.push_str(header);
      } else {
        let entry = &results[line - HEADER.len()];
        out.push('|');
        push_identity_cell(out, &entry.id);
        let state = if entry.closed { "closed" } else { "running" };
        let _ = write!(out, " {state} | {} | {} |", entry.lines, entry.bytes);
      }
    },
    tokens,
    RESULT_LIST,
  )?;
  {
    let mut selection = selected_rows(&page, HEADER.len(), total).peekable();
    let mut index = 0;
    results.retain(|_| {
      let keep = selection.next_if_eq(&index).is_some();
      index += 1;
      keep
    });
  }
  Ok(ResultListResult {
    results,
    total: total as u32,
    page: page.into(),
    submissions: None,
  })
}
