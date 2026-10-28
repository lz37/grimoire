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

use sigil_protocol::{
    CLOSE_BAD_FRAME, CLOSE_NAME_CONFLICT, CLOSE_REPLACED, CLOSE_UNAUTHORIZED,
    CLOSE_VERSION_MISMATCH,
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
mod tests {
    use super::*;
    use sigil_protocol::{CLOSE_OVERLOADED, CLOSE_SHUTDOWN};
    use tokio_tungstenite::tungstenite::error::UrlError;

    fn ms(duration: Duration) -> u64 {
        duration.as_millis() as u64
    }

    #[test]
    fn terminal_closes_never_reconnect() {
        for code in [
            CLOSE_UNAUTHORIZED,
            CLOSE_VERSION_MISMATCH,
            CLOSE_REPLACED,
            CLOSE_BAD_FRAME,
            CLOSE_NAME_CONFLICT,
        ] {
            assert!(is_terminal_close(code), "{code} must be terminal");
        }
    }

    #[test]
    fn replaced_close_stops_even_after_a_ready_link() {
        // The exact case that must not flap: a newer link took this identity, so
        // reconnecting would take it back and fight.
        let mut reconnector = Reconnector::new();
        let end = LinkEnd::ReadyLost("dropped".to_string());
        assert!(matches!(reconnector.step(&end, 0.0), Retry::After(_)));

        let replaced = LinkEnd::Terminal("sigil closed with 4003 (replaced)".to_string());
        assert!(!replaced.reconnects());
        assert!(!replaced.reached_ready());
        assert_eq!(reconnector.step(&replaced, 0.0), Retry::Stop);
    }

    #[test]
    fn transient_ends_reconnect() {
        for code in [1000, 1001, 1006, CLOSE_OVERLOADED, CLOSE_SHUTDOWN, 4099] {
            assert!(!is_terminal_close(code), "{code} must be retried");
        }
        for end in [
            LinkEnd::EarlyLost("tcp reset".to_string()),
            LinkEnd::ReadyLost("sigil closed with 4005 (shutdown)".to_string()),
        ] {
            assert!(end.reconnects());
        }
    }

    #[test]
    fn backoff_starts_at_the_floor_and_doubles_to_the_cap() {
        let mut backoff = Backoff::new();
        let delays: Vec<u64> = (0..8).map(|_| ms(backoff.next_delay(0.0))).collect();
        assert_eq!(
            delays,
            vec![1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]
        );
    }

    #[test]
    fn backoff_jitter_never_leaves_the_documented_range() {
        let mut low = Backoff::new();
        let mut high = Backoff::new();
        // Eight attempts cover the whole growth from the floor to the cap.
        for _ in 0..8 {
            let floor = low.next_delay(0.0);
            let jittered = high.next_delay(0.999);
            assert!(floor >= BASE_DELAY, "{floor:?} is under the floor");
            assert!(jittered >= floor, "{jittered:?} is under the ceiling");
            assert!(jittered <= MAX_DELAY, "{jittered:?} is over the cap");
        }
    }

    #[test]
    fn jitter_skews_the_first_retry_but_keeps_it_under_a_second_and_a_bit() {
        let mut low = Backoff::new();
        let mut high = Backoff::new();
        assert_eq!(ms(low.next_delay(0.0)), 1_000);
        assert_eq!(ms(high.next_delay(1.0)), 1_200);
    }

    #[test]
    fn a_nonsense_jitter_sample_still_yields_a_delay() {
        let mut backoff = Backoff::new();
        assert_eq!(ms(backoff.next_delay(f64::NAN)), 1_100);
        let mut backoff = Backoff::new();
        assert_eq!(ms(backoff.next_delay(-4.0)), 1_000);
        let mut backoff = Backoff::new();
        assert_eq!(ms(backoff.next_delay(9.0)), 1_200);
    }

    #[test]
    fn an_authenticated_link_resets_the_backoff() {
        let mut reconnector = Reconnector::new();
        for _ in 0..4 {
            let end = LinkEnd::EarlyLost("connect refused".to_string());
            assert_ne!(reconnector.step(&end, 0.0), Retry::Stop);
        }
        // Four early losses pushed the ceiling well past a second...
        let end = LinkEnd::EarlyLost("connect refused".to_string());
        let grown = match reconnector.step(&end, 0.0) {
            Retry::After(delay) => ms(delay),
            Retry::Stop => panic!("early loss must retry"),
        };
        assert_eq!(grown, 16_000);

        // ...but a link that reached `welcome` starts over at the floor.
        let ready = LinkEnd::ReadyLost("dropped".to_string());
        let reset = match reconnector.step(&ready, 0.0) {
            Retry::After(delay) => ms(delay),
            Retry::Stop => panic!("a lost ready link must retry"),
        };
        assert_eq!(reset, 1_000);
    }

    #[test]
    fn a_stopped_process_leaves_the_backoff_at_the_floor() {
        let mut reconnector = Reconnector::new();
        let terminal = LinkEnd::Terminal("sigil closed with 4001 (unauthorized)".to_string());
        assert_eq!(reconnector.step(&terminal, 0.0), Retry::Stop);
        let early = LinkEnd::EarlyLost("connect refused".to_string());
        assert_eq!(reconnector.step(&early, 0.0), Retry::After(BASE_DELAY));
    }

    #[test]
    fn permanent_connect_errors_are_recognized() {
        assert!(is_permanent_connect_error(&WebSocketError::Url(
            UrlError::NoHostName
        )));
        assert!(!is_permanent_connect_error(
            &WebSocketError::ConnectionClosed
        ));
        assert!(!is_permanent_connect_error(&WebSocketError::AlreadyClosed));
    }
}
