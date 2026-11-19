//! `glob` and `grep` documents.
//!
//! Three shapes, one per mode:
//!
//! * **`glob`** is a table of the path and the kind the walk reported, ordered by
//!   path in code-point order. The path goes through the identity cell, because
//!   it is the value a caller copies into `read`.
//! * **`grep` content** is one row per matching line, `path:line: text`, ordered
//!   by path then line. The line's text is the file's own bytes: it is never put
//!   in a table cell and never escaped, so what a caller sees is what the file
//!   holds, exactly as `read` would show it.
//! * **`grep` count** is one row per file with at least one match, `path: count`,
//!   ordered by path. Counting a file never keeps its matching lines.
//!
//! Every row is one logical line; a long path or a long matching line folds into
//! as many lines as it needs, and the shared core decides the page. Rows are
//! ordered here rather than by the walk, so the same facts always render the same
//! document.

use std::cmp::Ordering;
use std::fmt::Write;

use sigil_protocol::rpc::search::{SearchFileCount, SearchLineMatch, SearchPathMatch};
use vfs_core::{LineError, LinePage, SEARCH_GLOB, SEARCH_GREP, SEARCH_GREP_COUNT};

use crate::markdown::{push_cell, push_identity_cell, read_view, selected_rows};

/// The two table header lines, before the first matched path.
const GLOB_HEADER: [&str; 2] = ["| Path | Kind |", "| --- | --- |"];
/// The document a search with no rows renders instead of an empty page.
const NO_MATCHES: &str = "No matches.";

/// One page of a `glob` document and the matches it served.
pub struct GlobPage {
  pub page: LinePage,
  /// Served matches as indices into the input, in document order.
  pub match_indices: Vec<usize>,
}

/// One page of a `grep` content document and the lines it served.
pub struct MatchPage {
  pub page: LinePage,
  /// Served lines as indices into the input, in document order.
  pub match_indices: Vec<usize>,
}

/// One page of a `grep` count document and the files it served.
pub struct CountPage {
  pub page: LinePage,
  /// Served counts as indices into the input, in document order.
  pub count_indices: Vec<usize>,
}

/// Render one `glob` document and select the requested page.
///
/// # Errors
///
/// Returns the selector error when the token list is not valid for
/// [`SEARCH_GLOB`].
pub fn read_glob(matches: &[SearchPathMatch], tokens: &[String]) -> Result<GlobPage, LineError> {
  let order = document_order(matches, |left, right| left.path.cmp(&right.path));
  if order.is_empty() {
    let page = read_view(1, |_, out| out.push_str(NO_MATCHES), tokens, SEARCH_GLOB)?;
    return Ok(GlobPage {
      page,
      match_indices: Vec::new(),
    });
  }
  let page = read_view(
    GLOB_HEADER.len() + order.len(),
    |index, out| match GLOB_HEADER.get(index) {
      Some(header) => out.push_str(header),
      None => {
        let found = &matches[order[index - GLOB_HEADER.len()]];
        out.push('|');
        push_identity_cell(out, &found.path);
        push_cell(out, found.kind.as_str());
      }
    },
    tokens,
    SEARCH_GLOB,
  )?;
  let match_indices = selected_rows(&page, GLOB_HEADER.len(), order.len())
    .map(|row| order[row])
    .collect();
  Ok(GlobPage {
    page,
    match_indices,
  })
}

/// Render one `grep` content document and select the requested page.
///
/// Indent rows as a Markdown code block so excerpts keep their own spelling.
///
/// # Errors
///
/// Returns the selector error when the token list is not valid for
/// [`SEARCH_GREP`].
pub fn read_matches(
  matches: &[SearchLineMatch],
  tokens: &[String],
) -> Result<MatchPage, LineError> {
  let order = document_order(matches, |left, right| {
    left
      .path
      .cmp(&right.path)
      .then_with(|| left.line.cmp(&right.line))
  });
  if order.is_empty() {
    let page = read_view(1, |_, out| out.push_str(NO_MATCHES), tokens, SEARCH_GREP)?;
    return Ok(MatchPage {
      page,
      match_indices: Vec::new(),
    });
  }
  let page = read_view(
    order.len(),
    |index, out| {
      let found = &matches[order[index]];
      out.push_str("    ");
      push_path_label(out, &found.path);
      let _ = write!(out, ":{}: {}", found.line, found.text);
    },
    tokens,
    SEARCH_GREP,
  )?;
  let match_indices = selected_rows(&page, 0, order.len())
    .map(|row| order[row])
    .collect();
  Ok(MatchPage {
    page,
    match_indices,
  })
}

/// Render one `grep` count document and select the requested page.
///
/// # Errors
///
/// Returns the selector error when the token list is not valid for
/// [`SEARCH_GREP_COUNT`].
pub fn read_counts(counts: &[SearchFileCount], tokens: &[String]) -> Result<CountPage, LineError> {
  let order = document_order(counts, |left, right| left.path.cmp(&right.path));
  if order.is_empty() {
    let page = read_view(
      1,
      |_, out| out.push_str(NO_MATCHES),
      tokens,
      SEARCH_GREP_COUNT,
    )?;
    return Ok(CountPage {
      page,
      count_indices: Vec::new(),
    });
  }
  let page = read_view(
    order.len(),
    |index, out| {
      let row = &counts[order[index]];
      out.push_str("- ");
      push_path_label(out, &row.path);
      let _ = write!(out, ": {}", row.count);
    },
    tokens,
    SEARCH_GREP_COUNT,
  )?;
  let count_indices = selected_rows(&page, 0, order.len())
    .map(|row| order[row])
    .collect();
  Ok(CountPage {
    page,
    count_indices,
  })
}

// Escape line breaks only in the displayed label, not in the path fact or the excerpt.
fn push_path_label(out: &mut String, path: &str) {
  for ch in path.chars() {
    match ch {
      '\r' => out.push_str("\\r"),
      '\n' => out.push_str("\\n"),
      _ => out.push(ch),
    }
  }
}

/// Input indices in document order, leaving the caller's own slice untouched so
/// the served rows can be mapped back to it.
fn document_order<T>(rows: &[T], compare: impl Fn(&T, &T) -> Ordering) -> Vec<usize> {
  let mut order: Vec<usize> = (0..rows.len()).collect();
  order.sort_unstable_by(|left, right| compare(&rows[*left], &rows[*right]));
  order
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn grep_paths_with_line_breaks_stay_on_one_document_line() {
    let path = "a\r\nb.txt".to_string();
    let matches = [SearchLineMatch {
      path: path.clone(),
      line: 3,
      text: r"keep \n | unchanged".to_string(),
    }];
    let matched = read_matches(&matches, &[]).expect("match page");
    assert_eq!(
      matched.page.text,
      r"1:    a\r\nb.txt:3: keep \n | unchanged"
    );
    assert_eq!(matched.page.total_lines, 1);
    assert_eq!(matched.match_indices, [0]);

    let counts = [SearchFileCount { path, count: 4 }];
    let counted = read_counts(&counts, &[]).expect("count page");
    assert_eq!(counted.page.text, r"1:- a\r\nb.txt: 4");
    assert_eq!(counted.page.total_lines, 1);
    assert_eq!(counted.count_indices, [0]);
  }

  #[test]
  fn a_content_cr_is_a_selectable_folded_segment() {
    let head = "x".repeat(231);
    let matches = [SearchLineMatch {
      path: "a".to_string(),
      line: 1,
      text: format!("{head}\r"),
    }];
    let first = read_matches(&matches, &["folded:1-1".to_string()]).expect("first fold");
    assert_eq!(first.page.text, "1:    a:1: ");
    let next = first
      .page
      .next_selector
      .expect("the retained CR has its own fold");
    assert_eq!(next, ["folded:2-2"]);
    let rest = read_matches(&matches, &next).expect("continuation fold");
    assert_eq!(rest.page.text, format!("\u{21b3}{head}\r"));
    assert!(!rest.page.truncated);
  }
}
