//! On-disk config: one TOML file with the node id, name, plugin URL and key pair (0600).

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sigil_protocol::{NodeNameError, PrivateKey, PublicKey, validate_node_name};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub node_id: String,
    pub name: String,
    pub sigil: String,
    pub public_key: PublicKey,
    pub private_key: PrivateKey,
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
        Ok(())
    }

    pub fn to_toml(&self) -> Result<String, ConfigError> {
        Ok(toml::to_string(self)?)
    }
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
            sigil: "wss://dsh.example.com/sigil".to_string(),
            public_key: PublicKey::parse(
                "ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
            )
            .expect("valid public key"),
            private_key: PrivateKey::parse(
                "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
            )
            .expect("valid private key"),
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
