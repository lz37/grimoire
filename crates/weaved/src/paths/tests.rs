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
    // Two roots, two defaults: neither may be mistaken for the other.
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
