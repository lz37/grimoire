use std::io;
use std::mem::offset_of;

use libc::{
  BPF_ABS, BPF_JEQ, BPF_JGE, BPF_JMP, BPF_K, BPF_LD, BPF_RET, BPF_W, SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO, SECCOMP_RET_KILL_PROCESS, seccomp_data, sock_filter, sock_fprog,
};

// Linux UAPI: EM_X86_64 | __AUDIT_ARCH_64BIT | __AUDIT_ARCH_LE.
const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
const X32_SYSCALL_BIT: u32 = 0x4000_0000;
const DENY: u32 = SECCOMP_RET_ERRNO | libc::EPERM as u32;

// The stdio-isolated profile has no filesystem, network, or process
// namespace. It may only exchange NDJSON frames on inherited stdio, allocate
// memory, observe time, read kernel randomness, synchronize and clean up
// runtime-internal signals, and exit.
const ALLOWED_SYSCALLS: &[libc::c_long] = &[
  libc::SYS_read,
  libc::SYS_write,
  libc::SYS_writev,
  libc::SYS_poll,
  libc::SYS_mmap,
  libc::SYS_mprotect,
  libc::SYS_munmap,
  libc::SYS_brk,
  libc::SYS_mremap,
  libc::SYS_madvise,
  libc::SYS_rt_sigaction,
  libc::SYS_rt_sigprocmask,
  libc::SYS_rt_sigreturn,
  libc::SYS_sigaltstack,
  libc::SYS_futex,
  libc::SYS_exit,
  libc::SYS_gettimeofday,
  libc::SYS_clock_gettime,
  libc::SYS_exit_group,
  libc::SYS_getrandom,
];

const DENIED_SYSCALLS: &[libc::c_long] = &[
  libc::SYS_clone,
  libc::SYS_clone3,
  libc::SYS_fork,
  libc::SYS_vfork,
  libc::SYS_execve,
  libc::SYS_execveat,
  libc::SYS_unshare,
  libc::SYS_setns,
  libc::SYS_ptrace,
  libc::SYS_process_vm_readv,
  libc::SYS_process_vm_writev,
  libc::SYS_pidfd_getfd,
  // Submission queues can dispatch operations without the usual syscall entry.
  libc::SYS_io_uring_setup,
  libc::SYS_io_uring_enter,
  libc::SYS_io_uring_register,
];

const fn insn(code: u32, k: u32, jt: u8, jf: u8) -> sock_filter {
  sock_filter {
    code: code as u16,
    jt,
    jf,
    k,
  }
}

const fn load(offset: usize) -> sock_filter {
  insn(BPF_LD | BPF_W | BPF_ABS, offset as u32, 0, 0)
}

const fn jump(op: u32, k: u32, jt: u8, jf: u8) -> sock_filter {
  insn(BPF_JMP | BPF_K | op, k, jt, jf)
}

const fn ret(action: u32) -> sock_filter {
  insn(BPF_RET | BPF_K, action, 0, 0)
}

const NATIVE_ABI: &[sock_filter] = &[
  load(offset_of!(seccomp_data, arch)),
  jump(BPF_JEQ, AUDIT_ARCH_X86_64, 1, 0),
  ret(SECCOMP_RET_KILL_PROCESS),
  load(offset_of!(seccomp_data, nr)),
  // x32 shares the audit arch. Pre-5.4 kernels also accepted untagged 512..=547.
  jump(BPF_JGE, X32_SYSCALL_BIT, 0, 1),
  ret(SECCOMP_RET_KILL_PROCESS),
  jump(BPF_JGE, 512, 0, 2),
  jump(BPF_JGE, 548, 1, 0),
  ret(SECCOMP_RET_KILL_PROCESS),
];

const FILTER_LEN: usize = NATIVE_ABI.len() + 2 * DENIED_SYSCALLS.len() + 1;
static FILTER: [sock_filter; FILTER_LEN] = {
  let mut code = [ret(SECCOMP_RET_ALLOW); FILTER_LEN];
  let mut i = 0;
  while i < NATIVE_ABI.len() {
    code[i] = NATIVE_ABI[i];
    i += 1;
  }
  let mut syscall = 0;
  while syscall < DENIED_SYSCALLS.len() {
    code[i] = jump(BPF_JEQ, DENIED_SYSCALLS[syscall] as u32, 0, 1);
    code[i + 1] = ret(DENY);
    i += 2;
    syscall += 1;
  }
  code
};

const ALLOWLIST_LEN: usize = NATIVE_ABI.len() + 2 * ALLOWED_SYSCALLS.len() + 1;
static ALLOWLIST_FILTER: [sock_filter; ALLOWLIST_LEN] = {
  let mut code = [ret(DENY); ALLOWLIST_LEN];
  let mut i = 0;
  while i < NATIVE_ABI.len() {
    code[i] = NATIVE_ABI[i];
    i += 1;
  }
  let mut syscall = 0;
  while syscall < ALLOWED_SYSCALLS.len() {
    code[i] = jump(BPF_JEQ, ALLOWED_SYSCALLS[syscall] as u32, 0, 1);
    code[i + 1] = ret(SECCOMP_RET_ALLOW);
    i += 2;
    syscall += 1;
  }
  code[i] = ret(DENY);
  code
};

fn install_filter(filter: &'static [sock_filter]) -> Result<(), Box<dyn std::error::Error>> {
  // SAFETY: prctl takes unsigned long scalar arguments for this operation.
  let status = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1_u64, 0_u64, 0_u64, 0_u64) };
  if status != 0 {
    return Err(
      format!(
        "cannot set guest no_new_privs: {}",
        io::Error::last_os_error()
      )
      .into(),
    );
  }

  let program = sock_fprog {
    len: filter.len() as u16,
    filter: filter.as_ptr().cast_mut(),
  };
  // SAFETY: The kernel copies the program; its descriptor and instructions are live for the call.
  let status = unsafe {
    libc::syscall(
      libc::SYS_seccomp,
      libc::SECCOMP_SET_MODE_FILTER,
      libc::SECCOMP_FILTER_FLAG_TSYNC,
      &raw const program,
    )
  };
  match status {
    0 => Ok(()),
    -1 => Err(
      format!(
        "cannot install guest seccomp filter: {}",
        io::Error::last_os_error()
      )
      .into(),
    ),
    tid => Err(format!("cannot synchronize guest seccomp filter to thread {tid}").into()),
  }
}

/// Add a mandatory filter to the namespaces already established by bubblewrap.
pub(crate) fn install() -> Result<(), Box<dyn std::error::Error>> {
  install_filter(&FILTER)
}

/// Bind a local stdio executor to its controller process.
///
/// Arm the parent-death signal before verifying the expected parent so a
/// controller that dies during setup cannot pass as ready.
pub(crate) fn bind_parent(parent_pid: i32) -> Result<(), Box<dyn std::error::Error>> {
  // SAFETY: prctl takes scalar arguments for PR_SET_PDEATHSIG.
  let status = unsafe {
    libc::prctl(
      libc::PR_SET_PDEATHSIG,
      libc::SIGKILL as u64,
      0_u64,
      0_u64,
      0_u64,
    )
  };
  if status != 0 {
    return Err(
      format!(
        "cannot bind parent death signal: {}",
        io::Error::last_os_error()
      )
      .into(),
    );
  }
  // SAFETY: getppid has no preconditions.
  let actual = unsafe { libc::getppid() };
  if actual != parent_pid {
    return Err(format!("parent pid mismatch: expected {parent_pid}, got {actual}").into());
  }
  Ok(())
}

/// Confine a trusted plain process that has no namespaces to isolate it.
///
/// Require pipe or socket stdin/stdout, close every other descriptor, clear
/// the environment, then install the mandatory syscall allowlist.
pub(crate) fn install_stdio() -> Result<(), Box<dyn std::error::Error>> {
  validate_stdio()?;
  close_ambient_fds()?;
  clear_environment();
  install_filter(&ALLOWLIST_FILTER)
}

fn validate_stdio() -> io::Result<()> {
  for fd in [libc::STDIN_FILENO, libc::STDOUT_FILENO] {
    let mut info: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstat writes one struct for the live descriptor.
    if unsafe { libc::fstat(fd, &mut info) } != 0 {
      return Err(io::Error::last_os_error());
    }
    let kind = info.st_mode & libc::S_IFMT;
    if kind != libc::S_IFIFO && kind != libc::S_IFSOCK {
      return Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "stdio-isolated requires pipes or sockets for stdin and stdout",
      ));
    }
  }
  let mut info: libc::stat = unsafe { std::mem::zeroed() };
  // SAFETY: fstat writes one struct for the live descriptor.
  if unsafe { libc::fstat(libc::STDERR_FILENO, &mut info) } != 0 {
    return Err(io::Error::last_os_error());
  }
  let kind = info.st_mode & libc::S_IFMT;
  if kind != libc::S_IFIFO && kind != libc::S_IFSOCK && kind != libc::S_IFCHR {
    return Err(io::Error::new(
      io::ErrorKind::InvalidInput,
      "stdio-isolated requires a pipe, socket, or character device for stderr",
    ));
  }
  Ok(())
}

const MAX_FALLBACK_FD: libc::rlim_t = 1_048_576;

fn close_ambient_fds() -> io::Result<()> {
  // SAFETY: close_range only removes descriptors >= 3 from this process.
  let status = unsafe {
    libc::syscall(
      libc::SYS_close_range,
      3 as libc::c_uint,
      libc::c_uint::MAX,
      0 as libc::c_uint,
    )
  };
  if status == 0 {
    return Ok(());
  }
  // Older kernels lack close_range, and an outer OCI seccomp profile may deny
  // it; close every potentially inherited descriptor instead.
  let mut limit = libc::rlimit {
    rlim_cur: 0,
    rlim_max: 0,
  };
  // SAFETY: getrlimit writes the provided struct on success.
  if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
    return Err(io::Error::last_os_error());
  }
  if limit.rlim_cur == libc::RLIM_INFINITY || limit.rlim_cur > MAX_FALLBACK_FD {
    return Err(io::Error::new(
      io::ErrorKind::Unsupported,
      "cannot enumerate inherited descriptors on this kernel",
    ));
  }
  for fd in 3..limit.rlim_cur {
    // SAFETY: close only releases this process's descriptor.
    if unsafe { libc::close(fd as libc::c_int) } != 0 {
      let error = io::Error::last_os_error();
      if error.raw_os_error() != Some(libc::EBADF) {
        return Err(error);
      }
    }
  }
  Ok(())
}

fn clear_environment() {
  // SAFETY: environ and its entries belong to this process until cleared, and
  // the kernel-provided environment storage is writable.
  unsafe {
    let mut cursor = libc::environ;
    if cursor.is_null() {
      return;
    }
    while !(*cursor).is_null() {
      let entry = *cursor;
      let next = cursor.add(1);
      let length = libc::strlen(entry);
      std::ptr::write_bytes(entry.cast::<u8>(), 0, length);
      *cursor = std::ptr::null_mut();
      cursor = next;
    }
    libc::environ = std::ptr::null_mut();
  }
}

#[cfg(test)]
mod tests;
