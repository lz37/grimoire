//! On-disk config: the operator's declaration of one node — its name, plugin
//! URL, and the shells and environment it can offer.
//!
//! ```toml
//! name = "win-box"
//! sigil = "wss://dsh.example.com/sigil"
//!
//! description = "Windows build box"              # optional, at most 4096 bytes
//! global_shell = true                            # shell outside a workspace
//!
//! [environment]                                  # optional; direnv is off by default
//! direnv = true
//!
//! [shells]                                       # optional, platform defaults
//! bash = "/bin/bash"
//! pwsh = "/opt/microsoft/powershell/7/pwsh"
//!
//! [mcp]                                          # optional; idle reclamation off
//! idle_ms = 900000
//! ```
//!
//! No section is required: a config written before they existed loads with no
//! description and the platform defaults (`/bin/bash` on Unix, `pwsh.exe` on
//! Windows). The node wraps no child process and refuses no ordinary write, so
//! a config that still asks for either is a parse error rather than a silently
//! ignored declaration.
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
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
    /// readable through the node's description fields while it is offline.
    /// Empty means "no description", which is also the field's default, so a
    /// config written before descriptions existed keeps loading.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Human-facing machine grouping. It never appears in an address or a tool
    /// argument and never participates in routing or authorization.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub machine: String,
    /// Whether `shell.*` may run with a workdir outside every open workspace.
    /// `false` refuses such a call with `shell_unavailable`; the node default is
    /// off, so a config written before the field existed keeps the strict rule.
    #[serde(default, skip_serializing_if = "is_false")]
    pub global_shell: bool,
    /// `[environment]`: whether this node may run direnv for a workspace.
    #[serde(default)]
    pub environment: EnvironmentConfig,
    pub sigil: String,
    /// The legacy half of the key pair; see [`Config::legacy_identity`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_key: Option<PublicKey>,
    /// The legacy half of the key pair; see [`Config::legacy_identity`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_key: Option<PrivateKey>,
    /// Explicit shell binaries. Omitted entirely means the platform defaults
    /// (`/bin/bash` on Unix, `pwsh.exe` on Windows), which is why a config
    /// written before shells existed keeps working unchanged.
    #[serde(default, skip_serializing_if = "ShellConfig::is_empty")]
    pub shells: ShellConfig,
    /// `[mcp]`: how long the node may leave an MCP server unused before ending
    /// it. Omitted means `idle_ms = 0`, which never reclaims anything.
    #[serde(default, skip_serializing_if = "McpConfig::is_empty")]
    pub mcp: McpConfig,
    /// `[streams]`: where results are stored, how much of one is kept, and when
    /// they are reclaimed. Omitted entirely means every default below, which is
    /// what makes a config written before results existed keep working.
    #[serde(default, skip_serializing_if = "StreamsConfig::is_empty")]
    pub streams: StreamsConfig,
}

/// How long a stored result lives and how big it may get.
///
/// ```toml
/// [streams]
/// dir = "/var/lib/weaved/streams"   # optional; `<state-dir>/streams` otherwise
/// max_bytes = 16777216              # Y: what one result logically retains
/// compact_at = 33554432             # Yp: the size that triggers one rewrite
/// discard_bytes = 67108864          # D: the size that cancels the command
/// idle_ttl_ms = 3600000             # sliding, from the last read
/// max_lifetime_ms = 86400000        # absolute, from the meta record
/// quota_bytes = 2147483648          # the directory's disk ceiling
/// sweep_interval_ms = 60000          # how often the janitor sweeps
/// ```
///
/// Every field is optional and absent means the documented default, so a
/// `[streams]` table that names one number does not silently reset the rest. The
/// four size thresholds are checked against each other at startup, and a config
/// that could cancel a command it can still store is refused rather than obeyed.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamsConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discard_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_lifetime_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sweep_interval_ms: Option<u64>,
}

impl StreamsConfig {
    /// Whether this table changes anything; when it does not, it is not written.
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }

    /// The limits the store enforces, with every default filled in.
    ///
    /// `compact_at` defaults to twice the retention budget rather than to a fixed
    /// number, so narrowing `max_bytes` narrows the rewrite threshold with it.
    pub fn limits(&self) -> crate::stream::store::Limits {
        use crate::stream::store::{
            DEFAULT_COMPACT_BYTES, DEFAULT_DISCARD_BYTES, DEFAULT_IDLE_TTL, DEFAULT_MAX_LIFETIME,
            DEFAULT_QUOTA_BYTES, DEFAULT_RETAIN_BYTES, DEFAULT_SWEEP_INTERVAL,
        };
        let retain = self.max_bytes.unwrap_or(DEFAULT_RETAIN_BYTES);
        crate::stream::store::Limits {
            retain,
            compact_at: self.compact_at.unwrap_or_else(|| {
                if self.max_bytes.is_some() {
                    retain.saturating_mul(2)
                } else {
                    DEFAULT_COMPACT_BYTES
                }
            }),
            discard: self.discard_bytes.unwrap_or(DEFAULT_DISCARD_BYTES),
            idle_ttl: self
                .idle_ttl_ms
                .map_or(DEFAULT_IDLE_TTL, std::time::Duration::from_millis),
            max_lifetime: self
                .max_lifetime_ms
                .map_or(DEFAULT_MAX_LIFETIME, std::time::Duration::from_millis),
            quota: self.quota_bytes.unwrap_or(DEFAULT_QUOTA_BYTES),
            sweep_interval: self
                .sweep_interval_ms
                .map_or(DEFAULT_SWEEP_INTERVAL, std::time::Duration::from_millis),
        }
    }

    /// The directory results live in: the configured one, or `<state-dir>/streams`.
    pub fn dir(&self, state_dir: &std::path::Path) -> std::path::PathBuf {
        match self.dir.as_deref() {
            Some(dir) => std::path::PathBuf::from(dir),
            None => state_dir.join("streams"),
        }
    }
}

/// Node-level environment activation.
///
/// ```toml
/// [environment]
/// direnv = true
/// direnv_bin = "/usr/bin/direnv"    # optional; PATH is searched otherwise
/// direnv_timeout_ms = 30000
/// ```
///
/// direnv is the only project-environment mechanism the node offers: it runs
/// once per workspace open (or reload) and its export is the environment every
/// child of that workspace starts with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnvironmentConfig {
    /// Whether this node may run direnv for workspaces. Default false.
    #[serde(default)]
    pub direnv: bool,
    /// Explicit direnv executable; absent searches `PATH`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direnv_bin: Option<String>,
    /// Upper bound for one `direnv export json`, in milliseconds.
    #[serde(default = "default_environment_timeout")]
    pub direnv_timeout_ms: u64,
}

impl Default for EnvironmentConfig {
    fn default() -> Self {
        Self {
            direnv: false,
            direnv_bin: None,
            direnv_timeout_ms: default_environment_timeout(),
        }
    }
}

fn default_environment_timeout() -> u64 {
    30_000
}

/// The longest direnv budget a node may declare or an open may request.
pub const MAX_ENVIRONMENT_TIMEOUT_MS: u64 = 300_000;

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
    #[error("invalid {shell} shell path {path:?}: expected an absolute path")]
    BadShell { shell: String, path: String },
    #[error("invalid description: {0}")]
    BadDescription(String),
    #[error("invalid machine name: {0}")]
    BadMachine(String),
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
        validate_environment(&self.environment)?;
        validate_mcp(&self.mcp)?;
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
        || environment.direnv_timeout_ms > MAX_ENVIRONMENT_TIMEOUT_MS
    {
        return Err(ConfigError::BadDirenvTimeout(environment.direnv_timeout_ms));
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

/// Whether a boolean is its default, so the field can be left out of the file.
const fn is_false(value: &bool) -> bool {
    !*value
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
            global_shell: false,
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
            shells: ShellConfig::default(),
            mcp: McpConfig::default(),
            streams: StreamsConfig::default(),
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
            toml::from_str::<Config>(&text)
                .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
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
