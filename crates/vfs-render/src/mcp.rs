//! Markdown layouts for the MCP reading surfaces.
//!
//! Three documents, in two kinds. A catalog is one table of the tool summaries
//! every selected server listed, a resource listing is one table of its
//! resources and templates with the servers that could not answer after it, and
//! a resource answer is the server's own parts spelled as one document in
//! response order. Rows are ordered by the identity they name before any window
//! is taken, so the same facts and the same selector produce the same page on
//! the node and in the host.
//!
//! Everything here is layout: no facts are invented, no field is renamed, and
//! the pages themselves are the shared line driver's.

use vfs_core::{Capability, LineError, LinePage, read_text_page};

use crate::markdown::{push_cell, push_identity_cell, read_view, selected_rows};

/// One tool row of a catalog document.
#[derive(Clone, Copy)]
pub struct ToolRow<'a> {
  /// Tool name as the server's catalog spells it.
  pub name: &'a str,
  /// Only explicit, unconditional parameters of the input object.
  pub required: &'a [String],
  /// The server's own description, when it wrote one.
  pub description: Option<&'a str>,
}

/// One server's tool summaries in a catalog document.
#[derive(Clone, Copy)]
pub struct CatalogServer<'a> {
  /// Configured server name, which qualifies every row below it.
  pub server: &'a str,
  /// The tools this server listed, in the order it listed them.
  pub tools: &'a [ToolRow<'a>],
}

/// The catalog table's header lines.
const CATALOG_HEADER: [&str; 2] = ["| Server | Tool | Description |", "| --- | --- | --- |"];

/// The line a catalog with nothing to list holds.
const NO_CATALOG: &str = "No MCP tools.";

/// One catalog page, and the rows it covered.
pub struct CatalogPage {
  /// The rendered page.
  pub page: LinePage,
  /// Per input server, the zero-based tool indices the page covered.
  pub rows: Vec<Vec<usize>>,
}

/// Render and page every selected server's tool summaries as one table.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_catalog<'a>(
  servers: impl IntoIterator<Item = CatalogServer<'a>>,
  tokens: &[String],
  capability: Capability,
) -> Result<CatalogPage, LineError> {
  let input: Vec<CatalogServer<'a>> = servers.into_iter().collect();
  // Document order is the structural one: server name, then tool name. A tie on
  // both falls back to the description so equal names stay deterministic.
  let mut ordered: Vec<(usize, CatalogServer<'a>)> = input.iter().copied().enumerate().collect();
  ordered.sort_unstable_by(|left, right| left.1.server.cmp(right.1.server));
  let mut flat: Vec<(usize, usize)> = Vec::new();
  for (index, server) in &ordered {
    let mut tools: Vec<usize> = (0..server.tools.len()).collect();
    tools.sort_unstable_by(|left, right| {
      let left = server.tools[*left];
      let right = server.tools[*right];
      left
        .name
        .cmp(right.name)
        .then_with(|| left.description.cmp(&right.description))
    });
    for tool in tools {
      flat.push((*index, tool));
    }
  }
  let total = if flat.is_empty() {
    1
  } else {
    CATALOG_HEADER.len() + flat.len()
  };
  let page = read_view(
    total,
    |index, out| {
      if flat.is_empty() {
        out.push_str(NO_CATALOG);
        return;
      }
      if let Some(header) = CATALOG_HEADER.get(index) {
        out.push_str(header);
        return;
      }
      let (server, tool) = flat[index - CATALOG_HEADER.len()];
      let row = &input[server].tools[tool];
      out.push('|');
      push_identity_cell(out, input[server].server);
      push_identity_cell(out, row.name);
      let description = row.description.unwrap_or_default();
      if row.required.is_empty() {
        push_cell(out, description);
      } else {
        let mut summary = String::from("required: ");
        summary.push_str(&row.required.join(", "));
        if !description.is_empty() {
          summary.push_str("; ");
          summary.push_str(description);
        }
        push_cell(out, &summary);
      }
    },
    tokens,
    capability,
  )?;
  let mut rows: Vec<Vec<usize>> = vec![Vec::new(); input.len()];
  for row in selected_rows(&page, CATALOG_HEADER.len(), flat.len()) {
    let (server, tool) = flat[row];
    rows[server].push(tool);
  }
  Ok(CatalogPage { page, rows })
}

/// One resource or template row of a listing document.
#[derive(Clone, Copy)]
pub struct AddressRow<'a> {
  /// The resource's URI, or the template's URI template.
  pub address: &'a str,
  /// The upstream's own name for it, when it gave one.
  pub name: Option<&'a str>,
  /// The declared media type, when the resource declares one.
  pub mime: Option<&'a str>,
  /// The upstream's own description, when it wrote one.
  pub description: Option<&'a str>,
}

/// One server's resources and templates in a listing document.
#[derive(Clone, Copy)]
pub struct ListingServer<'a> {
  /// Configured server name, which qualifies every row below it.
  pub server: &'a str,
  /// The resources this server listed, in the order it listed them.
  pub resources: &'a [AddressRow<'a>],
  /// The URI templates this server listed.
  pub templates: &'a [AddressRow<'a>],
  /// Why this server's listing could not be produced, when it could not.
  ///
  /// A server in this state contributes no rows: its failure is the one fact it
  /// has, and it is listed after the table rather than inside it.
  pub error: Option<&'a str>,
}

/// Which half of a listing document one row came from.
#[derive(Clone, Copy)]
enum RowKind {
  Resource,
  Template,
}

/// The listing table's header lines.
const LISTING_HEADER: [&str; 2] = [
  "| Server | Kind | Address | Name | Media type | Description |",
  "| --- | --- | --- | --- | --- | --- |",
];

/// The section that names the servers which could not answer.
const FAILURE_HEADER: [&str; 4] = [
  "",
  "## Unavailable servers",
  "| Server | Error |",
  "| --- | --- |",
];

/// The line a listing with nothing to show holds.
const NO_LISTING: &str = "No MCP resources.";

/// One listing page, and the rows it covered.
pub struct ListingPage {
  /// The rendered page.
  pub page: LinePage,
  /// Per input server, the zero-based resource indices the page covered.
  pub resources: Vec<Vec<usize>>,
  /// Per input server, the zero-based template indices the page covered.
  pub templates: Vec<Vec<usize>>,
}

/// Render and page every selected server's resources and templates as one
/// table, then the servers whose listing failed as a second one.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_listing<'a>(
  servers: impl IntoIterator<Item = ListingServer<'a>>,
  tokens: &[String],
  capability: Capability,
) -> Result<ListingPage, LineError> {
  let input: Vec<ListingServer<'a>> = servers.into_iter().collect();
  let mut ordered: Vec<usize> = (0..input.len()).collect();
  ordered.sort_unstable_by_key(|&index| input[index].server);
  let mut flat: Vec<(usize, RowKind, usize)> = Vec::new();
  let mut failures: Vec<usize> = Vec::new();
  for index in ordered {
    let server = &input[index];
    if server.error.is_some() {
      failures.push(index);
      continue;
    }
    for (kind, rows) in [
      (RowKind::Resource, server.resources),
      (RowKind::Template, server.templates),
    ] {
      let mut indices: Vec<usize> = (0..rows.len()).collect();
      indices.sort_unstable_by(|left, right| {
        let left = rows[*left];
        let right = rows[*right];
        left
          .address
          .cmp(right.address)
          .then_with(|| left.name.cmp(&right.name))
          .then_with(|| left.mime.cmp(&right.mime))
          .then_with(|| left.description.cmp(&right.description))
      });
      for row in indices {
        flat.push((index, kind, row));
      }
    }
  }
  // Two blocks of rows in one document: the listing, then the servers that
  // could not answer. Each keeps its own offset, so a page that covers only the
  // failure table reports no resource row and the other way round.
  let listing_lines = if flat.is_empty() {
    1
  } else {
    LISTING_HEADER.len() + flat.len()
  };
  let failure_lines = if failures.is_empty() {
    0
  } else {
    FAILURE_HEADER.len() + failures.len()
  };
  let page = read_view(
    listing_lines + failure_lines,
    |index, out| {
      if index < listing_lines {
        if flat.is_empty() {
          out.push_str(NO_LISTING);
          return;
        }
        if let Some(header) = LISTING_HEADER.get(index) {
          out.push_str(header);
          return;
        }
        let (server, kind, row) = flat[index - LISTING_HEADER.len()];
        let server = &input[server];
        let row = match kind {
          RowKind::Resource => &server.resources[row],
          RowKind::Template => &server.templates[row],
        };
        out.push('|');
        push_identity_cell(out, server.server);
        push_identity_cell(
          out,
          match kind {
            RowKind::Resource => "resource",
            RowKind::Template => "template",
          },
        );
        push_identity_cell(out, row.address);
        push_cell(out, row.name.unwrap_or_default());
        push_identity_cell(out, row.mime.unwrap_or_default());
        push_cell(out, row.description.unwrap_or_default());
        return;
      }
      let index = index - listing_lines;
      if let Some(header) = FAILURE_HEADER.get(index) {
        out.push_str(header);
        return;
      }
      let server = &input[failures[index - FAILURE_HEADER.len()]];
      out.push('|');
      push_identity_cell(out, server.server);
      push_cell(out, server.error.unwrap_or_default());
    },
    tokens,
    capability,
  )?;
  let mut resources: Vec<Vec<usize>> = vec![Vec::new(); input.len()];
  let mut templates: Vec<Vec<usize>> = vec![Vec::new(); input.len()];
  for row in selected_rows(&page, LISTING_HEADER.len(), flat.len()) {
    let (server, kind, index) = flat[row];
    match kind {
      RowKind::Resource => resources[server].push(index),
      RowKind::Template => templates[server].push(index),
    }
  }
  Ok(ListingPage {
    page,
    resources,
    templates,
  })
}

/// One part of a resource answer, in response order.
#[derive(Clone, Copy)]
pub struct ResourcePart<'a> {
  /// Media type the upstream declared, when it declared one.
  pub mime: Option<&'a str>,
  /// What this part carries.
  pub body: ResourceBody<'a>,
}

/// What one part of a resource answer carries.
#[derive(Clone, Copy)]
pub enum ResourceBody<'a> {
  /// Text the server authored, exactly as it sent it.
  Text(&'a str),
  /// A payload this protocol does not carry, named by its base64 length.
  Binary {
    /// Characters in the base64 spelling the server sent.
    base64_chars: usize,
  },
}

/// Read one page of the document a resource's parts spell.
///
/// A text part is preserved byte for byte and starts on a line of its own; an
/// empty part adds no line. A binary part contributes the one placeholder line
/// this protocol can honestly carry: its media type and the size of the payload
/// it did not receive. The document is then the shared driver's to number, fold
/// and page, so a resource page reads like any other reading surface.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_resource<'a>(
  parts: impl IntoIterator<Item = ResourcePart<'a>>,
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let mut document = String::new();
  for part in parts {
    let text = match part.body {
      ResourceBody::Text(text) => text,
      ResourceBody::Binary { base64_chars } => {
        if !document.is_empty() && !document.ends_with('\n') {
          document.push('\n');
        }
        let mime = part.mime.unwrap_or("application/octet-stream");
        document.push_str(&format!(
          "[Binary content: {mime}, {base64_chars} base64 chars]"
        ));
        document.push('\n');
        continue;
      }
    };
    if !document.is_empty() && !document.ends_with('\n') && !text.is_empty() {
      document.push('\n');
    }
    document.push_str(text);
  }
  read_text_page(&document, tokens, capability).map_err(LineError::from)
}
