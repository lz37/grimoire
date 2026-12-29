use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io;
use std::net::TcpListener;
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{self, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use super::{X32_SYSCALL_BIT, install, install_stdio};

const PROBE: &str = "FAMILIAR_TEST_SECCOMP_PROBE";
const STDIO_PROBE: &str = "FAMILIAR_TEST_STDIO_PROBE";
const STDIO_FILE: &str = "FAMILIAR_TEST_STDIO_FILE";
const STDIO_PORT: &str = "FAMILIAR_TEST_STDIO_PORT";
const STDIO_PARENT: &str = "FAMILIAR_TEST_STDIO_PARENT";
const STDIO_SECRET: &str = "FAMILIAR_TEST_STDIO_SECRET";
const PROBE_OK: i32 = 42;

fn syscall(number: libc::c_long, arg: libc::c_ulong) -> libc::c_long {
  // SAFETY: Every probe uses a side-effect-free syscall or arguments that the
  // syscall cannot act on, even when testing a broken filter.
  unsafe { libc::syscall(number, arg, 0_u64, 0_u64, 0_u64, 0_u64, 0_u64) }
}

#[test]
fn denies_process_namespace_and_alternate_abi_syscalls() {
  if let Some(probe) = std::env::var_os(PROBE) {
    // SIGSYS in the alternate ABI cases must not leave a core dump.
    let core_limit = libc::rlimit {
      rlim_cur: 0,
      rlim_max: 0,
    };
    // SAFETY: The descriptor lives until setrlimit returns.
    assert_eq!(
      unsafe { libc::setrlimit(libc::RLIMIT_CORE, &raw const core_limit) },
      0
    );
    install().unwrap();
    match probe.to_str().unwrap() {
      "native" => {
        assert!(syscall(libc::SYS_getpid, 0) > 0);
        for (number, arg) in [
          // CLONE_THREAD by itself is invalid; it cannot launch a child.
          (libc::SYS_clone, libc::CLONE_THREAD as libc::c_ulong),
          (libc::SYS_clone3, 0),
          (libc::SYS_execve, 0),
          (libc::SYS_execveat, libc::c_ulong::MAX),
          (libc::SYS_unshare, 0),
          (libc::SYS_setns, libc::c_ulong::MAX),
          (libc::SYS_io_uring_setup, 0),
        ] {
          assert_eq!(syscall(number, arg), -1, "syscall {number}");
          assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::EPERM),
            "syscall {number}"
          );
        }
        process::exit(PROBE_OK);
      }
      "tagged" => syscall(libc::SYS_getpid | libc::c_long::from(X32_SYSCALL_BIT), 0),
      "legacy" => syscall(512, 0),
      _ => unreachable!("invalid test probe"),
    };
    panic!("alternate ABI syscall survived seccomp");
  }

  // TSYNC is irreversible. Run each trusted probe in a disposable test process.
  let executable = std::env::current_exe().unwrap();
  for probe in ["native", "tagged", "legacy"] {
    let result = Command::new(&executable)
      .args([
        "--exact",
        "confinement::tests::denies_process_namespace_and_alternate_abi_syscalls",
        "--nocapture",
      ])
      .env(PROBE, probe)
      .output()
      .unwrap();
    let status = result.status;
    let correct = if probe == "native" {
      status.code() == Some(PROBE_OK)
    } else {
      status.signal() == Some(libc::SIGSYS)
    };
    assert!(
      correct,
      "{probe} probe returned {status}: {}",
      String::from_utf8_lossy(&result.stderr)
    );
  }
}

fn syscall6(number: libc::c_long, arguments: [libc::c_ulong; 6]) -> libc::c_long {
  // SAFETY: Probes use side-effect-free syscalls or invalid arguments, and the
  // filter must reject them before the kernel validates those arguments.
  unsafe {
    libc::syscall(
      number,
      arguments[0],
      arguments[1],
      arguments[2],
      arguments[3],
      arguments[4],
      arguments[5],
    )
  }
}

fn assert_denied(number: libc::c_long, arguments: [libc::c_ulong; 6]) {
  let result = syscall6(number, arguments);
  let error = io::Error::last_os_error().raw_os_error();
  assert_eq!(result, -1, "syscall {number} was not denied");
  assert_eq!(error, Some(libc::EPERM), "syscall {number}");
}

#[test]
fn stdio_allowlist_denies_access_and_clears_ambient_state() {
  if std::env::var_os(STDIO_PROBE).is_some() {
    stdio_probe();
    return;
  }

  let executable = std::env::current_exe().unwrap();
  let unique = format!(
    "familiar-stdio-{}-{}",
    process::id(),
    SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap()
      .as_nanos()
  );
  let directory = std::env::temp_dir();
  let file_path = directory.join(format!("{unique}.txt"));
  fs::write(&file_path, b"controlled file contents\n").unwrap();
  let ambient_path = directory.join(format!("{unique}-ambient.txt"));
  let ambient = OpenOptions::new()
    .create(true)
    .truncate(true)
    .write(true)
    .open(&ambient_path)
    .unwrap();
  let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
  let port = listener.local_addr().unwrap().port();

  let run_probe = |kind: &str, stdin: Stdio, inherit: Option<libc::c_int>| {
    let mut command = Command::new(&executable);
    command
      .args([
        "--exact",
        "confinement::tests::stdio_allowlist_denies_access_and_clears_ambient_state",
        "--nocapture",
      ])
      .env(STDIO_PROBE, kind)
      .env(STDIO_FILE, file_path.as_os_str())
      .env(STDIO_PORT, port.to_string())
      .env(STDIO_PARENT, process::id().to_string())
      .env(STDIO_SECRET, "present-before-hardening")
      .stdin(stdin)
      .stdout(Stdio::piped())
      .stderr(Stdio::piped());
    if let Some(fd) = inherit {
      // SAFETY: dup2 and fcntl are async-signal-safe, and the descriptor stays
      // open in the parent through fork and exec.
      unsafe {
        command.pre_exec(move || {
          if libc::dup2(fd, 3) < 0 {
            return Err(io::Error::last_os_error());
          }
          if libc::fcntl(3, libc::F_SETFD, 0) < 0 {
            return Err(io::Error::last_os_error());
          }
          Ok(())
        });
      }
    }
    command.spawn().unwrap().wait_with_output().unwrap()
  };

  let native = run_probe("native", Stdio::piped(), Some(ambient.as_raw_fd()));
  assert_eq!(
    native.status.code(),
    Some(PROBE_OK),
    "native probe: {}",
    String::from_utf8_lossy(&native.stderr)
  );
  assert!(
    String::from_utf8_lossy(&native.stdout).contains("stdio-probe-ok"),
    "allowed stdout write did not complete: {}",
    String::from_utf8_lossy(&native.stdout)
  );
  assert_eq!(fs::read(&file_path).unwrap(), b"controlled file contents\n");
  assert_eq!(
    fs::read(&ambient_path).unwrap(),
    b"before\n",
    "an ambient descriptor write survived hardening"
  );
  listener.set_nonblocking(true).unwrap();
  match listener.accept() {
    Err(error) => assert_eq!(
      error.kind(),
      io::ErrorKind::WouldBlock,
      "loopback accept failed unexpectedly: {error}"
    ),
    Ok(_) => panic!("a denied connection reached the live loopback listener"),
  }

  for probe in ["tagged", "legacy"] {
    let result = run_probe(probe, Stdio::piped(), None);
    assert_eq!(
      result.status.signal(),
      Some(libc::SIGSYS),
      "{probe} probe returned {}: {}",
      result.status,
      String::from_utf8_lossy(&result.stderr)
    );
  }

  let nonpipe = run_probe("nonpipe", Stdio::null(), None);
  assert_eq!(
    nonpipe.status.code(),
    Some(PROBE_OK),
    "non-pipe stdio was not rejected: {}",
    String::from_utf8_lossy(&nonpipe.stderr)
  );

  drop(ambient);
  let _ = fs::remove_file(&file_path);
  let _ = fs::remove_file(&ambient_path);
}

fn stdio_probe() {
  let probe = std::env::var(STDIO_PROBE).unwrap();
  let file = CString::new(std::env::var(STDIO_FILE).unwrap()).unwrap();
  let port: u16 = std::env::var(STDIO_PORT).unwrap().parse().unwrap();
  let parent: i32 = std::env::var(STDIO_PARENT).unwrap().parse().unwrap();
  assert_eq!(
    std::env::var(STDIO_SECRET).unwrap(),
    "present-before-hardening"
  );

  let core_limit = libc::rlimit {
    rlim_cur: 0,
    rlim_max: 0,
  };
  // SAFETY: The descriptor lives until setrlimit returns.
  assert_eq!(
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &raw const core_limit) },
    0
  );

  if probe == "nonpipe" {
    assert!(install_stdio().is_err());
    process::exit(PROBE_OK);
  }

  if probe == "native" {
    let before = b"before\n";
    // SAFETY: fd 3 is the ambient descriptor supplied by the parent probe.
    let written = unsafe { libc::write(3, before.as_ptr().cast(), before.len()) };
    assert_eq!(
      written,
      before.len() as isize,
      "ambient fd 3 was not inherited"
    );
  }

  install_stdio().unwrap();
  assert!(std::env::var_os(STDIO_SECRET).is_none());
  assert!(std::env::var_os(STDIO_PROBE).is_none());
  // SAFETY: The environment pointer must be null after hardening.
  assert!(unsafe { libc::environ }.is_null());

  match probe.as_str() {
    "native" => {
      let after = b"after\n";
      // SAFETY: Only writes to the descriptor that hardening must close.
      let written = unsafe { libc::write(3, after.as_ptr().cast(), after.len()) };
      let error = io::Error::last_os_error().raw_os_error();
      assert_eq!(written, -1, "ambient fd survived hardening");
      assert_eq!(error, Some(libc::EBADF), "ambient fd write");
      assert_allowed_and_denied(&file, port, parent);
      process::exit(PROBE_OK);
    }
    "tagged" => {
      let _ = syscall(libc::SYS_getpid | libc::c_long::from(X32_SYSCALL_BIT), 0);
    }
    "legacy" => {
      let _ = syscall(512, 0);
    }
    _ => unreachable!("invalid stdio probe"),
  }
  panic!("alternate ABI syscall survived stdio seccomp");
}

fn assert_allowed_and_denied(file: &CString, port: u16, parent: i32) {
  let marker = b"stdio-probe-ok\n";
  // SAFETY: Writes a live static buffer to stdout.
  let written = unsafe { libc::write(libc::STDOUT_FILENO, marker.as_ptr().cast(), marker.len()) };
  assert_eq!(written, marker.len() as isize);

  let mut pollfd = libc::pollfd {
    fd: libc::STDIN_FILENO,
    events: libc::POLLIN,
    revents: 0,
  };
  // SAFETY: One initialized pollfd lives for the call.
  assert!(unsafe { libc::poll(&raw mut pollfd, 1, 0) } >= 0);

  let mut entropy = [0_u8; 16];
  let random = syscall6(
    libc::SYS_getrandom,
    [
      entropy.as_mut_ptr() as libc::c_ulong,
      entropy.len() as libc::c_ulong,
      0,
      0,
      0,
      0,
    ],
  );
  assert_eq!(random, entropy.len() as libc::c_long);

  let started = std::time::Instant::now();
  let wall = std::time::SystemTime::now();
  assert!(started.elapsed() <= std::time::Duration::from_secs(5));
  assert!(wall.duration_since(UNIX_EPOCH).is_ok());
  let mut map = std::collections::HashMap::new();
  map.insert("key", 7_u8);
  assert_eq!(map.get("key"), Some(&7));
  let buffer = vec![3_u8; 1 << 20];
  assert_eq!(buffer[0], 3);

  let path = file.as_ptr() as libc::c_ulong;
  let mut info: libc::stat = unsafe { std::mem::zeroed() };
  assert_denied(
    libc::SYS_openat,
    [
      libc::AT_FDCWD as libc::c_ulong,
      path,
      libc::O_RDONLY as libc::c_ulong,
      0,
      0,
      0,
    ],
  );
  assert_denied(
    libc::SYS_open,
    [path, libc::O_RDONLY as libc::c_ulong, 0, 0, 0, 0],
  );
  assert_denied(
    libc::SYS_newfstatat,
    [
      libc::AT_FDCWD as libc::c_ulong,
      path,
      (&raw mut info) as libc::c_ulong,
      0,
      0,
      0,
    ],
  );
  assert_denied(
    libc::SYS_readlinkat,
    [libc::AT_FDCWD as libc::c_ulong, path, 0, 0, 0, 0],
  );
  assert_denied(
    libc::SYS_faccessat,
    [
      libc::AT_FDCWD as libc::c_ulong,
      path,
      libc::F_OK as libc::c_ulong,
      0,
      0,
      0,
    ],
  );
  assert_denied(libc::SYS_chdir, [path, 0, 0, 0, 0, 0]);

  let sockaddr = libc::sockaddr_in {
    sin_family: libc::AF_INET as libc::sa_family_t,
    sin_port: port.to_be(),
    sin_addr: libc::in_addr {
      s_addr: u32::from_ne_bytes([127, 0, 0, 1]),
    },
    sin_zero: [0; 8],
  };
  let address = (&raw const sockaddr) as libc::c_ulong;
  let address_len = std::mem::size_of::<libc::sockaddr_in>() as libc::c_ulong;
  let mut socket_fds = [0_i32; 2];
  assert_denied(
    libc::SYS_socket,
    [
      libc::AF_INET as libc::c_ulong,
      libc::SOCK_STREAM as libc::c_ulong,
      0,
      0,
      0,
      0,
    ],
  );
  assert_denied(
    libc::SYS_socketpair,
    [
      libc::AF_UNIX as libc::c_ulong,
      libc::SOCK_STREAM as libc::c_ulong,
      0,
      (&raw mut socket_fds) as libc::c_ulong,
      0,
      0,
    ],
  );
  assert_denied(libc::SYS_connect, [0, address, address_len, 0, 0, 0]);
  assert_denied(libc::SYS_bind, [0, address, address_len, 0, 0, 0]);
  assert_denied(libc::SYS_listen, [0, 1, 0, 0, 0, 0]);
  assert_denied(libc::SYS_accept, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_accept4, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_sendto, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_recvfrom, [0, 0, 0, 0, 0, 0]);

  let parent = parent as libc::c_ulong;
  assert_denied(libc::SYS_getpid, [0; 6]);
  assert_denied(libc::SYS_getppid, [0; 6]);
  assert_denied(libc::SYS_gettid, [0; 6]);
  assert_denied(libc::SYS_kill, [parent, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_tkill, [parent, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_tgkill, [parent, parent, 0, 0, 0, 0]);
  assert_denied(libc::SYS_fork, [0; 6]);
  assert_denied(libc::SYS_vfork, [0; 6]);
  assert_denied(
    libc::SYS_clone,
    [libc::CLONE_THREAD as libc::c_ulong, 0, 0, 0, 0, 0],
  );
  assert_denied(libc::SYS_clone3, [0; 6]);
  assert_denied(libc::SYS_execve, [path, 0, 0, 0, 0, 0]);
  assert_denied(
    libc::SYS_execveat,
    [libc::AT_FDCWD as libc::c_ulong, path, 0, 0, 0, 0],
  );
  assert_denied(libc::SYS_unshare, [0; 6]);
  assert_denied(libc::SYS_setns, [0, 0, 0, 0, 0, 0]);
  assert_denied(
    libc::SYS_ptrace,
    [libc::PTRACE_ATTACH as libc::c_ulong, parent, 0, 0, 0, 0],
  );
  assert_denied(libc::SYS_process_vm_readv, [parent, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_process_vm_writev, [parent, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_pidfd_open, [parent, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_pidfd_getfd, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_io_uring_setup, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_io_uring_enter, [0, 0, 0, 0, 0, 0]);
  assert_denied(libc::SYS_io_uring_register, [0, 0, 0, 0, 0, 0]);
  assert_denied(
    libc::SYS_seccomp,
    [
      libc::SECCOMP_SET_MODE_FILTER as libc::c_ulong,
      0,
      0,
      0,
      0,
      0,
    ],
  );
  assert_denied(
    libc::SYS_prctl,
    [libc::PR_SET_NO_NEW_PRIVS as libc::c_ulong, 1, 0, 0, 0, 0],
  );
}
