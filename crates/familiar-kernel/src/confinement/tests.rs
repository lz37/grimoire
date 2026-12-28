use std::io;
use std::os::unix::process::ExitStatusExt;
use std::process::{self, Command};

use super::{X32_SYSCALL_BIT, install};

const PROBE: &str = "FAMILIAR_TEST_SECCOMP_PROBE";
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
