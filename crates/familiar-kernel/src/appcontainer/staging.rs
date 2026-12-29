use std::ffi::OsString;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{GENERIC_ALL, GENERIC_WRITE, LocalFree, MAX_PATH};
use windows_sys::Win32::Security::Authorization::{
  ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::Isolation::{
  CreateAppContainerProfile, DeleteAppContainerProfile,
};
use windows_sys::Win32::Security::{FreeSid, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::{
  CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_BACKUP_SEMANTICS,
  FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
  GetVolumeInformationByHandleW, OPEN_EXISTING,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::StationsAndDesktops::{
  CloseDesktop, CloseWindowStation, CreateDesktopW, CreateWindowStationW, GetProcessWindowStation,
  HDESK, HWINSTA, SetProcessWindowStation,
};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;
use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath};
use windows_sys::Win32::UI::WindowsAndMessaging::WINSTA_ALL_ACCESS;

use super::{check, last_os_error, owned, wide};

pub(super) const IMAGE: &str = "familiar-kernel.exe";

pub(super) struct Profile {
  pub(super) sid: PSID,
}

impl Profile {
  pub(super) fn create(name: &str) -> io::Result<Self> {
    let name = wide(name);
    let mut sid = null_mut();
    let description = wide("Familiar isolated QuickJS worker");
    // Register a fresh identity. Never reuse another worker's profile or a
    // pre-existing identity that could have host grants or a loopback exemption.
    hresult(
      unsafe {
        CreateAppContainerProfile(
          name.as_ptr(),
          name.as_ptr(),
          description.as_ptr(),
          null(),
          0,
          &mut sid,
        )
      },
      "creating the AppContainer profile",
    )?;
    Ok(Self { sid })
  }
}

impl Drop for Profile {
  fn drop(&mut self) {
    unsafe { FreeSid(self.sid) };
  }
}

pub(super) fn delete_profile(name: &[u16]) -> io::Result<()> {
  // The OS deletes only the current user's profile and succeeds if absent.
  let result = unsafe { DeleteAppContainerProfile(name.as_ptr()) };
  if result as u32 >> 16 == 0x8007 {
    return Err(io::Error::from_raw_os_error(result & 0xffff));
  }
  hresult(result, "deleting the AppContainer profile")
}

pub(super) struct Stage {
  pub(super) directory: Vec<u16>,
  pub(super) image: Vec<u16>,
}

impl Stage {
  pub(super) fn create(path: &Path, user: &str, sid: &str) -> io::Result<Self> {
    let directory = wide(path);
    let image = wide(path.join(IMAGE));
    // The install directory is never modified or granted to the guest. Keep the
    // copy and its cwd outside the AppContainer's writable profile directories.
    let access = Descriptor::new(&format!("D:P(A;;FA;;;SY)(A;;FA;;;{user})(A;;FRFX;;;{sid})"))?;
    let attributes = access.attributes();
    check(
      unsafe { CreateDirectoryW(directory.as_ptr(), &attributes) },
      "creating a private AppContainer runtime directory",
    )?;
    let stage = Self { directory, image };
    let mut copy = File::from(owned(
      unsafe {
        CreateFileW(
          stage.image.as_ptr(),
          GENERIC_WRITE,
          0,
          &attributes,
          CREATE_NEW,
          FILE_ATTRIBUTE_NORMAL,
          null_mut(),
        )
      },
      "creating the private AppContainer executable",
    )?);
    let mut source = File::open(std::env::current_exe()?)?;
    io::copy(&mut source, &mut copy)?;
    Ok(stage)
  }

  pub(super) fn environment(&self) -> io::Result<Vec<u16>> {
    let mut system = [0u16; MAX_PATH as usize];
    let length = unsafe { GetSystemWindowsDirectoryW(system.as_mut_ptr(), MAX_PATH) };
    if length == 0 {
      return Err(last_os_error("obtaining the Windows system root"));
    }
    if length >= MAX_PATH {
      return Err(io::Error::other("Windows system root exceeds MAX_PATH"));
    }
    // CreateProcess consults these profile locations. Supply only the isolated
    // runtime directory and the OS root, not the controller environment.
    let mut block = Vec::new();
    for (key, value) in [
      ("APPDATA=", self.directory.as_slice()),
      ("LOCALAPPDATA=", self.directory.as_slice()),
      ("SystemRoot=", &system[..=length as usize]),
      ("USERPROFILE=", self.directory.as_slice()),
    ] {
      block.extend(key.encode_utf16());
      block.extend_from_slice(value);
    }
    block.push(0);
    Ok(block)
  }
}

pub(super) fn create_ledger_directory(path: &Path, user: &str) -> io::Result<()> {
  let access = Descriptor::new(&format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})"))?;
  if unsafe { CreateDirectoryW(wide(path).as_ptr(), &access.attributes()) } == 0 {
    let error = io::Error::last_os_error();
    if error.kind() != io::ErrorKind::AlreadyExists {
      return Err(error);
    }
  }
  Ok(())
}

pub(super) fn local_app_data() -> io::Result<PathBuf> {
  let mut path = null_mut();
  // Resolve it from the current user's Windows profile, not TEMP or the cwd.
  let result = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, null_mut(), &mut path) };
  let parsed = hresult(
    result,
    "locating the Windows local application data directory",
  )
  .map(|()| PathBuf::from(unsafe { OsString::from_wide(wide_slice(path)) }));
  unsafe { CoTaskMemFree(path.cast()) };
  parsed
}

pub(super) fn require_acls(path: &Path) -> io::Result<()> {
  let path = wide(path);
  let dir = owned(
    unsafe {
      CreateFileW(
        path.as_ptr(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        null(),
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        null_mut(),
      )
    },
    "opening the AppContainer staging volume",
  )?;
  let mut flags = 0;
  check(
    unsafe {
      GetVolumeInformationByHandleW(
        dir.as_raw_handle(),
        null_mut(),
        0,
        null_mut(),
        null_mut(),
        &mut flags,
        null_mut(),
        0,
      )
    },
    "querying the AppContainer staging volume",
  )?;
  if flags & FILE_PERSISTENT_ACLS == 0 {
    return Err(io::Error::other(
      "AppContainer staging requires persistent Windows ACLs",
    ));
  }
  Ok(())
}

pub(super) struct Desktop {
  station: HWINSTA,
  desktop: HDESK,
  pub(super) name: String,
}

impl Desktop {
  pub(super) fn create(name: &str, user: &str, sid: &str) -> io::Result<Self> {
    let access = Descriptor::new(&format!(
      "D:P(A;;GA;;;SY)(A;;GA;;;{user})(A;;GA;;;{sid})S:(ML;;NW;;;LW)"
    ))?;
    let attributes = access.attributes();
    let previous = unsafe { GetProcessWindowStation() };
    if previous.is_null() {
      return Err(last_os_error("getting the supervisor window station"));
    }
    let station = unsafe {
      CreateWindowStationW(
        wide(name).as_ptr(),
        0,
        WINSTA_ALL_ACCESS as u32,
        &attributes,
      )
    };
    if station.is_null() {
      return Err(last_os_error("creating the AppContainer window station"));
    }
    let mut private = Self {
      station,
      desktop: null_mut(),
      name: format!("{name}\\Guest"),
    };
    // Switch only inside this dedicated, single-threaded supervisor. The child
    // never uses the controller's interactive desktop or clipboard.
    check(
      unsafe { SetProcessWindowStation(station) },
      "selecting the AppContainer window station",
    )?;
    private.desktop = unsafe {
      CreateDesktopW(
        wide("Guest").as_ptr(),
        null(),
        null(),
        0,
        GENERIC_ALL,
        &attributes,
      )
    };
    let creation_error = private
      .desktop
      .is_null()
      .then(|| last_os_error("creating the AppContainer desktop"));
    check(
      unsafe { SetProcessWindowStation(previous) },
      "restoring the supervisor window station",
    )?;
    if let Some(error) = creation_error {
      return Err(error);
    }
    Ok(private)
  }
}

impl Drop for Desktop {
  fn drop(&mut self) {
    if !self.desktop.is_null() {
      unsafe { CloseDesktop(self.desktop) };
    }
    unsafe { CloseWindowStation(self.station) };
  }
}

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
  fn new(sddl: &str) -> io::Result<Self> {
    let mut descriptor = null_mut();
    check(
      unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
          wide(sddl).as_ptr(),
          SDDL_REVISION_1,
          &mut descriptor,
          null_mut(),
        )
      },
      "building an AppContainer security descriptor",
    )?;
    Ok(Self(descriptor))
  }

  fn attributes(&self) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
      nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
      lpSecurityDescriptor: self.0,
      bInheritHandle: 0,
    }
  }
}

impl Drop for Descriptor {
  fn drop(&mut self) {
    unsafe { LocalFree(self.0) };
  }
}

pub(super) fn sid_string(sid: PSID) -> io::Result<String> {
  let mut text = null_mut();
  check(
    unsafe { ConvertSidToStringSidW(sid, &mut text) },
    "formatting a Windows SID",
  )?;
  let value = String::from_utf16_lossy(unsafe { wide_slice(text) });
  unsafe { LocalFree(text.cast()) };
  Ok(value)
}

// The caller owns a NUL-terminated UTF-16 buffer returned by Win32.
unsafe fn wide_slice<'a>(ptr: *const u16) -> &'a [u16] {
  let mut length = 0;
  while unsafe { *ptr.add(length) } != 0 {
    length += 1;
  }
  unsafe { std::slice::from_raw_parts(ptr, length) }
}

fn hresult(result: i32, stage: &'static str) -> io::Result<()> {
  if result < 0 {
    Err(io::Error::other(format!(
      "{stage}: HRESULT 0x{:08x}",
      result as u32
    )))
  } else {
    Ok(())
  }
}
