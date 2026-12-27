use super::*;

fn args(values: &[&str]) -> Vec<OsString> {
  values.iter().map(|value| OsString::from(*value)).collect()
}

#[test]
fn bare_run_uses_the_platform_config_and_state_directory() {
  assert_eq!(
    parse(args(&[])),
    Ok(Command::Run(RunOptions {
      config: None,
      state_dir: None
    }))
  );
  assert_eq!(
    parse(args(&["--config", "/etc/weaved/config.toml"])),
    Ok(Command::Run(RunOptions {
      config: Some(PathBuf::from("/etc/weaved/config.toml")),
      state_dir: None,
    }))
  );
  assert_eq!(
    parse(args(&[
      "--config",
      "/etc/weaved/config.toml",
      "--state-dir",
      "/var/lib/weaved",
    ])),
    Ok(Command::Run(RunOptions {
      config: Some(PathBuf::from("/etc/weaved/config.toml")),
      state_dir: Some(PathBuf::from("/var/lib/weaved")),
    }))
  );
  // The flag order does not matter.
  assert_eq!(
    parse(args(&["--state-dir", "/var/lib/weaved"])),
    Ok(Command::Run(RunOptions {
      config: None,
      state_dir: Some(PathBuf::from("/var/lib/weaved")),
    }))
  );
}

#[test]
fn init_parses_every_flag() {
  assert_eq!(
    parse(args(&[
      "init",
      "--config",
      "/tmp/weaved.toml",
      "--state-dir",
      "/tmp/weaved-state",
      "--sigil",
      "wss://dsh.example.com/sigil",
      "--name",
      "win-box",
      "--force",
    ])),
    Ok(Command::Init(InitOptions {
      config: Some(PathBuf::from("/tmp/weaved.toml")),
      state_dir: Some(PathBuf::from("/tmp/weaved-state")),
      sigil: "wss://dsh.example.com/sigil".to_string(),
      name: Some("win-box".to_string()),
      force: true,
    }))
  );
}

#[test]
fn init_requires_a_sigil_url() {
  assert_eq!(
    parse(args(&["init", "--name", "win-box"])),
    Err(CliError::MissingSigil)
  );
  assert_eq!(
    parse(args(&["init", "--sigil"])),
    Err(CliError::MissingValue("--sigil".to_string()))
  );
}

#[test]
fn init_only_flags_are_rejected_without_the_subcommand() {
  assert_eq!(
    parse(args(&["--sigil", "wss://example/sigil"])),
    Err(CliError::UnknownArgument("--sigil".to_string()))
  );
  assert_eq!(
    parse(args(&["--force"])),
    Err(CliError::UnknownArgument("--force".to_string()))
  );
}

#[test]
fn help_and_version_win_over_everything() {
  assert_eq!(parse(args(&["--help"])), Ok(Command::Help));
  assert_eq!(parse(args(&["init", "--help"])), Ok(Command::Help));
  assert_eq!(parse(args(&["-V"])), Ok(Command::Version));
}

#[test]
fn identity_takes_one_path() {
  assert_eq!(
    parse(args(&["identity", "/work/proj"])),
    Ok(Command::Identity(IdentityOptions {
      path: PathBuf::from("/work/proj"),
    }))
  );
  assert_eq!(
    parse(args(&["identity"])),
    Err(CliError::MissingIdentityPath)
  );
}

#[test]
fn unknown_arguments_and_duplicate_subcommands_are_rejected() {
  assert_eq!(
    parse(args(&["status"])),
    Err(CliError::UnknownArgument("status".to_string()))
  );
  assert_eq!(
    parse(args(&["init", "init", "--sigil", "ws://x/sigil"])),
    Err(CliError::UnknownArgument("init".to_string()))
  );
  assert_eq!(
    parse(args(&["init", "--sigil=ws://x/sigil"])),
    Err(CliError::UnknownArgument(
      "--sigil=ws://x/sigil".to_string()
    ))
  );
}
