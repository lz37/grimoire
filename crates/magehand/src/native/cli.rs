use std::env;
#[cfg(unix)]
use std::fs;
use std::fs::File;
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::ExitCode;

#[cfg(unix)]
use sigil_protocol::version::MAX_FRAME_BYTES;

#[cfg(unix)]
use super::{BIN_DIR, TEMP_PREFIX};
use super::{Invocation, MAX_INVOCATION_BYTES, Output, SOCKET_ENV};
use crate::route::input_marker;

/// Run an injected applet, or return control to the daemon's regular CLI.
pub fn maybe_run(daemon_name: &str) -> Option<ExitCode> {
  let mut args = env::args_os();
  let invoked = args.next()?;
  let socket = env::var_os(SOCKET_ENV);
  let socket = socket.as_deref().map(Path::new);
  #[cfg(unix)]
  let name = {
    let invoked = Path::new(&invoked);
    let name = invoked.file_name()?.to_str()?;
    if name == daemon_name || !is_bridge_entry(invoked, socket) {
      return None;
    }
    name
  };
  #[cfg(windows)]
  let executable = env::current_exe().ok()?;
  #[cfg(windows)]
  let (name, socket) = {
    // GetModuleFileName identifies the image Windows loaded, not the
    // spelling supplied by the caller in argv[0].
    drop(invoked);
    super::windows::entry(&executable, daemon_name, socket)?
  };
  Some(match run(name, socket, args) {
    Ok(code) => ExitCode::from(code),
    Err(error) => {
      eprintln!("{name}: {error}");
      ExitCode::FAILURE
    }
  })
}

#[cfg(unix)]
fn is_bridge_entry(invoked: &Path, socket: Option<&Path>) -> bool {
  let owned_bin = socket.and_then(Path::parent).map(|root| root.join(BIN_DIR));
  let is_bin = |path: &Path| {
    path.file_name().is_some_and(|name| name == BIN_DIR)
      && path
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix(TEMP_PREFIX))
        .is_some_and(|suffix| {
          suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
  };
  if let Some(parent) = invoked.parent().filter(|path| !path.as_os_str().is_empty()) {
    return is_bin(parent) || fs::canonicalize(parent).is_ok_and(|path| is_bin(&path));
  }

  // Some shells supply only the basename in argv[0]. Resolve the same PATH
  // precedence rather than treating any renamed installation as an applet.
  let Some(path) = env::var_os("PATH") else {
    return false;
  };
  for dir in env::split_paths(&path) {
    if owned_bin.as_deref() == Some(dir.as_path()) && is_bin(&dir) {
      // The binary may already have started when its owning shell exits and
      // removes the directory. The expired injected alias remains an applet.
      return true;
    }
    if fs::metadata(dir.join(invoked))
      .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    {
      return is_bin(&dir);
    }
  }
  false
}

pub(super) fn run(
  name: &str,
  socket: Option<&Path>,
  args: impl Iterator<Item = std::ffi::OsString>,
) -> io::Result<u8> {
  let socket = socket.ok_or_else(|| io::Error::other("no active shell command bridge"))?;
  let args = args
    .map(|arg| {
      arg.into_string().map_err(|_| {
        io::Error::new(
          io::ErrorKind::InvalidInput,
          "command arguments must be UTF-8",
        )
      })
    })
    .collect::<io::Result<Vec<_>>>()?;
  let invocation = Invocation {
    command: name.to_string(),
    args: normalize(name, args)?,
  };
  let payload = serde_json::to_vec(&invocation)?;
  if payload.len() > MAX_INVOCATION_BYTES {
    return Err(input_too_large());
  }
  // No client slot is occupied while an upstream process prepares stdin or
  // a file. That producer may itself need to invoke a tool on this bridge.
  #[cfg(unix)]
  let connected = UnixStream::connect(socket);
  #[cfg(windows)]
  let connected = super::windows::connect(socket);
  let mut socket = connected.map_err(|error| {
    io::Error::new(
      error.kind(),
      format!("cannot connect to the shell command bridge: {error}"),
    )
  })?;
  socket.write_all(&(payload.len() as u32).to_be_bytes())?;
  socket.write_all(&payload)?;
  // Keep the writer open while awaiting the answer: EOF tells the broker a
  // killed/disconnected CLI is not waiting for a reply anymore.
  #[cfg(windows)]
  let payload = super::ipc::read_framed_answer(socket)?;
  #[cfg(unix)]
  let payload = {
    let mut payload = Vec::new();
    socket
      .take(MAX_FRAME_BYTES as u64 + 1)
      .read_to_end(&mut payload)?;
    if payload.is_empty() {
      return Err(io::Error::other(
        "the shell command channel closed before answering",
      ));
    }
    if payload.len() > MAX_FRAME_BYTES {
      return Err(io::Error::other("command reply is too large"));
    }
    payload
  };
  let Output {
    stdout,
    stderr,
    exit_code,
  } = serde_json::from_slice(&payload)?;
  io::stdout().lock().write_all(stdout.as_bytes())?;
  io::stderr().lock().write_all(stderr.as_bytes())?;
  Ok(exit_code)
}

fn normalize(name: &str, mut args: Vec<String>) -> io::Result<Vec<String>> {
  if let Some(marker) = input_marker(name, &args) {
    let index = marker.index;
    let explicit = marker.explicit;
    args[index] = match marker.path {
      Some(path) => {
        let file = File::open(path).map_err(|error| {
          io::Error::new(error.kind(), format!("cannot read {path:?}: {error}"))
        })?;
        read_input(file)?
      }
      None => read_input(io::stdin().lock())?,
    };
    if !explicit {
      args.insert(index, "-j".to_owned());
    }
  }
  Ok(args)
}

fn read_input(source: impl Read) -> io::Result<String> {
  let mut data = Vec::new();
  source
    .take(MAX_INVOCATION_BYTES as u64 + 1)
    .read_to_end(&mut data)?;
  if data.len() > MAX_INVOCATION_BYTES {
    return Err(input_too_large());
  }
  String::from_utf8(data)
    .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "command input must be UTF-8"))
}

fn input_too_large() -> io::Error {
  io::Error::new(
    io::ErrorKind::InvalidInput,
    "command invocation exceeds the bridge input limit",
  )
}

#[cfg(test)]
mod tests;
