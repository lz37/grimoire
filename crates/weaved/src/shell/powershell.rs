//! Initialize Windows PowerShell before it evaluates user code.

use tokio::process::Command;

use crate::workspace::Environment;

const PATH_SNAPSHOT: &str = "WEAVED_PWSH_START_PATH";
const SOURCE: &str = "WEAVED_PWSH_COMMAND";
pub(super) const RESTORE_PATH: &str = include_str!("powershell/restore-path.ps1");

/// PowerShell prepends its executable directory during startup. Save the
/// already-configured PATH (including any bridge) when the workspace overrides
/// it, so the first command sees that value rather than the startup default.
pub(super) fn snapshot_configured_path(command: &mut Command, environment: &Environment) -> bool {
  if environment.lookup("PATH").is_none() && !environment.is_unset("PATH") {
    return false;
  }
  let path = command
    .as_std()
    .get_envs()
    .find(|(name, _)| name.eq_ignore_ascii_case("PATH"))
    .and_then(|(_, path)| path)
    .map(std::ffi::OsStr::to_os_string);
  match path {
    Some(path) => command.env(PATH_SNAPSHOT, path),
    None => command.env_remove(PATH_SNAPSHOT),
  };
  true
}

const ONE_SHOT: &str = r#"
. (& {
    $ErrorActionPreference = 'Stop'
    # PowerShell uses this decoder for piped native stdout and stderr.
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $source = $env:WEAVED_PWSH_COMMAND
    $env:WEAVED_PWSH_COMMAND = $null
    $program = [ScriptBlock]::Create($source)
    $ast = $program.Ast
    $block = $ast.EndBlock ?? $ast.ProcessBlock ?? $ast.BeginBlock
    if ($null -eq $block) { return $program }
    $end = if ($block.Unnamed) { $source.Length } else { $block.Extent.EndOffset - 1 }
    # A dot-source command can hide a failed native pipeline. Keep pwsh
    # -Command's exit 1 for a final failure, and leave explicit exit alone.
    [ScriptBlock]::Create($source.Insert($end, "`n`nif (-not `$?) { exit 1 }`n"))
})
"#;

/// Keep user source separate from startup initialization, including PowerShell
/// declarations that need to remain at the start of the script.
pub(super) fn stage_command(
  command: &mut Command,
  environment: &Environment,
  source: &str,
) -> &'static str {
  static WITH_PATH: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| format!("{RESTORE_PATH}{ONE_SHOT}"));
  command.env(SOURCE, source);
  if snapshot_configured_path(command, environment) {
    &WITH_PATH
  } else {
    ONE_SHOT
  }
}

#[cfg(test)]
pub(super) mod tests {
  use std::io::Write as _;

  use super::Environment;

  pub(in crate::shell) const NATIVE_TEXT: &str = "native: validate \u{4e2d}\u{6587} 42";
  pub(in crate::shell) const NATIVE_PROBE: &str = r#"
& $env:WEAVED_TEST_UTF8_PRODUCER --ignored --exact shell::powershell::tests::writes_native_utf8 --nocapture |
    Where-Object { $_.StartsWith('native: ') }
"#;

  pub(in crate::shell) fn native_output_environment() -> Environment {
    let mut environment = Environment::default();
    let exe = std::env::current_exe().expect("native output fixture executable");
    environment.env.insert(
      "WEAVED_TEST_UTF8_PRODUCER".into(),
      exe.to_str().expect("Unicode fixture executable").into(),
    );
    environment
  }

  #[test]
  #[ignore = "native producer launched through a PowerShell pipeline"]
  fn writes_native_utf8() {
    writeln!(std::io::stdout().lock(), "\n{NATIVE_TEXT}").expect("write UTF-8 bytes to the pipe");
  }
}
