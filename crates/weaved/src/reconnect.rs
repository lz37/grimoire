//! Reconnect policy: what a weaved does when a sigil link ends.
//!
//! M0b turns the single connection of M0a into a sequence of links. The rule is
//! asymmetric on purpose: every unremarkable end (transport failure, EOF, a
//! server restart) opens a new link after a jittered, capped backoff, while a
//! close that says "do not come back" stops the process instead.
//!
//! Nothing survives an attempt. A new link starts with a fresh `Session`, so a
//! request that was in flight when the old link died is lost rather than
//! replayed: the sigil may have executed it already, and a duplicate is worse
//! than a missing answer the caller can retry.
//!
//! Everything here is pure so the retry decision is tested without a socket or a
//! sleep.

use std::time::Duration;

use sigil_protocol::version::{
  CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_REPLACED, CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH,
};
use tokio_tungstenite::tungstenite::Error as WebSocketError;

/// Shortest wait before a retry, and the floor every retry keeps.
pub const BASE_DELAY: Duration = Duration::from_secs(1);
/// Longest wait, however many attempts in a row have failed.
pub const MAX_DELAY: Duration = Duration::from_secs(30);
/// Share of the current ceiling that jitter may add, so two nodes coming back at
/// once do not retry in lockstep.
pub const JITTER_FRACTION: f64 = 0.2;

/// Why one connection attempt ended, and therefore whether to come back.
#[derive(Debug, PartialEq, Eq)]
pub enum LinkEnd {
  /// The link was authenticated and then lost without a terminal close.
  ReadyLost(String),
  /// The link ended before `welcome` without a terminal close.
  EarlyLost(String),
  /// Reconnecting would loop or fight another weaved: stop.
  Terminal(String),
}

impl LinkEnd {
  /// Terminal ends stop the process; every other end is retried.
  pub fn reconnects(&self) -> bool {
    !matches!(self, Self::Terminal(_))
  }

  /// A link that reached `welcome` starts the next backoff from its floor,
  /// because a long-lived link is evidence the backoff already did its job.
  pub fn reached_ready(&self) -> bool {
    matches!(self, Self::ReadyLost(_))
  }

  /// One log line describing the end.
  pub fn describe(&self) -> &str {
    match self {
      Self::ReadyLost(reason) | Self::EarlyLost(reason) | Self::Terminal(reason) => reason,
    }
  }
}

/// What the connection loop does when an attempt ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retry {
  /// Stop: retrying cannot help, or would start a fight.
  Stop,
  /// Wait this long, then open a new link.
  After(Duration),
}

/// Capped exponential backoff with upward jitter.
///
/// The ceiling starts at the base delay and doubles per attempt up to the cap,
/// so the first retry waits about a second and the limit is reached in five.
#[derive(Debug)]
pub struct Backoff {
  ceiling: Duration,
}

impl Backoff {
  pub fn new() -> Self {
    Self {
      ceiling: BASE_DELAY,
    }
  }

  /// Return to the floor after an authenticated link.
  pub fn reset(&mut self) {
    self.ceiling = BASE_DELAY;
  }

  /// Length of the next wait. `unit` is a uniform sample in `[0, 1)`; a sample
  /// that is not a number is treated as the middle of the range, because a
  /// retry must never fail just because jitter could not be computed.
  pub fn next_delay(&mut self, unit: f64) -> Duration {
    let unit = if unit.is_finite() {
      unit.clamp(0.0, 1.0)
    } else {
      0.5
    };
    let ceiling = self.ceiling;
    let jitter = ceiling.mul_f64(JITTER_FRACTION * unit);
    let delay = ceiling.saturating_add(jitter).min(MAX_DELAY);
    self.ceiling = ceiling.saturating_mul(2).min(MAX_DELAY);
    delay
  }
}

impl Default for Backoff {
  fn default() -> Self {
    Self::new()
  }
}

/// The retry decision plus the backoff state behind it.
#[derive(Debug)]
pub struct Reconnector {
  backoff: Backoff,
}

impl Reconnector {
  pub fn new() -> Self {
    Self {
      backoff: Backoff::new(),
    }
  }

  /// Decide the next step for one finished attempt. `unit` is the jitter
  /// sample in `[0, 1)`.
  pub fn step(&mut self, end: &LinkEnd, unit: f64) -> Retry {
    if !end.reconnects() {
      // A terminal end finishes the process; a later attempt would start
      // from the floor anyway, so keeping the ceiling would only hide bugs.
      self.backoff.reset();
      return Retry::Stop;
    }
    if end.reached_ready() {
      self.backoff.reset();
    }
    Retry::After(self.backoff.next_delay(unit))
  }
}

impl Default for Reconnector {
  fn default() -> Self {
    Self::new()
  }
}

/// Close codes that mean "do not reconnect".
///
/// 4003 is the one that matters most: the sigil already replaced this link with a
/// newer one for the same `node_id`, so reconnecting would evict the replacement
/// in turn and two processes would keep fighting over one identity.
pub fn is_terminal_close(code: u16) -> bool {
  matches!(
    code,
    CLOSE_UNAUTHORIZED
      | CLOSE_VERSION_MISMATCH
      | CLOSE_REPLACED
      | CLOSE_BAD_FRAME
      | CLOSE_NAME_CONFLICT
  )
}

/// Connect failures a retry cannot fix: the URL never parsed as a WebSocket
/// endpoint. Everything else (refused, reset, TLS, DNS, an HTTP status) is worth
/// another attempt, because the sigil may simply be restarting.
pub fn is_permanent_connect_error(error: &WebSocketError) -> bool {
  matches!(
    error,
    WebSocketError::Url(_) | WebSocketError::HttpFormat(_)
  )
}

#[cfg(test)]
mod tests;
