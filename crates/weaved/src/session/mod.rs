//! Handshake and frame routing, kept free of I/O so it can be tested without a
//! socket.
//!
//! One `Session` belongs to exactly one link. A reconnect builds a new one and
//! replays nothing, so no request can be answered twice after a dropped socket.
//!
//! Ready-state requests are not answered here: the session hands each one to the
//! connection loop, which runs it on the dispatcher and owns the terminal
//! frame. Cancels are handed over the same way, so "exactly one answer" lives in
//! one place.

use std::collections::BTreeMap;

use sigil_protocol::frame::{
  Auth, Cancel, Heartbeat, Hello, Request, Response, ResultRetention, ShellInfo, ShellLimits,
  SigilToWeaved, WeavedToSigil,
};
use sigil_protocol::version::{
  CLOSE_BAD_FRAME, CLOSE_VERSION_MISMATCH, HEARTBEAT_PING_INTERVAL_MS, HEARTBEAT_PONG_TIMEOUT_MS,
  PROTOCOL_VERSION, is_compatible_version,
};

use crate::identity::Identity;

/// What the connection loop should do after feeding one frame in.
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
  /// Send this frame as one JSON text message.
  Send(Box<WeavedToSigil>),
  /// Run this request; the dispatcher owns its terminal frame.
  Request(Box<Request>),
  /// Withdraw this request, if it is still live.
  Cancel(Box<Cancel>),
  /// Close the socket with this code and stop.
  Close { code: u16 },
  /// Nothing to send.
  Idle,
}

/// What a node advertises in `hello` beyond its identity: the shells it can run
/// and the RPC methods it answers.
///
/// Both must be truthful: an advertised shell the node cannot start turns every
/// call into a late `upstream_error` instead of the `shell_unavailable` the
/// caller can act on.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Surface {
  pub shells: BTreeMap<String, ShellInfo>,
  pub default_workdir: Option<String>,
  pub shell_limits: Option<ShellLimits>,
  pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
  AwaitChallenge,
  AwaitWelcome,
  Ready,
}

pub struct Session {
  identity: Identity,
  hello: Hello,
  phase: Phase,
  heartbeat: Heartbeat,
}

impl Session {
  /// `description` is the operator's prose from the config, advertised
  /// verbatim so the registry retains the whole `hello.description` for this
  /// node and the `node` tool can answer from it even while the node is
  /// offline.
  ///
  /// `machine` is the operator's grouping, advertised so a listing can group
  /// several nodes of one physical machine. It routes nothing.
  ///
  /// `agents_root` is not an operator choice: it comes from
  /// [`crate::paths::agents_root`], the platform's own answer, and stays absent
  /// on a platform without writable agent state so no consumer invents a node
  /// tier that does not exist.
  ///
  /// `result_retention` is the result store's configured idle and absolute
  /// limits, advertised so sigil can mirror the node's own policy.
  #[allow(clippy::too_many_arguments)]
  pub fn new(
    identity: Identity,
    node_id: String,
    name: String,
    description: String,
    machine: String,
    result_retention: ResultRetention,
    surface: Surface,
  ) -> Self {
    let hello = Hello {
      protocol_version: PROTOCOL_VERSION.to_string(),
      node_id,
      name,
      description,
      machine,
      agents_root: crate::paths::agents_root().map(|root| crate::fs::path::display(&root)),
      result_retention: Some(result_retention),
      pubkey: identity.public_key(),
      os: std::env::consts::OS.to_string(),
      arch: std::env::consts::ARCH.to_string(),
      shells: surface.shells,
      default_workdir: surface.default_workdir,
      shell_limits: surface.shell_limits,
      capabilities: surface.capabilities,
    };
    Self {
      identity,
      hello,
      phase: Phase::AwaitChallenge,
      // The protocol defaults stand in until `welcome` advertises the
      // budget the sigil actually runs with.
      heartbeat: Heartbeat {
        ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
        pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
      },
    }
  }

  pub fn phase(&self) -> Phase {
    self.phase
  }

  /// The heartbeat budget the sigil advertised in `welcome`.
  ///
  /// weaved only answers pings (tungstenite does that on its own), so this is
  /// for the log line that tells an operator why a link went quiet.
  pub fn heartbeat(&self) -> Heartbeat {
    self.heartbeat
  }

  /// First frame of a connection: introduce ourselves.
  pub fn start(&self) -> WeavedToSigil {
    WeavedToSigil::Hello(Box::new(self.hello.clone()))
  }

  /// Feed a parsed inbound frame and get the reaction.
  pub fn on_frame(&mut self, frame: SigilToWeaved) -> Action {
    match (self.phase, frame) {
      (Phase::AwaitChallenge, SigilToWeaved::Challenge(challenge)) => {
        let signature = self
          .identity
          .sign_auth(&challenge.nonce, &self.hello.node_id);
        self.phase = Phase::AwaitWelcome;
        Action::Send(Box::new(WeavedToSigil::Auth(Auth { signature })))
      }
      (Phase::AwaitWelcome, SigilToWeaved::Welcome(welcome)) => {
        if !is_compatible_version(&welcome.protocol_version) {
          return Action::Close {
            code: CLOSE_VERSION_MISMATCH,
          };
        }
        if welcome.node_id != self.hello.node_id {
          return Action::Close {
            code: CLOSE_BAD_FRAME,
          };
        }
        self.heartbeat = welcome.heartbeat;
        self.phase = Phase::Ready;
        Action::Idle
      }
      (Phase::Ready, SigilToWeaved::Request(request)) => {
        if let Some(binding) = request.binding.as_ref()
          && binding.node_id != self.hello.node_id
        {
          let error = crate::exec::node_binding_mismatch();
          return Action::Send(Box::new(WeavedToSigil::Response(Response::err(
            request.id.clone(),
            error,
          ))));
        }
        Action::Request(Box::new(request))
      }
      // A cancel is legal at any point after `welcome`, and only the first
      // one for a live request answers.
      (Phase::Ready, SigilToWeaved::Cancel(cancel)) => Action::Cancel(Box::new(cancel)),
      // Any other frame, including a handshake frame after `welcome`, is
      // invalid in this phase.
      _ => Action::Close {
        code: CLOSE_BAD_FRAME,
      },
    }
  }

  /// Feed one JSON text message. Malformed JSON is a bad frame, never a retry.
  pub fn on_text(&mut self, text: &str) -> Action {
    match serde_json::from_str::<SigilToWeaved>(text) {
      Ok(frame) => self.on_frame(frame),
      Err(_) => Action::Close {
        code: CLOSE_BAD_FRAME,
      },
    }
  }
}

#[cfg(test)]
mod tests;
