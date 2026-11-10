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
mod tests;
