//! MCP reading surfaces: the host's entry into the same layouts the node uses.
//!
//! The node lays these documents out natively from the facts it enumerated;
//! this leaf lets a host render its own runtime's facts identically, through
//! `crate::mcp` and the shared line driver. Nothing here is a second
//! layout: the row ordering, the table cells, the resource document and the
//! window are the same functions the node calls.
//!
//! The exported surface:
//!
//! * `read_mcp_catalog(inputJson) -> {text, firstLine, lastLine, totalLines,
//!   nextSelector?, truncated, rows}`
//! * `read_mcp_resources(inputJson) -> {text, ..., resources, templates}`
//! * `read_mcp_resource(inputJson) -> {text, ..., kept, bytesSeen}`

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use sigil_protocol::rpc::shared::ReadPage;
use vfs_core::LinePage;
use wasm_bindgen::prelude::wasm_bindgen;

use super::{CapabilityInput, decode, encode, failure};
use crate::mcp::{
  AddressRow, CatalogServer, ListingServer, ResourceBody, ResourcePart, ToolRow, read_catalog,
  read_listing, read_resource,
};

/// One tool a host runtime listed.
#[derive(Deserialize)]
struct ToolInput<'a> {
  #[serde(default)]
  required: Vec<String>,
  #[serde(borrow)]
  name: Cow<'a, str>,
  #[serde(default, borrow)]
  description: Option<Cow<'a, str>>,
}

/// One server's enumerated catalog.
#[derive(Deserialize)]
struct CatalogServerInput<'a> {
  #[serde(borrow)]
  server: Cow<'a, str>,
  #[serde(default, borrow)]
  tools: Vec<ToolInput<'a>>,
}

/// `read_mcp_catalog` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogInput<'a> {
  #[serde(default, borrow)]
  servers: Vec<CatalogServerInput<'a>>,
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
}

/// One resource or template a host runtime listed.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddressInput<'a> {
  #[serde(borrow)]
  address: Cow<'a, str>,
  #[serde(default, borrow)]
  name: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  mime: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  description: Option<Cow<'a, str>>,
}

/// One server's enumerated resources and templates.
#[derive(Deserialize)]
struct ListingServerInput<'a> {
  #[serde(borrow)]
  server: Cow<'a, str>,
  #[serde(default, borrow)]
  resources: Vec<AddressInput<'a>>,
  #[serde(default, borrow)]
  templates: Vec<AddressInput<'a>>,
  #[serde(default, borrow)]
  error: Option<Cow<'a, str>>,
}

/// `read_mcp_resources` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListingInput<'a> {
  #[serde(default, borrow)]
  servers: Vec<ListingServerInput<'a>>,
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
}

/// One part of a `resources/read` answer.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartInput<'a> {
  #[serde(default, borrow)]
  mime: Option<Cow<'a, str>>,
  /// Text the server authored; an empty string is a real part.
  #[serde(default, borrow)]
  text: Option<Cow<'a, str>>,
  /// Length of the base64 spelling of a payload this protocol does not carry.
  #[serde(default)]
  base64_chars: Option<usize>,
}

/// `read_mcp_resource` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceInput<'a> {
  #[serde(default, borrow)]
  parts: Vec<PartInput<'a>>,
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
}

/// One page in the host's camelCase shape.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadPageOutput {
  text: String,
  first_line: u64,
  last_line: u64,
  total_lines: u64,
  truncated: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  next_selector: Option<Vec<String>>,
}

impl From<LinePage> for ReadPageOutput {
  fn from(page: LinePage) -> Self {
    let page = ReadPage::from(page);
    Self {
      text: page.text,
      first_line: page.first_line,
      last_line: page.last_line,
      total_lines: page.total_lines,
      truncated: page.truncated,
      next_selector: page.next_selector,
    }
  }
}

/// A catalog page: the document and the rows it covered, per input server.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogOutput {
  #[serde(flatten)]
  page: ReadPageOutput,
  rows: Vec<Vec<usize>>,
}

/// A listing page: the document, and the rows it covered per input server.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListingOutput {
  #[serde(flatten)]
  page: ReadPageOutput,
  resources: Vec<Vec<usize>>,
  templates: Vec<Vec<usize>>,
}

/// A resource page, the parts that carried it, and the text bytes it held.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ResourceOutput {
  #[serde(flatten)]
  page: ReadPageOutput,
  /// Indices of the input parts the document carried, in response order.
  kept: Vec<usize>,
  /// Bytes of the authored text the server sent, across every text part.
  bytes_seen: u64,
}

/// One server's resource or template rows, borrowed from the decoded input.
fn address_rows<'a, 'b: 'a>(rows: &'a [AddressInput<'b>]) -> Vec<AddressRow<'a>> {
  rows
    .iter()
    .map(|row| AddressRow {
      address: row.address.as_ref(),
      name: row.name.as_deref(),
      mime: row.mime.as_deref(),
      description: row.description.as_deref(),
    })
    .collect()
}

/// Page one catalog document laid out from the host's own enumeration.
///
/// # Errors
///
/// Returns the native protocol projection of a selector or input failure.
#[wasm_bindgen]
pub fn read_mcp_catalog(input_json: &str) -> Result<String, String> {
  let input: CatalogInput<'_> = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  let rows: Vec<Vec<ToolRow<'_>>> = input
    .servers
    .iter()
    .map(|server| {
      server
        .tools
        .iter()
        .map(|tool| ToolRow {
          name: tool.name.as_ref(),
          required: &tool.required,
          description: tool.description.as_deref(),
        })
        .collect()
    })
    .collect();
  // A server the host could not enumerate has no row group; the catalog's own
  // call fails for it instead, exactly as the node refuses a stopped server.
  let servers: Vec<CatalogServer<'_>> = input
    .servers
    .iter()
    .zip(&rows)
    .map(|(server, tools)| CatalogServer {
      server: server.server.as_ref(),
      tools,
    })
    .collect();
  let rendered = read_catalog(servers, &input.tokens, capability)
    .map_err(|error| failure(error.protocol(&action)))?;
  encode(&CatalogOutput {
    page: rendered.page.into(),
    rows: rendered.rows,
  })
}

/// Page one resource listing laid out from the host's own enumeration.
///
/// # Errors
///
/// Returns the native protocol projection of a selector or input failure.
#[wasm_bindgen]
pub fn read_mcp_resources(input_json: &str) -> Result<String, String> {
  let input: ListingInput<'_> = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  let rows: Vec<(Vec<AddressRow<'_>>, Vec<AddressRow<'_>>)> = input
    .servers
    .iter()
    .map(|server| {
      (
        address_rows(&server.resources),
        address_rows(&server.templates),
      )
    })
    .collect();
  let servers: Vec<ListingServer<'_>> = input
    .servers
    .iter()
    .zip(&rows)
    .map(|(server, (resources, templates))| ListingServer {
      server: server.server.as_ref(),
      resources,
      templates,
      error: server.error.as_deref(),
    })
    .collect();
  let rendered = read_listing(servers, &input.tokens, capability)
    .map_err(|error| failure(error.protocol(&action)))?;
  encode(&ListingOutput {
    page: rendered.page.into(),
    resources: rendered.resources,
    templates: rendered.templates,
  })
}

/// Page the one document a resource answer's parts spell.
///
/// # Errors
///
/// Returns the native protocol projection of a selector or input failure.
#[wasm_bindgen]
pub fn read_mcp_resource(input_json: &str) -> Result<String, String> {
  let input: ResourceInput<'_> = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  let mut kept: Vec<usize> = Vec::new();
  let mut parts: Vec<ResourcePart<'_>> = Vec::new();
  let mut bytes_seen = 0u64;
  for (index, part) in input.parts.iter().enumerate() {
    let body = match (&part.text, part.base64_chars) {
      (Some(text), _) => {
        bytes_seen += text.len() as u64;
        ResourceBody::Text(text.as_ref())
      }
      (None, Some(base64_chars)) => ResourceBody::Binary { base64_chars },
      // A part with neither a text nor a payload cannot be addressed, and the
      // node skips it too rather than describing something it cannot name.
      (None, None) => continue,
    };
    kept.push(index);
    parts.push(ResourcePart {
      mime: part.mime.as_deref(),
      body,
    });
  }
  let page = read_resource(parts, &input.tokens, capability)
    .map_err(|error| failure(error.protocol(&action)))?;
  encode(&ResourceOutput {
    page: page.into(),
    kept,
    bytes_seen,
  })
}
