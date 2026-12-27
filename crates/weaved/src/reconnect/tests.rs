use sigil_protocol::version::{CLOSE_OVERLOADED, CLOSE_SHUTDOWN};
use tokio_tungstenite::tungstenite::error::UrlError;

use super::*;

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
