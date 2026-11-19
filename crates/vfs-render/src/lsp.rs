//! Markdown views over the language-server answers a node holds.
//!
//! One document per call. Every server the workspace declared keeps its place,
//! and every fact that server named stays in the server's own order, so the same
//! answer always spells the same lines. A server that failed is a section of its
//! own rather than a dropped answer, and nothing here rewrites the text a server
//! authored: hover contents are supplied line for line, and a server's own JSON
//! answer is fenced as it arrived.
//!
//! Sections are `##` headings over a table, over the server's own text, or over
//! one fenced JSON block; the live-status document is a single table. The shared
//! line core owns folding, `raw`, numbering and the continuation, so a page here
//! cannot disagree with `read` about what a line is.
//!
//! [`reply_document`] is the one view whose content is a raw reply: a string
//! payload is lent to the caller unchanged, and every other JSON value becomes one
//! deterministic fenced block.

use std::borrow::Cow;
use std::fmt::Write;

use serde_json::Value;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::lsp::{
  LspCodeAction, LspLocation, LspProgress, LspRange, LspServerCapabilities, LspServerStatus,
  LspSymbol,
};
use sigil_protocol::rpc::workspace::WorkspaceService;
use vfs_core::{Capability, LineError, LinePage};

use crate::markdown::{push_cell, push_identity_cell, push_text, read_view};

/// The leading lines of one table section: heading, blank, header, separator.
const TABLE_LEADING: usize = 4;

const LOCATION_HEADER: &str = "| Path | Line | Column |";
const DIAGNOSTIC_HEADER: &str = "| Line | Column | Severity | Source | Code | Message |";
const SYMBOL_HEADER: &str = "| Name | Kind | Container | Path | Line | Column |";
const ACTION_HEADER: &str = "| # | Title | Kind | Disabled | Edit | Command |";
const SEPARATOR: &str = "| --- | --- | --- | --- | --- | --- |";
const THREE: &str = "| --- | --- | --- |";

/// Every configured language server and its lifecycle state as one table.
///
/// Rows are ordered by server name, compared as code points, so two nodes that
/// hold the same servers spell the same document whatever order they registered
/// them in.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_servers(
  rows: &[WorkspaceService],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  const HEADER: [&str; 2] = ["| Server | Status |", "| --- | --- |"];
  let mut ordered: Vec<&WorkspaceService> = rows.iter().collect();
  ordered.sort_unstable_by(|left, right| left.server.cmp(&right.server));
  let total = HEADER.len() + ordered.len();
  read_view(
    total,
    |index, out| {
      if let Some(line) = HEADER.get(index) {
        out.push_str(line);
        return;
      }
      let row = ordered[index - HEADER.len()];
      out.push('|');
      push_identity_cell(out, &row.server);
      push_cell(out, row.status.as_str());
    },
    tokens,
    capability,
  )
}

/// Every configured language server and its live state as one table.
///
/// `indexing` keeps the progress windows the server has opened and not ended, in
/// the order it reported them: the fact that work is still running is what a
/// reader needs, and a window that carries only a token still appears.
///
/// Rows are ordered by server name, compared as code points, so two nodes that
/// hold the same servers spell the same document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_status(
  rows: &[LspServerStatus],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  const HEADER: [&str; 2] = [
    "| Server | Status | Initialized | Indexing |",
    "| --- | --- | --- | --- |",
  ];
  let mut ordered: Vec<&LspServerStatus> = rows.iter().collect();
  ordered.sort_unstable_by(|left, right| left.server.cmp(&right.server));
  if ordered.is_empty() {
    return read_view(
      1,
      |_, out| out.push_str("No language servers."),
      tokens,
      capability,
    );
  }
  let mut progress = String::new();
  read_view(
    HEADER.len() + ordered.len(),
    |index, out| {
      if let Some(line) = HEADER.get(index) {
        out.push_str(line);
        return;
      }
      let row = ordered[index - HEADER.len()];
      out.push('|');
      push_identity_cell(out, &row.server);
      let _ = write!(
        out,
        " {} | {} |",
        row.status.as_str(),
        if row.initialized {
          "initialized"
        } else {
          "not initialized"
        }
      );
      progress.clear();
      progress_of(&row.indexing, &mut progress);
      push_cell(out, &progress);
    },
    tokens,
    capability,
  )
}

/// One server's progress windows as the text of a table cell.
///
/// Entries keep the server's own order and are separated by `, `; each one is the
/// window's kind, its title when it carries one, and then its message and
/// percentage when it carries those.
fn progress_of(entries: &[LspProgress], out: &mut String) {
  for (index, entry) in entries.iter().enumerate() {
    if index > 0 {
      out.push_str(", ");
    }
    out.push_str(entry.kind.as_str());
    if let Some(title) = &entry.title {
      out.push(' ');
      out.push_str(title);
    }
    let message = entry.message.is_some();
    if message || entry.percentage.is_some() {
      out.push_str(": ");
    }
    if let Some(text) = &entry.message {
      out.push_str(text);
    }
    if let Some(percentage) = entry.percentage {
      if message {
        out.push(' ');
      }
      let _ = write!(out, "{percentage}%");
    }
  }
}

/// Every configured language server and the `initialize` answer it gave.
///
/// One section per server, ordered by name: the handshake state in the heading and
/// the capabilities object as one fenced JSON block. The JSON is the server's own
/// answer and stays exactly as it arrived — compact, so it is one logical line and
/// a line break inside a value can never end the fence early.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_capabilities(
  rows: &[LspServerCapabilities],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  /// Heading, blank, fence open, JSON, fence close.
  const SECTION: usize = 5;
  let mut ordered: Vec<&LspServerCapabilities> = rows.iter().collect();
  ordered.sort_unstable_by(|left, right| left.server.cmp(&right.server));
  if ordered.is_empty() {
    return read_view(
      1,
      |_, out| out.push_str("No language servers."),
      tokens,
      capability,
    );
  }
  let bodies: Vec<String> = ordered
    .iter()
    .map(|row| serde_json::to_string(&row.capabilities).expect("a JSON value always serializes"))
    .collect();
  // One blank line between sections belongs to neither, so it is counted here and
  // rendered as the closing line of the section before it.
  let stride = SECTION + 1;
  read_view(
    SECTION * ordered.len() + ordered.len() - 1,
    |index, out| {
      let local = index % stride;
      let row = ordered[index / stride];
      match local {
        0 => {
          out.push_str("## ");
          push_text(out, &row.server);
          out.push_str(if row.initialized {
            " (initialized)"
          } else {
            " (not initialized)"
          });
        }
        2 => out.push_str("```json"),
        3 => out.push_str(&bodies[index / stride]),
        4 => out.push_str("```"),
        _ => {}
      }
    },
    tokens,
    capability,
  )
}

/// The model-facing document of one raw `lsp.request` reply.
///
/// A string result is supplied exactly as the server returned it: it is text the
/// server authored, so it is neither re-fenced nor re-escaped. Every other JSON
/// value, `null` included, becomes one fenced JSON block, so a real `null` answer
/// stays distinguishable from a failed call. The block keeps `serde_json`'s own
/// two-space layout and sorted object keys, so the same answer always spells the
/// same document.
pub fn reply_document(result: &Value) -> Cow<'_, str> {
  match result {
    Value::String(text) => Cow::Borrowed(text),
    _ => Cow::Owned(format!(
      "```json\n{}\n```",
      serde_json::to_string_pretty(result).expect("a JSON value always serializes")
    )),
  }
}

/// One server's locations, or the failure that kept it from naming any.
pub struct ServerLocations<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub locations: &'a [LspLocation],
}

/// One server's diagnostics, or the failure that kept it from publishing any.
pub struct ServerDiagnostics<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub diagnostics: &'a [Value],
}

/// One server's hover text and the span it attributed the text to.
pub struct ServerHover<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub contents: &'a str,
  pub range: Option<LspRange>,
}

/// One server's symbols, or the failure that kept it from naming any.
pub struct ServerSymbols<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub symbols: &'a [LspSymbol],
}

/// One server's code actions for one position.
pub struct ServerActions<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub actions: &'a [LspCodeAction],
}

/// Every server's locations as one document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_locations(
  servers: &[ServerLocations<'_>],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None => rows(
        server.server,
        ("location", "locations"),
        Rows::Locations(server.locations),
      ),
    })
    .collect();
  document(LOCATION_HEADER, THREE, sections).page(tokens, capability)
}

/// Every server's diagnostics as one document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_diagnostics(
  servers: &[ServerDiagnostics<'_>],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None => rows(
        server.server,
        ("diagnostic", "diagnostics"),
        Rows::Diagnostics(server.diagnostics),
      ),
    })
    .collect();
  document(DIAGNOSTIC_HEADER, SEPARATOR, sections).page(tokens, capability)
}

/// Every server's hover text as one document.
///
/// The contents keep their own lines: a hover answer is prose or Markdown, and
/// reflowing it would be this renderer editing documentation it only relays. The
/// range line names the document that was asked about, because a hover answer
/// carries a span but never a second file.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_hover(
  servers: &[ServerHover<'_>],
  document_path: &str,
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None => {
        // The authored lines are indexed once: the section's own line count and
        // every line a page spells are one lookup instead of another walk of the
        // answer from its first line.
        let lines: Vec<&str> = server.contents.lines().collect();
        let counted = 2 + lines.len() + if server.range.is_some() { 2 } else { 0 };
        Section {
          server: server.server,
          count: None,
          noun: ("", ""),
          body: Body::Hover {
            lines,
            range: server.range,
            path: document_path,
          },
          start: 0,
          lines: counted,
        }
      }
    })
    .collect();
  document("", "", sections).page(tokens, capability)
}

/// Every server's symbols as one document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_symbols(
  servers: &[ServerSymbols<'_>],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None => rows(
        server.server,
        ("symbol", "symbols"),
        Rows::Symbols(server.symbols),
      ),
    })
    .collect();
  document(SYMBOL_HEADER, SEPARATOR, sections).page(tokens, capability)
}

/// Every server's code actions as one document.
///
/// The index a row carries is the action's place in its server's own list, which
/// is what `query` selects when it is all digits.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_actions(
  servers: &[ServerActions<'_>],
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None => rows(
        server.server,
        ("action", "actions"),
        Rows::Actions(server.actions),
      ),
    })
    .collect();
  document(ACTION_HEADER, SEPARATOR, sections).page(tokens, capability)
}

/// The rows one table section holds, already projected by its owner.
enum Rows<'a> {
  Locations(&'a [LspLocation]),
  Diagnostics(&'a [Value]),
  Symbols(&'a [LspSymbol]),
  Actions(&'a [LspCodeAction]),
}

impl Rows<'_> {
  fn len(&self) -> usize {
    match self {
      Self::Locations(rows) => rows.len(),
      Self::Diagnostics(rows) => rows.len(),
      Self::Symbols(rows) => rows.len(),
      Self::Actions(rows) => rows.len(),
    }
  }

  fn write(&self, index: usize, out: &mut String) {
    match self {
      Self::Locations(rows) => location_row(out, &rows[index]),
      Self::Diagnostics(rows) => diagnostic_row(out, &rows[index]),
      Self::Symbols(rows) => symbol_row(out, &rows[index]),
      Self::Actions(rows) => action_row(index, out, &rows[index]),
    }
  }
}

/// One section of the document: a server's heading and what it has to say.
struct Section<'a> {
  server: &'a str,
  /// The row count in the heading, or `None` for a section that states no count.
  count: Option<usize>,
  /// Singular and plural spelling of what a row is.
  noun: (&'static str, &'static str),
  body: Body<'a>,
  start: usize,
  lines: usize,
}

/// What a section holds after its heading.
enum Body<'a> {
  Rows(Rows<'a>),
  Failure(&'a ProtocolError),
  /// The server's authored lines, indexed once, and the span they describe.
  Hover {
    lines: Vec<&'a str>,
    range: Option<LspRange>,
    path: &'a str,
  },
}

/// One document: a table header shared by every row section, and the sections.
struct Document<'a> {
  header: &'a str,
  separator: &'a str,
  sections: Vec<Section<'a>>,
  total: usize,
}

fn rows<'a>(server: &'a str, noun: (&'static str, &'static str), rows: Rows<'a>) -> Section<'a> {
  Section {
    server,
    count: Some(rows.len()),
    noun,
    lines: TABLE_LEADING + rows.len(),
    body: Body::Rows(rows),
    start: 0,
  }
}

fn failure<'a>(server: &'a str, error: &'a ProtocolError) -> Section<'a> {
  Section {
    server,
    count: None,
    noun: ("", ""),
    lines: 3,
    body: Body::Failure(error),
    start: 0,
  }
}

fn document<'a>(
  header: &'a str,
  separator: &'a str,
  mut sections: Vec<Section<'a>>,
) -> Document<'a> {
  let mut start = 0usize;
  let count = sections.len();
  for (index, section) in sections.iter_mut().enumerate() {
    section.start = start;
    start += section.lines;
    // One blank line between sections belongs to neither, so it is counted here
    // and rendered as the closing line of the section before it.
    if index + 1 < count {
      start += 1;
    }
  }
  Document {
    header,
    separator,
    total: start,
    sections,
  }
}

impl Document<'_> {
  fn page(self, tokens: &[String], capability: Capability) -> Result<LinePage, LineError> {
    let total = self.total;
    read_view(
      total,
      |index, out| self.write(index, out),
      tokens,
      capability,
    )
  }

  /// Spell one zero-based line. Separator lines spell nothing.
  fn write(&self, index: usize, out: &mut String) {
    let Some(section) = self
      .sections
      .iter()
      .find(|section| index < section.start + section.lines)
    else {
      return;
    };
    if index < section.start {
      return;
    }
    let local = index - section.start;
    match &section.body {
      Body::Rows(rows) => match local {
        0 => section.heading(out),
        1 => {}
        2 => out.push_str(self.header),
        3 => out.push_str(self.separator),
        _ => rows.write(local - TABLE_LEADING, out),
      },
      Body::Failure(error) => match local {
        0 => section.heading(out),
        1 => {}
        _ => {
          out.push_str("error `");
          out.push_str(error.code.as_str());
          out.push_str("`: ");
          push_text(out, &error.message);
        }
      },
      Body::Hover { lines, range, path } => {
        if local == 0 {
          section.heading(out);
          return;
        }
        if local == 1 {
          return;
        }
        if local < 2 + lines.len() {
          if let Some(line) = lines.get(local - 2) {
            out.push_str(line);
          }
          return;
        }
        // The range block is a blank line and then the span the server named.
        if local == 2 + lines.len() || range.is_none() {
          return;
        }
        out.push_str("range: `");
        push_text(out, path);
        let _ = write!(out, "`");
        if let Some(range) = range {
          let _ = write!(
            out,
            ":{}:{}-{}:{}",
            range.start.line, range.start.column, range.end.line, range.end.column
          );
        }
      }
    }
  }
}

impl Section<'_> {
  fn heading(&self, out: &mut String) {
    out.push_str("## ");
    push_text(out, self.server);
    if let Some(count) = self.count {
      let noun = if count == 1 { self.noun.0 } else { self.noun.1 };
      let _ = write!(out, " ({count} {noun})");
    }
  }
}

fn location_row(out: &mut String, location: &LspLocation) {
  out.push('|');
  push_identity_cell(out, &location.path);
  let _ = write!(out, " {} | {} |", location.line, location.column);
}

fn diagnostic_row(out: &mut String, diagnostic: &Value) {
  let start = diagnostic.get("range").and_then(|range| range.get("start"));
  let line = start
    .and_then(|start| start.get("line"))
    .and_then(Value::as_u64)
    .map_or(0, |line| line + 1);
  let column = start
    .and_then(|start| start.get("character"))
    .and_then(Value::as_u64)
    .map_or(0, |column| column + 1);
  out.push('|');
  let _ = write!(out, " {line} | {column} |");
  push_cell(out, severity(diagnostic));
  push_cell(
    out,
    diagnostic
      .get("source")
      .and_then(Value::as_str)
      .unwrap_or_default(),
  );
  let code = diagnostic
    .get("code")
    .filter(|code| !code.is_null())
    .map(code_text)
    .unwrap_or_default();
  push_cell(out, &code);
  push_cell(
    out,
    diagnostic
      .get("message")
      .and_then(Value::as_str)
      .unwrap_or_default(),
  );
}

/// One diagnostic's severity as a word, or the neutral spelling when it names none.
fn severity(diagnostic: &Value) -> &'static str {
  match diagnostic.get("severity").and_then(Value::as_u64) {
    Some(1) => "error",
    Some(2) => "warning",
    Some(3) => "information",
    Some(4) => "hint",
    _ => "diagnostic",
  }
}

/// A diagnostic code as the text a reader copies: a string keeps its characters,
/// a number keeps its digits, and any other value keeps its JSON spelling.
fn code_text(code: &Value) -> String {
  match code {
    Value::String(text) => text.clone(),
    other => other.to_string(),
  }
}

fn symbol_row(out: &mut String, symbol: &LspSymbol) {
  out.push('|');
  push_cell(out, &symbol.name);
  let _ = write!(out, " {} |", symbol.kind);
  push_cell(out, symbol.container.as_deref().unwrap_or_default());
  push_identity_cell(out, &symbol.path);
  let _ = write!(out, " {} | {} |", symbol.line, symbol.column);
}

fn action_row(index: usize, out: &mut String, action: &LspCodeAction) {
  out.push('|');
  let _ = write!(out, " {} |", index + 1);
  push_cell(out, &action.title);
  push_cell(out, action.kind.as_deref().unwrap_or_default());
  push_cell(out, action.disabled.as_deref().unwrap_or_default());
  push_cell(out, if action.has_edit { "edit" } else { "" });
  push_cell(out, action.command.as_deref().unwrap_or_default());
}

#[cfg(test)]
mod tests;
