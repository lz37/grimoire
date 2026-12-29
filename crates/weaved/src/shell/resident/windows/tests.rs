use std::time::Duration;

use tokio::time::timeout;

use super::*;
use crate::shell::powershell::tests::{NATIVE_PROBE, NATIVE_TEXT, native_output_environment};
use crate::test_support::temp_dir;

// A cold command lookup can load modules even after PowerShell has started.
const DRIVER_TIMEOUT: Duration = Duration::from_secs(15);

async fn start(root: &Path, environment: &Environment) -> Process {
  let shells = crate::shell::Shells::detect();
  let pwsh = shells
    .path(sigil_protocol::rpc::shell::ShellKind::Pwsh)
    .expect("native Windows tests require pwsh on PATH");
  timeout(DRIVER_TIMEOUT, Process::start(pwsh, root, environment))
    .await
    .expect("driver startup is bounded")
    .expect("start a real resident PowerShell")
}

struct Turn {
  exit: i32,
  stdout: String,
  stderr: String,
  exited: bool,
}

async fn turn(process: &mut Process, directory: Option<&Path>, code: &str) -> Turn {
  let (mut output, [mut out, mut err]) = Outputs::open().unwrap();
  let mut stdout = String::new();
  let mut stderr = String::new();
  let (reply, out_read, err_read) = timeout(DRIVER_TIMEOUT, async {
    tokio::join!(
      async {
        let result = process.evaluate(&mut output, directory, None, code).await;
        drop(output);
        result
      },
      out.read_to_string(&mut stdout),
      err.read_to_string(&mut stderr),
    )
  })
  .await
  .unwrap_or_else(|_| panic!("timed out waiting for PowerShell reply and both outputs: {code}"));
  out_read.expect("stdout drains");
  err_read.expect("stderr drains");
  let status = timeout(Duration::from_secs(3), process.clean())
    .await
    .expect("tree cleanup is bounded")
    .expect("verify descendants stopped");
  let exited = status.is_some();
  let reply = reply.expect("read driver reply");
  let status = status.unwrap_or_else(|| match reply {
    Some(Reply::Exit(status)) => status,
    _ => panic!("expected a PowerShell exit code: stdout={stdout:?}, stderr={stderr:?}"),
  });
  Turn {
    exit: status.code().expect("Windows exit code"),
    stdout,
    stderr,
    exited,
  }
}

#[tokio::test]
async fn a_native_turn_retains_functions_environment_and_a_literal_cwd() {
  let root = temp_dir("pwsh-resident-state");
  let dir = root.join("\u{4e2d} [literal]");
  std::fs::create_dir(&dir).unwrap();
  let dir = std::fs::canonicalize(dir).unwrap();
  let mut environment = Environment::default();
  environment.unset.insert("PATH".into());
  environment
    .env
    .insert("WEAVED_TEST_VALUE".into(), "initial".into());
  let mut process = start(&root, &environment).await;
  let set = turn(
    &mut process,
    Some(&dir),
    "$residentValue = 'retained'; $env:WEAVED_TEST_VALUE += '-changed'; function Show-WeavedValue { \"$residentValue/$env:WEAVED_TEST_VALUE\" }",
  )
  .await;
  assert_eq!(set.exit, 0, "{}", set.stderr);
  let get = turn(
    &mut process,
    None,
    "Show-WeavedValue; 'cwd' > 'proof.txt'; [Environment]::GetEnvironmentVariable('PATH') -eq $null",
  )
  .await;
  assert_eq!(get.exit, 0, "{}", get.stderr);
  assert!(
    get.stdout.contains("retained/initial-changed"),
    "{}",
    get.stdout
  );
  assert!(
    get.stdout.lines().any(|line| line.trim() == "True"),
    "{}",
    get.stdout
  );
  assert_eq!(process.cwd().unwrap(), dir);
  assert_eq!(
    std::fs::read_to_string(dir.join("proof.txt"))
      .unwrap()
      .trim(),
    "cwd"
  );
  assert!(!root.join("proof.txt").exists());
  process.stop().await;
}

#[tokio::test]
async fn syntax_eof_and_native_failures_do_not_consume_the_next_turn() {
  let root = temp_dir("pwsh-resident-input");
  let mut process = start(&root, &Environment::default()).await;
  assert_eq!(
    turn(&mut process, None, "$retained = 'intact'").await.exit,
    0
  );
  let malformed = turn(&mut process, None, "$retained = 'unterminated").await;
  assert_ne!(malformed.exit, 0);
  assert!(!malformed.stderr.is_empty());
  let checked = turn(
    &mut process,
    None,
    "if ([Console]::ReadLine() -eq $null) { [Console]::WriteLine($retained) }; 'piped' | ForEach-Object { $_ }",
  )
  .await;
  assert_eq!(checked.exit, 0, "{}", checked.stderr);
  assert_eq!(
    checked.stdout.lines().collect::<Vec<_>>(),
    ["intact", "piped"]
  );
  let failed = turn(
    &mut process,
    None,
    "& \"$env:SystemRoot\\System32\\cmd.exe\" /D /C 'exit 41'",
  )
  .await;
  assert_eq!(failed.exit, 41, "{}", failed.stderr);
  let native_output = turn(
    &mut process,
    None,
    "Write-Host 'host-line'; & \"$env:SystemRoot\\System32\\cmd.exe\" /D /C 'echo native-line'; [Console]::Error.WriteLine('stderr-line')",
  )
  .await;
  assert_eq!(native_output.exit, 0, "{}", native_output.stderr);
  assert_eq!(native_output.stdout.matches("host-line").count(), 1);
  assert_eq!(native_output.stdout.matches("native-line").count(), 1);
  assert_eq!(native_output.stderr.trim(), "stderr-line");
  let unknown = turn(&mut process, None, "Weaved-NoSuch-Command-For-The-Test").await;
  assert_ne!(unknown.exit, 0);
  assert!(
    unknown
      .stderr
      .contains("Weaved-NoSuch-Command-For-The-Test")
  );
  let thrown = turn(&mut process, None, "throw 'persistent-turn-error'").await;
  assert_ne!(thrown.exit, 0);
  assert!(thrown.stderr.contains("persistent-turn-error"));
  let after = turn(&mut process, None, "[Console]::WriteLine($retained)").await;
  assert_eq!(after.stdout.trim(), "intact");
  let exit = turn(&mut process, None, "exit 23").await;
  assert!(exit.exited, "an explicit exit retires this interpreter");
  assert_eq!(exit.exit, 23);
}

#[tokio::test]
async fn native_commands_keep_working_after_cleanup_and_report_their_exit_code() {
  let root = temp_dir("pwsh-resident-native-turns");
  let mut process = start(&root, &native_output_environment()).await;
  let first = turn(
    &mut process,
    None,
    r#"$kept = 'same-interpreter'; & "$env:SystemRoot\System32\cmd.exe" /D /C 'echo first'"#,
  )
  .await;
  assert_eq!(first.exit, 0, "{}", first.stderr);
  assert_eq!(first.stdout.trim(), "first");

  let failed = turn(
    &mut process,
    None,
    r#"end { & "$env:SystemRoot\System32\cmd.exe" /D /C 'echo second&exit 41' }"#,
  )
  .await;
  assert_eq!(failed.stdout.trim(), "second", "{}", failed.stderr);
  assert_eq!(failed.exit, 41, "{}", failed.stderr);
  assert!(!failed.exited);

  let retained = turn(
    &mut process,
    None,
    r#"if ([Console]::ReadLine() -eq $null) { "$kept/$LASTEXITCODE" }"#,
  )
  .await;
  assert_eq!(retained.exit, 0, "{}", retained.stderr);
  assert_eq!(retained.stdout.trim(), "same-interpreter/41");

  let handled = turn(
    &mut process,
    None,
    r#"& "$env:SystemRoot\System32\cmd.exe" /D /C 'exit 37'; 'handled'"#,
  )
  .await;
  assert_eq!(handled.exit, 0, "{}", handled.stderr);
  assert_eq!(handled.stdout.trim(), "handled");

  let next = turn(&mut process, None, NATIVE_PROBE).await;
  assert_eq!(next.exit, 0, "{}", next.stderr);
  assert_eq!(next.stdout.trim_end(), NATIVE_TEXT);
  process.stop().await;
}

const DESCENDANT_PATH: &str = "WEAVED_RESIDENT_TEST_CHILD";

#[test]
#[ignore = "child fixture started in the interpreter's Job Object"]
fn descendant_holds_a_handle() {
  let ready = PathBuf::from(std::env::var_os(DESCENDANT_PATH).expect("fixture path from the test"));
  let pending = ready.with_extension("pending");
  std::fs::write(&pending, std::process::id().to_string()).unwrap();
  std::fs::rename(pending, ready).unwrap();
  std::thread::sleep(Duration::from_secs(30));
}

#[tokio::test]
async fn a_thread_job_is_stopped_before_the_next_turn() {
  let root = temp_dir("pwsh-resident-thread-job");
  let ready = root.join("thread-started");
  let mut environment = Environment::default();
  environment
    .env
    .insert("WEAVED_THREAD_READY".into(), ready.to_str().unwrap().into());
  let mut process = start(&root, &environment).await;
  let launched = turn(
    &mut process,
    None,
    r#"
$kept = 'same-interpreter'
$worker = Start-ThreadJob -ArgumentList $env:WEAVED_THREAD_READY -ScriptBlock {
    param($ready)
    [IO.File]::WriteAllText($ready, 'ran in the interpreter')
    while ($true) { Start-Sleep -Seconds 10 }
}
while (-not [IO.File]::Exists($env:WEAVED_THREAD_READY)) { Start-Sleep -Milliseconds 10 }
"#,
  )
  .await;
  assert_eq!(launched.exit, 0, "{}", launched.stderr);
  assert_eq!(
    std::fs::read_to_string(ready).unwrap(),
    "ran in the interpreter"
  );
  let next = turn(
    &mut process,
    None,
    "[Console]::WriteLine($kept + '/' + $worker.State)",
  )
  .await;
  assert_eq!(next.exit, 0, "{}", next.stderr);
  assert_eq!(next.stdout.trim(), "same-interpreter/Stopped");
  process.stop().await;
}

#[tokio::test]
async fn a_live_descendant_is_reaped_without_replacing_the_interpreter() {
  use std::os::windows::io::{FromRawHandle, OwnedHandle};

  use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
  use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
  };

  let root = temp_dir("pwsh-resident-descendants");
  let ready = root.join("started");
  let mut environment = Environment::default();
  environment
    .env
    .insert(DESCENDANT_PATH.into(), ready.to_str().unwrap().into());
  environment.env.insert(
    "WEAVED_RESIDENT_TEST_EXE".into(),
    std::env::current_exe().unwrap().to_str().unwrap().into(),
  );
  let mut process = start(&root, &environment).await;
  let code = r#"
$kept = 'same-interpreter'
$info = [Diagnostics.ProcessStartInfo]::new($env:WEAVED_RESIDENT_TEST_EXE)
$info.UseShellExecute = $false
foreach ($arg in '--ignored','--exact','shell::resident::process::tests::descendant_holds_a_handle') { $info.ArgumentList.Add($arg) }
$child = [Diagnostics.Process]::Start($info)
while (-not [IO.File]::Exists($env:WEAVED_RESIDENT_TEST_CHILD)) { Start-Sleep -Milliseconds 10 }
[Console]::WriteLine($child.Id)
"#;
  let (mut output, [mut out, _err]) = Outputs::open().unwrap();
  let reply = timeout(
    Duration::from_secs(5),
    process.evaluate(&mut output, None, None, code),
  )
  .await
  .expect("real child reached its fixture")
  .unwrap();
  let Some(Reply::Exit(status)) = reply else {
    panic!("the interpreter should stay resident");
  };
  assert!(status.success());
  drop(output);
  let mut actual = String::new();
  out.read_to_string(&mut actual).await.unwrap();
  let pid = std::fs::read_to_string(ready)
    .unwrap()
    .parse::<u32>()
    .unwrap();
  assert_eq!(actual.trim().parse::<u32>().unwrap(), pid);
  // SAFETY: on success OpenProcess transfers a handle to the observed child.
  let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
  assert!(!handle.is_null(), "can open the launched descendant");
  // SAFETY: the successful call transferred ownership of a SYNCHRONIZE handle.
  let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
  // SAFETY: the retained child handle permits a nonblocking status check.
  assert_eq!(
    unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
    WAIT_TIMEOUT,
    "the descendant is alive before cleanup"
  );
  assert!(
    timeout(Duration::from_secs(3), process.clean())
      .await
      .expect("descendant cleanup is bounded")
      .expect("reap descendants without retiring the interpreter")
      .is_none()
  );
  // SAFETY: the same retained handle still identifies that exact child.
  assert_eq!(
    unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
    WAIT_OBJECT_0
  );
  let next = turn(
    &mut process,
    None,
    r#"[Console]::WriteLine($kept); & "$env:SystemRoot\System32\cmd.exe" /D /C 'echo reaped'"#,
  )
  .await;
  assert_eq!(next.exit, 0, "{}", next.stderr);
  assert_eq!(
    next.stdout.lines().collect::<Vec<_>>(),
    ["same-interpreter", "reaped"]
  );
  process.stop().await;
}
