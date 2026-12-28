//! MageHand's shell command bridge is link-local. The untrusted CLI only sees
//! its own listener and never the host's channel id, agent, or credentials.

use std::path::PathBuf;

use sigil_protocol::error::ProtocolError;

/// The per-call paths injected into one shell process and its children.
#[derive(Debug, Clone)]
pub struct Injection {
  /// Temporary bin directory appended to PATH.
  pub bin_dir: PathBuf,
  /// Absolute path of the canonical `targetcall` applet (`$TARGETCALL_BIN`).
  pub executable: PathBuf,
  /// Bridge socket path (`$TARGETCALL_SOCKET`).
  pub socket: PathBuf,
}

#[cfg(unix)]
mod cli;
#[cfg(unix)]
mod link;
#[cfg(unix)]
mod unix;

#[cfg(unix)]
pub use cli::maybe_run;
#[cfg(unix)]
pub use link::{Channel, Link};
#[cfg(unix)]
pub use unix::{MageHand, supported};
#[cfg(unix)]
const SOCKET_ENV: &str = crate::TARGETCALL_SOCKET_ENV;
#[cfg(unix)]
const BIN_ENV: &str = crate::TARGETCALL_BIN_ENV;
#[cfg(unix)]
const TEMP_PREFIX: &str = "targetcall-";
#[cfg(unix)]
const BIN_DIR: &str = "bin";

// Room for the host channel, invocation id, and notification envelope. The
// compact local JSON payload already pays the escaping cost of its strings.
#[cfg(unix)]
const MAX_INVOCATION_BYTES: usize = sigil_protocol::version::MAX_FRAME_BYTES - 2048;

#[cfg(unix)]
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Invocation {
  command: String,
  args: Vec<String>,
}

#[cfg(unix)]
#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct Output {
  stdout: String,
  stderr: String,
  exit_code: u8,
}

#[cfg(not(unix))]
pub use unsupported::{Channel, Link, MageHand, supported, unsupported_error};

#[cfg(not(unix))]
mod unsupported {
  use process_wrap::tokio::ChildWrapper;
  use sigil_protocol::frame::WeavedToSigil;
  use sigil_protocol::rpc::command::{CommandReplyParams, CommandRevokeParams, ShellCommands};
  use tokio::sync::mpsc;

  use super::{Injection, ProtocolError, unavailable};

  #[derive(Clone, Debug)]
  pub struct Link;

  impl Link {
    pub fn new(_out: mpsc::Sender<WeavedToSigil>) -> Self {
      Self
    }

    pub fn close(&self) {}

    pub fn reply(&self, _params: CommandReplyParams) -> Result<(), ProtocolError> {
      Err(unsupported_error())
    }

    pub fn revoke(&self, _params: CommandRevokeParams) -> Result<(), ProtocolError> {
      Err(unsupported_error())
    }

    pub fn reserve_shell(&self, _channel: Option<&str>) -> Result<Channel, ProtocolError> {
      Err(unsupported_error())
    }
  }

  pub fn supported() -> bool {
    false
  }

  pub type Channel = std::convert::Infallible;
  pub struct MageHand(Channel);

  impl MageHand {
    pub fn prepare(
      _commands: ShellCommands,
      _channel: Option<Channel>,
      _path: &str,
      _daemon_name: &str,
    ) -> Result<Option<Self>, ProtocolError> {
      Err(unsupported_error())
    }

    pub fn configure(&self, _command: &mut tokio::process::Command) {
      match self.0 {}
    }

    pub fn injection(&self) -> Injection {
      match self.0 {}
    }

    pub fn activate(self, _child: &dyn ChildWrapper) -> Channel {
      self.0
    }

    pub fn activate_session(self, _session: i32) -> Channel {
      self.0
    }
  }

  pub fn unsupported_error() -> ProtocolError {
    unavailable("the shell command bridge is not supported on this platform")
  }
}

fn unavailable(message: impl Into<String>) -> ProtocolError {
  ProtocolError::upstream("command_bridge_unavailable", message)
}
