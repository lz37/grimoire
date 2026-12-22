//! The workspace's MCP stdio configuration: which servers a project declares,
//! and nothing about running them.
//!
//! `.mcp.json` is the one file this module reads; no other spelling is
//! consulted, so an unread file cannot change what a workspace lists.
//! An entry that is present is listed even when it never starts: `stopped` says
//! so, and `enabled: false` says it must not start at all.
//!
//! An entry is a program and its argument vector, never a shell line: `command`
//! is required and non-empty, `args` is a list of strings, `env` maps names to
//! string values, and `cwd` is the directory the child runs in — relative to the
//! workspace root, or an absolute path. `env` values may carry `${NAME}`
//! placeholders, which are resolved from the node's own environment when that
//! server is started — not when the workspace is opened, so a variable that
//! appears after the open still works, and a missing one fails exactly one
//! server's start instead of the whole workspace.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::node::{NODE_NAME_REGEX, validate_node_name};
use sigil_protocol::rpc::workspace::WorkspaceService;

use crate::workspace::{ConfigFile, invalid, read_config_passive, servers, unreadable};

/// The one file a workspace's MCP configuration lives in.
const MCP_CONFIG_FILE: &str = ".mcp.json";

/// `data.reason` for an `env` value that names a variable this node does not have.
pub const REASON_MCP_ENV_MISSING: &str = "mcp_env_missing";

/// One configured MCP server: how to start it, and nothing about its state.
///
/// Nothing here is a live handle. The entry outlives every process started from
/// it, which is why a stop, a restart and a workspace close can all be described
/// against it without asking the process anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServer {
  /// Configured name, the selector `mcp.*` uses.
  pub name: String,
  /// Whether this entry may run. Absent means enabled; a disabled entry stays
  /// listed and is reconciled by closing it, never by starting it.
  pub enabled: bool,
  /// Program to run, as the configuration spells it.
  pub command: String,
  /// Arguments, passed as one vector and never through a shell.
  pub args: Vec<String>,
  /// Environment additions, with `${NAME}` placeholders still unexpanded.
  pub env: BTreeMap<String, String>,
  /// Working directory relative to the workspace root, or an absolute one.
  /// Absent means the workspace root, as before.
  pub cwd: Option<String>,
}

impl McpServer {
  /// The wire shape of this configured server: configured, and therefore
  /// `stopped`. A live status is layered on by whoever owns that lifecycle.
  pub fn service(&self) -> WorkspaceService {
    crate::workspace::stopped_service(&self.name)
  }

  /// The directory this server is started in, below `root`.
  pub fn directory(&self, root: &Path) -> std::path::PathBuf {
    match &self.cwd {
      Some(cwd) => root.join(cwd),
      None => root.to_path_buf(),
    }
  }

  /// The same entry with every `${NAME}` in an `env` value resolved by `lookup`.
  ///
  /// `command` and `args` are never expanded: a `${...}` there is a literal
  /// argument, because expanding arguments would let a shell-looking placeholder
  /// change what runs. A variable the node does not have is an error naming the
  /// server and the variable, so one unusable entry cannot look like a working
  /// one.
  pub fn expanded(&self, lookup: &dyn Fn(&str) -> Option<String>) -> Result<Self, ProtocolError> {
    let mut resolved = BTreeMap::new();
    for (key, value) in &self.env {
      resolved.insert(key.clone(), expand(value, &self.name, lookup)?);
    }
    Ok(Self {
      name: self.name.clone(),
      enabled: self.enabled,
      command: self.command.clone(),
      args: self.args.clone(),
      env: resolved,
      cwd: self.cwd.clone(),
    })
  }
}

/// The configured MCP servers `root` declares, ordered by name.
///
/// No configuration file is an empty list rather than an error; a file that
/// cannot be read, or an entry that cannot be a stdio server, is a report,
/// because an unusable configuration must never look like a workspace with no
/// servers.
pub(crate) fn discover(root: &Path) -> Result<Vec<McpServer>, ProtocolError> {
  declared(ConfigFile::read(root, MCP_CONFIG_FILE)?)
}

/// Passive observation of the same workspace table, using the passive read.
pub(crate) fn observe(root: &Path) -> Result<Vec<McpServer>, ProtocolError> {
  declared(ConfigFile::observe(root, MCP_CONFIG_FILE)?)
}

fn declared(config: Option<ConfigFile>) -> Result<Vec<McpServer>, ProtocolError> {
  let Some(config) = config else {
    return Ok(Vec::new());
  };
  let Some(entries) = servers(&config, "mcpServers")? else {
    return Ok(Vec::new());
  };
  let mut found = Vec::with_capacity(entries.len());
  for (server, entry) in entries {
    found.push(parse(&config.path, server, entry)?);
  }
  // `serde_json::Map` iterates in key order, and the explicit sort keeps that
  // promise if that ever stops being true: the wire order is configuration order.
  found.sort_by(|left, right| left.name.cmp(&right.name));
  Ok(found)
}

/// The node-resident servers one already-parsed `[mcp.servers]` table declares.
///
/// This is the same entry parser a workspace's `.mcp.json` goes through: a node
/// entry is a TOML table converted to the JSON shape the parser owns, so both
/// scopes have one schema, one name rule and one set of errors.
pub(crate) fn node_servers(
  file: &Path,
  table: &toml::Table,
) -> Result<Vec<McpServer>, ProtocolError> {
  let mut found = Vec::with_capacity(table.len());
  for (name, entry) in table {
    let json = serde_json::to_value(entry).map_err(|error| {
      invalid(
        file,
        format!("MCP server `{name}` cannot be read from the config: {error}"),
      )
    })?;
    found.push(parse(file, name, &json)?);
  }
  found.sort_by(|left, right| left.name.cmp(&right.name));
  Ok(found)
}

/// The node-resident servers a `weaved.toml` declares under `[mcp.servers]`.
///
/// Only that table is read: a reload of the node's MCP configuration does not
/// re-validate the rest of the document, and a missing table is an empty list
/// rather than an error.
pub(crate) fn discover_node(file: &Path) -> Result<Vec<McpServer>, ProtocolError> {
  let text = std::fs::read_to_string(file).map_err(|error| unreadable(file, &error))?;
  parse_node(file, &text)
}

/// Passive observation of the node table, sharing the parser above.
pub(crate) fn observe_node(file: &Path) -> Result<Vec<McpServer>, ProtocolError> {
  let bytes = read_config_passive(file).map_err(|error| unreadable(file, &error))?;
  let text = String::from_utf8(bytes).map_err(|error| {
    unreadable(
      file,
      &std::io::Error::new(std::io::ErrorKind::InvalidData, error),
    )
  })?;
  parse_node(file, &text)
}

fn parse_node(file: &Path, text: &str) -> Result<Vec<McpServer>, ProtocolError> {
  let document: toml::Value =
    toml::from_str(text).map_err(|_| invalid(file, "cannot parse the node config"))?;
  let Some(mcp) = document.get("mcp") else {
    return Ok(Vec::new());
  };
  let mcp = mcp
    .as_table()
    .ok_or_else(|| invalid(file, "`mcp` must be a table"))?;
  let Some(servers) = mcp.get("servers") else {
    return Ok(Vec::new());
  };
  let Some(table) = servers.as_table() else {
    return Err(invalid(
      file,
      "`mcp.servers` must be a table of server entries".to_string(),
    ));
  };
  node_servers(file, table)
}

/// One `mcpServers` entry, or why it cannot be a stdio server.
fn parse(file: &Path, name: &str, entry: &serde_json::Value) -> Result<McpServer, ProtocolError> {
  // A configured name is an address: `mcp.describe` and `mcp.call` select a server
  // by it, so it follows the same lowercase grammar every other resource name in
  // this protocol does. A name this node cannot address is a configuration
  // problem, not a server that mysteriously cannot be found.
  let problem = if name == "." || name == ".." {
    Some("must not be a dot path segment".to_string())
  } else {
    validate_node_name(name)
      .err()
      .map(|error| error.to_string())
  };
  if let Some(problem) = problem {
    return Err(invalid(
      file,
      format!(
        "MCP server name {name:?} is not usable on this node: {problem}; names match {NODE_NAME_REGEX}"
      ),
    ));
  }
  let Some(entry) = entry.as_object() else {
    return Err(invalid(
      file,
      format!("MCP server `{name}` must be an object"),
    ));
  };
  let enabled = match entry.get("enabled") {
    Some(serde_json::Value::Bool(enabled)) => *enabled,
    None => true,
    Some(other) => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` has an enabled that is not a boolean: {other}"),
      ));
    }
  };
  let command = match entry.get("command") {
    Some(serde_json::Value::String(command)) if !command.trim().is_empty() => command.clone(),
    Some(serde_json::Value::String(_)) => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` declares an empty command"),
      ));
    }
    Some(other) => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` has a command that is not a string: {other}"),
      ));
    }
    None => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` declares no command"),
      ));
    }
  };

  let mut args = Vec::new();
  if let Some(declared) = entry.get("args") {
    let Some(list) = declared.as_array() else {
      return Err(invalid(
        file,
        format!("MCP server `{name}` has args that are not an array"),
      ));
    };
    for argument in list {
      let Some(argument) = argument.as_str() else {
        return Err(invalid(
          file,
          format!("MCP server `{name}` has a non-string argument: {argument}"),
        ));
      };
      args.push(argument.to_string());
    }
  }

  let mut env = BTreeMap::new();
  if let Some(declared) = entry.get("env") {
    let Some(map) = declared.as_object() else {
      return Err(invalid(
        file,
        format!("MCP server `{name}` has env that is not an object"),
      ));
    };
    for (key, value) in map {
      let Some(value) = value.as_str() else {
        return Err(invalid(
          file,
          format!("MCP server `{name}` has a non-string env value for {key}"),
        ));
      };
      env.insert(key.clone(), value.to_string());
    }
  }

  let cwd = match entry.get("cwd") {
    Some(serde_json::Value::String(cwd)) if !cwd.trim().is_empty() => Some(cwd.clone()),
    Some(serde_json::Value::String(_)) => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` declares an empty cwd"),
      ));
    }
    Some(other) => {
      return Err(invalid(
        file,
        format!("MCP server `{name}` has a cwd that is not a string: {other}"),
      ));
    }
    None => None,
  };

  Ok(McpServer {
    name: name.to_string(),
    enabled,
    command,
    args,
    env,
    cwd,
  })
}

/// Replace every `${NAME}` in `value` from `lookup`.
///
/// Only an identifier inside the braces is a variable. Anything else — `${}`,
/// `${1A}`, an unterminated `${` — is left exactly as written, so a value that is
/// not trying to be a placeholder cannot be mangled by this pass.
fn expand(
  value: &str,
  server: &str,
  lookup: &dyn Fn(&str) -> Option<String>,
) -> Result<String, ProtocolError> {
  let mut out = String::with_capacity(value.len());
  let mut rest = value;
  while let Some(start) = rest.find("${") {
    out.push_str(&rest[..start]);
    let after = &rest[start + 2..];
    let Some(end) = after.find('}') else {
      out.push_str(&rest[start..]);
      return Ok(out);
    };
    let name = &after[..end];
    let end = start + 2 + end + 1;
    if !is_variable(name) {
      out.push_str(&rest[start..end]);
      rest = &rest[end..];
      continue;
    }
    match lookup(name) {
      Some(resolved) => out.push_str(&resolved),
      None => return Err(missing(server, name)),
    }
    rest = &rest[end..];
  }
  out.push_str(rest);
  Ok(out)
}

/// A name this pass is willing to treat as a variable.
fn is_variable(name: &str) -> bool {
  let mut characters = name.chars();
  match characters.next() {
    Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
    _ => return false,
  }
  characters.all(|character| character.is_ascii_alphanumeric() || character == '_')
}

fn missing(server: &str, variable: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!(
      "MCP server {server} needs environment variable {variable}, which this node does not have"
    ),
  )
  .with_data(json!({
      "reason": REASON_MCP_ENV_MISSING,
      "server": server,
      "variable": variable,
  }))
}

#[cfg(test)]
mod tests;
