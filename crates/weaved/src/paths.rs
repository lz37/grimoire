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
/// The handshake advertises this as an absolute path and every protected-path
/// comparison is against absolute paths, so a relative or empty `HOME` must not
/// leak through as a relative root. Nothing is resolved through a symlink here;
/// the protection list canonicalizes where it compares.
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
mod tests {
    use super::*;

    fn platform() -> Result<PathBuf, ConfigPathError> {
        Ok(PathBuf::from("/etc/weaved/config.toml"))
    }

    fn state_platform() -> Result<PathBuf, StateDirError> {
        Ok(PathBuf::from("/srv/state/weaved"))
    }

    #[test]
    fn explicit_config_wins_without_touching_the_platform_default() {
        let resolved = resolve(
            Some(Path::new("/tmp/isolated.toml")),
            Some(OsStr::new("/tmp/env.toml")),
            || panic!("the platform default must not be computed"),
        );
        assert_eq!(resolved, Ok(PathBuf::from("/tmp/isolated.toml")));
    }

    #[test]
    fn environment_override_beats_the_platform_default() {
        assert_eq!(
            resolve(None, Some(OsStr::new("/tmp/env.toml")), || panic!(
                "the platform default must not be computed"
            )),
            Ok(PathBuf::from("/tmp/env.toml"))
        );
        assert_eq!(
            resolve(None, Some(OsStr::new("")), platform),
            Ok(PathBuf::from("/etc/weaved/config.toml"))
        );
        assert_eq!(
            resolve(None, None, platform),
            Ok(PathBuf::from("/etc/weaved/config.toml"))
        );
    }

    #[test]
    fn the_state_directory_follows_the_same_precedence() {
        assert_eq!(
            resolve_state_dir(
                Some(Path::new("/var/lib/weaved-a")),
                Some(OsStr::new("/var/lib/weaved-b")),
                || panic!("the platform default must not be computed"),
            ),
            Ok(PathBuf::from("/var/lib/weaved-a"))
        );
        assert_eq!(
            resolve_state_dir(None, Some(OsStr::new("/var/lib/weaved-b")), || panic!(
                "the platform default must not be computed"
            ),),
            Ok(PathBuf::from("/var/lib/weaved-b"))
        );
        assert_eq!(
            resolve_state_dir(None, Some(OsStr::new("")), state_platform),
            Ok(PathBuf::from("/srv/state/weaved"))
        );
        assert_eq!(
            resolve_state_dir(None, None, state_platform),
            Ok(PathBuf::from("/srv/state/weaved"))
        );
    }

    #[test]
    fn root_uses_the_system_path() {
        let path = unix_default(
            Some(OsStr::new("/home/u/.config")),
            Some(OsStr::new("/home/u")),
            true,
        )
        .expect("root path");
        assert_eq!(path, Path::new("/etc/weaved/config.toml"));
    }

    #[test]
    fn users_use_xdg_then_home() {
        let xdg = unix_default(
            Some(OsStr::new("/home/u/.config")),
            Some(OsStr::new("/home/u")),
            false,
        )
        .expect("xdg path");
        assert_eq!(xdg, Path::new("/home/u/.config/weaved/config.toml"));

        let home = unix_default(None, Some(OsStr::new("/home/u")), false).expect("home path");
        assert_eq!(home, Path::new("/home/u/.config/weaved/config.toml"));

        assert_eq!(
            unix_default(None, None, false),
            Err(ConfigPathError::NoDefault)
        );
    }

    #[test]
    fn the_unix_state_directory_uses_xdg_state_then_local_state() {
        let xdg = unix_state_default(
            Some(OsStr::new("/home/u/.local/state")),
            Some(OsStr::new("/home/u")),
        )
        .expect("xdg state path");
        assert_eq!(xdg, Path::new("/home/u/.local/state/weaved"));

        // An empty XDG_STATE_HOME is "unset", exactly like the config variable.
        let home = unix_state_default(Some(OsStr::new("")), Some(OsStr::new("/home/u")))
            .expect("home state path");
        assert_eq!(home, Path::new("/home/u/.local/state/weaved"));

        let home = unix_state_default(None, Some(OsStr::new("/home/u"))).expect("home state path");
        assert_eq!(home, Path::new("/home/u/.local/state/weaved"));

        assert_eq!(
            unix_state_default(None, None),
            Err(StateDirError::NoDefault)
        );
    }

    #[test]
    fn the_agent_state_root_is_the_platform_home_dot_agents() {
        // The handshake advertises this without a `~`, so it is made absolute.
        let home = Path::new("/home/u");
        let expected = std::path::absolute(home.join(AGENTS_DIR)).expect("absolute");
        let root = agents_root_in(Some(home.as_os_str())).expect("home resolves");
        assert_eq!(root, expected);
        assert!(root.ends_with(AGENTS_DIR));

        // An empty or missing home means the platform has no agent state at
        // all, which is what a hello without the field says.
        assert_eq!(agents_root_in(Some(OsStr::new(""))), None);
        assert_eq!(agents_root_in(None), None);

        // A relative home still yields an absolute root.
        let relative = agents_root_in(Some(OsStr::new("u"))).expect("a relative home resolves");
        assert!(relative.is_absolute());
        assert!(relative.ends_with(AGENTS_DIR));
    }

    #[cfg(unix)]
    #[test]
    fn the_unix_agent_state_root_follows_home() {
        let home = std::env::var_os("HOME").expect("a test process has HOME");
        let root = agents_root().expect("HOME gives an agent state root");
        assert_eq!(
            root,
            std::path::absolute(PathBuf::from(home).join(AGENTS_DIR)).expect("absolute")
        );
    }

    #[test]
    fn the_state_directory_is_not_the_config_directory() {
        // Two roots, two defaults: protecting one must not be mistaken for the other.
        let config = unix_default(
            Some(OsStr::new("/home/u/.config")),
            Some(OsStr::new("/home/u")),
            false,
        )
        .expect("config");
        let state = unix_state_default(
            Some(OsStr::new("/home/u/.local/state")),
            Some(OsStr::new("/home/u")),
        )
        .expect("state");
        assert_ne!(config.parent(), Some(state.as_path()));
        assert_eq!(state, Path::new("/home/u/.local/state").join(WEAVED_DIR));
        assert_eq!(
            state.join(IDENTITY_FILE_NAME),
            Path::new("/home/u/.local/state/weaved/identity.toml")
        );
    }

    #[test]
    fn windows_users_and_service_accounts_differ() {
        let user = windows_default(
            Some(OsStr::new(r"C:\Users\zero\AppData\Roaming")),
            Some(OsStr::new(r"C:\ProgramData")),
            false,
        )
        .expect("user path");
        assert_eq!(
            user,
            Path::new(r"C:\Users\zero\AppData\Roaming")
                .join(WEAVED_DIR)
                .join(CONFIG_FILE_NAME)
        );

        let service = windows_default(
            Some(OsStr::new(r"C:\Users\zero\AppData\Roaming")),
            Some(OsStr::new(r"C:\ProgramData")),
            true,
        )
        .expect("service path");
        assert_eq!(
            service,
            Path::new(r"C:\ProgramData")
                .join(WEAVED_DIR)
                .join(CONFIG_FILE_NAME)
        );

        assert_eq!(
            windows_default(None, None, false),
            Err(ConfigPathError::NoDefault)
        );
    }

    #[test]
    fn the_windows_state_directory_is_local_appdata() {
        let state = windows_state_default(Some(OsStr::new(r"C:\Users\zero\AppData\Local")))
            .expect("state path");
        assert_eq!(
            state,
            Path::new(r"C:\Users\zero\AppData\Local").join(WEAVED_DIR)
        );
        assert_eq!(
            windows_state_default(Some(OsStr::new(""))),
            Err(StateDirError::NoDefault)
        );
        assert_eq!(windows_state_default(None), Err(StateDirError::NoDefault));
    }
}
