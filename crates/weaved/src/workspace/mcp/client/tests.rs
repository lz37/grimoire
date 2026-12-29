use std::any::TypeId;

use rmcp::model::{ErrorCode as RpcCode, ErrorData};
use rmcp::transport::DynamicTransportError;

use super::*;
#[cfg(unix)]
use crate::test_support::alive;

fn unsent(detail: &'static str) -> ServiceError {
  ServiceError::TransportSend(DynamicTransportError::from_parts(
    "test-transport",
    TypeId::of::<u8>(),
    Box::new(std::io::Error::other(detail)),
  ))
}

#[test]
fn a_transport_that_cannot_send_is_the_same_as_a_closed_one() {
  for error in [ServiceError::TransportClosed, unsent("the pipe is gone")] {
    let mapped = service_failure("mcp_call_failed", "alpha", TransportKind::Stdio, &error);
    assert_eq!(
      mapped.code.as_str(),
      "mcp_unavailable",
      "{error} means the connection is gone, not that the upstream failed"
    );
    assert_eq!(
      mapped.data.as_ref().expect("structured data")["reason"],
      "mcp_call_failed"
    );
  }
}

#[test]
fn an_upstream_error_stays_an_upstream_error() {
  let error = ServiceError::McpError(ErrorData::new(
    RpcCode::INVALID_PARAMS,
    "the tool rejected its arguments",
    None,
  ));
  let mapped = service_failure("mcp_call_failed", "alpha", TransportKind::Stdio, &error);
  assert_eq!(mapped.code.as_str(), "upstream_error");
  let data = mapped.data.expect("structured data");
  assert_eq!(
    data["upstream"]["message"],
    "the tool rejected its arguments"
  );
  assert_eq!(data["upstream"]["code"], -32602);
}

#[test]
fn a_network_upstream_error_does_not_echo_the_upstream_body() {
  let error = ServiceError::McpError(ErrorData::new(
    RpcCode::INVALID_PARAMS,
    "Bearer sentinel-token at /private-path",
    Some(json!("Bearer sentinel-token")),
  ));
  let mapped = service_failure("mcp_call_failed", "alpha", TransportKind::Network, &error);
  assert_eq!(mapped.code.as_str(), "upstream_error");
  let data = mapped.data.as_ref().expect("structured data");
  assert_eq!(data["upstream"]["code"], -32602);
  assert!(data["upstream"].get("message").is_none());
  assert!(data["upstream"].get("data").is_none());
  let wire = serde_json::to_string(&mapped).unwrap();
  assert!(!wire.contains("sentinel-token"));
}

type ChildSlot = Arc<std::sync::Mutex<Option<Box<dyn ChildWrapper>>>>;

/// One child, started the way a real server is — wrapped in its own tree, with
/// kill-on-drop — and left to the slot the manager hands the supervisor.
fn orphan(script: &str) -> (u32, ChildSlot) {
  let shell = if cfg!(windows) { "pwsh.exe" } else { "sh" };
  let mut command = CommandWrap::with_new(shell, |process| {
    #[cfg(windows)]
    process.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    #[cfg(unix)]
    process.args(["-c", script]);
    process
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null());
  });
  configure_service(&mut command);
  let child = command.spawn().expect("start a stand-in child");
  let pid = child.id().expect("a child has a pid");
  (pid, Arc::new(std::sync::Mutex::new(Some(child))))
}

/// The pid a stand-in wrote, once the file exists.
#[cfg(unix)]
async fn read_pid(path: &std::path::Path) -> i32 {
  for _ in 0..250 {
    if let Ok(text) = std::fs::read_to_string(path)
      && let Ok(pid) = text.trim().parse::<i32>()
    {
      return pid;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  panic!("the stand-in never wrote its pid");
}

#[tokio::test]
async fn a_connection_that_ends_on_its_own_reaps_its_child_exactly_once() {
  use crate::workspace::mcp::test_server::eventually;

  let (pid, slot) = orphan(if cfg!(windows) {
    "Start-Sleep 30"
  } else {
    "exec sleep 30"
  });
  let tap = Arc::new(Tap::new());
  // The supervision the manager arms when it installs an instance.
  let supervising = Arc::clone(&slot);
  let watched = Arc::clone(&tap);
  let supervisor = tokio::spawn(async move {
    watched.ended().await;
    end_child(&supervising, Duration::from_millis(150)).await;
  });
  // The connection ends on its own, and an explicit close runs at the same
  // time: exactly one of them may take the child, and both must leave no
  // process behind.
  tap.halt();
  end_child(&slot, Duration::from_millis(150)).await;
  supervisor.await.expect("the supervisor task");
  assert!(
    slot.lock().expect("the child slot").is_none(),
    "the child is taken exactly once"
  );
  eventually("the process to be gone", || {
    #[cfg(windows)]
    {
      std::process::Command::new("pwsh.exe")
        .args([
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          &format!("if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{exit 1}}"),
        ])
        .status()
        .expect("check pid")
        .success()
    }
    #[cfg(unix)]
    {
      !alive(pid as i32)
    }
  })
  .await;
}

#[tokio::test]
async fn a_child_that_already_exited_is_reaped_without_waiting_for_the_bound() {
  let (_pid, slot) = orphan(if cfg!(windows) { "exit 0" } else { "exec true" });
  tokio::time::sleep(Duration::from_millis(50)).await;
  let started = std::time::Instant::now();
  end_child(&slot, Duration::from_secs(10)).await;
  assert!(
    started.elapsed() < Duration::from_secs(5),
    "an exited child is reaped at once, not after the patience it never needed"
  );
  assert!(slot.lock().expect("the child slot").is_none());
  // A second reaper finds nothing: a close that loses the race does nothing.
  end_child(&slot, Duration::from_millis(50)).await;
}

/// A server can exit first thing and leave a helper behind. Close must end the
/// tree, not only the leader it will find already reaped.
#[cfg(unix)]
#[tokio::test]
async fn a_close_kills_what_the_leader_left_behind() {
  use crate::workspace::mcp::test_server::eventually;

  let dir = crate::test_support::temp_dir("mcp-orphan-tree");
  let pidfile = dir.join("helper");
  // The leader starts a helper that keeps the group alive and exits at once,
  // so the pid this test watches belongs to a process its parent is no longer
  // there to end.
  let (_leader, slot) = orphan(&format!(
    "sleep 30 & printf '%s' \"$!\" > '{}'; exit 0",
    pidfile.display()
  ));
  let helper = read_pid(&pidfile).await;
  assert!(
    alive(helper),
    "the helper outlives the leader that started it"
  );

  end_child(&slot, Duration::from_millis(150)).await;

  eventually("the helper to be killed with its group", || !alive(helper)).await;
  assert!(slot.lock().expect("the child slot").is_none());
}

/// Close must learn that the leader exited without taking its exit status: only a
/// status still waiting to be taken keeps the pid — and with it the process-group
/// id — reserved for this child, which is the one thing that makes the group kill
/// that follows address this tree rather than an unrelated group that reused the
/// number.
#[cfg(unix)]
#[tokio::test]
async fn an_exited_leader_is_observed_without_taking_its_status() {
  use crate::workspace::mcp::test_server::eventually;

  let dir = crate::test_support::temp_dir("mcp-unreaped-leader");
  let pidfile = dir.join("helper");
  let (leader, slot) = orphan(&format!(
    "sleep 30 & printf '%s' \"$!\" > '{}'; exit 0",
    pidfile.display()
  ));
  let leader = i32::try_from(leader).expect("a pid fits");
  let helper = read_pid(&pidfile).await;

  eventually("the leader to become a zombie", || {
    matches!(unreaped_exit(leader), Ok(true))
  })
  .await;
  let started = std::time::Instant::now();
  assert_eq!(
    wait_leader(Some(leader), Duration::from_secs(10)).await,
    Leader::Reserved,
    "an exited leader is reported at once, not after the patience it never needed"
  );
  assert!(started.elapsed() < Duration::from_secs(5));
  assert!(
    matches!(unreaped_exit(leader), Ok(true)),
    "observing the exit left the status for the wait that follows"
  );

  end_child(&slot, Duration::from_millis(150)).await;

  eventually("the helper to be killed with its group", || !alive(helper)).await;
  // `ECHILD` is the proof that the final wait, not the observation, took the
  // status: only then does the id stop naming a child of this process.
  assert!(
    unreaped_exit(leader).is_err(),
    "the final wait takes the leader's status"
  );
  assert!(slot.lock().expect("the child slot").is_none());
}

/// Without an id nothing can be shown to reserve a group, so no grace wait or
/// numeric group signal is attempted; only the caller's bounded reaping remains.
#[cfg(unix)]
#[tokio::test]
async fn a_leader_with_no_id_is_not_waited_for() {
  let started = std::time::Instant::now();
  assert_eq!(
    wait_leader(None, Duration::from_secs(30)).await,
    Leader::Unreserved
  );
  assert!(started.elapsed() < Duration::from_secs(5));
}
