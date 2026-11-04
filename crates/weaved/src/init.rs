//! `weaved init`: create a config file with a fresh node identity.

use std::path::PathBuf;

use sigil_protocol::validate_node_name;

use crate::cli::InitOptions;
use crate::config::{self, Config};
use crate::identity::{Identity, IdentityError};
use crate::paths;

#[derive(Debug, thiserror::Error)]
pub enum InitError {
    #[error("--sigil must be a ws:// or wss:// URL with a host, got {0:?}")]
    SigilUrl(String),
    #[error("--name {0:?} must match [a-z0-9._-]+")]
    Name(String),
    #[error("cannot determine a hostname for the default node name; pass --name")]
    Hostname,
    #[error(transparent)]
    Config(#[from] config::ConfigError),
    #[error(transparent)]
    Identity(#[from] IdentityError),
    #[error(transparent)]
    Path(#[from] paths::ConfigPathError),
}

/// What the CLI reports after a successful init.
pub struct InitReport {
    pub path: PathBuf,
    pub config: Config,
}

pub fn init(options: &InitOptions) -> Result<InitReport, InitError> {
    validate_sigil_url(&options.sigil)?;
    let name = match &options.name {
        Some(name) => {
            validate_node_name(name).map_err(|_| InitError::Name(name.clone()))?;
            name.clone()
        }
        None => default_name()?,
    };

    let path = paths::config_path(options.config.as_deref())?;
    let identity = Identity::generate()?;
    let config = Config {
        node_id: uuid::Uuid::new_v4().to_string(),
        name,
        description: String::new(),
        machine: String::new(),
        isolation: crate::sandbox::Isolation::None,
        sandbox: crate::sandbox::SandboxConfig::default(),
        environment: crate::sandbox::EnvironmentConfig::default(),
        sigil: options.sigil.clone(),
        public_key: identity.public_key(),
        private_key: identity.private_key(),
        deny_roots: Vec::new(),
        shells: crate::config::ShellConfig::default(),
    };
    config::write(&path, &config, options.force)?;
    Ok(InitReport { path, config })
}

fn validate_sigil_url(url: &str) -> Result<(), InitError> {
    if url.chars().any(char::is_whitespace) {
        return Err(InitError::SigilUrl(url.to_string()));
    }
    let Some(rest) = url
        .strip_prefix("wss://")
        .or_else(|| url.strip_prefix("ws://"))
    else {
        return Err(InitError::SigilUrl(url.to_string()));
    };
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() {
        return Err(InitError::SigilUrl(url.to_string()));
    }
    Ok(())
}

fn default_name() -> Result<String, InitError> {
    let raw = hostname().ok_or(InitError::Hostname)?;
    sanitize_name(&raw).ok_or(InitError::Hostname)
}

#[cfg(windows)]
fn hostname() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

#[cfg(not(windows))]
fn hostname() -> Option<String> {
    if let Ok(text) = std::fs::read_to_string("/proc/sys/kernel/hostname") {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    std::env::var("HOSTNAME")
        .ok()
        .filter(|value| !value.trim().is_empty())
}

/// Hostnames are not guaranteed to match the registry name rule, so lower-case
/// them and replace every other byte with `-`.
fn sanitize_name(raw: &str) -> Option<String> {
    let lowered = raw.trim().to_ascii_lowercase();
    let mut mapped = String::with_capacity(lowered.len());
    for character in lowered.chars() {
        mapped.push(match character {
            'a'..='z' | '0'..='9' | '.' | '_' | '-' => character,
            _ => '-',
        });
    }
    let trimmed = mapped.trim_matches(|character| character == '-' || character == '.');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::validate_node_name;

    use crate::cli::InitOptions;
    use crate::config::Config;
    use crate::identity::Identity;
    use crate::test_support;

    fn options(dir: &std::path::Path) -> InitOptions {
        InitOptions {
            config: Some(dir.join("weaved.toml")),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            name: Some("win-box".to_string()),
            force: false,
        }
    }

    #[test]
    fn init_writes_a_private_config_and_reports_the_public_key() {
        let dir = test_support::temp_dir("init-basic");
        let options = options(&dir);
        let report = init(&options).expect("init succeeds");

        assert_eq!(report.path, options.config.clone().expect("path"));
        assert_eq!(report.config.name, "win-box");
        assert_eq!(report.config.sigil, "wss://dsh.example.com/sigil");
        assert!(uuid::Uuid::parse_str(&report.config.node_id).is_ok());

        let loaded = Config::load(&report.path).expect("loads");
        assert_eq!(loaded, report.config);
        let derived = Identity::from_private_key(&loaded.private_key);
        assert_eq!(derived.public_key(), loaded.public_key);
        assert!(loaded.public_key.to_string().starts_with("ed25519:"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&report.path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn init_refuses_to_overwrite_and_force_issues_a_new_node() {
        let dir = test_support::temp_dir("init-overwrite");
        let options = options(&dir);
        let first = init(&options).expect("first init");

        let error = init(&options).err().expect("second init refuses");
        assert!(matches!(
            error,
            InitError::Config(config::ConfigError::Exists { .. })
        ));

        let forced = InitOptions {
            force: true,
            ..options
        };
        let second = init(&forced).expect("force init");
        assert_ne!(first.config.node_id, second.config.node_id);
        assert_ne!(first.config.public_key, second.config.public_key);
        assert_eq!(Config::load(&second.path).expect("loads"), second.config);
    }

    #[test]
    fn init_rejects_bad_urls() {
        let dir = test_support::temp_dir("init-bad-url");
        for url in [
            "",
            "dsh.example.com/sigil",
            "http://dsh.example.com/sigil",
            "wss://",
            "ws://",
            "wss://a b/sigil",
        ] {
            let options = InitOptions {
                sigil: url.to_string(),
                ..options(&dir)
            };
            assert!(
                matches!(init(&options), Err(InitError::SigilUrl(_))),
                "{url} must be rejected"
            );
        }
        for (index, url) in ["ws://127.0.0.1:8080/sigil", "wss://dsh.example.com/sigil"]
            .iter()
            .enumerate()
        {
            let options = InitOptions {
                config: Some(dir.join(format!("ok-{index}.toml"))),
                sigil: (*url).to_string(),
                ..options(&dir)
            };
            assert!(init(&options).is_ok(), "{url} must be accepted");
        }
    }

    #[test]
    fn init_rejects_names_that_break_the_registry_rule() {
        let dir = test_support::temp_dir("init-bad-name");
        for name in ["", "Win Box", "win/box", "NODE"] {
            let options = InitOptions {
                name: Some(name.to_string()),
                ..options(&dir)
            };
            assert!(
                matches!(init(&options), Err(InitError::Name(_))),
                "{name} must be rejected"
            );
        }
        let options = InitOptions {
            name: Some("linux_box-1.2".to_string()),
            ..options(&dir)
        };
        assert!(init(&options).is_ok());
    }

    #[test]
    fn default_name_is_a_valid_registry_name() {
        if let Some(raw) = hostname() {
            let name = sanitize_name(&raw).expect("hostname is usable");
            validate_node_name(&name).expect("sanitized hostname is valid");
        }
        assert_eq!(
            sanitize_name("Win-Box.local"),
            Some("win-box.local".to_string())
        );
        assert_eq!(sanitize_name("  NODE 1  "), Some("node-1".to_string()));
        assert_eq!(sanitize_name("---"), None);
        assert_eq!(sanitize_name(""), None);
    }

    #[test]
    fn sigil_urls_need_a_scheme_and_host() {
        assert!(validate_sigil_url("wss://dsh.example.com/sigil").is_ok());
        assert!(validate_sigil_url("ws://127.0.0.1:9000/sigil").is_ok());
        assert!(validate_sigil_url("wss://").is_err());
        assert!(validate_sigil_url("ws:///sigil").is_err());
        assert!(validate_sigil_url("https://dsh.example.com/sigil").is_err());
    }
}
