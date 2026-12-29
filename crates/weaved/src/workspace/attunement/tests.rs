use std::path::Path;
use std::time::Duration;

use sigil_protocol::rpc::workspace::EnvironmentSource;

use super::export::parse;
use super::*;
use crate::config::EnvironmentConfig;

#[test]
fn export_records_additions_overrides_and_null_deletions() {
  let parsed = parse(
    br#"{"KEEP":"1","OVERRIDE":"new","OLD":null}"#,
    EnvironmentSource::Direnv,
    false,
  )
  .expect("valid export");
  assert_eq!(parsed.env["KEEP"], "1");
  assert_eq!(parsed.env["OVERRIDE"], "new");
  assert!(!parsed.env.contains_key("OLD"));
  assert!(parsed.unset.contains("OLD"));
}

#[test]
fn windows_case_collision_is_one_variable_but_linux_keeps_both() {
  let bytes = br#"{"FOO":"x","foo":null,"Path":"wrong","PATH":"right"}"#;
  let windows = parse(bytes, EnvironmentSource::Mise, true).expect("windows export");
  assert_eq!(windows.env.len(), 1);
  assert_eq!(windows.env["Path"], "wrong");
  assert!(!windows.env.contains_key("PATH"));
  assert!(!windows.env.contains_key("FOO"));
  assert!(windows.unset.contains("foo"));
  assert_eq!(windows.unset.len(), 1);

  let unix = parse(bytes, EnvironmentSource::Mise, false).expect("unix export");
  assert_eq!(unix.env["FOO"], "x");
  assert_eq!(unix.env["PATH"], "right");
  assert_eq!(unix.env["Path"], "wrong");
  assert!(unix.unset.contains("foo"));

  let parsed = parse(
    br#"{"FOO":null,"foo":"set"}"#,
    EnvironmentSource::Mise,
    true,
  )
  .expect("set wins over earlier unset case variant");
  assert_eq!(parsed.env["foo"], "set");
  assert!(parsed.unset.is_empty());
}

#[test]
fn malformed_exports_are_invalid_without_echoing_values() {
  for (label, bytes) in [
    ("non-object", b"[1,2]".as_slice()),
    ("non-string", br#"{"A":7}"#.as_slice()),
    ("bad name", br#"{"A=B":"SECRET_VALUE"}"#.as_slice()),
    ("bad json", b"{not-json".as_slice()),
  ] {
    let error = parse(bytes, EnvironmentSource::Mise, false).expect_err(label);
    assert_eq!(
      error.code,
      sigil_protocol::error::ErrorCode::EnvironmentInvalid
    );
    assert_eq!(error.reason(), Some(REASON_ENVIRONMENT_INVALID));
    assert!(
      !error.message.contains("SECRET_VALUE"),
      "diagnostics must not echo exported values: {label}: {}",
      error.message
    );
  }
}

#[test]
fn budget_is_bounded_by_configured_timeout_request_and_caller_deadline() {
  let config = EnvironmentConfig {
    mise: true,
    mise_timeout_ms: 5_000,
    ..EnvironmentConfig::default()
  };
  assert_eq!(
    budget(&config, EnvironmentSource::Mise, Some(9_000), None),
    5_000,
    "request cannot exceed the node limit"
  );
  assert_eq!(
    budget(&config, EnvironmentSource::Mise, Some(1_000), None),
    1_000
  );
  assert_eq!(
    budget(
      &config,
      EnvironmentSource::Mise,
      None,
      Some(Duration::from_millis(3_500)),
    ),
    1_500,
    "caller deadline leaves response time"
  );
  assert_eq!(
    budget(
      &config,
      EnvironmentSource::Mise,
      Some(5_000),
      Some(Duration::from_millis(200)),
    ),
    1
  );
}

#[test]
fn native_activation_skips_without_running_a_manager() {
  let environment = Environment::activate(
    Path::new("/nonexistent-native-root"),
    &EnvironmentConfig::default(),
    None,
    None,
    None,
  )
  .expect("native open does not touch the filesystem");
  assert_eq!(environment.source, EnvironmentSource::Native);
  assert!(!environment.direnv);
  assert_eq!(
    environment.status,
    sigil_protocol::rpc::workspace::EnvironmentStatus::Skipped
  );
  assert!(environment.env.is_empty());
  assert!(environment.unset.is_empty());
}

#[test]
fn effective_generation_handles_add_override_delete_path_and_windows_case() {
  let mut left = Environment::skipped();
  left.env.insert("Path".into(), "/bin".into());
  left.env.insert("A".into(), "1".into());
  left.unset.insert("OLD".into());

  let mut same = Environment::skipped();
  same.env.insert("PATH".into(), "/bin".into());
  same.env.insert("A".into(), "1".into());
  same.unset.insert("old".into());
  assert!(
    !super::same_effective(&left, &same, false),
    "Linux names are case-sensitive"
  );
  assert!(
    super::same_effective(&left, &same, true),
    "Windows names compare case-insensitively"
  );

  let mut overridden = same.clone();
  overridden.env.insert("A".into(), "2".into());
  assert!(!super::same_effective(&left, &overridden, true));

  let mut added = overridden.clone();
  added.env.insert("NEW".into(), "x".into());
  assert!(!super::same_effective(&left, &added, true));

  let mut deleted = same.clone();
  deleted.env.remove("PATH");
  deleted.unset.insert("PATH".into());
  assert!(!super::same_effective(&left, &deleted, true));

  let mut path_only = same.clone();
  path_only.env.insert("PATH".into(), "/other".into());
  assert!(!super::same_effective(&left, &path_only, true));
}

#[cfg(unix)]
#[test]
fn manager_timeout_and_missing_binary_have_distinct_diagnostics() {
  use std::os::unix::fs::PermissionsExt;
  use std::time::Instant;

  use crate::test_support::temp_dir;

  let dir = temp_dir("attunement-timeout");
  let script = dir.join("slow-mise");
  std::fs::write(&script, "#!/bin/sh\nexec sleep 30\n").unwrap();
  std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
  let config = EnvironmentConfig {
    mise: true,
    mise_bin: Some(script.to_string_lossy().into_owned()),
    mise_timeout_ms: 100,
    ..EnvironmentConfig::default()
  };
  let started = Instant::now();
  let error = Environment::activate(&dir, &config, None, None, None).expect_err("times out");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentTimeout
  );
  assert_eq!(error.reason(), Some(REASON_ENVIRONMENT_TIMEOUT));
  assert_eq!(
    error.data.as_ref().and_then(|data| data["source"].as_str()),
    Some("mise")
  );
  assert!(
    started.elapsed() < Duration::from_secs(3),
    "timeout kills the manager group instead of waiting for sleep"
  );

  let missing = EnvironmentConfig {
    mise: true,
    mise_bin: Some(dir.join("missing-mise").to_string_lossy().into_owned()),
    ..EnvironmentConfig::default()
  };
  let error = Environment::activate(&dir, &missing, None, None, None).expect_err("missing bin");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentUnsupported
  );
  assert_eq!(error.reason(), Some(REASON_ENVIRONMENT_UNSUPPORTED));
}

#[test]
fn open_opt_out_records_native_without_spawning_the_configured_manager() {
  let config = EnvironmentConfig {
    mise: true,
    mise_bin: Some("/nonexistent/manager".to_string()),
    ..EnvironmentConfig::default()
  };
  let environment = Environment::activate(
    Path::new("/nonexistent-root"),
    &config,
    Some(false),
    None,
    None,
  )
  .expect("repair open opts out");
  assert_eq!(environment.source, EnvironmentSource::Native);
  assert!(!environment.direnv);
  assert_eq!(
    environment.status,
    sigil_protocol::rpc::workspace::EnvironmentStatus::Skipped
  );
}

#[cfg(unix)]
fn script(dir: &Path, name: &str, body: &str) -> String {
  use std::os::unix::fs::PermissionsExt;
  let path = dir.join(name);
  std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
  std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
  path.to_string_lossy().into_owned()
}

#[cfg(unix)]
#[test]
fn passive_fingerprints_do_not_block_on_fifos_and_distinguish_absent_from_invalid() {
  use std::time::Instant;

  use crate::test_support::temp_dir;

  let dir = temp_dir("attunement-passive");
  let absent = inputs(&dir, EnvironmentSource::Mise);
  let absent_mise = absent
    .iter()
    .find(|(name, _)| *name == "mise.toml")
    .expect("mise.toml is watched")
    .1;
  assert_eq!(
    absent_mise, None,
    "a missing file is absent, not unreadable"
  );

  let fifo = dir.join("mise.toml");
  assert!(
    std::process::Command::new("mkfifo")
      .arg(&fifo)
      .status()
      .unwrap()
      .success()
  );
  let started = Instant::now();
  let observed = inputs(&dir, EnvironmentSource::Mise);
  assert!(
    started.elapsed() < Duration::from_millis(500),
    "a FIFO must not block the passive fingerprint"
  );
  let observed_mise = observed
    .iter()
    .find(|(name, _)| *name == "mise.toml")
    .unwrap()
    .1;
  assert_eq!(observed_mise, Some(INPUT_INVALID));
  assert_ne!(observed_mise, None);

  let regular = temp_dir("attunement-passive-regular");
  std::fs::write(regular.join("mise.toml"), "[env]\n").unwrap();
  let observed = inputs(&regular, EnvironmentSource::Mise);
  let value = observed
    .iter()
    .find(|(name, _)| *name == "mise.toml")
    .unwrap()
    .1;
  assert!(value.is_some());
  assert_ne!(value, Some(INPUT_INVALID));
  assert_ne!(value, Some(INPUT_UNREADABLE));
}

#[cfg(unix)]
#[test]
fn configuration_changed_during_resolution_is_not_applied() {
  use crate::test_support::temp_dir;

  let dir = temp_dir("attunement-pre-export");
  let changing = script(
    &dir,
    "changing-mise",
    r#"printf '[env]\nchanged = true\n' > mise.toml
printf '{"A":"1"}'"#,
  );
  std::fs::write(dir.join("mise.toml"), "[env]\nA = \"1\"\n").unwrap();
  let config = EnvironmentConfig {
    mise: true,
    mise_bin: Some(changing),
    mise_timeout_ms: 2_000,
    ..EnvironmentConfig::default()
  };
  let error = Environment::activate(&dir, &config, None, None, None)
    .expect_err("a config edited during resolution must not bind its old export");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentInvalid
  );
  assert_eq!(
    error
      .data
      .as_ref()
      .and_then(|data| data["config_changed"].as_bool()),
    Some(true)
  );

  let stable_dir = temp_dir("attunement-pre-export-stable");
  let stable = script(&stable_dir, "stable-mise", r#"printf '{"A":"1"}'"#);
  std::fs::write(stable_dir.join("mise.toml"), "[env]\nA = \"1\"\n").unwrap();
  let config = EnvironmentConfig {
    mise: true,
    mise_bin: Some(stable),
    mise_timeout_ms: 2_000,
    ..EnvironmentConfig::default()
  };
  let environment =
    Environment::activate(&stable_dir, &config, None, None, None).expect("stable resolution");
  assert_eq!(environment.lookup("A"), Some("1"));
  assert_eq!(
    environment.inputs(),
    &inputs(&stable_dir, EnvironmentSource::Mise),
    "the stored fingerprint is the one compared before and after export"
  );
}

#[cfg(unix)]
#[test]
fn leader_exit_does_not_settle_while_either_pipe_remains_held() {
  use std::time::Instant;

  use crate::test_support::temp_dir;

  let dir = temp_dir("attunement-pipe-deadline");
  for (label, redirect) in [
    ("both-pipes", ""),
    ("stdout-pipe", "2>/dev/null"),
    ("stderr-pipe", ">/dev/null"),
  ] {
    let body = format!("(sleep 30) {redirect} &\necho $! > {label}.pid\nexit 0");
    let executable = script(&dir, label, &body);
    let config = EnvironmentConfig {
      mise: true,
      mise_bin: Some(executable),
      mise_timeout_ms: 120,
      ..EnvironmentConfig::default()
    };
    let started = Instant::now();
    let error =
      Environment::activate(&dir, &config, None, None, None).expect_err("held pipe must time out");
    assert_eq!(
      error.code,
      sigil_protocol::error::ErrorCode::EnvironmentTimeout,
      "{label}"
    );
    assert!(
      started.elapsed() < Duration::from_secs(3),
      "{label} was not bounded by mise_timeout_ms"
    );
    let pid: i32 = std::fs::read_to_string(dir.join(format!("{label}.pid")))
      .expect("background child pid")
      .trim()
      .parse()
      .expect("numeric pid");
    let until = Instant::now() + Duration::from_secs(1);
    while crate::test_support::alive(pid) && Instant::now() < until {
      std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
      !crate::test_support::alive(pid),
      "{label} descendant survived the timeout"
    );
  }

  let failing = script(
    &dir,
    "failed-with-descendant",
    "(sleep 30) &\necho 'mise: invalid export' >&2\nexit 1",
  );
  let config = EnvironmentConfig {
    mise: true,
    mise_bin: Some(failing),
    mise_timeout_ms: 2_000,
    ..EnvironmentConfig::default()
  };
  let started = Instant::now();
  let error = Environment::activate(&dir, &config, None, None, None).expect_err("manager failure");
  assert_eq!(
    error.code,
    sigil_protocol::error::ErrorCode::EnvironmentInvalid,
    "a failed manager releases inherited pipes and reports failure, not timeout"
  );
  assert!(started.elapsed() < Duration::from_secs(3));
}
