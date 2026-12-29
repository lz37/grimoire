use std::mem::MaybeUninit;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::{io, ptr};

use windows_sys::Win32::Security::{
  ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAceEx, CopySid, GetTokenInformation,
  InitializeAcl, InitializeSecurityDescriptor, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES,
  SECURITY_DESCRIPTOR, SetSecurityDescriptorControl, SetSecurityDescriptorDacl, TOKEN_QUERY,
  TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

// A SID has an eight-byte header followed by up to 15 DWORD subauthorities.
const SID_WORDS: usize = 17;
const ACL_WORDS: usize = (size_of::<ACL>()
  + std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart)
  + SID_WORDS * size_of::<u32>())
.div_ceil(size_of::<u32>());
const SECURITY_DESCRIPTOR_REVISION: u32 = 1;

pub(super) struct Account([u32; SID_WORDS]);

impl Account {
  pub(super) fn current() -> io::Result<Self> {
    let mut token = ptr::null_mut();
    // SAFETY: the pseudo-handle denotes our process and token is writable.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
      return Err(io::Error::last_os_error());
    }
    // SAFETY: OpenProcessToken returned an owned handle.
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    #[repr(C)]
    struct User {
      info: TOKEN_USER,
      sid: [u32; SID_WORDS],
    }
    let mut user = MaybeUninit::<User>::uninit();
    let mut size = 0;
    let mut account = Self([0; SID_WORDS]);
    // SAFETY: the aligned buffer has space for TOKEN_USER and a maximum SID.
    // On success the returned SID is valid while the stack buffer lives.
    if unsafe {
      GetTokenInformation(
        token.as_raw_handle(),
        TokenUser,
        user.as_mut_ptr().cast(),
        size_of::<User>() as u32,
        &mut size,
      ) == 0
        || CopySid(
          size_of::<Self>() as u32,
          account.0.as_mut_ptr().cast(),
          (*user.as_ptr()).info.User.Sid,
        ) == 0
    } {
      return Err(io::Error::last_os_error());
    }
    Ok(account)
  }

  /// Use a non-inheritable handle and a DACL that only grants the node account
  /// access. This limits local exposure; exact job membership is still required.
  pub(super) fn restricted<T>(
    &self,
    inherit_ace: u32,
    create: impl FnOnce(&mut SECURITY_ATTRIBUTES) -> io::Result<T>,
  ) -> io::Result<T> {
    let mut acl = [0_u32; ACL_WORDS];
    let dacl = acl.as_mut_ptr().cast::<ACL>();
    let mut descriptor = MaybeUninit::<SECURITY_DESCRIPTOR>::uninit();
    let descriptor = descriptor.as_mut_ptr().cast();
    // SAFETY: these aligned buffers live through the creation call; the SID is
    // a kernel-provided token SID copied by Account::current.
    if unsafe {
      InitializeAcl(dacl, size_of_val(&acl) as u32, ACL_REVISION) == 0
        || AddAccessAllowedAceEx(
          dacl,
          ACL_REVISION,
          inherit_ace,
          FILE_ALL_ACCESS,
          self.0.as_ptr().cast_mut().cast(),
        ) == 0
        || InitializeSecurityDescriptor(descriptor, SECURITY_DESCRIPTOR_REVISION) == 0
        || SetSecurityDescriptorDacl(descriptor, 1, dacl, 0) == 0
        || SetSecurityDescriptorControl(descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED) == 0
    } {
      return Err(io::Error::last_os_error());
    }
    create(&mut SECURITY_ATTRIBUTES {
      nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
      lpSecurityDescriptor: descriptor,
      bInheritHandle: 0,
    })
  }
}
