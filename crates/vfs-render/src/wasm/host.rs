//! Host registry surfaces: the global directory, the node registry and the
//! workspace catalogue.
//!
//! The host owns these facts, so it lays them out here with the same layouts a
//! node uses and pages them through the shared line core. Nothing is a second
//! document: the global directory is [`crate::directory`]'s own listing,
//! and the node and workspace tables are [`crate::host`]'s.
//!
//! The exported surface:
//!
//! * `read_global_entries(inputJson) -> {page, indices}`
//! * `read_node_catalog(inputJson) -> {page, indices}`
//! * `read_node_detail(inputJson) -> page`
//! * `read_workspace_catalog(inputJson) -> {page, indices}`
//!
//! `page` is the wire's own `ReadPage`; `indices` are the zero-based input rows
//! the page served, in document order.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use sigil_protocol::rpc::fs::FsListEntry;
use sigil_protocol::rpc::shared::ReadPage;
use vfs_core::{Capability, NODE_INFO};
use wasm_bindgen::prelude::wasm_bindgen;

use super::{decode, encode, failure};
use crate::directory::read_directory;
use crate::host::{
  NODE_LIST_ACTION, NodeDetail, NodeRow, WORKSPACE_LIST_ACTION, WorkspaceRow,
  read_node_catalog as render_node_catalog, read_node_detail as render_node_detail,
  read_workspace_catalog as render_workspace_catalog,
};

const GLOBAL_LIST_ACTION: &str = "global.list";

/// `read_global_entries` input: the host store's own rows and the tokens.
///
/// The rows are the wire's own [`FsListEntry`], so a global listing and a node
/// directory answer with the same entry shape.
#[derive(Deserialize)]
struct GlobalEntriesInput {
  #[serde(default)]
  entries: Vec<FsListEntry>,
  #[serde(default)]
  tokens: Vec<String>,
}

/// One node as the host's registry projects it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeInput<'a> {
  #[serde(borrow)]
  name: Cow<'a, str>,
  online: bool,
  #[serde(default, borrow)]
  machine: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  node_id: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  version: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  description: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  agents_root: Option<Cow<'a, str>>,
  #[serde(default, borrow)]
  default_workdir: Option<Cow<'a, str>>,
  shells: Option<Vec<String>>,
  shell_limits: Option<sigil_protocol::frame::ShellLimits>,
  #[serde(default)]
  capabilities: Vec<String>,
}

/// `read_node_catalog` input.
#[derive(Deserialize)]
struct NodeCatalogInput<'a> {
  #[serde(default, borrow)]
  nodes: Vec<NodeInput<'a>>,
  #[serde(default)]
  tokens: Vec<String>,
}

/// `read_node_detail` input: exactly one node.
#[derive(Deserialize)]
struct NodeDetailInput<'a> {
  #[serde(borrow)]
  node: NodeInput<'a>,
  #[serde(default)]
  tokens: Vec<String>,
}

/// One workspace as the host's mirror reports it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceInput<'a> {
  #[serde(borrow)]
  node: Cow<'a, str>,
  #[serde(borrow)]
  name: Cow<'a, str>,
  #[serde(borrow)]
  path: Cow<'a, str>,
  #[serde(borrow)]
  status: Cow<'a, str>,
  #[serde(borrow)]
  lifecycle: Cow<'a, str>,
  holder_count: u32,
  #[serde(default)]
  mcp: Vec<String>,
  #[serde(default)]
  lsp: Vec<String>,
}

/// `read_workspace_catalog` input.
#[derive(Deserialize)]
struct WorkspaceCatalogInput<'a> {
  #[serde(default, borrow)]
  workspaces: Vec<WorkspaceInput<'a>>,
  #[serde(default)]
  tokens: Vec<String>,
}

/// One listing answer: the page and the input rows it served.
#[derive(Serialize)]
struct CatalogOutput {
  page: ReadPage,
  indices: Vec<usize>,
}

/// Render one page of the host store's directory listing.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error under
/// `global.list`, or a `bad_frame` projection when the input is not the
/// declared shape.
#[wasm_bindgen]
pub fn read_global_entries(input_json: &str) -> Result<String, String> {
  let input: GlobalEntriesInput = decode(input_json)?;
  let capability = Capability::new(GLOBAL_LIST_ACTION);
  let rendered = read_directory(&input.entries, &input.tokens, capability)
    .map_err(|error| failure(error.protocol(GLOBAL_LIST_ACTION)))?;
  encode(&CatalogOutput {
    page: ReadPage::from(rendered.page),
    indices: rendered.entry_indices,
  })
}

/// Render one page of the host's node registry.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error under
/// `node.list`, or a `bad_frame` projection when the input is not the declared
/// shape.
#[wasm_bindgen]
pub fn read_node_catalog(input_json: &str) -> Result<String, String> {
  let input: NodeCatalogInput<'_> = decode(input_json)?;
  let rows = input.nodes.iter().map(|node| NodeRow {
    name: &node.name,
    online: node.online,
    machine: node.machine.as_deref(),
  });
  let rendered = render_node_catalog(rows, &input.tokens)
    .map_err(|error| failure(error.protocol(NODE_LIST_ACTION)))?;
  encode(&CatalogOutput {
    page: ReadPage::from(rendered.page),
    indices: rendered.indices,
  })
}

/// Render one page of one node's identity and description.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error under
/// `node.info`, or a `bad_frame` projection when the input is not the declared
/// shape.
#[wasm_bindgen]
pub fn read_node_detail(input_json: &str) -> Result<String, String> {
  let input: NodeDetailInput<'_> = decode(input_json)?;
  let node = &input.node;
  let detail = NodeDetail {
    name: &node.name,
    online: node.online,
    machine: node.machine.as_deref(),
    node_id: node.node_id.as_deref(),
    version: node.version.as_deref(),
    agents_root: node.agents_root.as_deref(),
    default_workdir: node.default_workdir.as_deref(),
    shells: node.shells.as_deref(),
    shell_limits: node.shell_limits.as_ref(),
    capabilities: &node.capabilities,
    description: node.description.as_deref(),
  };
  let page = render_node_detail(&detail, &input.tokens)
    .map_err(|error| failure(error.protocol(NODE_INFO.action.as_ref())))?;
  encode(&ReadPage::from(page))
}

/// Render one page of every node's reported workspaces.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error under
/// `workspace.list`, or a `bad_frame` projection when the input is not the
/// declared shape.
#[wasm_bindgen]
pub fn read_workspace_catalog(input_json: &str) -> Result<String, String> {
  let input: WorkspaceCatalogInput<'_> = decode(input_json)?;
  let rows = input.workspaces.iter().map(|workspace| WorkspaceRow {
    node: &workspace.node,
    name: &workspace.name,
    path: &workspace.path,
    status: &workspace.status,
    lifecycle: &workspace.lifecycle,
    holders: workspace.holder_count,
    mcp: &workspace.mcp,
    lsp: &workspace.lsp,
  });
  let rendered = render_workspace_catalog(rows, &input.tokens)
    .map_err(|error| failure(error.protocol(WORKSPACE_LIST_ACTION)))?;
  encode(&CatalogOutput {
    page: ReadPage::from(rendered.page),
    indices: rendered.indices,
  })
}

#[cfg(test)]
mod tests {
  use serde_json::{Value, json};

  use super::{read_global_entries, read_node_catalog, read_node_detail, read_workspace_catalog};

  fn call(export: fn(&str) -> Result<String, String>, input: Value) -> Value {
    let output = export(&input.to_string()).expect("output");
    serde_json::from_str(&output).expect("json")
  }

  fn error_of(export: fn(&str) -> Result<String, String>, input: Value) -> Value {
    let error = export(&input.to_string()).expect_err("error");
    serde_json::from_str(&error).expect("error json")
  }

  #[test]
  fn a_global_page_carries_the_wire_page_and_served_entry_indices() {
    let input = json!({
      "entries": [
        { "name": "beta.txt", "kind": "file", "size": 4 },
        { "name": "alpha.txt", "kind": "file", "size": 12 },
      ],
      "tokens": ["raw"],
    });
    let output = call(read_global_entries, input);
    assert_eq!(
      output["page"]["text"],
      "| Name | Kind | Size |\n| --- | --- | --- |\n| alpha.txt | file | 12 B |\n| beta.txt | file | 4 B |"
    );
    assert_eq!(output["page"]["total_lines"], 4);
    assert!(output["page"].get("next_selector").is_none());
    assert_eq!(output["indices"], json!([1, 0]));
  }

  #[test]
  fn an_empty_global_listing_is_one_numbered_line() {
    let output = call(read_global_entries, json!({ "entries": [] }));
    assert_eq!(output["page"]["text"], "1:No entries.");
    assert_eq!(output["page"]["first_line"], 1);
    assert_eq!(output["page"]["total_lines"], 1);
    assert_eq!(output["page"]["truncated"], false);
    assert_eq!(output["indices"], json!([]));
  }

  #[test]
  fn a_global_selector_error_names_global_list() {
    let input = json!({ "entries": [], "tokens": ["0"] });
    let body = error_of(read_global_entries, input);
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"]["reason"], "invalid_selector");
    assert_eq!(body["data"]["action"], "global.list");
    let input = json!({ "entries": [], "tokens": ["raw", "folded:1"] });
    let body = error_of(read_global_entries, input);
    assert_eq!(body["data"]["kind"], "raw_folded");
    assert_eq!(body["data"]["action"], "global.list");
  }

  #[test]
  fn a_node_catalog_page_is_snake_case_and_names_the_served_rows() {
    let input = json!({
      "nodes": [
        { "name": "zeta", "online": false },
        { "name": "alpha", "online": true, "machine": "x86_64-linux" },
      ],
      "tokens": ["raw"],
    });
    let output = call(read_node_catalog, input);
    assert_eq!(
      output["page"]["text"],
      "| Target | Node | Status | Machine |\n\
       | --- | --- | --- | --- |\n\
       | node:alpha | alpha | online | x86_64-linux |\n\
       | node:zeta | zeta | offline |  |"
    );
    assert_eq!(output["page"]["first_line"], 1);
    assert_eq!(output["page"]["last_line"], 4);
    assert_eq!(output["page"]["total_lines"], 4);
    assert_eq!(output["page"]["truncated"], false);
    assert_eq!(output["indices"], json!([1, 0]));
  }

  #[test]
  fn a_node_selector_error_names_node_list() {
    let body = error_of(read_node_catalog, json!({ "nodes": [], "tokens": ["0"] }));
    assert_eq!(body["data"]["action"], "node.list");
  }

  #[test]
  fn a_node_detail_page_is_the_read_page_itself() {
    let input = json!({
      "node": {
        "name": "alpha",
        "online": true,
        "machine": "x86_64-linux",
        "nodeId": "3f9c",
        "version": "0.4.1",
        "agentsRoot": "/home/user/.agents",
        "capabilities": ["fs.read", "fs.write"],
        "description": "First line\r\nSecond line\r\n",
      },
      "tokens": ["raw"],
    });
    let output = call(read_node_detail, input);
    assert_eq!(
      output["text"],
      "Node: alpha\n\
       Status: online\n\
       Machine: x86_64-linux\n\
       Node ID: 3f9c\n\
       Version: 0.4.1\n\
       Agents root: /home/user/.agents\n\
       Capabilities: fs.read, fs.write\n\
       \n\
       ## Description\n\
       First line\n\
       Second line"
    );
    assert_eq!(output["first_line"], 1);
    assert_eq!(output["last_line"], 11);
    assert_eq!(output["total_lines"], 11);
    assert_eq!(output["truncated"], false);
    assert!(
      output.get("page").is_none(),
      "detail is one page, not an envelope"
    );
  }

  #[test]
  fn a_node_detail_page_continues_at_the_same_coordinate() {
    let input = json!({
      "node": {
        "name": "alpha",
        "online": true,
        "description": "one\ntwo\nthree",
      },
      "tokens": ["1-3"],
    });
    let first = call(read_node_detail, input);
    assert_eq!(first["total_lines"], 7);
    assert_eq!(first["last_line"], 3);
    assert_eq!(first["next_selector"], json!(["4-6"]));
    assert_eq!(first["truncated"], true);
  }

  #[test]
  fn a_workspace_catalog_page_lists_services_and_names_the_rows() {
    let input = json!({
      "workspaces": [
        {
          "node": "beta",
          "name": "web",
          "path": "/repo",
          "status": "open",
          "lifecycle": "open",
          "holderCount": 2,
          "mcp": ["fs"],
          "lsp": ["rust-analyzer"],
        },
        {
          "node": "alpha",
          "name": "api",
          "path": "/srv",
          "status": "degraded",
          "lifecycle": "closing",
          "holderCount": 0,
        },
      ],
      "tokens": ["raw"],
    });
    let output = call(read_workspace_catalog, input);
    assert_eq!(
      output["page"]["text"],
      "# Workspaces\n\n\
       - ws:api (node: alpha; degraded, closing; holders: 0; root: \"/srv\")\n\
       - ws:web (node: beta; open, open; holders: 2; MCP: fs; LSP: rust-analyzer; root: \"/repo\")"
    );
    assert_eq!(output["page"]["total_lines"], 4);
    assert_eq!(output["indices"], json!([1, 0]));
  }

  #[test]
  fn a_workspace_selector_error_names_workspace_list() {
    let body = error_of(
      read_workspace_catalog,
      json!({ "workspaces": [], "tokens": ["0"] }),
    );
    assert_eq!(body["data"]["action"], "workspace.list");
  }

  #[test]
  fn a_body_outside_the_declared_shape_is_a_bad_frame() {
    let body = error_of(read_node_catalog, json!({ "nodes": [{}] }));
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"], Value::Null, "an input error carries no data");
  }
}
