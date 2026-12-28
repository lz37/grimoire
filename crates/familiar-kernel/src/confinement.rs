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

/// Add a mandatory filter to the namespaces already established by bubblewrap.
pub(crate) fn install() -> Result<(), Box<dyn std::error::Error>> {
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
    len: FILTER_LEN as u16,
    filter: FILTER.as_ptr().cast_mut(),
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

#[cfg(test)]
mod tests;
