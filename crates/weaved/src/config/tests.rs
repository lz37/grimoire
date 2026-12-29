use sigil_protocol::keys::{PrivateKey, PublicKey};

use super::*;
use crate::test_support;

/// Write a config text to a scratch file and return its path.
fn write_sample(text: &str) -> std::path::PathBuf {
  let path = test_support::temp_dir("config-sample").join("weaved.toml");
  std::fs::write(&path, text).expect("writes");
  path
}

fn sample() -> Config {
  Config {
    node_id: Some("8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string()),
    name: "win-box".to_string(),
    description: "Windows build box".to_string(),
    machine: "desk-1".to_string(),
    global_shell: false,
    environment: EnvironmentConfig::default(),
    sigil: "wss://dsh.example.com/sigil".to_string(),
    public_key: Some(
      PublicKey::parse("ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        .expect("valid public key"),
    ),
    private_key: Some(
      PrivateKey::parse("ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        .expect("valid private key"),
    ),
    shells: ShellConfig::default(),
    mcp: McpConfig::default(),
    streams: StreamsConfig::default(),
    source: std::path::PathBuf::new(),
    node_mcp: Vec::new(),
  }
}

#[test]
fn toml_round_trips() {
  let config = sample();
  let text = config.to_toml().expect("encodes");
  assert!(text.contains("node_id = \"8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f\""));
  assert!(text.contains(
    "public_key = \"ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a\""
  ));
  assert!(text.contains(
    "private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\""
  ));
  assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
}

#[test]
fn description_round_trips_and_is_omitted_when_empty() {
  let mut config = sample();
  let text = config.to_toml().expect("encodes");
  assert!(text.contains("description = \"Windows build box\""));
  assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);

  config.description = String::new();
  let text = config.to_toml().expect("encodes");
  assert!(
    !text.contains("description"),
    "an absent description must not appear in the file: {text}"
  );
  let reloaded = toml::from_str::<Config>(&text).expect("decodes");
  assert!(reloaded.description.is_empty());
  assert_eq!(reloaded, config);
}

#[test]
fn description_is_bounded_by_the_wire_limit() {
  let mut config = sample();

  // The bound counts bytes, not characters, so 2048 two-byte characters
  // already fill it exactly.
  config.description = "ü".repeat(MAX_DESCRIPTION_BYTES / 2);
  assert_eq!(config.description.len(), MAX_DESCRIPTION_BYTES);
  config.validate().expect("4096 bytes is still legal");

  config.description.push('x');
  assert_eq!(config.description.len(), MAX_DESCRIPTION_BYTES + 1);
  let error = config.validate().expect_err("4097 bytes is over the limit");
  assert!(matches!(&error, ConfigError::BadDescription(_)));
  assert_eq!(
    error.to_string(),
    "invalid description: must be at most 4096 bytes, found 4097"
  );
}

#[test]
fn a_nul_in_the_description_is_a_config_error() {
  let mut config = sample();
  config.description = "build\0box".to_string();
  let error = config.validate().expect_err("a NUL cannot cross the wire");
  assert!(matches!(&error, ConfigError::BadDescription(_)));
  assert_eq!(
    error.to_string(),
    "invalid description: must not contain a NUL byte"
  );
}

/// `global_shell` is a plain node default: absent means "workspaces only",
/// and a config that spells it out round-trips.
#[test]
fn global_shell_defaults_to_off_and_round_trips_when_set() {
  let mut config = sample();
  assert!(
    !config.global_shell,
    "a shell outside every workspace is off unless the operator asks"
  );
  assert!(
    !config.to_toml().expect("encodes").contains("global_shell"),
    "the default must not appear in the file"
  );
  let loaded: Config = toml::from_str("name = \"win-box\"\nsigil = \"wss://x/sigil\"\n")
    .expect("an older config loads");
  assert!(!loaded.global_shell);

  config.global_shell = true;
  let text = config.to_toml().expect("encodes");
  assert!(text.contains("global_shell = true"), "{text}");
  assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
}

/// The parser refuses anything this build does not declare, in either shape a
/// declaration can take: a scalar key and a table. That is what makes a
/// contract the node no longer honours an error the operator sees, instead of
/// a silently ignored line.
#[test]
fn undeclared_keys_and_tables_are_refused() {
  let header = "name = \"win-box\"\nsigil = \"wss://dsh.example.com/sigil\"\n";
  for section in ["undeclared = true\n", "[undeclared]\nvalue = 1\n"] {
    let path = write_sample(&format!("{header}{section}"));
    let error = Config::load(&path).expect_err("must not load");
    assert!(
      matches!(error, ConfigError::Parse { .. }),
      "{section}: {error}"
    );
  }
  Config::load(&write_sample(header)).expect("the declared shape still loads");
}

#[test]
fn shell_overrides_round_trip_and_are_omitted_when_empty() {
  let mut config = sample();
  assert!(
    !config.to_toml().expect("encodes").contains("shells"),
    "no override must not add a table"
  );

  config.shells = ShellConfig {
    bash: Some("/bin/bash".to_string()),
    pwsh: Some("/opt/microsoft/powershell/7/pwsh".to_string()),
    ..ShellConfig::default()
  };
  let text = config.to_toml().expect("encodes");
  assert!(text.contains("[shells]"));
  assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
}

/// Every shipped node sample must load with this build's schema. The
/// placeholders keep them out of `validate` (a name of `{{ node_name }}` is
/// not a legal node name), so this checks exactly what an operator hits when
/// they save a sample unchanged: the file is TOML this config understands.
#[test]
fn every_node_sample_parses_with_this_schema() {
  let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../samples/weaved");
  let mut checked = 0;
  for entry in std::fs::read_dir(&dir).expect("samples directory") {
    let path = entry.expect("entry").path();
    if path.extension().and_then(|ext| ext.to_str()) != Some("toml") {
      continue;
    }
    let text = std::fs::read_to_string(&path).expect("read sample");
    toml::from_str::<Config>(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    checked += 1;
  }
  assert!(
    checked >= 6,
    "the samples directory must be covered: {checked}"
  );
}

#[test]
fn a_relative_shell_path_is_a_config_error() {
  let mut config = sample();
  config.shells = ShellConfig {
    bash: Some("bin/bash".to_string()),
    ..ShellConfig::default()
  };
  assert!(matches!(
      config.validate(),
      Err(ConfigError::BadShell { shell, .. }) if shell == "bash"
  ));

  config.shells = ShellConfig {
    pwsh: Some(String::new()),
    ..ShellConfig::default()
  };
  assert!(matches!(
      config.validate(),
      Err(ConfigError::BadShell { shell, .. }) if shell == "pwsh"
  ));
}

#[test]
fn mcp_idle_reclamation_defaults_to_fifteen_minutes_and_is_bounded() {
  let mut config = sample();
  assert_eq!(config.mcp.idle_ms, McpConfig::DEFAULT_IDLE_MS);
  assert!(
    !config.to_toml().expect("encodes").contains("[mcp]"),
    "the default table is omitted"
  );

  config.mcp = McpConfig {
    idle_ms: 0,
    ..McpConfig::default()
  };
  let text = config.to_toml().expect("encodes");
  assert!(text.contains("[mcp]"));
  assert!(text.contains("idle_ms = 0"));
  assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
  config
    .validate()
    .expect("zero explicitly disables reclamation");

  // A day is the longest threshold a node accepts.
  config.mcp = McpConfig {
    idle_ms: McpConfig::MAX_IDLE_MS,
    ..McpConfig::default()
  };
  config.validate().expect("a day is still legal");

  config.mcp = McpConfig {
    idle_ms: McpConfig::MAX_IDLE_MS + 1,
    ..McpConfig::default()
  };
  let error = config
    .validate()
    .expect_err("a longer threshold is refused");
  assert!(matches!(error, ConfigError::BadMcpIdle(value) if value == 86_400_001));
  assert_eq!(
    error.to_string(),
    "invalid mcp.idle_ms 86400001: expected 0 (off) or 1..=86400000 milliseconds"
  );
}

/// The shape a config written before shells existed has: no table at all.
#[test]
fn a_config_without_a_shell_table_loads_with_the_platform_defaults() {
  let dir = test_support::temp_dir("config-no-shells");
  let path = dir.join("weaved.toml");
  let text = concat!(
    "node_id = \"8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f\"\n",
    "name = \"win-box\"\n",
    "sigil = \"wss://dsh.example.com/sigil\"\n",
    "public_key = \"ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a\"\n",
    "private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\"\n",
  );
  std::fs::write(&path, text).expect("writes");
  let config = Config::load(&path).expect("an older config still loads");
  assert!(config.shells.is_empty());
  assert!(
    config.description.is_empty(),
    "a config without a description loads with none"
  );
}

/// The current shape: the operator's declaration alone. The node's identity
/// lives in the state directory, so these fields are absent and the config
/// still loads and validates.
#[test]
fn a_config_without_identity_fields_loads() {
  let dir = test_support::temp_dir("config-no-identity");
  let path = dir.join("weaved.toml");
  let text = concat!(
    "name = \"win-box\"\n",
    "sigil = \"wss://dsh.example.com/sigil\"\n",
  );
  std::fs::write(&path, text).expect("writes");

  let config = Config::load(&path).expect("a keyless config loads");
  config.validate().expect("a keyless config is valid");
  assert_eq!(config.node_id, None);
  assert_eq!(config.public_key, None);
  assert_eq!(config.private_key, None);
  assert!(
    config.legacy_identity().is_none(),
    "an absent identity is not a compatibility input"
  );

  // And it is written back without inventing any identity field.
  let encoded = config.to_toml().expect("encodes");
  for field in ["node_id", "public_key", "private_key"] {
    assert!(
      !encoded.contains(field),
      "{field} must not appear in a keyless config: {encoded}"
    );
  }
  // `source` records where the config was read from; it is not part of the
  // file's shape, so it is carried over rather than compared.
  let mut decoded: Config = toml::from_str(&encoded).expect("decodes");
  decoded.source = config.source.clone();
  assert_eq!(decoded, config);
}

#[test]
fn a_legacy_config_keeps_its_identity_fields_readable() {
  let config = sample();
  let legacy = config.legacy_identity().expect("identity fields present");
  assert_eq!(
    legacy.node_id.as_deref(),
    Some(config.node_id.as_deref().unwrap())
  );
  assert_eq!(legacy.public_key, config.public_key);
  assert_eq!(legacy.private_key, config.private_key);

  let text = config.to_toml().expect("encodes");
  assert!(text.contains("node_id = "));
  assert!(text.contains("public_key = "));
  assert!(text.contains("private_key = "));
  let mut loaded = Config::load(&write_sample(&text)).expect("loads");
  loaded.source = config.source.clone();
  assert_eq!(loaded, config);
}

#[test]
fn a_partial_legacy_identity_is_still_a_config_that_loads() {
  // Rejecting a half identity is the identity loader's job: it can say
  // where the keys should live. The config itself only refuses a bad UUID.
  let dir = test_support::temp_dir("config-partial-identity");
  let path = dir.join("weaved.toml");
  std::fs::write(
    &path,
    concat!(
      "name = \"win-box\"\n",
      "sigil = \"wss://dsh.example.com/sigil\"\n",
      "public_key = \"ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a\"\n",
    ),
  )
  .expect("writes");
  let config = Config::load(&path).expect("loads");
  let legacy = config
    .legacy_identity()
    .expect("the key is a compatibility input");
  assert!(legacy.private_key.is_none());
  assert!(legacy.node_id.is_none());
}

#[test]
fn invalid_values_are_rejected_on_load() {
  let dir = test_support::temp_dir("config-invalid");
  let path = dir.join("weaved.toml");

  let mut config = sample();
  config.node_id = Some("not-a-uuid".to_string());
  std::fs::write(&path, config.to_toml().expect("encodes")).expect("writes");
  assert!(matches!(
    Config::load(&path),
    Err(ConfigError::BadNodeId(_))
  ));

  let mut config = sample();
  config.name = "Win Box".to_string();
  std::fs::write(&path, config.to_toml().expect("encodes")).expect("writes");
  assert!(matches!(Config::load(&path), Err(ConfigError::Name(_))));
}

#[test]
fn parse_errors_do_not_echo_the_document() {
  let dir = test_support::temp_dir("config-parse-secret");
  let path = dir.join("weaved.toml");
  let broken = [
    "node_id = ",
    "private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\"",
  ]
  .join("\n");
  std::fs::write(&path, broken).expect("writes");
  let error = Config::load(&path).expect_err("invalid TOML");
  let message = error.to_string();
  assert!(matches!(error, ConfigError::Parse { .. }));
  assert!(
    !message.contains("9d61b19d"),
    "parse errors must not echo the document: {message}"
  );
}

#[test]
fn missing_file_is_a_read_error() {
  let dir = test_support::temp_dir("config-missing");
  let error = Config::load(&dir.join("absent.toml")).expect_err("missing file");
  assert!(matches!(error, ConfigError::Read { .. }));
}

#[test]
fn debug_output_never_contains_the_private_key() {
  let debug = format!("{:?}", sample());
  assert!(debug.contains("redacted"));
  assert!(!debug.contains("9d61b19d"));
}

/// A node MCP entry is the same declaration a `.mcp.json` holds: one schema, one
/// parser, one set of rules, and a `cwd` rooted at the config file that declares
/// it.
#[test]
fn node_mcp_servers_use_the_workspace_entry_rules() {
  let dir = test_support::temp_dir("config-node-mcp");
  let path = dir.join("weaved.toml");
  std::fs::write(
    &path,
    concat!(
      "name = \"win-box\"\n",
      "sigil = \"wss://dsh.example.com/sigil\"\n",
      "\n[mcp]\n",
      "idle_ms = 60000\n",
      "\n[mcp.servers.git]\n",
      "command = \"uvx\"\n",
      "args = [\"mcp-server-git\", \"--repository\", \".\"]\n",
      "cwd = \"repos/proj\"\n",
      "env = { GIT_AUTHOR_NAME = \"${GIT_AUTHOR_NAME}\" }\n",
      "\n[mcp.servers.off]\n",
      "command = \"never-run\"\n",
      "enabled = false\n",
    ),
  )
  .expect("writes");

  let config = Config::load(&path).expect("loads");
  assert_eq!(
    config.mcp.idle_ms, 60_000,
    "idle_ms still applies to workspaces"
  );
  let names: Vec<&str> = config
    .node_mcp
    .iter()
    .map(|server| server.name.as_str())
    .collect();
  assert_eq!(names, ["git", "off"], "name order, like a workspace");
  let git = &config.node_mcp[0];
  assert_eq!(git.command, "uvx");
  assert_eq!(git.args, ["mcp-server-git", "--repository", "."]);
  assert_eq!(
    git.env["GIT_AUTHOR_NAME"], "${GIT_AUTHOR_NAME}",
    "expansion stays a start-time concern, exactly as in a workspace"
  );
  assert!(git.enabled);
  // A relative `cwd` resolves against the config file's own directory.
  let root = config.source.parent().expect("the config's directory");
  assert_eq!(git.directory(root), dir.join("repos/proj"));
  assert!(
    !config.node_mcp[1].enabled,
    "a disabled entry is listed, not run"
  );
}

#[test]
fn a_node_entry_outside_the_workspace_schema_is_a_config_error() {
  for (label, entry) in [
    ("empty command", "[mcp.servers.git]\ncommand = \"\"\n"),
    ("no command", "[mcp.servers.git]\nargs = []\n"),
    (
      "non-string argument",
      "[mcp.servers.git]\ncommand = \"git\"\nargs = [1]\n",
    ),
    (
      "unusable name",
      "[mcp.servers.\"Git Server\"]\ncommand = \"git\"\n",
    ),
  ] {
    let dir = test_support::temp_dir("config-node-mcp-invalid");
    let path = dir.join("weaved.toml");
    std::fs::write(
      &path,
      format!("name = \"win-box\"\nsigil = \"wss://dsh.example.com/sigil\"\n\n{entry}"),
    )
    .expect("writes");
    let error = Config::load(&path).expect_err(label);
    assert!(
      matches!(error, ConfigError::BadNodeMcp(_)),
      "{label} must be a node MCP config error: {error:?}"
    );
    let message = error.to_string();
    assert!(
      message.contains("git") || message.contains("Git Server"),
      "{label} names the entry: {message}"
    );
  }
}

#[test]
fn network_config_diagnostics_do_not_print_endpoint_or_credentials() {
  let text = concat!(
    "name = 'box'\nsigil = 'wss://dsh.example.com/sigil'\n",
    "[mcp.servers.docs]\ntype = 'http'\n",
    "url = 'https://private.example.org/service'\n",
    "headers = { Authorization = 'Bearer ${SECRET_REFERENCE}' }\n",
  );
  let config = Config::load(&write_sample(text)).expect("valid network server");
  let diagnostic = format!("{config:?}");
  assert!(!diagnostic.contains("private.example.org"));
  assert!(!diagnostic.contains("SECRET_REFERENCE"));
  assert!(
    config
      .to_toml()
      .expect("round trip")
      .contains("${SECRET_REFERENCE}")
  );
}
#[test]
fn a_node_table_round_trips_and_reloads_from_its_file() {
  let mut config = sample();
  let cwd = if cfg!(windows) {
    "C:/srv/repo"
  } else {
    "/srv/repo"
  };
  config.mcp.servers = toml::from_str(&format!(
    "[git]\ncommand = \"uvx\"\nargs = [\"mcp-server-git\"]\ncwd = {cwd:?}\n"
  ))
  .expect("an entry table");

  let text = config.to_toml().expect("encodes");
  assert!(text.contains("[mcp.servers.git]"), "{text}");
  let path = write_sample(&text);
  let loaded = Config::load(&path).expect("loads back");
  assert_eq!(
    loaded.node_mcp,
    Config::load(&path).expect("loads again").node_mcp
  );
  assert_eq!(loaded.node_mcp[0].command, "uvx");
  assert_eq!(
    loaded.node_mcp[0].cwd.as_deref(),
    Some(cwd),
    "an absolute cwd stays absolute"
  );

  // `mcp.reload` without a workspace re-reads exactly this table.
  assert_eq!(
    Config::node_mcp_from_file(&path).expect("re-reads"),
    loaded.node_mcp
  );
}

#[test]
fn a_node_table_that_cannot_be_read_is_a_reload_error() {
  let dir = test_support::temp_dir("config-node-mcp-reload");
  let missing = dir.join("absent.toml");
  let error = Config::node_mcp_from_file(&missing).expect_err("a missing file");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::REASON_CONFIG_UNREADABLE)
  );

  let broken = dir.join("broken.toml");
  std::fs::write(&broken, "[mcp.servers.git\ncommand = \"git\"\n").expect("writes");
  let error = Config::node_mcp_from_file(&broken).expect_err("broken TOML");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::REASON_CONFIG_INVALID)
  );

  // A file without the table is a node with no resident servers, not a failure.
  let empty = dir.join("empty.toml");
  std::fs::write(&empty, "name = \"win-box\"\n").expect("writes");
  assert!(
    Config::node_mcp_from_file(&empty)
      .expect("no table")
      .is_empty()
  );
}

#[test]
fn environment_defaults_to_native_and_selects_one_exclusive_source() {
  let config = sample();
  assert_eq!(
    config.environment.source().expect("default source"),
    EnvironmentSource::Native
  );
  assert!(!config.environment.direnv);
  assert!(!config.environment.mise);

  let mise = if cfg!(windows) {
    "C:/opt/mise"
  } else {
    "/opt/mise"
  };
  let text = format!(
    "name = \"box\"\nsigil = \"wss://x/sigil\"\n[environment]\nmise = true\nmise_bin = {mise:?}\nmise_timeout_ms = 12000\n",
  );
  let loaded = Config::load(&write_sample(&text)).expect("mise config");
  assert_eq!(
    loaded.environment.source().expect("mise source"),
    EnvironmentSource::Mise
  );
  assert_eq!(
    loaded.environment.timeout_ms(EnvironmentSource::Mise),
    12_000
  );
  assert_eq!(loaded.environment.bin(EnvironmentSource::Mise), Some(mise));

  let direnv = Config::load(&write_sample(concat!(
    "name = \"box\"\nsigil = \"wss://x/sigil\"\n",
    "[environment]\ndirenv = true\n",
  )))
  .expect("direnv config");
  assert_eq!(
    direnv.environment.source().expect("direnv source"),
    EnvironmentSource::Direnv
  );
  let round_trip =
    Config::load(&write_sample(&direnv.to_toml().expect("encodes"))).expect("round trips");
  assert_eq!(round_trip.environment, direnv.environment);
}

#[test]
fn enabling_both_environment_managers_is_a_config_error() {
  let error = Config::load(&write_sample(concat!(
    "name = \"box\"\nsigil = \"wss://x/sigil\"\n",
    "[environment]\ndirenv = true\nmise = true\n",
  )))
  .expect_err("two sources are not exclusive");
  assert!(matches!(error, ConfigError::ConflictingEnvironment));
  assert!(error.to_string().contains("only one"));
}

#[test]
fn mise_bin_and_timeout_use_the_same_bounds_as_direnv() {
  let mut config = sample();
  config.environment.mise = true;
  config.environment.mise_bin = Some("relative/mise".to_string());
  assert!(matches!(
    config.validate().expect_err("relative bin"),
    ConfigError::BadMiseBin(_)
  ));
  config.environment.mise_bin = Some(
    if cfg!(windows) {
      "C:/opt/mise"
    } else {
      "/opt/mise"
    }
    .to_string(),
  );
  config.environment.mise_timeout_ms = 0;
  assert!(matches!(
    config.validate().expect_err("zero timeout"),
    ConfigError::BadMiseTimeout(0)
  ));
  config.environment.mise_timeout_ms = MAX_ENVIRONMENT_TIMEOUT_MS + 1;
  assert!(matches!(
    config.validate().expect_err("over bound"),
    ConfigError::BadMiseTimeout(_)
  ));
  config.environment.mise_timeout_ms = MAX_ENVIRONMENT_TIMEOUT_MS;
  config.validate().expect("bounds are inclusive");
}
