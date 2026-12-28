use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, DirBuilder};
use std::os::unix::fs::{DirBuilderExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::{env, io};

use process_wrap::tokio::ChildWrapper;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::command::ShellCommands;
use sigil_protocol::rpc::shared::REASON_INVALID_PARAMS;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinSet;

use super::link::{Scope, closed};
use super::{
  BIN_DIR, BIN_ENV, Channel, Injection, Invocation, MAX_INVOCATION_BYTES, Output, SOCKET_ENV,
  TEMP_PREFIX, unavailable,
};
use crate::{TARGETCALL, TARGETCALL_ALIASES};

const MAX_SHELL_CLIENTS: usize = 16;

/// Some Unix socket implementations expose the uid but not the peer pid.
/// Without a pid we cannot tie a client to the shell process's session.
pub fn supported() -> bool {
  static SUPPORTED: LazyLock<bool> = LazyLock::new(|| {
    UnixStream::pair()
      .ok()
      .and_then(|(stream, _)| stream.peer_cred().ok())
      .is_some_and(|cred| cred.pid().is_some())
  });
  *SUPPORTED
}

pub struct MageHand {
  channel: Channel,
  broker: Broker,
  path: OsString,
}

struct Broker {
  dir: TempDir,
  listener: UnixListener,
  names: HashSet<String>,
}

impl MageHand {
  pub fn prepare(
    commands: ShellCommands,
    channel: Option<Channel>,
    path: &str,
    daemon_name: &str,
  ) -> Result<Option<Self>, ProtocolError> {
    if !supported() {
      return Err(unavailable(
        "the platform cannot verify shell command clients",
      ));
    }
    let channel =
      channel.ok_or_else(|| unavailable("the shell has no authenticated command link"))?;
    if channel.is_closed() {
      return Ok(None);
    }
    let mut accepted = HashSet::with_capacity(commands.names.len() + 3);
    for name in commands.names {
      if !valid_name(&name) || name == daemon_name {
        return Err(ProtocolError::upstream(
          REASON_INVALID_PARAMS,
          format!("invalid shell command alias: {name:?}"),
        ));
      }
      // A dynamic shortcut that collides with a fixed entry is still callable
      // by its exact route; the fixed applet name wins in the bin directory.
      accepted.insert(name);
    }
    accepted.insert(TARGETCALL.to_string());
    for alias in TARGETCALL_ALIASES {
      accepted.insert(alias.to_string());
    }
    match Self::bind(channel, accepted, path) {
      Ok(bridge) => Ok(Some(bridge)),
      Err(error) => {
        // Binding dropped the reserved channel, so no host work survives an
        // unavailable bridge. The shell can still run its ordinary commands.
        eprintln!("{daemon_name}: shell command bridge unavailable: {error}");
        Ok(None)
      }
    }
  }

  fn bind(channel: Channel, names: HashSet<String>, path: &str) -> io::Result<Self> {
    #[cfg(target_os = "linux")]
    let executable = {
      // Resolve the running daemon's image at applet launch, not the caller's
      // image or an installation path that may now hold a different version.
      let executable = PathBuf::from(format!("/proc/{}/exe", std::process::id()));
      fs::metadata(&executable)?;
      executable
    };
    #[cfg(not(target_os = "linux"))]
    let executable = env::current_exe()?;
    let dir = TempDir::new()?;
    let bin = dir.bin();
    fs::create_dir(&bin)?;
    for name in &names {
      symlink(&executable, bin.join(name))?;
    }
    let listener = UnixListener::bind(dir.socket())?;
    // Existing PATH commands win; TARGETCALL_BIN selects this injected applet.
    let path = env::join_paths(env::split_paths(path).chain(std::iter::once(bin)))
      .map_err(io::Error::other)?;
    Ok(Self {
      channel,
      broker: Broker {
        dir,
        listener,
        names,
      },
      path,
    })
  }

  pub fn configure(&self, command: &mut tokio::process::Command) {
    let injection = self.injection();
    command
      .env("PATH", &self.path)
      .env(BIN_ENV, injection.executable)
      .env(SOCKET_ENV, injection.socket);
  }

  /// The paths and executable injected for one shell call.
  pub fn injection(&self) -> Injection {
    let bin_dir = self.broker.dir.bin();
    Injection {
      executable: bin_dir.join(TARGETCALL),
      socket: self.broker.dir.socket(),
      bin_dir,
    }
  }

  pub fn activate(self, child: &dyn ChildWrapper) -> Channel {
    // ProcessSession sets the pid as the new session id before exec. Unlike a
    // process group in the daemon's session, other children cannot join it.
    let session = child.id().expect("shell pid before waiting") as libc::pid_t;
    self.activate_session(session)
  }

  /// Bind the broker to an already-created session leader.
  pub fn activate_session(self, session: libc::pid_t) -> Channel {
    let Self {
      channel, broker, ..
    } = self;
    let scope = channel.scope();
    tokio::spawn(async move {
      broker.serve(&scope, session).await;
      scope.close();
    });
    channel
  }
}

impl Broker {
  async fn serve(self, scope: &Scope, session: libc::pid_t) {
    let mut clients = JoinSet::new();
    let names = Arc::new(self.names);
    loop {
      tokio::select! {
        biased;
        () = scope.stop.cancelled() => break,
        _ = clients.join_next(), if !clients.is_empty() => {},
        accepted = self.listener.accept(), if clients.len() < MAX_SHELL_CLIENTS => {
          let Ok((stream, _)) = accepted else { break };
          if owns_peer(&stream, session) {
            clients.spawn(serve_client(stream, scope.clone(), session, names.clone()));
          }
        }
      }
    }
  }
}

async fn serve_client(
  mut stream: UnixStream,
  scope: Scope,
  session: libc::pid_t,
  names: Arc<HashSet<String>>,
) {
  let client = scope.admit_client();
  let answer = if client.is_some() {
    invoke(&mut stream, &scope, session, &names).await
  } else {
    Err(io::Error::other("command bridge is at capacity"))
  };
  let output = match answer {
    Ok(output) => output,
    Err(error) => Output {
      stdout: String::new(),
      stderr: format!("command bridge: {error}\n"),
      exit_code: 1,
    },
  };
  let data = serde_json::to_vec(&output).expect("command output only contains JSON values");
  let _ = stream.write_all(&data).await;
}

async fn invoke(
  stream: &mut UnixStream,
  scope: &Scope,
  session: libc::pid_t,
  names: &HashSet<String>,
) -> io::Result<Output> {
  let len = stream.read_u32().await? as usize;
  if len > MAX_INVOCATION_BYTES {
    return Err(io::Error::new(
      io::ErrorKind::InvalidInput,
      "command invocation is too large",
    ));
  }
  let mut data = vec![0; len];
  stream.read_exact(&mut data).await?;
  let invocation: Invocation = serde_json::from_slice(&data)?;
  drop(data);
  if !names.contains(&invocation.command) {
    return Err(io::Error::new(
      io::ErrorKind::PermissionDenied,
      "command is not exposed in this shell",
    ));
  }
  let mut pending = scope
    .submit(invocation, || owns_peer(stream, session))
    .await?;
  let mut extra = [0];
  tokio::select! {
    biased;
    _ = stream.read(&mut extra) => {
      pending.cancel().await;
      Err(closed())
    },
    output = &mut pending.response => output.map_err(|_| closed()),
  }
}

fn owns_peer(stream: &UnixStream, session: libc::pid_t) -> bool {
  let Ok(cred) = stream.peer_cred() else {
    return false;
  };
  let Some(peer) = cred.pid() else { return false };
  // SAFETY: these calls only query kernel process state. `peer > 0` rules
  // out getsid(0), which would otherwise look up this daemon's own session.
  unsafe {
    peer > 0
      && cred.uid() == libc::geteuid()
      && libc::getsid(peer) == session
      && libc::getsid(session) == session
  }
}

fn valid_name(name: &str) -> bool {
  !matches!(name, "" | "." | "..") && name.len() <= 255 && !name.contains(['/', '\0'])
}

struct TempDir(PathBuf);

impl TempDir {
  fn new() -> io::Result<Self> {
    // A Unix socket pathname has a small fixed limit. Keep its owner-only
    // directory on a short root regardless of the daemon's TMPDIR.
    let path = Path::new("/tmp").join(format!("{TEMP_PREFIX}{}", uuid::Uuid::new_v4().simple()));
    DirBuilder::new().mode(0o700).create(&path)?;
    Ok(Self(path))
  }

  fn socket(&self) -> PathBuf {
    self.0.join("s")
  }

  fn bin(&self) -> PathBuf {
    self.0.join(BIN_DIR)
  }
}

impl Drop for TempDir {
  fn drop(&mut self) {
    let _ = fs::remove_dir_all(&self.0);
  }
}
