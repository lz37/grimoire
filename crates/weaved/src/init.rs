//! `weaved init`: create the node identity in the state directory and print the
//! config skeleton.
//!
//! `init` never writes the config. The config is the operator's declaration and
//! may sit on a read-only mount (a ConfigMap, a Nix store path, a checked-in
//! file), so the skeleton goes to stdout and the operator saves it wherever
//! `--config` points. Only the state directory — identity in `identity.toml`,
//! 0600 on Unix — is written. A config path this process cannot write is
//! reported, not treated as a failure: the identity exists either way.

use std::path::{Path, PathBuf};

use sigil_protocol::validate_node_name;

use crate::cli::InitOptions;
use crate::config::{self, Config};
use crate::identity::{self, IdentityError, NodeIdentity};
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
    #[error(transparent)]
    StatePath(#[from] paths::StateDirError),
}

/// What the CLI reports after a successful init.
pub struct InitReport {
    /// The declaration the operator has to save; never written here.
    pub config: Config,
    /// The same declaration as the TOML text printed on stdout.
    pub skeleton: String,
    pub config_path: PathBuf,
    /// Whether this process could save the skeleton at `config_path`.
    pub config_writable: bool,
    pub state_dir: PathBuf,
    pub identity_path: PathBuf,
    pub node: NodeIdentity,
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

    let config_path = paths::config_path(options.config.as_deref())?;
    let state_dir = paths::state_dir_path(options.state_dir.as_deref())?;

    // The identity is the only thing `init` writes, and `--force` is the only way
    // to replace one: a new key is a new node the sigil has to trust again.
    let node = NodeIdentity::generate()?;
    let identity_path = identity::store(&state_dir, &node, options.force)?;

    let config = Config {
        node_id: None,
        name,
        description: String::new(),
        machine: String::new(),
        isolation: crate::sandbox::Isolation::None,
        sandbox: crate::sandbox::SandboxConfig::default(),
        environment: crate::sandbox::EnvironmentConfig::default(),
        sigil: options.sigil.clone(),
        public_key: None,
        private_key: None,
        deny_roots: Vec::new(),
        shells: crate::config::ShellConfig::default(),
        mcp: crate::config::McpConfig::default(),
        protect: crate::config::ProtectConfig::default(),
    };
    let skeleton = skeleton(&config, &state_dir)?;

    Ok(InitReport {
        config,
        skeleton,
        config_writable: writable(&config_path),
        config_path,
        state_dir,
        identity_path,
        node,
    })
}

/// The skeleton is a valid config file with the identity fields absent, so the
/// operator can save it unchanged and start the node. The header states the
/// split so a later reader does not look for keys in this file.
fn skeleton(config: &Config, state_dir: &Path) -> Result<String, InitError> {
    let body = config.to_toml()?;
    let identity = state_dir.join(paths::IDENTITY_FILE_NAME);
    let mut text = format!(
        "# weaved node configuration: the operator's declaration.\n\
         # weaved reads this file and never writes it, so it may live on a read-only\n\
         # mount (a ConfigMap, a Nix store path, a checked-in file).\n\
         #\n\
         # The node identity (node_id and the Ed25519 key pair) is not here. It lives at\n\
         # {}\n\
         # with mode 0600, and weaved finds it with --state-dir. Keep that directory on\n\
         # persistent storage -- a new identity is a new node the sigil must trust.\n\
         #\n\
         # Optional sections are documented in samples/weaved/.\n\n",
        identity.display()
    );
    text.push_str(&body);
    Ok(text)
}

/// Whether this process could save the skeleton at `path`.
///
/// This is a diagnostic, not a precondition: `init` never writes the config, so
/// an unwritable path is reported and the identity still succeeds. The probe asks
/// the filesystem instead of guessing from mode bits, so a read-only mount or a
/// parent that is a regular file answers correctly.
fn writable(path: &Path) -> bool {
    match probe_target(path) {
        Some(target) => is_writable(&target),
        None => false,
    }
}

/// The entry whose writability decides whether `path` could be created: the file
/// itself when it exists, otherwise the nearest existing ancestor, which must be
/// a directory (a file cannot contain the config).
fn probe_target(path: &Path) -> Option<PathBuf> {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    if absolute.exists() {
        return (!absolute.is_dir()).then_some(absolute);
    }
    let mut current = absolute;
    loop {
        match current.parent() {
            Some(parent) if parent != current => {
                if parent.exists() {
                    return parent.is_dir().then(|| parent.to_path_buf());
                }
                current = parent.to_path_buf();
            }
            _ => return None,
        }
    }
}

#[cfg(unix)]
fn is_writable(target: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;

    let Ok(path) = std::ffi::CString::new(target.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: access(2) only reads the path and the caller's credentials; the
    // CString owns the bytes for the duration of the call.
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(windows)]
fn is_writable(target: &Path) -> bool {
    if !target.is_dir() {
        return std::fs::OpenOptions::new().write(true).open(target).is_ok();
    }
    // Windows has no `access(2)` for directories, so the probe is a real
    // uniquely-named file that is removed again. It is never the config.
    let probe = target.join(format!(".weaved-write-probe-{}", uuid::Uuid::new_v4()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(not(any(unix, windows)))]
fn is_writable(target: &Path) -> bool {
    !target.is_dir()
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
    use crate::identity::Origin;
    use crate::test_support;

    fn options(dir: &Path) -> InitOptions {
        InitOptions {
            config: Some(dir.join("weaved.toml")),
            state_dir: Some(dir.join("state")),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            name: Some("win-box".to_string()),
            force: false,
        }
    }

    #[test]
    fn init_writes_an_owner_only_identity_and_prints_a_saveable_skeleton() {
        let dir = test_support::temp_dir("init-basic");
        let options = options(&dir);
        let report = init(&options).expect("init succeeds");

        assert_eq!(report.state_dir, dir.join("state"));
        assert_eq!(
            report.identity_path,
            dir.join("state").join(paths::IDENTITY_FILE_NAME)
        );
        assert_eq!(report.config_path, dir.join("weaved.toml"));
        assert!(report.config_writable, "the temp directory is writable");
        assert!(uuid::Uuid::parse_str(report.node.node_id()).is_ok());
        assert!(report.node.public_key().to_string().starts_with("ed25519:"));
        assert_eq!(report.config.name, "win-box");
        assert_eq!(report.config.sigil, "wss://dsh.example.com/sigil");

        // The config was not written; only the identity was.
        assert!(!report.config_path.exists());
        let loaded = identity::load(&report.identity_path).expect("loads");
        assert_eq!(loaded.origin, Origin::Existing);
        assert_eq!(loaded.node.node_id(), report.node.node_id());
        assert_eq!(loaded.node.public_key(), report.node.public_key());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&report.identity_path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
            let mode = std::fs::metadata(&report.state_dir)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }

        // The skeleton is a valid config: saving it and loading it works, and it
        // carries no identity at all.
        let saved = dir.join("saved.toml");
        std::fs::write(&saved, &report.skeleton).expect("writes");
        let config = Config::load(&saved).expect("the skeleton loads");
        assert_eq!(config.name, "win-box");
        assert_eq!(config.sigil, "wss://dsh.example.com/sigil");
        assert!(config.node_id.is_none());
        assert!(config.public_key.is_none());
        assert!(config.private_key.is_none());
        assert!(config.legacy_identity().is_none());
        assert!(report.skeleton.starts_with("# weaved node configuration"));
        assert!(
            report
                .skeleton
                .contains(&report.identity_path.display().to_string()),
            "the skeleton names the identity it belongs to"
        );
    }

    #[test]
    fn init_refuses_to_replace_an_identity_without_force() {
        let dir = test_support::temp_dir("init-overwrite");
        let options = options(&dir);
        let first = init(&options).expect("first init");
        let bytes = std::fs::read(&first.identity_path).expect("reads");

        let error = init(&options).err().expect("second init refuses");
        assert!(matches!(
            error,
            InitError::Identity(IdentityError::Exists { .. })
        ));
        assert_eq!(
            std::fs::read(&first.identity_path).expect("reads"),
            bytes,
            "the refused init must leave the identity untouched"
        );

        let forced = InitOptions {
            force: true,
            ..options
        };
        let second = init(&forced).expect("force init");
        assert_ne!(first.node.node_id(), second.node.node_id());
        assert_ne!(first.node.public_key(), second.node.public_key());
        assert_eq!(
            identity::load(&second.identity_path)
                .expect("loads")
                .node
                .public_key(),
            second.node.public_key()
        );
    }

    /// A config path whose parent is a regular file can never be created, even by
    /// root. `init` still creates the identity and says the config path is not
    /// writable instead of failing halfway.
    #[test]
    fn init_on_an_unwritable_config_path_still_creates_the_identity() {
        let dir = test_support::temp_dir("init-readonly-config");
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"not a directory").expect("writes");

        let options = InitOptions {
            config: Some(blocker.join("weaved.toml")),
            state_dir: Some(dir.join("state")),
            ..options(&dir)
        };
        let report = init(&options).expect("init succeeds");
        assert!(!report.config_writable);
        assert_eq!(report.config_path, blocker.join("weaved.toml"));
        assert!(report.identity_path.is_file());
        assert!(!report.config_path.exists());
        assert!(
            report.skeleton.contains("win-box"),
            "the skeleton is still printed for the operator"
        );
    }

    #[test]
    fn an_existing_read_only_config_file_is_reported_as_not_writable() {
        let dir = test_support::temp_dir("init-readonly-file");
        let config = dir.join("weaved.toml");
        std::fs::write(&config, b"name = \"win-box\"\n").expect("writes");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o400))
                .expect("chmod");
        }

        let report = init(&InitOptions { ..options(&dir) }).expect("init succeeds");
        assert_eq!(report.config_path, config);
        // Root can write a 0400 file, so the answer is genuinely "can this
        // process write it" and the assertion only holds for a non-root account.
        #[cfg(unix)]
        if unsafe { libc::geteuid() != 0 } {
            assert!(!report.config_writable);
        }
    }

    #[test]
    fn init_keeps_the_config_and_state_roots_separate() {
        let dir = test_support::temp_dir("init-roots");
        let report = init(&options(&dir)).expect("init succeeds");
        assert!(!report.identity_path.starts_with(&report.config_path));
        assert!(report.identity_path.starts_with(&report.state_dir));
        assert_eq!(
            report
                .identity_path
                .file_name()
                .and_then(|name| name.to_str()),
            Some(paths::IDENTITY_FILE_NAME)
        );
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
                state_dir: Some(dir.join(format!("state-{index}"))),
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

    #[test]
    fn the_writability_probe_answers_for_a_file_its_parent_and_a_blocked_parent() {
        let dir = test_support::temp_dir("init-probe");
        assert!(probe_target(&dir.join("absent.toml")).is_some());
        assert!(probe_target(&dir.join("deeper/absent.toml")).is_some());

        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"not a directory").expect("writes");
        assert_eq!(
            probe_target(&blocker.join("config.toml")),
            None,
            "a regular file cannot contain the config"
        );
        // An existing regular file is a config candidate: writability is then
        // about the file itself.
        assert_eq!(probe_target(&blocker), Some(blocker.clone()));
        assert!(is_writable(&blocker));
        // A config path that is itself a directory cannot be a config file.
        assert_eq!(probe_target(&dir), None);
    }
}
