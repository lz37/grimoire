//! The workspace's MCP stdio configuration: which servers a project declares,
//! and nothing about running them.
//!
//! `.mcp.json` is the one file this module reads; no other spelling is
//! consulted, so an unread file cannot change what a workspace lists.
//! MCP configuration has no per-entry switch: an entry that is present but not
//! started is still worth naming, and `stopped` says so.
//!
//! An entry is a program and its argument vector, never a shell line: `command`
//! is required and non-empty, `args` is a list of strings, and `env` maps names to
//! string values. `env` values may carry `${NAME}` placeholders, which are resolved
//! from the node's own environment when that server is started — not when the
//! workspace is opened, so a variable that appears after the open still works, and
//! a missing one fails exactly one server's start instead of the whole workspace.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;
use sigil_protocol::{
    ErrorCode, NODE_NAME_REGEX, ProtocolError, WorkspaceService, WorkspaceStatus,
    validate_node_name,
};

use crate::workspace::{ConfigFile, invalid, servers};

use crate::fs::path::DenyRoots;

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
    /// Program to run, as the configuration spells it.
    pub command: String,
    /// Arguments, passed as one vector and never through a shell.
    pub args: Vec<String>,
    /// Environment additions, with `${NAME}` placeholders still unexpanded.
    pub env: BTreeMap<String, String>,
}

impl McpServer {
    /// The wire shape of this configured server: configured, and therefore
    /// `stopped`. A live status is layered on by whoever owns that lifecycle.
    pub fn service(&self) -> WorkspaceService {
        WorkspaceService {
            server: self.name.clone(),
            status: WorkspaceStatus::Stopped,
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
            command: self.command.clone(),
            args: self.args.clone(),
            env: resolved,
        })
    }
}

/// The configured MCP servers `root` declares, ordered by name.
///
/// No configuration file is an empty list rather than an error; a file that
/// cannot be read, or an entry that cannot be a stdio server, is a report,
/// because an unusable configuration must never look like a workspace with no
/// servers.
pub(crate) fn discover(root: &Path, deny: &DenyRoots) -> Result<Vec<McpServer>, ProtocolError> {
    let Some(config) = ConfigFile::read(root, MCP_CONFIG_FILE, deny)? else {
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

    Ok(McpServer {
        name: name.to_string(),
        command,
        args,
        env,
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
        format!("MCP server {server} needs environment variable {variable}, which this node does not have"),
    )
    .with_data(json!({
        "reason": REASON_MCP_ENV_MISSING,
        "server": server,
        "variable": variable,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn project(label: &str, body: &str) -> std::path::PathBuf {
        let dir = temp_dir(label);
        std::fs::write(dir.join(".mcp.json"), body).expect("write mcp config");
        dir
    }

    fn discovered(body: &str) -> Result<Vec<McpServer>, ProtocolError> {
        discover(&project("mcp-config", body), &DenyRoots::default())
    }

    fn lookup(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn a_configuration_lists_each_server_with_its_program_arguments_and_environment() {
        let found = discovered(
            r#"{"mcpServers":{
                "zeta":{"command":"zeta","args":["--one","two"],"env":{"A":"1"}},
                "alpha":{"command":"alpha"}
            }}"#,
        )
        .expect("usable configuration");

        assert_eq!(
            found
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            ["alpha", "zeta"],
            "the wire order is configuration order, which is name order"
        );
        assert_eq!(found[1].command, "zeta");
        assert_eq!(found[1].args, ["--one", "two"]);
        assert_eq!(found[1].env.get("A").map(String::as_str), Some("1"));
        assert!(found[0].args.is_empty());
        assert!(found[0].env.is_empty());
        assert_eq!(
            found[0].service(),
            WorkspaceService {
                server: "alpha".to_string(),
                status: WorkspaceStatus::Stopped,
            }
        );
    }

    #[test]
    fn a_configuration_without_servers_names_none() {
        assert!(discovered(r#"{}"#).expect("empty document").is_empty());
        let dir = temp_dir("mcp-config-absent");
        assert!(
            discover(&dir, &DenyRoots::default())
                .expect("no configuration file")
                .is_empty()
        );
    }

    #[test]
    fn a_visible_configuration_file_names_no_servers() {
        // `.mcp.json` is the only name read: an `mcp.json` in the same directory
        // is not a configuration this node consults, so it declares nothing.
        let dir = temp_dir("mcp-visible-only");
        std::fs::write(
            dir.join("mcp.json"),
            r#"{"mcpServers":{"filesystem":{"command":"fake"}}}"#,
        )
        .expect("write visible config");
        assert!(
            discover(&dir, &DenyRoots::default())
                .expect("visible file is not read")
                .is_empty()
        );
    }

    #[test]
    fn the_hidden_configuration_file_is_the_only_one_read() {
        let dir = temp_dir("mcp-dotted-wins");
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"from-hidden":{"command":"hidden"}}}"#,
        )
        .expect("write hidden config");
        std::fs::write(
            dir.join("mcp.json"),
            r#"{"mcpServers":{"from-visible":{"command":"visible"}}}"#,
        )
        .expect("write visible config");

        let found = discover(&dir, &DenyRoots::default()).expect("discovery");
        assert_eq!(
            found
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            ["from-hidden"]
        );
    }

    #[test]
    fn a_server_name_that_the_address_grammar_rejects_is_not_usable() {
        for (label, name) in [
            ("uppercase", "FileSystem"),
            ("space", "file system"),
            ("slash", "file/system"),
            ("dot-dot", ".."),
            ("non-ascii", "文件"),
            ("empty", ""),
        ] {
            let error = discovered(&format!(
                r#"{{"mcpServers":{{"{name}":{{"command":"x"}}}}}}"#
            ))
            .expect_err(label);
            assert_eq!(
                error.reason(),
                Some(crate::workspace::REASON_CONFIG_INVALID),
                "{label}"
            );
            assert!(
                error.message.contains(NODE_NAME_REGEX),
                "{label}: {} must state the grammar",
                error.message
            );
        }
    }

    #[test]
    fn a_lowercase_name_is_addressable() {
        let found = discovered(r#"{"mcpServers":{"codegraph-mcp.filesystem_1":{"command":"x"}}}"#)
            .expect("a name the grammar accepts");
        assert_eq!(found[0].name, "codegraph-mcp.filesystem_1");
    }

    #[test]
    fn an_entry_that_cannot_be_a_stdio_server_is_not_usable() {
        for (label, body, expected) in [
            ("no-command", r#"{"mcpServers":{"s":{}}}"#, "no command"),
            (
                "empty-command",
                r#"{"mcpServers":{"s":{"command":"   "}}}"#,
                "empty command",
            ),
            (
                "command-type",
                r#"{"mcpServers":{"s":{"command":5}}}"#,
                "not a string",
            ),
            (
                "entry-type",
                r#"{"mcpServers":{"s":"command"}}"#,
                "must be an object",
            ),
            (
                "args-type",
                r#"{"mcpServers":{"s":{"command":"s","args":"--one"}}}"#,
                "not an array",
            ),
            (
                "args-entry",
                r#"{"mcpServers":{"s":{"command":"s","args":[1]}}}"#,
                "non-string argument",
            ),
            (
                "env-type",
                r#"{"mcpServers":{"s":{"command":"s","env":[]}}}"#,
                "env that is not an object",
            ),
            (
                "env-value",
                r#"{"mcpServers":{"s":{"command":"s","env":{"A":1}}}}"#,
                "non-string env value",
            ),
        ] {
            let error = discovered(body).expect_err(label);
            assert_eq!(
                error.reason(),
                Some(crate::workspace::REASON_CONFIG_INVALID)
            );
            assert!(
                error.message.contains(expected),
                "{label}: {} must mention {expected:?}",
                error.message
            );
        }
    }

    #[test]
    fn environment_placeholders_expand_from_the_node_environment() {
        let found = discovered(
            r#"{"mcpServers":{"s":{"command":"s","env":{
                "PATH_LIKE":"${ROOT}/bin",
                "LITERAL":"$ROOT",
                "BRACES":"${}",
                "ODD":"${1A}",
                "UNTERMINATED":"${ROOT"
            }}}}"#,
        )
        .expect("usable configuration");
        let expanded = found[0]
            .expanded(&lookup(&[("ROOT", "/srv")]))
            .expect("every variable exists");

        assert_eq!(expanded.env["PATH_LIKE"], "/srv/bin");
        assert_eq!(expanded.env["LITERAL"], "$ROOT");
        assert_eq!(
            expanded.env["BRACES"], "${}",
            "an empty name is not a variable"
        );
        assert_eq!(
            expanded.env["ODD"], "${1A}",
            "a name must start with a letter"
        );
        assert_eq!(
            expanded.env["UNTERMINATED"], "${ROOT",
            "an unterminated placeholder is copied as written"
        );
        assert_eq!(
            found[0].env["PATH_LIKE"], "${ROOT}/bin",
            "the configured entry keeps its placeholders"
        );
    }

    #[test]
    fn command_and_arguments_are_never_expanded() {
        let found =
            discovered(r#"{"mcpServers":{"s":{"command":"${ROOT}/bin/s","args":["${ROOT}"]}}}"#)
                .expect("usable configuration");
        let expanded = found[0]
            .expanded(&lookup(&[("ROOT", "/srv")]))
            .expect("nothing to expand");

        assert_eq!(expanded.command, "${ROOT}/bin/s");
        assert_eq!(expanded.args, ["${ROOT}"]);
    }

    #[test]
    fn a_missing_variable_names_the_server_and_the_variable() {
        let found = discovered(r#"{"mcpServers":{"s":{"command":"s","env":{"A":"${GONE}"}}}}"#)
            .expect("usable configuration");
        let error = found[0]
            .expanded(&lookup(&[]))
            .expect_err("the variable is missing");

        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_MCP_ENV_MISSING));
        let data = error.data.expect("structured data");
        assert_eq!(data["server"], "s");
        assert_eq!(data["variable"], "GONE");
    }
}
