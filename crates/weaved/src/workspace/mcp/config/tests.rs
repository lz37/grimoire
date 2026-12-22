use sigil_protocol::rpc::workspace::WorkspaceStatus;

use super::*;
use crate::test_support::temp_dir;

fn project(label: &str, body: &str) -> std::path::PathBuf {
  let dir = temp_dir(label);
  std::fs::write(dir.join(".mcp.json"), body).expect("write mcp config");
  dir
}

fn discovered(body: &str) -> Result<Vec<McpServer>, ProtocolError> {
  discover(&project("mcp-config", body))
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
  assert!(discover(&dir).expect("no configuration file").is_empty());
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
  assert!(discover(&dir).expect("visible file is not read").is_empty());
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

  let found = discover(&dir).expect("discovery");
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
    (
      "enabled-type",
      r#"{"mcpServers":{"s":{"command":"s","enabled":"yes"}}}"#,
      "not a boolean",
    ),
    (
      "cwd-type",
      r#"{"mcpServers":{"s":{"command":"s","cwd":7}}}"#,
      "cwd that is not a string",
    ),
    (
      "cwd-empty",
      r#"{"mcpServers":{"s":{"command":"s","cwd":"  "}}}"#,
      "empty cwd",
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
fn an_entry_is_enabled_and_rooted_unless_it_says_otherwise() {
  let found = discovered(r#"{"mcpServers":{"s":{"command":"s"}}}"#).expect("usable configuration");
  assert!(
    found[0].enabled,
    "an entry is enabled unless it says otherwise"
  );
  assert_eq!(found[0].cwd, None, "an entry runs in the workspace root");
  assert_eq!(
    found[0].directory(std::path::Path::new("/work/proj")),
    std::path::PathBuf::from("/work/proj")
  );
}

#[test]
fn a_disabled_entry_stays_listed_and_a_cwd_is_kept() {
  let found =
    discovered(r#"{"mcpServers":{"s":{"command":"s","enabled":false,"cwd":"tools/server"}}}"#)
      .expect("usable configuration");
  assert!(!found[0].enabled, "the switch is part of the entry");
  assert_eq!(found[0].cwd.as_deref(), Some("tools/server"));
  assert_eq!(
    found[0].directory(std::path::Path::new("/work/proj")),
    std::path::PathBuf::from("/work/proj/tools/server")
  );

  let expanded = found[0].expanded(&lookup(&[])).expect("nothing to expand");
  assert!(!expanded.enabled, "expansion keeps the switch");
  assert_eq!(expanded.cwd.as_deref(), Some("tools/server"));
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
  let found = discovered(r#"{"mcpServers":{"s":{"command":"${ROOT}/bin/s","args":["${ROOT}"]}}}"#)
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

#[test]
fn node_and_workspace_accept_the_same_transports_without_resolving_credentials() {
  let node = temp_dir("mcp-node-transports").join("weaved.toml");
  std::fs::write(
    &node,
    r#"
    [mcp.servers.local]
    command = "private-program"
    [mcp.servers.events]
    type = "sse"
    url = "https://example.test/sensitive-path"
    enabled = false
    [mcp.servers.remote]
    type = "http"
    url = "https://example.test/mcp"
    [mcp.servers.remote.headers]
    Authorization = "Bearer ${PREFIX}-${TOKEN}"
  "#,
  )
  .unwrap();
  let entries = discover_node(&node).unwrap();
  let workspace = discovered(r#"{"mcpServers":{
    "local":{"type":"stdio","command":"private-program"},
    "events":{"type":"sse","url":"https://example.test/sensitive-path","enabled":false},
    "remote":{"type":"http","url":"https://example.test/mcp","headers":{"authorization":"Bearer ${PREFIX}-${TOKEN}"}}
  }}"#).unwrap();
  assert_eq!(entries, workspace);
  assert!(matches!(&entries[0].transport, McpTransport::Network(endpoint) if endpoint.legacy_sse));
  assert!(!entries[0].enabled);
  let remote = &entries[2];
  let expanded = remote
    .expanded(&lookup(&[("PREFIX", "sample"), ("TOKEN", "opaque-value")]))
    .unwrap();
  let McpTransport::Network(endpoint) = &expanded.transport else {
    panic!("expected remote")
  };
  assert_eq!(
    endpoint.headers["authorization"],
    "Bearer sample-opaque-value"
  );
  let missing = remote.expanded(&lookup(&[])).unwrap_err();
  assert_eq!(missing.reason(), Some(REASON_MCP_ENV_MISSING));
  let debug = format!("{entries:?} {expanded:?} {missing:?}");
  for value in [
    "opaque-value",
    "Bearer",
    "private-program",
    "sensitive-path",
  ] {
    assert!(!debug.contains(value));
  }
}

#[test]
fn malformed_node_table_is_not_a_removal() {
  let node = temp_dir("mcp-node-table").join("weaved.toml");
  std::fs::write(&node, "mcp = 42").unwrap();
  assert_eq!(
    discover_node(&node).unwrap_err().reason(),
    Some(crate::workspace::REASON_CONFIG_INVALID)
  );
}

#[test]
fn invalid_transports_are_rejected_before_launch_without_printing_the_entry() {
  let url = "https://example.test/canary";
  for entry in [
    json!({"type":"canary", "command":"canary"}),
    json!({"url":url}),
    json!({"command":"canary", "headers":{}}),
    json!({"type":"http", "url":url, "args":[]}),
    json!({"type":"sse", "url":url, "command":"canary"}),
    json!({"type":"sse", "url":"https:canary"}),
    json!({"type":"http", "url":"https://user:canary@example.test"}),
    json!({"type":"http", "url":"https://example.test/${canary}"}),
    json!({"type":"http", "url":"file:///canary"}),
    json!({"type":"http", "url":"http://example.test/canary", "allowInsecureHttp":true}),
    json!({"type":"sse", "url":"http://192.168.1.4/canary", "allowInsecureHttp":true, "headers":{"X-Test":"${VAR}"}}),
    json!({"type":"http", "url":url, "allowInsecureHttp":"true"}),
    json!({"type":"http", "url":url, "headers":{"Authorization":"Bearer canary"}}),
    json!({"type":"http", "url":url, "headers":{"X-Id":"${canary"}}),
    json!({"type":"http", "url":url, "headers":{"x-id":"ok", "X-Id":"canary"}}),
    json!({"type":"http", "url":url, "headers":{"Host":"canary"}, "enabled":false}),
    json!({"type":"http", "url":url, "headers":{"x-id":"canary\r\n"}}),
  ] {
    let error = discovered(&json!({"mcpServers":{"remote":entry}}).to_string()).unwrap_err();
    assert_eq!(
      error.reason(),
      Some(crate::workspace::REASON_CONFIG_INVALID)
    );
    assert!(!format!("{error:?}").contains("canary"));
  }
}
