//! The rendered text document a `logical` selector profile reads.
//!
//! One LSP action has two reading surfaces. The structured one this protocol has
//! always sent — one row per server, paginated by item ranges — and a text
//! document rendered from the same server answer, read with the one line grammar
//! the rest of the node uses. The profile on the request says which surface the
//! caller is reading; this module owns the second one.
//!
//! Three rules hold here:
//!
//! * **The document is rendered before anything is selected.** Folding, `raw` and
//!   the continuation selector all belong to [`vfs_core::read_text`], so the page
//!   cannot disagree with `read` about what a folded line is.
//! * **The rendering is one fact per line.** A server header names the entry, each
//!   line after it is one location, one diagnostic or one action, and the order is
//!   the declared server order followed by the server's own result order: the same
//!   answer always renders the same bytes.
//! * **The selector is the page budget.** A page is bounded in lines — the caller's
//!   folded ranges, or the default folded window — and never in bytes: a hover or a
//!   diagnostic line larger than `read`'s 256 KiB file-page default is served whole,
//!   because a clipped line would leave a tail no selector can reach. The one byte
//!   limit is [`MAX_PAGE_BYTES`], and a page over it is refused, not clipped, for the
//!   same reason.

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  LspCodeAction, LspCodeActionsServer, LspHoverServer, LspLocationsServer, LspSelectorPage,
  LspServerDiagnostics, SelectorProfile,
};
use sigil_protocol::rpc::shared::REASON_SELECTOR_UNSUPPORTED;
use vfs_core::{Capability, TextPage, read_text};

/// The one byte limit a rendered page has.
///
/// A page is budgeted in folded lines, so the 256 KiB file-page default of the
/// plain `read` tool is an answer to a different question and never applies here:
/// one hover or diagnostic line over that size is still one line, and clipping it
/// would leave a tail no selector can reach. This is the absolute limit instead, and
/// a page over it is refused rather than clipped, because a clipped page would hide
/// exactly the same unreachable tail.
pub(crate) const MAX_PAGE_BYTES: usize = 16 * 1024 * 1024;

/// `data.reason` for a page that cannot be served within [`MAX_PAGE_BYTES`].
///
/// This is the read layer's one hard-cap reason: the page is the output, and an
/// output over its cap is an error rather than a shorter answer.
const REASON_OUTPUT_TOO_LARGE: &str = "output_too_large";

/// Whether one request asked for the rendered document.
pub(crate) fn logical(profile: Option<SelectorProfile>) -> bool {
  matches!(profile, Some(SelectorProfile::Logical))
}

/// `bad_frame` for a profile an action does not offer.
///
/// `lsp.references` and `lsp.type_definition` share their parameters with the
/// actions that do accept `logical`, and the frozen tools behind them count items.
/// Reading the caller's logical lines as items would answer a different question
/// than the one asked, so the profile is refused instead.
pub(crate) fn refuse_logical(action: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("{action} accepts the item selector profile only"),
  )
  .with_data(json!({
      "reason": REASON_SELECTOR_UNSUPPORTED,
      "field": "selector_profile",
      "kind": "selector_profile",
      "profile": SelectorProfile::Logical.as_str(),
      "action": action,
      "accepted": [SelectorProfile::Item.as_str()],
  }))
}

/// Render one answer as text and select the lines the caller named.
pub(crate) fn page(
  document: &str,
  tokens: &[String],
  capability: Capability,
) -> Result<LspSelectorPage, ProtocolError> {
  serve(document, tokens, capability, MAX_PAGE_BYTES)
}

/// Serve one page whose text may not exceed `max_bytes`.
///
/// The line reader is given no byte budget — its selectors are the only budget a
/// page has — so it never clips a line; a page that comes out over `max_bytes` is
/// this call's error instead of a page whose last line is cut in two.
fn serve(
  document: &str,
  tokens: &[String],
  capability: Capability,
  max_bytes: usize,
) -> Result<LspSelectorPage, ProtocolError> {
  let action = capability.action.clone();
  let page: TextPage =
    read_text(document, tokens, capability, usize::MAX).map_err(|error| error.protocol(&action))?;
  let served = page.text.len();
  if served > max_bytes {
    return Err(
      ProtocolError::new(
        ErrorCode::BadFrame,
        format!(
          "the page for {action} is {served} bytes, past the {max_bytes}-byte page limit; \
           narrow the selector"
        ),
      )
      .with_data(json!({
          "reason": REASON_OUTPUT_TOO_LARGE,
          "field": "selector",
          "kind": "output_too_large",
          "action": action,
          "page_bytes": served,
          "max_bytes": max_bytes,
      })),
    );
  }
  Ok(LspSelectorPage {
    text: page.text,
    first_line: page.first_line,
    last_line: page.last_line,
    total_lines: page.total_lines,
    truncated: page.truncated,
    next_selector: page.next_selector,
  })
}

/// The number of items one row holds, as the wire counts them.
pub(crate) fn count(items: usize) -> u32 {
  u32::try_from(items).unwrap_or(u32::MAX)
}

/// Every server's diagnostics as one document.
pub(crate) fn diagnostics_document(servers: &[LspServerDiagnostics]) -> String {
  let mut lines: Vec<String> = Vec::new();
  for server in servers {
    match &server.error {
      Some(error) => lines.push(error_line(&server.server, error)),
      None => {
        lines.push(format!(
          "== {} ({} diagnostics)",
          server.server, server.total
        ));
        for diagnostic in &server.diagnostics {
          lines.push(diagnostic_line(diagnostic));
        }
      }
    }
  }
  join(lines)
}

/// One diagnostic as it is worth reading: where, how bad, what.
///
/// The position is the server's own — one-based line and one-based UTF-16 column —
/// because that is what the diagnostic object itself carries; this crate does not
/// invent a character column for text it never projected.
fn diagnostic_line(diagnostic: &Value) -> String {
  let start = diagnostic.get("range").and_then(|range| range.get("start"));
  let line = start
    .and_then(|start| start.get("line"))
    .and_then(Value::as_u64)
    .map_or(0, |line| line + 1);
  let character = start
    .and_then(|start| start.get("character"))
    .and_then(Value::as_u64)
    .map_or(0, |character| character + 1);
  let severity = match diagnostic.get("severity").and_then(Value::as_u64) {
    Some(1) => "error",
    Some(2) => "warning",
    Some(3) => "information",
    Some(4) => "hint",
    _ => "diagnostic",
  };
  let mut line_text = format!("{line}:{character} {severity}");
  if let Some(source) = diagnostic.get("source").and_then(Value::as_str) {
    line_text.push_str(&format!(" [{source}]"));
  }
  if let Some(code) = diagnostic.get("code").filter(|code| !code.is_null()) {
    line_text.push_str(&format!(" {code}"));
  }
  if let Some(message) = diagnostic.get("message").and_then(Value::as_str) {
    line_text.push(' ');
    line_text.push_str(message);
  }
  line_text
}

/// Every server's locations as one document, in character coordinates.
pub(crate) fn locations_document(servers: &[LspLocationsServer]) -> String {
  let mut lines: Vec<String> = Vec::new();
  for server in servers {
    match &server.error {
      Some(error) => lines.push(error_line(&server.server, error)),
      None => {
        lines.push(format!("== {} ({} locations)", server.server, server.total));
        for location in &server.locations {
          lines.push(format!(
            "{}:{}:{}",
            location.path, location.line, location.column
          ));
        }
      }
    }
  }
  join(lines)
}

/// Every server's hover text as one document.
///
/// The contents keep their own lines: hover text is prose or markdown, and
/// reflowing it would be this crate editing documentation it only relays. The
/// range line names the document that was asked about, because a hover answer
/// carries a span but never a second file.
pub(crate) fn hover_document(servers: &[LspHoverServer], document: &str) -> String {
  let mut lines: Vec<String> = Vec::new();
  for server in servers {
    match &server.error {
      Some(error) => lines.push(error_line(&server.server, error)),
      None => {
        lines.push(format!("== {}", server.server));
        lines.extend(server.contents.lines().map(str::to_string));
        if let Some(range) = &server.range {
          lines.push(format!(
            "{document}:{}:{}-{}:{}",
            range.start.line, range.start.column, range.end.line, range.end.column
          ));
        }
      }
    }
  }
  join(lines)
}

/// One action listing as a document.
pub(crate) fn actions_document(server: &LspCodeActionsServer) -> String {
  let mut lines: Vec<String> = Vec::new();
  match &server.error {
    Some(error) => lines.push(error_line(&server.server, error)),
    None => {
      lines.push(format!("== {} ({} actions)", server.server, server.total));
      for (index, action) in server.actions.iter().enumerate() {
        lines.push(action_line(index + 1, action));
      }
    }
  }
  join(lines)
}

/// One action as a listing line: its number, its title, and what applying it does.
fn action_line(index: usize, action: &LspCodeAction) -> String {
  let mut line = format!("{index}. {}", action.title);
  if let Some(kind) = &action.kind {
    line.push_str(&format!(" [{kind}]"));
  }
  if let Some(reason) = &action.disabled {
    line.push_str(&format!(" disabled: {reason}"));
  }
  if action.has_edit {
    line.push_str(" edit");
  }
  if let Some(command) = &action.command {
    line.push_str(&format!(" command={command}"));
  }
  line
}

/// One server row whose failure is what it has to say.
fn error_line(server: &str, error: &ProtocolError) -> String {
  format!(
    "== {server} error {}: {}",
    error.code.as_str(),
    error.message
  )
}

/// The document a list of rendered lines spells.
///
/// No trailing newline: an empty document has no lines, and a document of `n` lines
/// is `n` lines to the shared reader rather than `n + 1`.
fn join(lines: Vec<String>) -> String {
  lines.join("\n")
}

#[cfg(test)]
mod tests {
  use sigil_protocol::error::ErrorCode;
  use vfs_core::LSP_HOVER_LOGICAL;
  use vfs_core::fold::fold_line;

  use super::{REASON_OUTPUT_TOO_LARGE, serve};

  fn tokens(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| (*token).to_string()).collect()
  }

  /// A page over the limit is an error, and the error says what to do about it: a
  /// clipped page would hide the tail of its last line behind a continuation that
  /// starts after it.
  #[test]
  fn a_page_past_the_limit_is_refused_instead_of_clipped() {
    let error = serve("aaaa\nbbbb", &tokens(&["1-2"]), LSP_HOVER_LOGICAL, 6)
      .expect_err("the two numbered lines are thirteen bytes");
    assert_eq!(error.code, ErrorCode::BadFrame);
    assert_eq!(
      error.reason(),
      Some("output_too_large"),
      "the read layer's hard-cap reason, spelled as the contract names it"
    );
    let data = error.data.as_ref().expect("the error names the page");
    assert_eq!(data["kind"], serde_json::json!("output_too_large"));
    assert_eq!(data["page_bytes"], serde_json::json!(13));
    assert_eq!(data["max_bytes"], serde_json::json!(6));
  }

  /// The limit is the only byte test a page has: below it every selected line is
  /// served in full, however long the line is, and one byte past it is refused.
  #[test]
  fn lines_below_the_limit_are_served_whole() {
    let line = "x".repeat(1024);
    let document = format!("== server\n{line}");
    let expected = format!("1:== server\n2:{}", fold_line(&line));
    let page = serve(
      &document,
      &tokens(&["1-2"]),
      LSP_HOVER_LOGICAL,
      expected.len(),
    )
    .expect("the page fits the limit");
    assert_eq!(page.text, expected);
    assert_eq!(page.total_lines, 2);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
    assert_eq!(
      serve(
        &document,
        &tokens(&["1-2"]),
        LSP_HOVER_LOGICAL,
        expected.len() - 1
      )
      .expect_err("one byte past the limit is not a page")
      .reason(),
      Some(REASON_OUTPUT_TOO_LARGE)
    );
  }
}
