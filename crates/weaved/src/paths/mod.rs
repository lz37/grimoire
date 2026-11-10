//! Path resolution: `--config`/`--state-dir`, then the environment, then the
//! platform default.
//!
//! Two unrelated roots are resolved here because they follow one rule and differ
//! only in their platform defaults. The configuration file is a read-only
//! declaration the operator writes; the state directory holds the node identity
//! and the runtime state weaved writes itself, so it has to be writable even when
//! the config is mounted read-only.
//!
//! [`agents_root`] is the third root, and it follows no flag: the platform alone
//! decides where the node tier of the instruction plane lives, and the handshake
//! advertises it as an absolute path.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Environment variable that overrides the platform default config path.
pub const WEAVED_CONFIG_ENV: &str = "WEAVED_CONFIG";
/// Environment variable that overrides the platform default state directory.
pub const WEAVED_STATE_DIR_ENV: &str = "WEAVED_STATE_DIR";
/// Directory name used under the platform config and state roots.
pub const WEAVED_DIR: &str = "weaved";
/// Config file name.
pub const CONFIG_FILE_NAME: &str = "config.toml";
/// Identity file name inside the state directory.
pub const IDENTITY_FILE_NAME: &str = "identity.toml";
/// Directory name of the agent state root under the platform home directory.
pub const AGENTS_DIR: &str = ".agents";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfigPathError {
    #[error(
        "cannot determine a default config path; pass --config, set WEAVED_CONFIG, \
         or set XDG_CONFIG_HOME/HOME"
    )]
    NoDefault,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum StateDirError {
    #[error(
        "cannot determine a default state directory; pass --state-dir, set \
         WEAVED_STATE_DIR, or set XDG_STATE_HOME/HOME"
    )]
    NoDefault,
}

/// The precedence both roots use: an explicit flag wins, then a non-empty
/// environment override, then the platform default.
///
/// The default is a closure so it runs only when nothing overrides it: `--config`
/// and `--state-dir` keep working where `HOME`/`XDG_*` are unset.
fn resolve_path<E>(
    explicit: Option<&Path>,
    env_override: Option<&OsStr>,
    platform_default: impl FnOnce() -> Result<PathBuf, E>,
) -> Result<PathBuf, E> {
    if let Some(path) = explicit {
        return Ok(path.to_path_buf());
    }
    if let Some(value) = env_override
        && !value.is_empty()
    {
        return Ok(PathBuf::from(value));
    }
    platform_default()
}

/// Resolve a path root with [`resolve_path`]'s precedence.
pub fn resolve(
    explicit: Option<&Path>,
    env_override: Option<&OsStr>,
    platform_default: impl FnOnce() -> Result<PathBuf, ConfigPathError>,
) -> Result<PathBuf, ConfigPathError> {
    resolve_path(explicit, env_override, platform_default)
}

/// [`resolve`] for the state directory, with its own default and its own error:
/// a node may start with `--config` alone, so the two messages must not claim
/// the other flag is the answer.
pub fn resolve_state_dir(
    explicit: Option<&Path>,
    env_override: Option<&OsStr>,
    platform_default: impl FnOnce() -> Result<PathBuf, StateDirError>,
) -> Result<PathBuf, StateDirError> {
    resolve_path(explicit, env_override, platform_default)
}

/// Resolve the config path for this process.
pub fn config_path(explicit: Option<&Path>) -> Result<PathBuf, ConfigPathError> {
    let env_override = std::env::var_os(WEAVED_CONFIG_ENV);
    resolve(explicit, env_override.as_deref(), platform_default)
}

/// Resolve the state directory for this process.
pub fn state_dir_path(explicit: Option<&Path>) -> Result<PathBuf, StateDirError> {
    let env_override = std::env::var_os(WEAVED_STATE_DIR_ENV);
    resolve_state_dir(explicit, env_override.as_deref(), platform_state_default)
}

#[cfg(unix)]
pub fn platform_default() -> Result<PathBuf, ConfigPathError> {
    unix_default(
        std::env::var_os("XDG_CONFIG_HOME").as_deref(),
        std::env::var_os("HOME").as_deref(),
        is_root(),
    )
}

#[cfg(windows)]
pub fn platform_default() -> Result<PathBuf, ConfigPathError> {
    windows_default(
        std::env::var_os("APPDATA").as_deref(),
        std::env::var_os("PROGRAMDATA").as_deref(),
        is_service_account(),
    )
}

#[cfg(not(any(unix, windows)))]
pub fn platform_default() -> Result<PathBuf, ConfigPathError> {
    Err(ConfigPathError::NoDefault)
}

#[cfg(unix)]
pub fn platform_state_default() -> Result<PathBuf, StateDirError> {
    unix_state_default(
        std::env::var_os("XDG_STATE_HOME").as_deref(),
        std::env::var_os("HOME").as_deref(),
    )
}

#[cfg(windows)]
pub fn platform_state_default() -> Result<PathBuf, StateDirError> {
    windows_state_default(std::env::var_os("LOCALAPPDATA").as_deref())
}

#[cfg(not(any(unix, windows)))]
pub fn platform_state_default() -> Result<PathBuf, StateDirError> {
    Err(StateDirError::NoDefault)
}

/// The platform's agent state root: where the node tier of the instruction
/// plane lives (`AGENTS.md`, `skills/`, `commands/`).
///
/// There is no flag or environment override, unlike the two roots above: this
/// is not an operator choice but the platform's answer, and the handshake
/// advertises it as such. `None` means the platform has no writable agent state,
/// so the node tier does not exist at all.
#[cfg(unix)]
pub fn agents_root() -> Option<PathBuf> {
    agents_root_in(std::env::var_os("HOME").as_deref())
}

#[cfg(windows)]
pub fn agents_root() -> Option<PathBuf> {
    agents_root_in(std::env::var_os("USERPROFILE").as_deref())
}

#[cfg(not(any(unix, windows)))]
pub fn agents_root() -> Option<PathBuf> {
    None
}

/// `<home>/.agents`, made absolute.
///
/// The handshake advertises this as an absolute path, so a relative or empty
/// `HOME` must not leak through as a relative root. Nothing is resolved through
/// a symlink here: the root is the spelling the platform gave.
#[cfg(any(unix, windows, test))]
pub fn agents_root_in(home: Option<&OsStr>) -> Option<PathBuf> {
    let home = home.filter(|home| !home.is_empty())?;
    let path = PathBuf::from(home).join(AGENTS_DIR);
    Some(std::path::absolute(&path).unwrap_or(path))
}

/// root uses the system path, everyone else the per-user XDG path.
#[cfg(any(unix, test))]
pub fn unix_default(
    xdg_config_home: Option<&OsStr>,
    home: Option<&OsStr>,
    root: bool,
) -> Result<PathBuf, ConfigPathError> {
    if root {
        return Ok(Path::new("/etc").join(WEAVED_DIR).join(CONFIG_FILE_NAME));
    }
    if let Some(xdg) = xdg_config_home
        && !xdg.is_empty()
    {
        return Ok(PathBuf::from(xdg).join(WEAVED_DIR).join(CONFIG_FILE_NAME));
    }
    if let Some(home) = home
        && !home.is_empty()
    {
        return Ok(PathBuf::from(home)
            .join(".config")
            .join(WEAVED_DIR)
            .join(CONFIG_FILE_NAME));
    }
    Err(ConfigPathError::NoDefault)
}

/// Service accounts read the machine-wide path.
#[cfg(any(windows, test))]
pub fn windows_default(
    appdata: Option<&OsStr>,
    programdata: Option<&OsStr>,
    service: bool,
) -> Result<PathBuf, ConfigPathError> {
    let root = if service { programdata } else { appdata };
    match root {
        Some(root) if !root.is_empty() => {
            Ok(PathBuf::from(root).join(WEAVED_DIR).join(CONFIG_FILE_NAME))
        }
        _ => Err(ConfigPathError::NoDefault),
    }
}

/// `$XDG_STATE_HOME/weaved`, else `~/.local/state/weaved`.
///
/// There is deliberately no root branch: the frozen contract names these two
/// locations only, and a root node that wants a machine-wide directory passes
/// `--state-dir` (or a service unit does). Guessing `/var/lib` here would put a
/// second identity somewhere an operator cannot predict.
#[cfg(any(unix, test))]
pub fn unix_state_default(
    xdg_state_home: Option<&OsStr>,
    home: Option<&OsStr>,
) -> Result<PathBuf, StateDirError> {
    if let Some(xdg) = xdg_state_home
        && !xdg.is_empty()
    {
        return Ok(PathBuf::from(xdg).join(WEAVED_DIR));
    }
    if let Some(home) = home
        && !home.is_empty()
    {
        return Ok(PathBuf::from(home)
            .join(".local")
            .join("state")
            .join(WEAVED_DIR));
    }
    Err(StateDirError::NoDefault)
}

/// `%LOCALAPPDATA%\weaved`: the per-account directory a service also gets, which
/// is what makes a service and a console run share one identity.
#[cfg(any(windows, test))]
pub fn windows_state_default(localappdata: Option<&OsStr>) -> Result<PathBuf, StateDirError> {
    match localappdata {
        Some(root) if !root.is_empty() => Ok(PathBuf::from(root).join(WEAVED_DIR)),
        _ => Err(StateDirError::NoDefault),
    }
}

#[cfg(unix)]
fn is_root() -> bool {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() == 0 }
}

#[cfg(windows)]
fn is_service_account() -> bool {
    std::env::var("USERNAME")
        .map(|user| user.eq_ignore_ascii_case("SYSTEM"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests;
