//! Opt-in exact shell program data.
//!
//! The ordinary shell answer keeps only the folded tails. A request that names
//! `program_bytes` additionally lets both pumps retain raw bytes up to that
//! cap, shared across stdout and stderr, so a normal call pays no second copy.
//! Truncation is reported as `limit`; non-UTF-8 text is never replaced and is
//! reported as `partial`/`non_utf8` with the unreadable channel null.

use std::io::{self, Write};
use std::sync::{Arc, Mutex};

use serde_json::json;
use sigil_protocol::rpc::shared::{MAX_PROGRAM_BYTES, ProgramData};
use sigil_protocol::rpc::shell::ShellState;

use crate::stream::Channel;

#[derive(Debug, Default)]
struct State {
  remaining: usize,
  stdout: Vec<u8>,
  stderr: Vec<u8>,
  exceeded: bool,
}

/// One foreground command's raw capture, shared by its two pumps.
#[derive(Debug)]
pub(crate) struct ProgramCapture {
  state: Mutex<State>,
}

impl ProgramCapture {
  pub(crate) fn new(requested: u64) -> Arc<Self> {
    let cap = requested.min(MAX_PROGRAM_BYTES) as usize;
    Arc::new(Self {
      state: Mutex::new(State {
        remaining: cap,
        stdout: Vec::new(),
        stderr: Vec::new(),
        // Zero asks for no program data at all and is an explicit limit.
        exceeded: cap == 0,
      }),
    })
  }

  pub(crate) fn push(&self, channel: Channel, bytes: &[u8]) {
    let mut state = self.lock();
    if state.exceeded {
      return;
    }
    let take = bytes.len().min(state.remaining);
    if take < bytes.len() {
      state.exceeded = true;
    }
    if take > 0 {
      match channel {
        Channel::Stdout => state.stdout.extend_from_slice(&bytes[..take]),
        Channel::Stderr => state.stderr.extend_from_slice(&bytes[..take]),
        Channel::Body => {}
      }
      state.remaining -= take;
    }
  }

  pub(crate) fn finish(
    &self,
    exit_code: Option<i32>,
    signal: Option<String>,
    complete: bool,
    session: Option<&ShellState>,
  ) -> ProgramData {
    let state = std::mem::take(&mut *self.lock());
    if state.exceeded || session.is_some_and(|session| !session_fits(session, state.remaining)) {
      return ProgramData::limit();
    }
    let stdout = String::from_utf8(state.stdout);
    let stderr = String::from_utf8(state.stderr);
    let valid = stdout.is_ok() && stderr.is_ok();
    let mut value = match (stdout, stderr) {
      (Ok(stdout), Ok(stderr)) => json!({
          "stdout": stdout,
          "stderr": stderr,
          "exit_code": exit_code,
          "signal": signal,
      }),
      (stdout, stderr) => json!({
          "stdout": stdout.ok(),
          "stderr": stderr.ok(),
          "exit_code": exit_code,
          "signal": signal,
      }),
    };
    if let Some(session) = session {
      value["session"] = json!(session);
    }
    if !valid {
      ProgramData::partial(value, "non_utf8")
    } else if !complete {
      ProgramData::partial(value, "incomplete")
    } else {
      ProgramData::complete(value)
    }
  }

  fn lock(&self) -> std::sync::MutexGuard<'_, State> {
    self
      .state
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

fn session_fits(session: &ShellState, remaining: usize) -> bool {
  struct Room(usize);
  impl Write for Room {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
      self.0 = self
        .0
        .checked_sub(bytes.len())
        .ok_or(io::ErrorKind::WriteZero)?;
      Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
      Ok(())
    }
  }

  remaining
    .checked_sub(b",\"session\":".len())
    .is_some_and(|room| serde_json::to_writer(Room(room), session).is_ok())
}
