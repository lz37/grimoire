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
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o400)).expect("chmod");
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
