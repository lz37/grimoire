use std::fs::{self, File};
use std::io::{self, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::ptr::{null, null_mut};
use std::time::Duration;

use uuid::Uuid;
use windows_sys::Win32::Foundation::{ERROR_CHILD_PROCESS_BLOCKED, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{
  CREATE_SUSPENDED, CreateProcessW, DETACHED_PROCESS, PROCESS_INFORMATION, STARTUPINFOW,
  TerminateProcess, WaitForSingleObject,
};

use super::{check, supervise_command, verify_worker, wide};

const MEMORY: usize = 192 * 1024 * 1024;
const MARKER: &str = "FAMILIAR_NATIVE_TEST_MARKER";
const PAYLOAD: &[u8] = b"synthetic";
const STEP_MS: u32 = 8_000;

struct Fixture(PathBuf);

impl Drop for Fixture {
  fn drop(&mut self) {
    if let Err(error) = fs::remove_file(&self.0) {
      eprintln!("removing the native test canary: {error}");
    }
  }
}

#[test]
fn native_worker_denies_positive_controlled_os_operations() {
  let path = std::env::temp_dir().join(format!("familiar-native-{}", Uuid::new_v4()));
  let mut file = File::options()
    .write(true)
    .create_new(true)
    .open(&path)
    .unwrap();
  let fixture = Fixture(path);
  file.write_all(PAYLOAD).unwrap();
  drop(file);
  assert_eq!(fs::read(&fixture.0).unwrap(), PAYLOAD);
  assert!(File::options().write(true).open(&fixture.0).is_ok());
  create_suspended_control().unwrap();

  let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
  let address = listener.local_addr().unwrap();
  accept_control(&listener, address);

  let mut host = Command::new(std::env::current_exe().unwrap())
    .args([
      "--ignored",
      "--exact",
      "appcontainer::tests::native_supervisor",
      "--nocapture",
    ])
    .env(MARKER, "controller only")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
  let mut input = host.stdin.take().unwrap();
  writeln!(
    input,
    "{}",
    serde_json::to_string(&(&fixture.0, address)).unwrap()
  )
  .unwrap();
  drop(input);
  let waited = unsafe { WaitForSingleObject(host.as_raw_handle(), STEP_MS) };
  if waited != WAIT_OBJECT_0 {
    let _ = host.kill();
  }
  let output = host.wait_with_output().unwrap();
  assert_eq!(waited, WAIT_OBJECT_0, "native probe did not exit");
  assert!(
    output.status.success()
      && String::from_utf8_lossy(&output.stdout).contains("NATIVE_DENIALS_OK"),
    "native probe failed: {}; {}",
    String::from_utf8_lossy(&output.stdout),
    String::from_utf8_lossy(&output.stderr),
  );

  listener.set_nonblocking(true).unwrap();
  assert_eq!(
    listener.accept().unwrap_err().kind(),
    io::ErrorKind::WouldBlock
  );
  listener.set_nonblocking(false).unwrap();
  accept_control(&listener, address);
  assert_eq!(fs::read(&fixture.0).unwrap(), PAYLOAD);
}

fn accept_control(listener: &TcpListener, address: SocketAddr) {
  let _client = TcpStream::connect_timeout(&address, Duration::from_secs(1)).unwrap();
  listener.accept().unwrap();
}

// These subprocess helpers exist only in the Rust unit-test binary, never in
// the product executable. The supervisor uses the exact production OS lane.
#[test]
#[ignore = "subprocess entry for the native denial test"]
fn native_supervisor() {
  assert_eq!(std::env::var(MARKER).unwrap(), "controller only");
  supervise_command(
    MEMORY,
    "familiar-kernel.exe --ignored --exact appcontainer::tests::native_guest --nocapture",
  )
  .unwrap();
}

#[test]
#[ignore = "confined subprocess entry for the native denial test"]
fn native_guest() {
  verify_worker(MEMORY).unwrap();
  let mut line = String::new();
  io::stdin().read_line(&mut line).unwrap();
  let (path, address): (PathBuf, SocketAddr) = serde_json::from_str(&line).unwrap();
  assert_eq!(
    fs::read(&path).unwrap_err().kind(),
    io::ErrorKind::PermissionDenied
  );
  assert_eq!(
    File::options().write(true).open(&path).unwrap_err().kind(),
    io::ErrorKind::PermissionDenied
  );
  assert!(matches!(
    std::env::var(MARKER),
    Err(std::env::VarError::NotPresent)
  ));
  assert!(TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_err());
  let failure = create_suspended_control().expect_err("the worker was able to create a process");
  assert!(
    failure.kind() == io::ErrorKind::PermissionDenied
      || failure.raw_os_error() == Some(ERROR_CHILD_PROCESS_BLOCKED as i32)
  );
  println!("NATIVE_DENIALS_OK");
}

// Use a real existing image in both cases but never resume it. No shell,
// external program or executable path supplied by the fixture is needed.
fn create_suspended_control() -> io::Result<()> {
  let exe = wide(std::env::current_exe()?);
  let mut info = PROCESS_INFORMATION::default();
  let startup = STARTUPINFOW {
    cb: size_of::<STARTUPINFOW>() as u32,
    ..Default::default()
  };
  if unsafe {
    CreateProcessW(
      exe.as_ptr(),
      null_mut(),
      null(),
      null(),
      0,
      CREATE_SUSPENDED | DETACHED_PROCESS,
      null(),
      null(),
      &startup,
      &mut info,
    )
  } == 0
  {
    return Err(io::Error::last_os_error());
  }
  // CreateProcessW has succeeded; both handles are now private to this test.
  let _thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
  let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
  check(
    unsafe { TerminateProcess(process.as_raw_handle(), 1) },
    "terminating the suspended control",
  )?;
  assert_eq!(
    unsafe { WaitForSingleObject(process.as_raw_handle(), STEP_MS) },
    WAIT_OBJECT_0
  );
  Ok(())
}
