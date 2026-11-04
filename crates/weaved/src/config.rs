//! On-disk config: one TOML file with the node id, name, plugin URL and key pair
//! (0600), plus the optional policy the node applies to itself.
//!
//! ```toml
//! description = "Windows build box"              # optional, at most 4096 bytes
//! deny_roots = ["/srv/private"]                  # optional, refused as an entry point
//!
//! [shells]                                       # optional, platform defaults
//! bash = "/bin/bash"
//! pwsh = "/opt/microsoft/powershell/7/pwsh"
//! ```
//!
//! No section is required: a config written before they existed loads with no
//! description and the platform defaults (`/bin/bash` on Unix, `pwsh.exe` on
//! Windows).

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sigil_protocol::{
    MAX_DESCRIPTION_BYTES, NodeNameError, PrivateKey, PublicKey, ShellKind, validate_node_name,
};

use crate::sandbox::{EnvironmentConfig, Isolation, SandboxConfig};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub node_id: String,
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
    pub public_key: PublicKey,
    pub private_key: PrivateKey,
    /// Absolute target paths `fs.stat`/`fs.read` must refuse. Empty by default;
    /// matched against the canonical path, so a symlink cannot slip past.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny_roots: Vec<String>,
    /// Explicit shell binaries. Omitted entirely means the platform defaults
    /// (`/bin/bash` on Unix, `pwsh.exe` on Windows), which is why a config
    /// written before shells existed keeps working unchanged.
    #[serde(default, skip_serializing_if = "ShellConfig::is_empty")]
    pub shells: ShellConfig,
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
    #[error("{path} already exists; refusing to overwrite (pass --force for a new node identity)")]
    Exists { path: String },
    #[error("cannot write {path}: {source}")]
    Write {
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
    pub fn validate(&self) -> Result<(), ConfigError> {
        uuid::Uuid::parse_str(&self.node_id)
            .map_err(|_| ConfigError::BadNodeId(self.node_id.clone()))?;
        validate_node_name(&self.name)?;
        validate_description(&self.description)?;
        if self.machine.contains('\0') {
            return Err(ConfigError::BadMachine(
                "must not contain a NUL byte".to_string(),
            ));
        }
        validate_sandbox(&self.sandbox)?;
        validate_environment(&self.environment)?;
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

/// Write the config with mode 0600, creating parent directories as needed.
///
/// The default refuses to overwrite: re-initialising replaces the key pair and
/// therefore the node identity, which must be an explicit choice.
pub fn write(path: &Path, config: &Config, force: bool) -> Result<(), ConfigError> {
    let text = config.to_toml()?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        create_parent_dir(parent)?;
    }

    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if force {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let mut file = options.open(path).map_err(|source| match source.kind() {
        std::io::ErrorKind::AlreadyExists => ConfigError::Exists {
            path: display(path),
        },
        _ => ConfigError::Write {
            path: display(path),
            source,
        },
    })?;

    // An existing file may have wider permissions than we asked for.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(
            |source| ConfigError::Write {
                path: display(path),
                source,
            },
        )?;
    }

    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|source| ConfigError::Write {
            path: display(path),
            source,
        })
}

fn create_parent_dir(parent: &Path) -> Result<(), ConfigError> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(parent).map_err(|source| ConfigError::Write {
        path: display(parent),
        source,
    })
}

fn display(path: &Path) -> String {
    path.display().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support;
    use sigil_protocol::{PrivateKey, PublicKey};

    fn sample() -> Config {
        Config {
            node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
            name: "win-box".to_string(),
            description: "Windows build box".to_string(),
            machine: "desk-1".to_string(),
            isolation: Isolation::None,
            sandbox: SandboxConfig::default(),
            environment: EnvironmentConfig::default(),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            public_key: PublicKey::parse(
                "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
            )
            .expect("valid public key"),
            private_key: PrivateKey::parse(
                "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            )
            .expect("valid private key"),
            deny_roots: Vec::new(),
            shells: ShellConfig::default(),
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

    #[test]
    fn write_then_load_round_trips_with_owner_only_permissions() {
        let dir = test_support::temp_dir("config-roundtrip");
        let path = dir.join("weaved.toml");
        let config = sample();
        write(&path, &config, false).expect("writes");
        assert_eq!(Config::load(&path).expect("loads"), config);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "config must be owner read/write only");
        }
    }

    #[test]
    fn existing_config_is_not_overwritten_without_force() {
        let dir = test_support::temp_dir("config-exists");
        let path = dir.join("weaved.toml");
        write(&path, &sample(), false).expect("first write");
        let before = std::fs::read_to_string(&path).expect("reads");

        let mut other = sample();
        other.name = "other-box".to_string();
        let error = write(&path, &other, false).expect_err("refuses to overwrite");
        assert!(matches!(error, ConfigError::Exists { .. }));
        assert_eq!(std::fs::read_to_string(&path).expect("reads"), before);

        write(&path, &other, true).expect("force overwrites");
        assert_eq!(Config::load(&path).expect("loads").name, "other-box");
    }

    #[test]
    fn parent_directories_are_created() {
        let dir = test_support::temp_dir("config-parents");
        let path = dir.join("nested").join("deeper").join("weaved.toml");
        write(&path, &sample(), false).expect("writes");
        assert!(path.exists());
    }

    #[test]
    fn invalid_values_are_rejected_on_load() {
        let dir = test_support::temp_dir("config-invalid");
        let path = dir.join("weaved.toml");

        let mut config = sample();
        config.node_id = "not-a-uuid".to_string();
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
