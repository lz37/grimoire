use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::{env, io};

use applets::Applets;
use pipe::Peer;
use process_wrap::tokio::{ChildWrapper, JobObjectChild};
use security::Account;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::command::ShellCommands;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::task::JoinSet;
use windows_sys::Win32::Foundation::{ERROR_NO_DATA, ERROR_PIPE_NOT_CONNECTED};

use super::ipc::{encode_answer, read_invocation, wait_reply};
use super::link::{Scope, closed};
use super::{
  BIN_DIR, BIN_ENV, Channel, Injection, MAX_SHELL_CLIENTS, Output, SOCKET_ENV, TEMP_PREFIX,
  unavailable,
};
use crate::TARGETCALL;

mod applets;
mod pipe;
mod security;

pub fn supported() -> bool {
  true
}

pub struct MageHand {
  channel: Channel,
  broker: Broker,
  path: OsString,
}

struct Broker {
  listener: NamedPipeServer,
  applets: Applets,
  account: Account,
  address: PathBuf,
  names: HashMap<String, String>,
}

impl MageHand {
  pub fn prepare(
    commands: ShellCommands,
    channel: Option<Channel>,
    path: &str,
    daemon_name: &str,
  ) -> Result<Option<Self>, ProtocolError> {
    let channel =
      channel.ok_or_else(|| unavailable("the shell has no authenticated command link"))?;
    if channel.is_closed() {
      return Ok(None);
    }
    let names = applets::names(commands.names, daemon_name)?;
    match Self::bind(channel, names, path) {
      Ok(bridge) => Ok(Some(bridge)),
      Err(error) => {
        // Unusable injection must not prevent ordinary Windows shell commands.
        eprintln!("{daemon_name}: shell command bridge unavailable: {error}");
        Ok(None)
      }
    }
  }

  fn bind(channel: Channel, names: HashMap<String, String>, path: &str) -> io::Result<Self> {
    let id = format!("{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let account = Account::current()?;
    let address = pipe::address(&id);
    let listener = pipe::server(&account, &address, true)?;
    let applets = Applets::install(&id, &account, names.values())?;
    let path = env::join_paths(env::split_paths(path).chain(std::iter::once(applets.bin())))
      .map_err(io::Error::other)?;
    Ok(Self {
      channel,
      path,
      broker: Broker {
        applets,
        account,
        address,
        listener,
        names,
      },
    })
  }

  pub fn configure(&self, command: &mut tokio::process::Command) {
    let injection = self.injection();
    command
      .env("PATH", &self.path)
      .env(BIN_ENV, injection.executable)
      .env(SOCKET_ENV, injection.socket);
  }

  pub fn injection(&self) -> Injection {
    let bin_dir = self.broker.applets.bin();
    Injection {
      executable: bin_dir.join(applets::filename(TARGETCALL)),
      bin_dir,
      socket: self.broker.address.clone(),
    }
  }

  pub fn activate(self, child: &dyn ChildWrapper) -> Channel {
    // Use the wrapper that assigned the child before it ran. Neither a process
    // id nor membership in an arbitrary ancestor job is authority here.
    let job = (child as &dyn std::any::Any)
      .downcast_ref::<JobObjectChild>()
      .expect("a bridged Windows shell must be launched in a job")
      .job_handle();
    let Self {
      channel, broker, ..
    } = self;
    let scope = channel.scope();
    scope.attach_job(job);
    tokio::spawn(broker.serve(scope, child.id()));
    channel
  }
}

impl Broker {
  async fn serve(self, scope: Scope, leader_pid: Option<u32>) {
    let Self {
      applets,
      account,
      address,
      mut listener,
      names,
    } = self;
    let mut clients = JoinSet::new();
    let names = Arc::new(names);
    let mut logged_rejection = false;
    loop {
      tokio::select! {
        biased;
        () = scope.stop.cancelled() => break,
        _ = clients.join_next(), if !clients.is_empty() => {},
        connected = listener.connect(), if clients.len() < MAX_SHELL_CLIENTS => {
          let connected = match connected {
            Ok(()) => true,
            // A client can open and close between creating this instance and
            // polling connect. Replace that instance, not the whole bridge.
            Err(error) if error.raw_os_error().is_some_and(|code| {
              matches!(code as u32, ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
            }) => {
              if !logged_rejection && !scope.stop.is_cancelled() {
                logged_rejection = true;
                eprintln!("targetcall: shell command pipe client disconnected before admission: {error}");
              }
              false
            }
            Err(error) => {
              eprintln!("targetcall: shell command pipe stopped accepting: {error}");
              break;
            }
          };
          // Keep an instance open while replacing the listener: no release
          // and reacquire of the pipe name between calls on an active bridge.
          let next = match pipe::server(&account, &address, false) {
            Ok(next) => next,
            Err(error) => {
              eprintln!("targetcall: cannot create a command pipe instance: {error}");
              break;
            }
          };
          let stream = std::mem::replace(&mut listener, next);
          if connected {
            match Peer::open(&stream).and_then(|peer| {
              scope.check_peer(|job| peer.check_job(job))?;
              Ok(peer)
            }) {
              Ok(peer) => {
                clients.spawn(serve_client(stream, scope.clone(), peer, Arc::clone(&names)));
              }
              Err(error) if !logged_rejection && !scope.stop.is_cancelled() => {
                logged_rejection = true;
                eprintln!(
                  "targetcall: refused a shell command pipe client (shell PID {leader_pid:?}): {error}"
                );
              }
              Err(_) => {}
            }
          }
        }
      }
    }
    scope.close();
    drop(listener);
    clients.shutdown().await;
    applets.clean().await;
  }
}

async fn serve_client(
  mut stream: NamedPipeServer,
  scope: Scope,
  peer: Peer,
  names: Arc<HashMap<String, String>>,
) {
  let answer = if let Some(_permit) = scope.admit_client() {
    invoke(&mut stream, &scope, &peer, &names).await
  } else {
    Err(io::Error::other("command bridge is at capacity"))
  };
  let data = encode_answer(answer);
  if let Err(error) = write_answer(&mut stream, &data).await {
    if !scope.stop.is_cancelled() && peer.check_live().is_ok() {
      eprintln!("targetcall: cannot write the shell command pipe reply: {error}");
    }
    return;
  }
  // Closing the server may discard bytes the client has not read yet. The
  // applet knows the length and closes its end without waiting for EOF.
  let _ = stream.read_u8().await;
}

async fn write_answer(stream: &mut NamedPipeServer, data: &[u8]) -> io::Result<()> {
  stream.write_u32(data.len() as u32).await?;
  stream.write_all(data).await
}

async fn invoke(
  stream: &mut NamedPipeServer,
  scope: &Scope,
  peer: &Peer,
  names: &HashMap<String, String>,
) -> io::Result<Output> {
  let mut invocation = read_invocation(stream).await?;
  let command = &mut invocation.command;
  command.make_ascii_lowercase();
  let Some(name) = names.get(command.as_str()) else {
    return Err(io::Error::new(
      io::ErrorKind::PermissionDenied,
      "command is not exposed in this shell",
    ));
  };
  if command != name {
    command.clone_from(name);
  }
  let mut extra = [0];
  let pending = tokio::select! {
    biased;
    _ = stream.read(&mut extra) => return Err(closed()),
    pending = scope.submit(invocation, |job| peer.check_job(job)) => pending?,
  };
  wait_reply(stream, pending).await
}

/// Identify a native applet by its image path and bind it to that turn's pipe.
/// An expired or missing environment remains an applet error, not daemon CLI.
pub(super) fn entry<'a, 'b>(
  executable: &'a Path,
  daemon_name: &str,
  endpoint: Option<&'b Path>,
) -> Option<(&'a str, Option<&'b Path>)> {
  if !executable.extension()?.eq_ignore_ascii_case("exe") {
    return None;
  }
  let name = executable.file_stem()?.to_str()?;
  let bin = executable.parent()?;
  if name.eq_ignore_ascii_case(daemon_name) || !bin.file_name()?.eq_ignore_ascii_case(BIN_DIR) {
    return None;
  }
  let id = pipe::applet_id(bin.parent()?.file_name()?.to_str()?)?;
  let name = applets::fixed_name(name).unwrap_or(name);
  Some((
    name,
    endpoint.filter(|endpoint| pipe::id(endpoint) == Some(id)),
  ))
}

pub(super) fn connect(endpoint: &Path) -> io::Result<File> {
  pipe::client(endpoint)
}

fn wide(text: &OsStr) -> Vec<u16> {
  text.encode_wide().chain(Some(0)).collect()
}

#[cfg(test)]
mod tests;
