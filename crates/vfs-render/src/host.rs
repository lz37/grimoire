//! Host-owned generated surfaces: the node registry and the workspace
//! catalogue.
//!
//! Both listings are Markdown documents. Rows are ordered by the identity they
//! name — a node by its name, a workspace by node and then name — so the same
//! facts serve the same page on every run. The page and the input rows it
//! served come back together, which is what lets the caller answer with the
//! selected facts rather than with everything it happened to read.
//!
//! A node's own document is identity first and the node's authored prose
//! second: metadata is generated one line per fact the registry holds, the
//! description keeps its own lines, and the shared line driver numbers and
//! folds both once. The description is split here, on its own line terminators,
//! so the driver never strips a carriage return a second time.

use std::fmt::Write;

use vfs_core::{Capability, LineError, LinePage, NODE_INFO};

use crate::markdown::{push_cell, push_identity_cell, push_text, read_view, selected_rows};

/// The action `node.list` names when its selector is refused.
pub const NODE_LIST_ACTION: &str = "node.list";

/// The action `workspace.list` names when its selector is refused.
pub const WORKSPACE_LIST_ACTION: &str = "workspace.list";

/// `node.list`: one generated document, opened on the folded window.
const NODE_CATALOG: Capability = Capability::new(NODE_LIST_ACTION);

/// `workspace.list`: one generated document, opened on the folded window.
const WORKSPACE_CATALOG: Capability = Capability::new(WORKSPACE_LIST_ACTION);

/// The node table's header lines.
const NODE_HEADER: [&str; 2] = [
  "| Target | Node | Status | Machine |",
  "| --- | --- | --- | --- |",
];

/// The document a registry with no visible node renders.
const NO_NODES: &str = "No nodes.";

/// The workspace document's heading and the blank line before its list.
const WORKSPACE_HEADER: [&str; 2] = ["# Workspaces", ""];

/// The document a host with no reported workspace renders.
const NO_WORKSPACES: &str = "No workspaces.";

/// One page of a generated listing and the input rows it served.
#[derive(Debug)]
pub struct CatalogPage {
  /// The rendered page.
  pub page: LinePage,
  /// Served rows as indices into the input, in document order.
  pub indices: Vec<usize>,
}

/// One node as the registry reports it.
#[derive(Clone, Copy)]
pub struct NodeRow<'a> {
  /// Registry name; the row renders its copyable `node:<name>` target.
  pub name: &'a str,
  /// Whether the node answers right now.
  pub online: bool,
  /// The machine the node runs on, when the registry recorded one.
  pub machine: Option<&'a str>,
}

/// One node's whole description, as `node.info` reads it.
#[derive(Clone, Copy)]
pub struct NodeDetail<'a> {
  /// Registry name.
  pub name: &'a str,
  /// Whether the node answers right now.
  pub online: bool,
  /// The machine the node runs on, when the registry recorded one.
  pub machine: Option<&'a str>,
  /// The node's own identity, when it reported one.
  pub node_id: Option<&'a str>,
  /// The node's running version, when it reported one.
  pub version: Option<&'a str>,
  /// The root the node serves skills and agents from, when it has one.
  pub agents_root: Option<&'a str>,
  /// Node-target directory and installed shell families, if advertised.
  pub default_workdir: Option<&'a str>,
  pub shells: Option<&'a [String]>,
  pub shell_limits: Option<&'a sigil_protocol::frame::ShellLimits>,
  /// Capability names the node declared, in the order it declared them.
  pub capabilities: &'a [String],
  /// The node's authored description, absent when it wrote none.
  pub description: Option<&'a str>,
}

/// One workspace as the host's mirror reports it.
#[derive(Clone, Copy)]
pub struct WorkspaceRow<'a> {
  /// Registry name of the node that reported the workspace.
  pub node: &'a str,
  /// Workspace name, unique within that node.
  pub name: &'a str,
  /// Root directory the node reported for the alias.
  pub path: &'a str,
  /// The node's status for the registration.
  pub status: &'a str,
  /// Whether the node admits work or is closing the registration.
  pub lifecycle: &'a str,
  /// Number of agents currently holding a lease.
  pub holders: u32,
  /// Configured MCP server names, in the node's order.
  pub mcp: &'a [String],
  /// Configured language server names, in the node's order.
  pub lsp: &'a [String],
}

/// Render one page of the node registry as a table.
///
/// Rows are ordered by node name in code-point order, so a page boundary falls
/// on the same node everywhere.
///
/// # Errors
///
/// Returns the selector error for the `node.list` action.
pub fn read_node_catalog<'a>(
  nodes: impl IntoIterator<Item = NodeRow<'a>>,
  tokens: &[String],
) -> Result<CatalogPage, LineError> {
  let input: Vec<NodeRow<'a>> = nodes.into_iter().collect();
  let mut order: Vec<usize> = (0..input.len()).collect();
  order.sort_unstable_by(|left, right| input[*left].name.cmp(input[*right].name));
  if order.is_empty() {
    let page = read_view(1, |_, out| out.push_str(NO_NODES), tokens, NODE_CATALOG)?;
    return Ok(CatalogPage {
      page,
      indices: Vec::new(),
    });
  }
  let page = read_view(
    NODE_HEADER.len() + order.len(),
    |index, out| match NODE_HEADER.get(index) {
      Some(header) => out.push_str(header),
      None => write_node(out, &input[order[index - NODE_HEADER.len()]]),
    },
    tokens,
    NODE_CATALOG,
  )?;
  let indices = selected_rows(&page, NODE_HEADER.len(), order.len())
    .map(|row| order[row])
    .collect();
  Ok(CatalogPage { page, indices })
}

/// Write the copyable target cell: `global` stays the reserved word.
fn push_node_target_cell(out: &mut String, name: &str) {
  out.push(' ');
  if name == "global" {
    out.push_str("global");
  } else {
    out.push_str("node:");
    for ch in name.chars() {
      match ch {
        '|' => out.push_str("&#124;"),
        '\r' => out.push_str("&#13;"),
        '\n' => out.push_str("<br>"),
        _ => out.push(ch),
      }
    }
  }
  out.push_str(" |");
}

/// One node row: copyable target, original alias, state, and machine.
fn write_node(out: &mut String, node: &NodeRow<'_>) {
  out.push('|');
  push_node_target_cell(out, node.name);
  push_identity_cell(out, node.name);
  push_cell(out, if node.online { "online" } else { "offline" });
  push_cell(out, node.machine.unwrap_or_default());
}

/// Render one page of a node's identity and description.
///
/// The document is the metadata the registry holds, one generated line per
/// present fact, followed by the node's own description under a heading. The
/// description's lines are indexed once, here: `str::lines` splits on the line
/// feed and strips a single carriage return, and the line driver is told the
/// renderer already supplies finished lines, so nothing is normalized again.
///
/// # Errors
///
/// Returns the selector error for the `node.info` action.
pub fn read_node_detail(node: &NodeDetail<'_>, tokens: &[String]) -> Result<LinePage, LineError> {
  let metadata = metadata_lines(node);
  let description: Vec<&str> = node
    .description
    .unwrap_or_default()
    .split_terminator('\n')
    .map(|line| line.strip_suffix('\r').unwrap_or(line))
    .collect();
  let section = if description.is_empty() {
    0
  } else {
    2 + description.len()
  };
  let total = metadata.len() + section;
  read_view(
    total,
    |index, out| {
      if let Some(line) = metadata.get(index) {
        out.push_str(line);
        return;
      }
      let offset = index - metadata.len();
      match offset {
        // One blank line keeps the heading separate from the facts above it.
        0 => {}
        1 => out.push_str("## Description"),
        _ => out.push_str(description[offset - 2]),
      }
    },
    tokens,
    NODE_INFO,
  )
}

/// The generated identity lines, one per fact the registry holds.
///
/// An absent fact writes no line: identity metadata is not padded with empty
/// values, and the document's line count is the count of facts it holds.
fn metadata_lines(node: &NodeDetail<'_>) -> Vec<String> {
  let mut lines: Vec<String> = Vec::with_capacity(7);
  lines.push(label_line("Node: ", node.name));
  lines.push(label_line(
    "Status: ",
    if node.online { "online" } else { "offline" },
  ));
  if let Some(machine) = node.machine {
    lines.push(label_line("Machine: ", machine));
  }
  if let Some(node_id) = node.node_id {
    lines.push(label_line("Node ID: ", node_id));
  }
  if let Some(version) = node.version {
    lines.push(label_line("Version: ", version));
  }
  if let Some(agents_root) = node.agents_root {
    lines.push(label_line("Agents root: ", agents_root));
  }
  if let Some(path) = node.default_workdir {
    lines.push(label_line("Default workdir: ", path));
  }
  if let Some(shells) = node.shells {
    let mut line = String::from("Node shell: ");
    if !node.online {
      line.push_str("offline");
    } else if node
      .shell_limits
      .is_some_and(|limits| !limits.node_scope_enabled)
    {
      line.push_str("disabled by policy");
    } else if shells.is_empty() {
      line.push_str("unavailable");
    } else {
      push_text(&mut line, &shells.join(", "));
      if let Some(limits) = node.shell_limits {
        let default = limits.default_shell.as_str();
        let status = if shells.iter().any(|name| name == default) {
          ""
        } else {
          " unavailable"
        };
        line.push_str(&format!(
          " (default: {default}{status}); max_bytes <= {}; output cutoff: {} bytes",
          limits.max_output_bytes, limits.output_ceiling_bytes
        ));
      } else {
        line.push_str(" (policy and limits not reported)");
      }
    }
    lines.push(line);
  }
  if !node.capabilities.is_empty() {
    let mut line = String::from("Capabilities: ");
    for (index, capability) in node.capabilities.iter().enumerate() {
      if index > 0 {
        line.push_str(", ");
      }
      push_text(&mut line, capability);
    }
    lines.push(line);
  }
  lines
}

/// One generated label line. The value stays on this line: a break inside a
/// reported fact would split the document line and move every later line.
fn label_line(label: &str, value: &str) -> String {
  let mut line = String::with_capacity(label.len() + value.len());
  line.push_str(label);
  push_text(&mut line, value);
  line
}

/// Render one Markdown list of every node's reported workspaces, then page it.
///
/// Rows are ordered by node name and then workspace name in code-point order.
/// The configured MCP and language servers are part of the row: they are what
/// makes an alias useful to a caller that has not opened it yet.
///
/// # Errors
///
/// Returns the selector error for the `workspace.list` action.
pub fn read_workspace_catalog<'a>(
  workspaces: impl IntoIterator<Item = WorkspaceRow<'a>>,
  tokens: &[String],
) -> Result<CatalogPage, LineError> {
  let input: Vec<WorkspaceRow<'a>> = workspaces.into_iter().collect();
  let mut order: Vec<usize> = (0..input.len()).collect();
  order.sort_unstable_by(|left, right| {
    let left = input[*left];
    let right = input[*right];
    (left.node, left.name).cmp(&(right.node, right.name))
  });
  if order.is_empty() {
    let page = read_view(
      1,
      |_, out| out.push_str(NO_WORKSPACES),
      tokens,
      WORKSPACE_CATALOG,
    )?;
    return Ok(CatalogPage {
      page,
      indices: Vec::new(),
    });
  }
  let page = read_view(
    WORKSPACE_HEADER.len() + order.len(),
    |index, out| match WORKSPACE_HEADER.get(index) {
      Some(header) => out.push_str(header),
      None => write_workspace(out, &input[order[index - WORKSPACE_HEADER.len()]]),
    },
    tokens,
    WORKSPACE_CATALOG,
  )?;
  let indices = selected_rows(&page, WORKSPACE_HEADER.len(), order.len())
    .map(|row| order[row])
    .collect();
  Ok(CatalogPage { page, indices })
}

/// One row: copyable workspace target, owning node, and its complete facts.
///
/// The owning node is a bare fact, never a `node:` target: a caller permitted
/// only the workspace must not read it as a suggestion to address the node.
fn write_workspace(out: &mut String, workspace: &WorkspaceRow<'_>) {
  out.push_str("- ws:");
  push_text(out, workspace.name);
  out.push_str(" (node: ");
  push_text(out, workspace.node);
  let _ = write!(
    out,
    "; {}, {}; holders: {}",
    workspace.status, workspace.lifecycle, workspace.holders
  );
  for (label, names) in [("; MCP: ", workspace.mcp), ("; LSP: ", workspace.lsp)] {
    if !names.is_empty() {
      out.push_str(label);
      for (index, name) in names.iter().enumerate() {
        if index > 0 {
          out.push_str(", ");
        }
        push_text(out, name);
      }
    }
  }
  out.push_str("; root: ");
  out.push_str(&serde_json::to_string(workspace.path).expect("a path string serializes"));
  out.push(')');
}

#[cfg(test)]
mod tests {
  use super::{
    NodeDetail, NodeRow, WorkspaceRow, read_node_catalog, read_node_detail, read_workspace_catalog,
  };

  fn tokens(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_string()).collect()
  }

  fn node<'a>(name: &'a str, online: bool, machine: Option<&'a str>) -> NodeRow<'a> {
    NodeRow {
      name,
      online,
      machine,
    }
  }

  fn workspace<'a>(
    node: &'a str,
    name: &'a str,
    mcp: &'a [String],
    lsp: &'a [String],
  ) -> WorkspaceRow<'a> {
    WorkspaceRow {
      node,
      name,
      path: "/repo",
      status: "open",
      lifecycle: "open",
      holders: 1,
      mcp,
      lsp,
    }
  }

  #[test]
  fn the_node_table_names_every_visible_fact_and_counts_rows() {
    let rows = [
      node("zeta", false, None),
      node("alpha", true, Some("x86_64-linux")),
    ];
    let page = read_node_catalog(rows, &tokens(&["raw"])).expect("catalog");
    assert_eq!(
      page.page.text,
      "| Target | Node | Status | Machine |\n\
       | --- | --- | --- | --- |\n\
       | node:alpha | alpha | online | x86_64-linux |\n\
       | node:zeta | zeta | offline |  |"
    );
    assert_eq!(page.page.total_lines, 4);
    assert_eq!(page.indices, vec![1, 0]);
  }

  #[test]
  fn a_node_page_boundary_serves_the_rows_it_covered_in_document_order() {
    let rows = [
      node("gamma", true, None),
      node("alpha", true, None),
      node("beta", true, None),
    ];
    let page = read_node_catalog(rows, &tokens(&["4-5"])).expect("catalog");
    // Sorted order is alpha, beta, gamma: lines 4 and 5 serve beta, then gamma.
    assert_eq!(
      page.page.text,
      "4:| node:beta | beta | online |  |\n5:| node:gamma | gamma | online |  |"
    );
    assert_eq!(page.indices, vec![2, 0]);
    assert_eq!(page.page.total_lines, 5);
    assert_eq!(page.page.next_selector, None);
  }

  #[test]
  fn a_reserved_global_node_keeps_the_reserved_target_spelling() {
    let rows = [node("global", true, None)];
    let page = read_node_catalog(rows, &tokens(&["raw"])).expect("catalog");
    assert_eq!(
      page.page.text,
      "| Target | Node | Status | Machine |\n\
       | --- | --- | --- | --- |\n\
       | global | global | online |  |"
    );
    assert!(!page.page.text.contains("node:global"));
  }

  #[test]
  fn a_folded_node_row_serves_its_first_segment_with_the_row_index() {
    let machine = "x".repeat(300);
    let rows = [node("alpha", true, Some(&machine))];
    let first = read_node_catalog(rows, &tokens(&["folded:3-3"])).expect("catalog");
    assert!(
      first
        .page
        .text
        .starts_with("3:| node:alpha | alpha | online |")
    );
    assert_eq!(first.page.next_selector, Some(tokens(&["folded:4-4"])));
    assert_eq!(first.indices, vec![0]);
    let next = read_node_catalog(
      [node("alpha", true, Some(&machine))],
      &tokens(&["folded:4-4"]),
    )
    .expect("continuation");
    assert!(next.page.text.starts_with('↳'));
    // The fold prefers the last space before the long, unbroken machine name.
    assert_eq!(next.page.text, format!("↳{}", "x".repeat(240)));
    assert_eq!(next.indices, vec![0]);
    let last =
      read_node_catalog(rows, &next.page.next_selector.expect("last segment")).expect("tail");
    assert_eq!(last.page.text, format!("↳{} |", "x".repeat(60)));
    assert_eq!(last.page.next_selector, None);
    assert_eq!(last.indices, vec![0]);
  }

  #[test]
  fn an_empty_registry_renders_one_honest_line() {
    let page = read_node_catalog(Vec::new(), &tokens(&["raw"])).expect("catalog");
    assert_eq!(page.page.text, "No nodes.");
    assert_eq!(page.page.total_lines, 1);
    assert!(page.indices.is_empty());
  }

  #[test]
  fn the_node_document_lists_present_identity_and_the_authored_description() {
    let capabilities = vec!["fs.read".to_string(), "fs.write".to_string()];
    let detail = NodeDetail {
      name: "alpha",
      online: true,
      machine: Some("x86_64-linux"),
      node_id: Some("3f9c"),
      version: None,
      agents_root: Some("/home/user/.agents"),
      default_workdir: None,
      shells: None,
      shell_limits: None,
      capabilities: &capabilities,
      description: Some("First line\r\nSecond line\r\n"),
    };
    let page = read_node_detail(&detail, &tokens(&["raw"])).expect("detail");
    assert_eq!(
      page.text,
      "Node: alpha\n\
       Status: online\n\
       Machine: x86_64-linux\n\
       Node ID: 3f9c\n\
       Agents root: /home/user/.agents\n\
       Capabilities: fs.read, fs.write\n\
       \n\
       ## Description\n\
       First line\n\
       Second line"
    );
    assert_eq!(page.total_lines, 10);
  }

  #[test]
  fn the_description_starts_a_section_and_continues_on_the_same_coordinate() {
    let detail = NodeDetail {
      name: "alpha",
      online: false,
      machine: None,
      node_id: None,
      version: None,
      agents_root: None,
      default_workdir: None,
      shells: None,
      shell_limits: None,
      capabilities: &[],
      description: Some("one\ntwo\nthree"),
    };
    let first = read_node_detail(&detail, &tokens(&["1-4"])).expect("head");
    assert_eq!(
      first.text,
      "1:Node: alpha\n2:Status: offline\n3:\n4:## Description"
    );
    assert_eq!(first.total_lines, 7);
    assert_eq!(first.next_selector, Some(tokens(&["5-7"])));
    let rest =
      read_node_detail(&detail, &first.next_selector.expect("continuation")).expect("description");
    assert_eq!(rest.text, "5:one\n6:two\n7:three");
    assert_eq!(rest.next_selector, None);
  }

  #[test]
  fn a_node_without_a_description_has_no_description_section() {
    let detail = NodeDetail {
      name: "global",
      online: true,
      machine: None,
      node_id: None,
      version: None,
      agents_root: None,
      default_workdir: None,
      shells: None,
      shell_limits: None,
      capabilities: &[],
      description: None,
    };
    let page = read_node_detail(&detail, &tokens(&["raw"])).expect("detail");
    assert_eq!(page.text, "Node: global\nStatus: online");
    assert_eq!(page.total_lines, 2);
    let authored_empty = NodeDetail {
      description: Some(""),
      ..detail
    };
    let page = read_node_detail(&authored_empty, &tokens(&["raw"])).expect("detail");
    assert_eq!(page.text, "Node: global\nStatus: online");
  }

  #[test]
  fn a_line_break_inside_a_reported_fact_stays_on_its_own_document_line() {
    let detail = NodeDetail {
      name: "alpha",
      online: true,
      machine: Some("x86\nx64"),
      node_id: None,
      version: None,
      agents_root: None,
      default_workdir: None,
      shells: None,
      shell_limits: None,
      capabilities: &[],
      description: None,
    };
    let page = read_node_detail(&detail, &tokens(&["raw"])).expect("detail");
    assert_eq!(
      page.text,
      "Node: alpha\nStatus: online\nMachine: x86<br>x64"
    );
    assert_eq!(page.total_lines, 3);
  }

  #[test]
  fn authored_description_strips_one_cr_even_on_the_last_line() {
    let description = format!("{}\r", "x".repeat(240));
    let detail = NodeDetail {
      name: "alpha",
      online: true,
      machine: None,
      node_id: None,
      version: None,
      agents_root: None,
      default_workdir: None,
      shells: None,
      shell_limits: None,
      capabilities: &[],
      description: Some(&description),
    };
    let page = read_node_detail(&detail, &tokens(&["folded:5"])).expect("detail");
    assert_eq!(page.text, format!("5:{}", "x".repeat(240)));
    assert_eq!(page.total_lines, 5);
    assert!(page.next_selector.is_none());
  }

  #[test]
  fn the_workspace_list_orders_by_node_then_name_and_lists_services() {
    let mcp = vec!["fs".to_string(), "shell".to_string()];
    let lsp = vec!["rust-analyzer".to_string()];
    let rows = [
      workspace("zeta", "api", &[], &[]),
      workspace("alpha", "web", &mcp, &lsp),
      workspace("alpha", "api", &[], &lsp),
    ];
    let page = read_workspace_catalog(rows, &tokens(&["raw"])).expect("catalog");
    assert_eq!(
      page.page.text,
      "# Workspaces\n\n\
       - ws:api (node: alpha; open, open; holders: 1; LSP: rust-analyzer; root: \"/repo\")\n\
       - ws:web (node: alpha; open, open; holders: 1; MCP: fs, shell; LSP: rust-analyzer; root: \"/repo\")\n\
       - ws:api (node: zeta; open, open; holders: 1; root: \"/repo\")"
    );
    assert_eq!(page.page.total_lines, 5);
    assert_eq!(page.indices, vec![2, 1, 0]);
  }

  #[test]
  fn a_workspace_page_boundary_keeps_the_sorted_identity() {
    let rows = [
      workspace("beta", "one", &[], &[]),
      workspace("alpha", "two", &[], &[]),
      workspace("alpha", "one", &[], &[]),
    ];
    let page = read_workspace_catalog(rows, &tokens(&["3-4"])).expect("catalog");
    assert!(page.page.text.contains("- ws:one (node: alpha; "));
    assert!(page.page.text.contains("- ws:two (node: alpha; "));
    assert_eq!(page.indices, vec![2, 1]);
    assert_eq!(page.page.total_lines, 5);
  }

  #[test]
  fn an_empty_workspace_catalogue_says_so() {
    let page = read_workspace_catalog(Vec::new(), &tokens(&[])).expect("catalog");
    assert_eq!(page.page.text, "1:No workspaces.");
    assert_eq!(page.page.total_lines, 1);
  }

  #[test]
  fn a_folded_workspace_row_serves_its_first_segment_with_the_row_index() {
    let path = format!("/{}", "x".repeat(300));
    let rows = [WorkspaceRow {
      path: &path,
      ..workspace("alpha", "proj", &[], &[])
    }];
    let first = read_workspace_catalog(rows, &tokens(&["folded:3-3"])).expect("catalog");
    assert!(
      first
        .page
        .text
        .starts_with("3:- ws:proj (node: alpha; open, open; holders: 1; root: ")
    );
    assert_eq!(first.page.next_selector, Some(tokens(&["folded:4-4"])));
    assert_eq!(first.indices, vec![0]);
    let next = read_workspace_catalog(
      [WorkspaceRow {
        path: &path,
        ..workspace("alpha", "proj", &[], &[])
      }],
      &tokens(&["folded:4-4"]),
    )
    .expect("continuation");
    assert!(next.page.text.starts_with('↳'));
    assert_eq!(next.indices, vec![0]);
    let last =
      read_workspace_catalog(rows, &next.page.next_selector.expect("last segment")).expect("tail");
    assert!(last.page.text.starts_with('↳'));
    assert!(last.page.text.ends_with("xxx\")"));
    assert_eq!(last.page.next_selector, None);
    assert_eq!(last.indices, vec![0]);
  }

  #[test]
  fn a_refused_selector_names_the_listing_action() {
    let error = read_node_catalog(Vec::new(), &tokens(&["0"])).expect_err("invalid");
    let vfs_core::LineError::Selector(error) = error else {
      panic!("a malformed token is a selector error");
    };
    let body = error.protocol(super::NODE_LIST_ACTION);
    assert_eq!(body.data.expect("data")["action"], "node.list");

    let error = read_workspace_catalog(Vec::new(), &tokens(&["0"])).expect_err("invalid");
    let vfs_core::LineError::Selector(error) = error else {
      panic!("a malformed token is a selector error");
    };
    let body = error.protocol(super::WORKSPACE_LIST_ACTION);
    assert_eq!(body.data.expect("data")["action"], "workspace.list");
  }
}
