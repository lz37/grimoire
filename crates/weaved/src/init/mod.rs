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
        global_shell: false,
        environment: crate::config::EnvironmentConfig::default(),
        sigil: options.sigil.clone(),
        public_key: None,
        private_key: None,
        shells: crate::config::ShellConfig::default(),
        mcp: crate::config::McpConfig::default(),
        streams: crate::config::StreamsConfig::default(),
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
mod tests;
