use super::*;
use crate::config::ShellConfig;
use crate::fs::path::REASON_ILLEGAL_ON_TARGET;
use crate::shell::cwd::resolve_workdir;
use crate::test_support::temp_dir;
use crate::workspace::Registry;

fn canonical(path: &Path) -> PathBuf {
  std::fs::canonicalize(path).expect("canonical")
}

#[test]
fn explicit_config_wins_over_home_and_startup() {
  let root = temp_dir("cwd-configured");
  let configured = root.join("configured");
  let home = root.join("home");
  let startup = root.join("startup");
  for dir in [&configured, &home, &startup] {
    std::fs::create_dir_all(dir).expect("create");
  }
  let policy = NodeCwd::for_test(
    Some(&fs::path::display(&configured)),
    Some(&home),
    Some(&startup),
  );
  assert_eq!(
    policy.resolve_omitted().expect("resolves"),
    canonical(&configured)
  );
}

#[test]
fn home_precedes_startup_when_it_is_usable() {
  let root = temp_dir("cwd-home");
  let home = root.join("home");
  let startup = root.join("startup");
  std::fs::create_dir_all(&home).expect("home");
  std::fs::create_dir_all(&startup).expect("startup");
  let policy = NodeCwd::for_test(None, Some(&home), Some(&startup));
  assert_eq!(
    policy.resolve_omitted().expect("resolves"),
    canonical(&home)
  );

  let policy = NodeCwd::for_test(None, None, Some(&startup));
  assert_eq!(
    policy.resolve_omitted().expect("resolves"),
    canonical(&startup)
  );
}

#[cfg(unix)]
#[test]
fn effective_home_and_system_user_directory_absent_fall_to_trusted_app_dir() {
  let root = temp_dir("cwd-app-container");
  let app = root.join("app");
  std::fs::create_dir_all(&app).expect("app dir");
  let policy = NodeCwd::for_test(None, None, Some(&app));
  assert_eq!(
    policy.resolve_omitted().expect("app fallback"),
    canonical(&app)
  );
}

#[cfg(unix)]
#[test]
fn no_root_fallback_home_or_startup_and_explicit_root_only_by_config() {
  let policy = NodeCwd::for_test(Some("/"), None, None);
  assert_eq!(
    policy.resolve_omitted().expect("configured /"),
    PathBuf::from("/")
  );

  for (home, startup) in [
    (Some(Path::new("/")), Some(Path::new("/"))),
    (None, Some(Path::new("/"))),
  ] {
    let policy = NodeCwd::for_test(None, home, startup);
    let error = policy.resolve_omitted().expect_err("no root fallback");
    assert_eq!(error.code, ErrorCode::BadFrame);
    assert_eq!(error.reason(), Some(REASON_INVALID_PARAMS));
    assert_eq!(
      error.data.as_ref().expect("data")["field"],
      json!("workdir")
    );
    let search_error = policy
      .resolve_omitted_field("path")
      .expect_err("no root fallback");
    assert_eq!(
      search_error.data.as_ref().expect("data")["field"],
      json!("path")
    );
  }
}

#[cfg(unix)]
#[test]
fn configured_root_symlink_is_rejected_while_explicit_root_requests_stay_valid() {
  use std::os::unix::fs::symlink;

  let root = temp_dir("cwd-configured-root-link");
  let link = root.join("to-root");
  symlink("/", &link).expect("symlink to root");
  let policy = NodeCwd::for_test(Some(&link.to_string_lossy()), None, None);
  let error = policy
    .resolve_omitted()
    .expect_err("a configured symlink to / is not an explicit root request");
  assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
  let search_error = policy
    .resolve_omitted_field("path")
    .expect_err("the search default rejects the same link");
  assert_eq!(search_error.reason(), Some(REASON_ILLEGAL_ON_TARGET));

  let explicit_config = NodeCwd::for_test(Some("/"), None, None);
  assert_eq!(
    explicit_config.resolve_omitted().expect("configured /"),
    PathBuf::from("/")
  );

  let registry = Registry::new();
  assert_eq!(
    resolve_workdir(Some("/"), None, &registry, &policy).expect("explicit request /"),
    PathBuf::from("/"),
    "an explicitly requested root keeps its existing semantics"
  );
}

#[cfg(unix)]
#[test]
fn read_only_directory_is_accepted_without_a_write_probe() {
  use std::os::unix::fs::PermissionsExt;

  let root = temp_dir("cwd-readonly");
  let read_only = root.join("readonly");
  std::fs::create_dir_all(&read_only).expect("dir");
  std::fs::set_permissions(&read_only, std::fs::Permissions::from_mode(0o555)).expect("chmod");
  let configured = NodeCwd::for_test(Some(&read_only.to_string_lossy()), None, None);
  let startup = NodeCwd::for_test(None, None, Some(&read_only));
  let resolved = configured
    .resolve_omitted()
    .expect("configured read-only dir");
  assert_eq!(resolved, canonical(&read_only));
  assert_eq!(
    startup.resolve_omitted().expect("startup read-only dir"),
    canonical(&read_only)
  );
  std::fs::set_permissions(&read_only, std::fs::Permissions::from_mode(0o755)).expect("restore");
}

#[test]
fn invalid_configured_default_never_falls_back() {
  let root = temp_dir("cwd-bad-config");
  let home = root.join("home");
  let startup = root.join("startup");
  let file = root.join("file");
  std::fs::create_dir_all(&home).expect("home");
  std::fs::create_dir_all(&startup).expect("startup");
  std::fs::write(&file, "x").expect("file");

  for configured in [
    file.to_string_lossy().into_owned(),
    root.join("missing").to_string_lossy().into_owned(),
    "relative".to_string(),
    String::new(),
    format!("{}\0x", root.display()),
  ] {
    let policy = NodeCwd::for_test(Some(&configured), Some(&home), Some(&startup));
    assert!(
      policy.resolve_omitted().is_err(),
      "invalid configured default {configured:?} must fail, not fall back"
    );
  }
}

#[test]
fn omitted_workspace_workdir_is_dot_and_explicit_empty_is_refused() {
  let root = canonical(&temp_dir("cwd-ws"));
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: fs::path::display(&root),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open");
  let policy = NodeCwd::for_test(None, None, None);

  assert_eq!(
    resolve_workdir(None, Some("proj"), &registry, &policy).expect("omitted ws"),
    root
  );
  let empty = resolve_workdir(Some(""), Some("proj"), &registry, &policy)
    .expect_err("explicit empty must fail");
  assert_eq!(empty.reason(), Some(REASON_ILLEGAL_ON_TARGET));
  let escape =
    resolve_workdir(Some("../x"), Some("proj"), &registry, &policy).expect_err("escape must fail");
  assert!(escape.message.contains("climbs out"));
}

#[test]
fn node_omitted_uses_policy_and_explicit_path_is_strict() {
  let root = canonical(&temp_dir("cwd-node"));
  let configured = root.join("configured");
  std::fs::create_dir_all(&configured).expect("configured");
  let policy = NodeCwd::for_test(Some(&fs::path::display(&configured)), None, None);
  let registry = Registry::new();

  assert_eq!(
    resolve_workdir(None, None, &registry, &policy).expect("omitted node"),
    canonical(&configured)
  );
  assert_eq!(
    resolve_workdir(Some(&fs::path::display(&root)), None, &registry, &policy)
      .expect("explicit node dir"),
    root
  );
  assert!(
    resolve_workdir(Some(""), None, &registry, &policy).is_err(),
    "explicit empty must not fall back either"
  );
}

fn config_with(shells: ShellConfig) -> crate::config::Config {
  crate::config::Config {
    node_id: None,
    name: "node".to_string(),
    description: String::new(),
    machine: String::new(),
    global_shell: false,
    environment: crate::config::EnvironmentConfig::default(),
    sigil: "wss://example.invalid/sigil".to_string(),
    public_key: None,
    private_key: None,
    shells,
    mcp: crate::config::McpConfig::default(),
    streams: crate::config::StreamsConfig::default(),
    source: PathBuf::new(),
    node_mcp: Vec::new(),
  }
}

#[test]
fn shell_config_validates_default_workdir_syntax() {
  for bad in [String::new(), "relative".to_string(), "/tmp\0x".to_string()] {
    let config = ShellConfig {
      default_workdir: Some(bad),
      ..ShellConfig::default()
    };
    assert!(matches!(
      config_with(config).validate(),
      Err(crate::config::ConfigError::BadDefaultWorkdir(_))
    ));
  }
  let mut config = config_with(ShellConfig::default());
  config.shells.default_workdir = Some(if cfg!(windows) { r"C:\work" } else { "/work" }.into());
  config
    .validate()
    .expect("absolute default_workdir is valid");
}

#[cfg(windows)]
#[test]
fn a_drive_relative_default_does_not_fall_back_to_a_current_directory() {
  let fallback = temp_dir("cwd-native-fallback");
  for raw in [r"C:folder", r"\folder", r"\\.\C:\folder"] {
    let policy = NodeCwd::for_test(Some(raw), Some(&fallback), Some(&fallback));
    let error = policy.resolve_omitted().expect_err(raw);
    assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
  }
}
