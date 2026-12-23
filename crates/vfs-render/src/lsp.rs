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
use std::sync::Arc;

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  LspCodeAction, LspLocation, LspProgress, LspRange, LspServerCapabilities, LspServerStatus,
  LspSymbol,
};
use sigil_protocol::rpc::workspace::WorkspaceService;
use vfs_core::fold::Segment;
use vfs_core::{
  Capability, Coordinate, LineError, LinePage, LineSource, Selector, Span, read_lines,
};

use crate::markdown::{push_cell, push_identity_cell, push_text, read_view, selected_rows};

/// The leading lines of one table section: heading, blank, header, separator.
const TABLE_LEADING: usize = 4;

/// `data.reason` for a server's symbols whose folded rendering exceeds the
/// per-answer byte budget.
pub const REASON_LSP_SYMBOLS_TOO_LARGE: &str = "lsp_symbols_too_large";

/// Largest total rendered size of one server's symbol rows a folded page will
/// count.
///
/// Folded coordinates count every display segment of every row, even for a
/// selection such as `folded:1-1`. A shared inherited container name can expand
/// one parent name once per child, so a pathological answer would otherwise scan
/// the same megabytes thousands of times. Logical selections render only the rows
/// they name and keep every full name.
const MAX_FOLDED_SYMBOL_BYTES: usize = 8 * 1024 * 1024;

/// Table punctuation and numeric columns outside a symbol row's cell text.
const SYMBOL_ROW_OVERHEAD: usize = 32;

const LOCATION_HEADER: &str = "| Path | Line | Column |";
const DIAGNOSTIC_HEADER: &str = "| Line | Column | Severity | Source | Code | Message |";
const SYMBOL_HEADER: &str = "| Name | Kind | Container | Path | Line | Column |";
const ACTION_HEADER: &str = "| # | Title | Kind | Disabled | Edit | Command |";
const SEPARATOR: &str = "| --- | --- | --- | --- | --- | --- |";
const THREE: &str = "| --- | --- | --- |";

/// One rendered LSP document and which parts of it the page completely served.
///
/// When requested, `sections` keeps one entry per server in input order, so a
/// caller can project only the rows the page really shows. A folded row is
/// complete only when every display segment of its logical line is in the page;
/// a heading, blank line or a row clipped by the window is not a row fact.
pub struct LspPage {
  pub page: LinePage,
  pub sections: Vec<SectionPage>,
}

/// What one server section of a page completely served.
pub struct SectionPage {
  /// Indices into this section's input rows, in document order.
  pub rows: Vec<usize>,
  /// Whether the section's single failure line is completely served.
  pub error: bool,
  /// The failure the section states, when its failure line is completely served.
  pub failure: Option<ProtocolError>,
  /// Whether every line the section holds is completely served.
  pub whole: bool,
}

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

/// One projected symbol row, with its enclosing name shared until selected.
///
/// Children that inherit one enclosing container keep one `Arc<str>` instead of
/// copying the parent name into every row. Only a selected row converts to the
/// owned wire type, through [`SymbolRow::to_lsp_symbol`].
#[derive(Debug, Clone)]
pub struct SymbolRow {
  pub name: Arc<str>,
  pub kind: u32,
  pub container: Option<Arc<str>>,
  pub path: String,
  pub line: u32,
  pub column: u32,
}

impl SymbolRow {
  /// Own this row as the protocol fact, allocating its strings once.
  pub fn to_lsp_symbol(&self) -> LspSymbol {
    LspSymbol {
      name: self.name.to_string(),
      kind: self.kind,
      container: self.container.as_deref().map(str::to_string),
      path: self.path.clone(),
      line: self.line,
      column: self.column,
    }
  }
}

/// One server's symbols, or the failure that kept it from naming any.
pub struct ServerSymbols<'a> {
  pub server: &'a str,
  pub error: Option<&'a ProtocolError>,
  pub symbols: &'a [SymbolRow],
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
  facts: bool,
) -> Result<LspPage, LineError> {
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
  document(LOCATION_HEADER, THREE, sections).page(tokens, capability, facts)
}

/// Every server's diagnostics as one document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_diagnostics(
  servers: &[ServerDiagnostics<'_>],
  tokens: &[String],
  capability: Capability,
  facts: bool,
) -> Result<LspPage, LineError> {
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
  document(DIAGNOSTIC_HEADER, SEPARATOR, sections).page(tokens, capability, facts)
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
  facts: bool,
) -> Result<LspPage, LineError> {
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
  document("", "", sections).page(tokens, capability, facts)
}

/// Every server's symbols as one document.
///
/// # Errors
/// Returns a selector error from the shared line reader.
pub fn read_symbols(
  servers: &[ServerSymbols<'_>],
  tokens: &[String],
  capability: Capability,
  facts: bool,
) -> Result<LspPage, LineError> {
  let selector = Selector::parse(tokens.iter().map(String::as_str), capability.clone())?;
  let folded = selector.coordinate() == Coordinate::Folded;
  let sections = servers
    .iter()
    .map(|server| match server.error {
      Some(error) => failure(server.server, error),
      None if folded => {
        let expanded = symbol_bytes(server.symbols);
        if expanded > MAX_FOLDED_SYMBOL_BYTES {
          failed(
            server.server,
            Cow::Owned(symbols_too_large(server.server, expanded)),
          )
        } else {
          rows(
            server.server,
            ("symbol", "symbols"),
            Rows::Symbols(server.symbols),
          )
        }
      }
      None => rows(
        server.server,
        ("symbol", "symbols"),
        Rows::Symbols(server.symbols),
      ),
    })
    .collect();
  document(SYMBOL_HEADER, SEPARATOR, sections).page(tokens, capability, facts)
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
) -> Result<LspPage, LineError> {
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
  document(ACTION_HEADER, SEPARATOR, sections).page(tokens, capability, false)
}

/// The rows one table section holds, already projected by its owner.
enum Rows<'a> {
  Locations(&'a [LspLocation]),
  Diagnostics(&'a [Value]),
  Symbols(&'a [SymbolRow]),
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
  Failure(Cow<'a, ProtocolError>),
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
  failed(server, Cow::Borrowed(error))
}

fn failed<'a>(server: &'a str, error: Cow<'a, ProtocolError>) -> Section<'a> {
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

/// The driver reports the logical spans it touched. For facts we must also
/// exclude rows cut by either edge of a normalized (merged) folded range.
/// Only those boundaries need storage, even for a tail of a very long table.
struct SelectedView<'a, 'doc> {
  doc: &'a Document<'doc>,
  row: String,
  clipped: Vec<u64>,
}

impl LineSource for SelectedView<'_, '_> {
  fn total_lines(&self) -> u64 {
    self.doc.total as u64
  }

  fn normalize_cr(&self) -> bool {
    false
  }

  fn read_folded(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, u64, Segment, &str) -> bool,
  ) -> Result<(), ProtocolError> {
    let mut unit = 0u64;
    let mut clipped = std::mem::take(&mut self.clipped);
    self.read_segments(
      Span {
        start: 1,
        end: self.total_lines(),
      },
      &mut |line, kind, text| {
        unit += 1;
        if unit < span.start {
          return true;
        }
        if (unit == span.start || unit > span.end) && matches!(kind, Segment::Continuation) {
          clipped.push(line);
        }
        unit <= span.end && sink(line, unit, kind, text)
      },
    )?;
    self.clipped = clipped;
    Ok(())
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), ProtocolError> {
    for line in span.start..=span.end {
      self.row.clear();
      self.doc.write((line - 1) as usize, &mut self.row);
      if !sink(line, self.row.as_bytes()) {
        break;
      }
    }
    Ok(())
  }
}

impl Document<'_> {
  fn page(
    self,
    tokens: &[String],
    capability: Capability,
    facts: bool,
  ) -> Result<LspPage, LineError> {
    if !facts {
      let page = read_view(
        self.total,
        |index, out| self.write(index, out),
        tokens,
        capability,
      )?;
      return Ok(LspPage {
        page,
        sections: Vec::new(),
      });
    }
    let mut source = SelectedView {
      doc: &self,
      row: String::new(),
      clipped: Vec::new(),
    };
    let page = read_lines(&mut source, tokens, capability)?;
    let complete = |first, last| {
      page
        .logical_spans
        .iter()
        .any(|span| span.holds(first) && span.holds(last))
        && !source
          .clipped
          .iter()
          .any(|&line| first <= line && line <= last)
    };
    let sections = self
      .sections
      .iter()
      .map(|section| {
        let first = section.start as u64 + 1;
        let whole = complete(first, first + section.lines as u64 - 1);
        let rows = match &section.body {
          Body::Rows(rows) => {
            let header = section.start + TABLE_LEADING;
            selected_rows(&page, header, rows.len())
              .filter(|row| {
                source
                  .clipped
                  .binary_search(&((header + row + 1) as u64))
                  .is_err()
              })
              .collect()
          }
          _ => Vec::new(),
        };
        let failure = match &section.body {
          Body::Failure(error) if complete(first + 2, first + 2) => {
            Some(ProtocolError::clone(error.as_ref()))
          }
          _ => None,
        };
        let error = failure.is_some();
        SectionPage {
          rows,
          error,
          failure,
          whole,
        }
      })
      .collect();
    Ok(LspPage { page, sections })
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
          let error = error.as_ref();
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

fn symbol_row(out: &mut String, symbol: &SymbolRow) {
  out.push('|');
  push_cell(out, &symbol.name);
  let _ = write!(out, " {} |", symbol.kind);
  push_cell(out, symbol.container.as_deref().unwrap_or_default());
  push_identity_cell(out, &symbol.path);
  let _ = write!(out, " {} | {} |", symbol.line, symbol.column);
}

/// Estimated bytes one server's symbol table expands to when rendered.
fn symbol_bytes(rows: &[SymbolRow]) -> usize {
  rows.iter().fold(0usize, |total, row| {
    total
      .saturating_add(row.name.len())
      .saturating_add(row.container.as_deref().map_or(0, str::len))
      .saturating_add(row.path.len())
      .saturating_add(SYMBOL_ROW_OVERHEAD)
  })
}

/// `overloaded` for a symbol answer that cannot be counted inside the folded budget.
fn symbols_too_large(server: &str, expanded: usize) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Overloaded,
    format!(
      "language server {server} returned symbols that expand to {expanded} bytes, beyond the {MAX_FOLDED_SYMBOL_BYTES}-byte folded rendering budget"
    ),
  )
  .with_data(json!({
      "reason": REASON_LSP_SYMBOLS_TOO_LARGE,
      "server": server,
      "max_bytes": MAX_FOLDED_SYMBOL_BYTES,
      "expanded_bytes": expanded,
  }))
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
