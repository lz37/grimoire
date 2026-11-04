//! On-disk config: the operator's declaration of one node — its name, plugin
//! URL, and the optional policy the node applies to itself.
//!
//! ```toml
//! name = "win-box"
//! sigil = "wss://dsh.example.com/sigil"
//!
//! description = "Windows build box"              # optional, at most 4096 bytes
//! deny_roots = ["/srv/private"]                  # optional, refused as an entry point
//!
//! [protect]                                      # optional; enforcement is on
//! enforce = false                                # the dangerous switch
//!
//! [shells]                                       # optional, platform defaults
//! bash = "/bin/bash"
//! pwsh = "/opt/microsoft/powershell/7/pwsh"
//! ```
//!
//! No section is required: a config written before they existed loads with no
//! description and the platform defaults (`/bin/bash` on Unix, `pwsh.exe` on
//! Windows).
//!
//! Nothing here is written by weaved. The node's identity — `node_id` and the
//! key pair — lives in `<state-dir>/identity.toml` (0600) instead, so this file
//! can be a read-only mount. The three identity fields are still *read* when a
//! config written before that split supplies them; [`Config::legacy_identity`]
//! hands them to the identity loader, which moves them into the state directory
//! once and only prints a warning on that first run.

use std::path::Path;

use serde::{Deserialize, Serialize};
use sigil_protocol::{
    MAX_DESCRIPTION_BYTES, NodeNameError, PrivateKey, PublicKey, ShellKind, validate_node_name,
};

use crate::sandbox::{EnvironmentConfig, Isolation, SandboxConfig};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    /// Identity fields: read as a compatibility input and never required.
    ///
    /// A config without them is the current shape, because the node's identity
    /// lives in `<state-dir>/identity.toml`. A config that still carries them is
    /// what `weaved init` wrote before that split; the loader moves them into the
    /// state directory on the first start and ignores them afterwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub name: String,
    /// Operator-written prose about this machine, advertised in `hello` and
    /// readable as `res://node/<name>/description` while the node is offline.
    /// Empty means "no description", which is also the field's default, so a
    /// config written before descriptions existed keeps loading.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Human-facing machine grouping. It never appears in an address or a tool
    /// argument and never participates in routing or authorization.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine: String,
    /// Where this node already runs. This is a report, not a permission check.
    #[serde(default)]
    pub isolation: Isolation,
    #[serde(default)]
    pub sandbox: SandboxConfig,
    #[serde(default)]
    pub environment: EnvironmentConfig,
    pub sigil: String,
    /// The legacy half of the key pair; see [`Config::legacy_identity`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<PublicKey>,
    /// The legacy half of the key pair; see [`Config::legacy_identity`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key: Option<PrivateKey>,
    /// Absolute target paths `fs.stat`/`fs.read` must refuse. Empty by default;
    /// matched against the canonical path, so a symlink cannot slip past.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny_roots: Vec<String>,
    /// Explicit shell binaries. Omitted entirely means the platform defaults
    /// (`/bin/bash` on Unix, `pwsh.exe` on Windows), which is why a config
    /// written before shells existed keeps working unchanged.
    #[serde(default, skip_serializing_if = "ShellConfig::is_empty")]
    pub shells: ShellConfig,
    /// `[mcp]`: how long the node may leave an MCP server unused before ending
    /// it. Omitted means `idle_ms = 0`, which never reclaims anything.
    #[serde(default, skip_serializing_if = "McpConfig::is_empty")]
    pub mcp: McpConfig,
    /// `[protect]`: whether this node enforces the built-in protection list.
    /// Omitted means it does. Only this file can say otherwise; a workspace
    /// carries no such switch.
    #[serde(default, skip_serializing_if = "ProtectConfig::is_empty")]
    pub protect: ProtectConfig,
}

/// Lifecycle policy for the MCP servers workspaces start.
///
/// ```toml
/// [mcp]
/// idle_ms = 900000    # 15 minutes; 0 (the default) never reclaims
/// ```
///
/// Reclamation is opt-in because an MCP server is started deliberately: ending
/// one is a permission the operator grants, not a default. `mcp.start` starts a
/// reclaimed server again, and a call that lands after the reclaim answers
/// `mcp_unavailable` with `data.reason: "idle_stopped"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpConfig {
    #[serde(default, skip_serializing_if = "is_disabled")]
    pub idle_ms: u64,
}

impl McpConfig {
    /// Longest threshold the node accepts, in milliseconds. A typo must not park
    /// reclamation a year out.
    pub const MAX_IDLE_MS: u64 = 86_400_000;

    /// True when nothing is configured, so the table can be left out of the file.
    pub fn is_empty(&self) -> bool {
        self.idle_ms == 0
    }
}

fn is_disabled(idle_ms: &u64) -> bool {
    *idle_ms == 0
}

/// Whether this node enforces the built-in protection list.
///
/// ```toml
/// [protect]
/// enforce = false    # the dangerous switch; omitting the table enforces
/// ```
///
/// The list itself is compiled in and cannot be extended or trimmed from a
/// workspace: `.weaved.toml` has no such table, so a workspace file can never
/// reach this switch. Turning enforcement off is a node-level decision that
/// covers every place the list is applied — the `fs.*` refusal, the read-only
/// overlay and empty mounts a sandboxed child sees, and the state-directory
/// protection — because half an enforcement is not a policy anyone can reason
/// about. With the switch off a protected write is an ordinary write: no
/// refusal, hence no request and no `reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtectConfig {
    /// `true` (the default) refuses protected writes; `false` is the switch that
    /// turns the whole list off for this node.
    #[serde(default = "enforced_by_default", skip_serializing_if = "is_enforced")]
    pub enforce: bool,
}

impl Default for ProtectConfig {
    fn default() -> Self {
        Self { enforce: true }
    }
}

impl ProtectConfig {
    /// True when nothing is configured, so the table can be left out of the file.
    pub fn is_empty(&self) -> bool {
        self.enforce
    }
}

/// An absent `enforce` means the list is on: a file that never heard of this
/// switch must not read as "protection disabled".
const fn enforced_by_default() -> bool {
    true
}

fn is_enforced(value: &bool) -> bool {
    *value
}

/// The identity fields a config may still carry from before the state-directory
/// split. All three are optional because any subset of them is a shape an older
/// file can have; the loader decides what it can honour.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LegacyIdentity {
    pub node_id: Option<String>,
    pub public_key: Option<PublicKey>,
    pub private_key: Option<PrivateKey>,
}

/// Which binaries run each shell family. A shell that is configured but missing
/// (or not executable) is advertised as unavailable rather than attempted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShellConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zsh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fish: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pwsh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<String>,
}

impl ShellConfig {
    /// True when the table carries no override, so it can be left out of the file.
    pub fn is_empty(&self) -> bool {
        self.bash.is_none()
            && self.sh.is_none()
            && self.zsh.is_none()
            && self.fish.is_none()
            && self.pwsh.is_none()
            && self.cmd.is_none()
    }

    pub fn get(&self, shell: ShellKind) -> Option<&str> {
        match shell {
            ShellKind::Bash => self.bash.as_deref(),
            ShellKind::Sh => self.sh.as_deref(),
            ShellKind::Zsh => self.zsh.as_deref(),
            ShellKind::Fish => self.fish.as_deref(),
            ShellKind::Pwsh => self.pwsh.as_deref(),
            ShellKind::Cmd => self.cmd.as_deref(),
        }
    }

    pub fn paths(&self) -> Vec<(&'static str, Option<&str>)> {
        ShellKind::ALL
            .into_iter()
            .map(|shell| (shell.as_str(), self.get(shell)))
            .collect()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        source: std::io::Error,
    },
    // The parser's own rendering echoes the offending document lines, which can
    // include the private key; only its bare message is retained.
    #[error("cannot parse {path}: {reason}")]
    Parse { path: String, reason: String },
    #[error("cannot encode config: {0}")]
    Encode(#[from] toml::ser::Error),
    #[error("node_id {0:?} is not a UUID")]
    BadNodeId(String),
    #[error("invalid deny root {0:?}: expected an absolute target path")]
    BadDenyRoot(String),
    #[error("invalid {shell} shell path {path:?}: expected an absolute path")]
    BadShell { shell: String, path: String },
    #[error("invalid description: {0}")]
    BadDescription(String),
    #[error("invalid machine name: {0}")]
    BadMachine(String),
    #[error("invalid sandbox path for {field}: {path:?}")]
    BadSandboxPath { field: String, path: String },
    #[error("invalid sandbox workspace root {0:?}: expected an absolute target path")]
    BadWorkspaceRoot(String),
    #[error("invalid sandbox shell policy: {0}")]
    BadSandboxShell(String),
    #[error("invalid direnv executable {0:?}: expected an absolute path")]
    BadDirenvBin(String),
    #[error("invalid direnv timeout {0}: expected 1..=300000 milliseconds")]
    BadDirenvTimeout(u64),
    #[error("invalid mcp.idle_ms {0}: expected 0 (off) or 1..=86400000 milliseconds")]
    BadMcpIdle(u64),
    #[error("invalid node name: {0}")]
    Name(#[from] NodeNameError),
}

impl Config {
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: display(path),
            source,
        })?;
        let config: Config = toml::from_str(&text).map_err(|source| ConfigError::Parse {
            path: display(path),
            reason: source.message().to_string(),
        })?;
        config.validate()?;
        Ok(config)
    }

    /// Reject values the wire contract cannot carry, before any connection.
    ///
    /// The identity fields are optional; a config that carries a `node_id` still
    /// has to carry a UUID, because it is handed to the identity loader and that
    /// value becomes the node's wire identity.
    pub fn validate(&self) -> Result<(), ConfigError> {
        if let Some(node_id) = &self.node_id {
            uuid::Uuid::parse_str(node_id).map_err(|_| ConfigError::BadNodeId(node_id.clone()))?;
        }
        validate_node_name(&self.name)?;
        validate_description(&self.description)?;
        if self.machine.contains('\0') {
            return Err(ConfigError::BadMachine(
                "must not contain a NUL byte".to_string(),
            ));
        }
        validate_sandbox(&self.sandbox)?;
        validate_environment(&self.environment)?;
        validate_mcp(&self.mcp)?;
        // A relative deny root would be resolved against the process working
        // directory and silently protect nothing, so it is a config error.
        for root in &self.deny_roots {
            if root.is_empty() || !Path::new(root).is_absolute() {
                return Err(ConfigError::BadDenyRoot(root.clone()));
            }
        }
        // A relative shell path would be resolved against the daemon's working
        // directory, which is not something the operator can reason about.
        for (shell, path) in self.shells.paths() {
            if let Some(path) = path
                && (path.is_empty() || !Path::new(path).is_absolute())
            {
                return Err(ConfigError::BadShell {
                    shell: shell.to_string(),
                    path: path.to_string(),
                });
            }
        }
        Ok(())
    }

    pub fn to_toml(&self) -> Result<String, ConfigError> {
        Ok(toml::to_string(self)?)
    }

    /// The identity fields this config still carries, or `None` when it carries
    /// none of them (the current shape).
    ///
    /// The result is a compatibility input, not a decision: the identity loader
    /// uses it only when the state directory holds no identity yet, and it never
    /// overwrites one that already exists.
    pub fn legacy_identity(&self) -> Option<LegacyIdentity> {
        let legacy = LegacyIdentity {
            node_id: self.node_id.clone(),
            public_key: self.public_key.clone(),
            private_key: self.private_key.clone(),
        };
        (legacy.node_id.is_some() || legacy.public_key.is_some() || legacy.private_key.is_some())
            .then_some(legacy)
    }
}

/// `idle_ms = 0` disables reclamation, which is the default; every other value
/// is a real threshold, bounded so a typo cannot outlive the process.
fn validate_mcp(mcp: &McpConfig) -> Result<(), ConfigError> {
    if mcp.idle_ms > McpConfig::MAX_IDLE_MS {
        return Err(ConfigError::BadMcpIdle(mcp.idle_ms));
    }
    Ok(())
}

fn validate_environment(environment: &EnvironmentConfig) -> Result<(), ConfigError> {
    if let Some(bin) = &environment.direnv_bin
        && (bin.is_empty() || bin.contains('\0') || !Path::new(bin).is_absolute())
    {
        return Err(ConfigError::BadDirenvBin(bin.clone()));
    }
    if environment.direnv_timeout_ms == 0
        || environment.direnv_timeout_ms > crate::sandbox::MAX_ENVIRONMENT_TIMEOUT_MS
    {
        return Err(ConfigError::BadDirenvTimeout(environment.direnv_timeout_ms));
    }
    Ok(())
}

/// Sandbox paths are absolute target paths. They are not expanded here: node
/// config is written by the operator for this machine, while workspace files
/// may use `$HOME` and are expanded at open time.
fn validate_sandbox(sandbox: &SandboxConfig) -> Result<(), ConfigError> {
    let check = |field: &str, raw: &str| -> Result<(), ConfigError> {
        if raw.is_empty() || raw.contains('\0') || !Path::new(raw).is_absolute() {
            return Err(ConfigError::BadSandboxPath {
                field: field.to_string(),
                path: raw.to_string(),
            });
        }
        Ok(())
    };
    for path in &sandbox.read {
        check("sandbox.read", path)?;
    }
    for path in &sandbox.write {
        check("sandbox.write", path)?;
    }
    for (root, ceiling) in &sandbox.workspaces {
        if root.is_empty() || root.contains('\0') || !Path::new(root).is_absolute() {
            return Err(ConfigError::BadWorkspaceRoot(root.clone()));
        }
        for path in ceiling.read.iter().flatten() {
            check("sandbox.workspaces.read", path)?;
        }
        for path in ceiling.write.iter().flatten() {
            check("sandbox.workspaces.write", path)?;
        }
        if let Some(spec) = &ceiling.shell {
            spec.families(ShellKind::Bash, None)
                .map_err(ConfigError::BadSandboxShell)?;
        }
    }
    Ok(())
}

/// A description is a `String`, so it is already valid UTF-8; what it can still
/// get wrong is the wire bound and a NUL byte, which no consumer can render.
fn validate_description(description: &str) -> Result<(), ConfigError> {
    if description.contains('\0') {
        return Err(ConfigError::BadDescription(
            "must not contain a NUL byte".to_string(),
        ));
    }
    let bytes = description.len();
    if bytes > MAX_DESCRIPTION_BYTES {
        return Err(ConfigError::BadDescription(format!(
            "must be at most {MAX_DESCRIPTION_BYTES} bytes, found {bytes}"
        )));
    }
    Ok(())
}

fn display(path: &Path) -> String {
    path.display().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support;
    use sigil_protocol::{PrivateKey, PublicKey};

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
            isolation: Isolation::None,
            sandbox: SandboxConfig::default(),
            environment: EnvironmentConfig::default(),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            public_key: Some(
                PublicKey::parse(
                    "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
                )
                .expect("valid public key"),
            ),
            private_key: Some(
                PrivateKey::parse(
                    "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
                )
                .expect("valid private key"),
            ),
            deny_roots: Vec::new(),
            shells: ShellConfig::default(),
            mcp: McpConfig::default(),
            protect: ProtectConfig::default(),
        }
    }

    #[test]
    fn toml_round_trips() {
        let config = sample();
        let text = config.to_toml().expect("encodes");
        assert!(text.contains("node_id = \"8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f\""));
        assert!(text.contains("public_key = \"ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a\""));
        assert!(text.contains("private_key = \"ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60\""));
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

    #[test]
    fn deny_roots_round_trip_and_are_omitted_when_empty() {
        let mut config = sample();
        assert!(
            !config.to_toml().expect("encodes").contains("deny_roots"),
            "an empty deny list must not appear in the file"
        );

        config.deny_roots = vec!["/srv/private".to_string()];
        let text = config.to_toml().expect("encodes");
        assert!(text.contains("deny_roots"));
        assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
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
    fn mcp_idle_reclamation_is_opt_in_and_bounded() {
        let mut config = sample();
        assert!(
            !config.to_toml().expect("encodes").contains("[mcp]"),
            "reclamation is off unless the operator asks for it"
        );

        config.mcp = McpConfig { idle_ms: 900_000 };
        let text = config.to_toml().expect("encodes");
        assert!(text.contains("[mcp]"));
        assert!(text.contains("idle_ms = 900000"));
        assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
        config.validate().expect("15 minutes is a legal threshold");

        // A day is the longest threshold a node accepts.
        config.mcp = McpConfig {
            idle_ms: McpConfig::MAX_IDLE_MS,
        };
        config.validate().expect("a day is still legal");

        config.mcp = McpConfig {
            idle_ms: McpConfig::MAX_IDLE_MS + 1,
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

    #[test]
    fn the_protection_switch_defaults_on_and_is_omitted_when_on() {
        let mut config = sample();
        assert!(
            config.protect.enforce,
            "protection is on unless a node says otherwise"
        );
        assert!(
            !config.to_toml().expect("encodes").contains("[protect]"),
            "the default must not appear in the file"
        );

        // A config written before the switch existed, and one that spells the
        // default out, both keep the list on.
        for text in [
            "name = \"win-box\"\nsigil = \"wss://dsh.example.com/sigil\"\n",
            "name = \"win-box\"\nsigil = \"wss://dsh.example.com/sigil\"\n[protect]\nenforce = true\n",
        ] {
            let loaded = toml::from_str::<Config>(text).expect("decodes");
            assert!(loaded.protect.enforce);
            assert_eq!(loaded.protect, ProtectConfig::default());
            assert!(loaded.protect.is_empty());
        }

        config.protect = ProtectConfig { enforce: false };
        assert!(!config.protect.is_empty());
        let text = config.to_toml().expect("encodes");
        assert!(text.contains("[protect]"), "{text}");
        assert!(text.contains("enforce = false"), "{text}");
        assert_eq!(toml::from_str::<Config>(&text).expect("decodes"), config);
    }

    #[test]
    fn a_malformed_protection_switch_is_a_config_error() {
        let header = "name = \"win-box\"\nsigil = \"wss://dsh.example.com/sigil\"\n";
        for section in [
            "[protect]\nenforce = \"no\"\n",
            "[protect]\nenforce = 1\n",
            // The switch is a boolean, never a list of extra protected paths.
            "[protect]\nadd = [\"/srv\"]\n",
        ] {
            let path = write_sample(&format!("{header}{section}"));
            let error = Config::load(&path).expect_err("must not load");
            assert!(matches!(error, ConfigError::Parse { .. }), "{error}");
        }

        // The failure has to describe the value, not just "invalid config": the
        // switch is a boolean and the message says so.
        let path = write_sample(&format!("{header}[protect]\nenforce = \"no\"\n"));
        let ConfigError::Parse { reason, .. } = Config::load(&path).expect_err("must not load")
        else {
            panic!("a malformed value is a parse error");
        };
        assert!(reason.contains("expected a boolean"), "{reason}");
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
        assert!(config.deny_roots.is_empty());
        assert!(
            config.description.is_empty(),
            "a config without a description loads with none"
        );
    }

    #[test]
    fn a_relative_deny_root_is_a_config_error() {
        let mut config = sample();
        config.deny_roots = vec!["private".to_string()];
        assert!(matches!(
            config.validate(),
            Err(ConfigError::BadDenyRoot(root)) if root == "private"
        ));

        config.deny_roots = vec![String::new()];
        assert!(matches!(
            config.validate(),
            Err(ConfigError::BadDenyRoot(_))
        ));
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
        assert_eq!(toml::from_str::<Config>(&encoded).expect("decodes"), config);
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
        assert_eq!(Config::load(&write_sample(&text)).expect("loads"), config);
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
}
