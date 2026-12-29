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
//! [environment]                                  # optional; both managers are off
//! direnv = true                                  # or mise = true, never both
//! # mise = true
//!
//! [shells]                                       # optional, platform defaults
//! bash = "/bin/bash"
//! pwsh = "/opt/microsoft/powershell/7/pwsh"
//! default_workdir = "/work"                      # optional node default directory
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

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sigil_protocol::frame::MAX_DESCRIPTION_BYTES;
use sigil_protocol::keys::{PrivateKey, PublicKey};
use sigil_protocol::node::{NodeNameError, validate_node_name};
use sigil_protocol::rpc::shell::ShellKind;
pub use sigil_protocol::rpc::workspace::EnvironmentSource;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
  /// `[environment]`: which single manager, if any, a workspace may run.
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
  /// `[mcp]`: workspace idle reclamation and the node-resident servers.
  #[serde(default, skip_serializing_if = "McpConfig::is_empty")]
  pub mcp: McpConfig,
  /// The file this config was read from. It is not part of the file's shape:
  /// `source` is what makes a relative node MCP `cwd` resolve against the
  /// config's own directory, and what `[mcp.servers]` is re-read from. Empty
  /// for a config a test built in memory.
  #[serde(skip)]
  pub source: PathBuf,
  /// The node-resident MCP servers `[mcp.servers]` declares, resolved by
  /// [`Config::load`]. They belong to the node, not to any workspace.
  #[serde(skip)]
  pub node_mcp: Vec<crate::workspace::McpServer>,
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
  pub fn limits(&self) -> result_core::Limits {
    use result_core::{
      DEFAULT_COMPACT_BYTES, DEFAULT_DISCARD_BYTES, DEFAULT_IDLE_TTL_MS, DEFAULT_MAX_LIFETIME_MS,
      DEFAULT_QUOTA_BYTES, DEFAULT_RETAIN_BYTES, DEFAULT_SWEEP_INTERVAL_MS, Limits,
    };
    let retain = self.max_bytes.unwrap_or(DEFAULT_RETAIN_BYTES);
    Limits {
      retain,
      compact_at: self.compact_at.unwrap_or_else(|| {
        if self.max_bytes.is_some() {
          retain.saturating_mul(2)
        } else {
          DEFAULT_COMPACT_BYTES
        }
      }),
      discard: self.discard_bytes.unwrap_or(DEFAULT_DISCARD_BYTES),
      idle_ttl_ms: self.idle_ttl_ms.unwrap_or(DEFAULT_IDLE_TTL_MS),
      max_lifetime_ms: self.max_lifetime_ms.unwrap_or(DEFAULT_MAX_LIFETIME_MS),
      quota: self.quota_bytes.unwrap_or(DEFAULT_QUOTA_BYTES),
      sweep_interval_ms: self.sweep_interval_ms.unwrap_or(DEFAULT_SWEEP_INTERVAL_MS),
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
///
/// # Or choose mise instead; enabling both is a configuration error.
/// mise = true
/// mise_bin = "C:/Users/dev/.local/bin/mise.exe"
/// mise_timeout_ms = 30000
/// ```
///
/// A node offers at most one manager, and both are off by default. A binding
/// runs the selected manager once on open and on reload; its trusted export is
/// the environment every child of that workspace starts with.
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
  /// Whether this node may run mise for workspaces. Default false.
  #[serde(default, skip_serializing_if = "is_false")]
  pub mise: bool,
  /// Explicit mise executable; absent searches `PATH`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub mise_bin: Option<String>,
  /// Upper bound for one `mise env --json`, in milliseconds.
  #[serde(
    default = "default_environment_timeout",
    skip_serializing_if = "is_default_environment_timeout"
  )]
  pub mise_timeout_ms: u64,
}

impl EnvironmentConfig {
  /// The single source this node enables. Native when neither manager is on.
  pub fn source(&self) -> Result<EnvironmentSource, ConfigError> {
    match (self.direnv, self.mise) {
      (true, true) => Err(ConfigError::ConflictingEnvironment),
      (true, false) => Ok(EnvironmentSource::Direnv),
      (false, true) => Ok(EnvironmentSource::Mise),
      (false, false) => Ok(EnvironmentSource::Native),
    }
  }

  /// The configured budget for `source`.
  pub fn timeout_ms(&self, source: EnvironmentSource) -> u64 {
    match source {
      EnvironmentSource::Mise => self.mise_timeout_ms,
      EnvironmentSource::Native | EnvironmentSource::Direnv => self.direnv_timeout_ms,
    }
  }

  /// The explicit binary for `source`, when one is configured.
  pub fn bin(&self, source: EnvironmentSource) -> Option<&str> {
    match source {
      EnvironmentSource::Mise => self.mise_bin.as_deref(),
      EnvironmentSource::Direnv => self.direnv_bin.as_deref(),
      EnvironmentSource::Native => None,
    }
  }
}

impl Default for EnvironmentConfig {
  fn default() -> Self {
    Self {
      direnv: false,
      direnv_bin: None,
      direnv_timeout_ms: default_environment_timeout(),
      mise: false,
      mise_bin: None,
      mise_timeout_ms: default_environment_timeout(),
    }
  }
}

fn default_environment_timeout() -> u64 {
  30_000
}

fn is_default_environment_timeout(timeout: &u64) -> bool {
  *timeout == default_environment_timeout()
}

/// The longest environment-manager budget a node may declare or an open may request.
pub const MAX_ENVIRONMENT_TIMEOUT_MS: u64 = 300_000;

/// MCP policy: workspace idle reclamation, and the node-resident servers.
///
/// ```toml
/// [mcp]
/// idle_ms = 900000    # 15 minutes (the default); 0 never reclaims
///
/// [mcp.servers.git]           # a trusted node-resident stdio server
/// command = "uvx"
/// args = ["mcp-server-git", "--repository", "."]
/// cwd = "repos/proj"          # relative to this file's directory
/// env = { GIT_AUTHOR_NAME = "${GIT_AUTHOR_NAME}" }
/// enabled = true
/// ```
///
/// Reclamation applies only to workspace servers. A node-resident server starts
/// with the node, lives as long as it, and is never reclaimed; `mcp.reload`
/// without a workspace re-reads `[mcp.servers]` and reconciles it.
///
/// A `[mcp.servers.<name>]` entry is the same declaration a workspace's
/// `.mcp.json` holds: stdio, Streamable HTTP, or legacy SSE. Both use the same
/// parser. A relative stdio `cwd` resolves from the directory of *this* file.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpConfig {
  #[serde(default = "default_idle_ms", skip_serializing_if = "is_default_idle")]
  pub idle_ms: u64,
  /// `[mcp.servers.<name>]`: node-resident servers, keyed by configured name.
  /// The entries stay as declared so the same parser validates them at load and
  /// at every reload.
  #[serde(default, skip_serializing_if = "toml::Table::is_empty")]
  pub servers: toml::Table,
}

// Raw entries can contain headers, URLs and process environment values.
impl std::fmt::Debug for McpConfig {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    f.debug_struct("McpConfig")
      .field("idle_ms", &self.idle_ms)
      .field("server_count", &self.servers.len())
      .finish_non_exhaustive()
  }
}

impl McpConfig {
  pub const DEFAULT_IDLE_MS: u64 = 900_000;
  /// Longest threshold the node accepts, in milliseconds. A typo must not park
  /// reclamation a year out.
  pub const MAX_IDLE_MS: u64 = 86_400_000;

  /// True for the default, so the table can be left out of the file.
  pub fn is_empty(&self) -> bool {
    self.idle_ms == Self::DEFAULT_IDLE_MS && self.servers.is_empty()
  }
}

impl Default for McpConfig {
  fn default() -> Self {
    Self {
      idle_ms: Self::DEFAULT_IDLE_MS,
      servers: toml::Table::new(),
    }
  }
}

fn default_idle_ms() -> u64 {
  McpConfig::DEFAULT_IDLE_MS
}

fn is_default_idle(idle_ms: &u64) -> bool {
  *idle_ms == McpConfig::DEFAULT_IDLE_MS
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
  /// Default working directory for node-scoped shell and search calls that
  /// omit their path. Absent follows the node's execution-user home and
  /// trusted startup directory; an explicit value is used strictly and never
  /// silently replaced when it is unusable.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub default_workdir: Option<String>,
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
      && self.default_workdir.is_none()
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
  #[error("invalid shells.default_workdir {0:?}: expected a non-empty absolute path")]
  BadDefaultWorkdir(String),
  #[error("invalid description: {0}")]
  BadDescription(String),
  #[error("invalid machine name: {0}")]
  BadMachine(String),
  #[error("invalid direnv executable {0:?}: expected an absolute path")]
  BadDirenvBin(String),
  #[error("invalid direnv timeout {0}: expected 1..=300000 milliseconds")]
  BadDirenvTimeout(u64),
  #[error("invalid mise executable {0:?}: expected an absolute path")]
  BadMiseBin(String),
  #[error("invalid mise timeout {0}: expected 1..=300000 milliseconds")]
  BadMiseTimeout(u64),
  #[error("invalid environment: enable only one of direnv or mise")]
  ConflictingEnvironment,
  #[error("invalid mcp.idle_ms {0}: expected 0 (off) or 1..=86400000 milliseconds")]
  BadMcpIdle(u64),
  #[error("invalid node MCP configuration: {0}")]
  BadNodeMcp(String),
  #[error("invalid node name: {0}")]
  Name(#[from] NodeNameError),
}

impl Config {
  pub fn load(path: &Path) -> Result<Self, ConfigError> {
    let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
      path: display(path),
      source,
    })?;
    let mut config: Config = toml::from_str(&text).map_err(|source| ConfigError::Parse {
      path: display(path),
      reason: source.message().to_string(),
    })?;
    config.source = path.to_path_buf();
    // The node-resident servers are parsed here so the real path appears in the
    // error, and so the backend has them before it starts anything.
    config.node_mcp = config
      .node_mcp_servers(path)
      .map_err(|error| ConfigError::BadNodeMcp(error.message.clone()))?;
    config.validate()?;
    Ok(config)
  }

  /// The node-resident MCP servers `[mcp.servers]` declares in this config.
  ///
  /// The entries go through the workspace entry parser, so one schema describes
  /// both scopes and one set of errors names the offending field.
  pub fn node_mcp_servers(
    &self,
    file: &Path,
  ) -> Result<Vec<crate::workspace::McpServer>, sigil_protocol::error::ProtocolError> {
    crate::workspace::mcp::config::node_servers(file, &self.mcp.servers)
  }

  /// Re-read only `[mcp.servers]` from `file`, for a node MCP reload.
  ///
  /// The rest of the document is not re-validated: a reload of the MCP table is
  /// not a restart, and the running node's other facts cannot change under it.
  pub fn node_mcp_from_file(
    file: &Path,
  ) -> Result<Vec<crate::workspace::McpServer>, sigil_protocol::error::ProtocolError> {
    crate::workspace::mcp::config::discover_node(file)
  }

  /// Re-read only `[mcp.servers]` for a passive observation.
  ///
  /// The same parser as [`Config::node_mcp_from_file`], but the file is opened
  /// nonblocking and must be a regular file on the descriptor that is read.
  pub(crate) fn node_mcp_from_file_passive(
    file: &Path,
  ) -> Result<Vec<crate::workspace::McpServer>, sigil_protocol::error::ProtocolError> {
    crate::workspace::mcp::config::observe_node(file)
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
    // A hand-built config never passed through `load`, so validation still
    // resolves the node table: an unusable entry is a config error here too.
    self
      .node_mcp_servers(Path::new("<config>"))
      .map_err(|error| ConfigError::BadNodeMcp(error.message.clone()))?;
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
    if let Some(workdir) = &self.shells.default_workdir
      && (workdir.is_empty() || workdir.contains('\0') || !Path::new(workdir).is_absolute())
    {
      return Err(ConfigError::BadDefaultWorkdir(workdir.clone()));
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
  environment.source()?;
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
  if let Some(bin) = &environment.mise_bin
    && (bin.is_empty() || bin.contains('\0') || !Path::new(bin).is_absolute())
  {
    return Err(ConfigError::BadMiseBin(bin.clone()));
  }
  if environment.mise_timeout_ms == 0 || environment.mise_timeout_ms > MAX_ENVIRONMENT_TIMEOUT_MS {
    return Err(ConfigError::BadMiseTimeout(environment.mise_timeout_ms));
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
