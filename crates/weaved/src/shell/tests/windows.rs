use super::*;
use crate::shell::powershell::tests::{NATIVE_PROBE, NATIVE_TEXT, native_output_environment};

fn cmd() -> PathBuf {
  PathBuf::from(std::env::var_os("SystemRoot").expect("Windows system root"))
    .join("System32")
    .join("cmd.exe")
}

async fn run(mut command: CommandWrap) -> (Option<i32>, String, String) {
  let mut child = command.spawn().expect("spawn the native shell");
  let mut stdout_pipe = child.stdout().take().unwrap();
  let mut stderr_pipe = child.stderr().take().unwrap();
  let mut stdout = Vec::new();
  let mut stderr = Vec::new();
  let duration = Duration::from_secs(5);
  let (status, _, _) = tokio::time::timeout(duration, async {
    tokio::try_join!(
      crate::process::wait_tree(&mut *child, duration),
      stdout_pipe.read_to_end(&mut stdout),
      stderr_pipe.read_to_end(&mut stderr),
    )
  })
  .await
  .expect("the native shell exits")
  .expect("collect the native shell output");
  (
    status.code(),
    String::from_utf8_lossy(&stdout).into_owned(),
    String::from_utf8_lossy(&stderr).into_owned(),
  )
}

#[tokio::test]
async fn cmd_runs_with_a_configured_forward_slash_program_path() {
  let configured = cmd()
    .to_str()
    .expect("Unicode Windows system root")
    .replace('\\', "/");
  let shells = Shells::resolve(&ShellConfig {
    cmd: Some(configured),
    ..ShellConfig::default()
  });
  let (command, _) = command_for(
    shells.path(ShellKind::Cmd).expect("configured cmd"),
    ShellKind::Cmd,
    "echo cmd-one",
    &temp_dir("cmd-forward-slash-program"),
    &Environment::default(),
    None,
    None,
  )
  .expect("prepare configured cmd");
  let (code, stdout, stderr) = run(command).await;
  assert_eq!(code, Some(0), "{stderr}");
  assert_eq!(stdout.trim_end(), "cmd-one");
  assert!(stderr.is_empty(), "{stderr}");
}

#[tokio::test]
async fn cmd_keeps_quoted_redirection_in_the_requested_directory() {
  let root = temp_dir("cmd-quoted-redirection");
  let cwd = root.join("working folder");
  std::fs::create_dir(&cwd).unwrap();
  let cwd = std::fs::canonicalize(cwd).unwrap();
  let mut environment = Environment::default();
  environment.unset.insert("PATH".to_string());
  let (command, _) = command_for(
    &cmd(),
    ShellKind::Cmd,
    r#">"name with spaces.txt" echo ready & if defined PATH (exit 9) else (exit 17)"#,
    &cwd,
    &environment,
    None,
    None,
  )
  .expect("prepare cmd with a canonical Windows cwd");
  let (code, _, stderr) = run(command).await;
  assert_eq!(code, Some(17), "{stderr}");
  assert!(stderr.is_empty(), "{stderr}");
  let written = std::fs::read_to_string(cwd.join("name with spaces.txt")).unwrap();
  assert_eq!(written.trim(), "ready");
}

#[tokio::test]
async fn pwsh_applies_explicit_path_values_before_running_the_original_script() {
  let root = temp_dir("pwsh-explicit-path");
  let shells = Shells::detect();
  let pwsh = shells.path(ShellKind::Pwsh).expect("native PowerShell");
  let script = r#"using namespace System.Text
param([string]$Prefix = 'ready')
$path = [Environment]::GetEnvironmentVariable('PATH')
[Console]::WriteLine([StringBuilder]::new($Prefix).Append(':').Append([string]$path).ToString())
[Console]::WriteLine($null -eq $path)
exit 23"#;
  for path in [Some(r"C:\tool's bin;C:\another bin"), None] {
    let mut environment = Environment::default();
    if let Some(path) = path {
      environment.env.insert("Path".into(), path.into());
    } else {
      environment.unset.insert("pAtH".into());
    }
    let (command, _) = command_for(
      pwsh,
      ShellKind::Pwsh,
      script,
      &root,
      &environment,
      None,
      None,
    )
    .expect("prepare PowerShell");
    let (code, stdout, stderr) = run(command).await;
    assert_eq!(code, Some(23), "{stderr}");
    let expected_path = format!("ready:{}", path.unwrap_or_default());
    assert_eq!(
      stdout.lines().collect::<Vec<_>>(),
      [
        expected_path.as_str(),
        if path.is_none() { "True" } else { "False" },
      ]
    );
    assert!(stderr.is_empty(), "{stderr}");
  }
}

#[tokio::test]
async fn fresh_pwsh_decodes_utf8_from_a_native_pipeline_and_keeps_command_exit_semantics() {
  let root = temp_dir("pwsh-native-output");
  let shells = Shells::detect();
  let script = format!("{NATIVE_PROBE}\n& \"$env:SystemRoot\\System32\\cmd.exe\" /D /C 'exit 19'");
  let (command, _) = command_for(
    shells.path(ShellKind::Pwsh).expect("native PowerShell"),
    ShellKind::Pwsh,
    &script,
    &root,
    &native_output_environment(),
    None,
    None,
  )
  .expect("prepare PowerShell with its default environment");
  let (code, stdout, stderr) = run(command).await;
  assert_eq!(stdout.trim_end(), NATIVE_TEXT, "{stderr}");
  assert_eq!(code, Some(1), "{stderr}");
}

#[test]
fn cmd_refuses_a_unc_cwd_instead_of_switching_directories() {
  let unc = Path::new(r"\\?\UNC\server\share\project");
  let Err(error) = command_for(
    &cmd(),
    ShellKind::Cmd,
    "echo no",
    unc,
    &Environment::default(),
    None,
    None,
  ) else {
    panic!("cmd must not fall back to a different working directory");
  };
  assert_eq!(error.reason(), Some(fs::path::REASON_ILLEGAL_ON_TARGET));
}
