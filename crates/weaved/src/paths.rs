//! Config path resolution: `--config`, then `WEAVED_CONFIG`, then the platform default.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Environment variable that overrides the platform default.
pub const WEAVED_CONFIG_ENV: &str = "WEAVED_CONFIG";
/// Directory name used under the platform config root.
pub const WEAVED_DIR: &str = "weaved";
/// Config file name.
pub const CONFIG_FILE_NAME: &str = "config.toml";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfigPathError {
    #[error(
        "cannot determine a default config path; pass --config, set WEAVED_CONFIG, \
         or set XDG_CONFIG_HOME/HOME"
    )]
    NoDefault,
}

/// Precedence is fixed by the contract; empty overrides are ignored. The platform
/// default is only computed when no override exists, so `--config` works even
/// where `HOME`/`XDG_CONFIG_HOME` are unset.
pub fn resolve(
    explicit: Option<&Path>,
    env_override: Option<&OsStr>,
    platform_default: impl FnOnce() -> Result<PathBuf, ConfigPathError>,
) -> Result<PathBuf, ConfigPathError> {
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

/// Resolve the config path for this process.
pub fn config_path(explicit: Option<&Path>) -> Result<PathBuf, ConfigPathError> {
    let env_override = std::env::var_os(WEAVED_CONFIG_ENV);
    resolve(explicit, env_override.as_deref(), platform_default)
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
}
