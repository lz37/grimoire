use std::time::Instant;

use magehand::Link;
use sigil_protocol::rpc::methods::{
  METHOD_COMMAND_REPLY, METHOD_COMMAND_REVOKE, METHOD_SHELL_HANDOFF, METHOD_SHELL_RELEASE,
  METHOD_SHELL_RUN, METHOD_SHELL_START,
};

use super::backend::*;
use super::*;

/// `timeout` for a request whose relative deadline elapsed.
pub fn deadline_error(deadline: Duration) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    format!("deadline of {} ms exceeded", deadline.as_millis()),
  )
  .with_data(serde_json::json!({
      "reason": REASON_DEADLINE,
      "deadline_ms": deadline.as_millis() as u64,
  }))
}

/// `cancelled` for a request the sigil withdrew, carrying its reason.
pub fn cancelled(reason: &str) -> ProtocolError {
  ProtocolError::new(ErrorCode::Cancelled, "request cancelled")
    .with_data(serde_json::json!({ "reason": reason }))
}

type Slots = Mutex<HashMap<String, StopSignal>>;

/// Owns the in-flight requests of one link.
pub struct Dispatcher {
  out: mpsc::Sender<WeavedToSigil>,
  backend: Arc<dyn Backend>,
  slots: Arc<Slots>,
  tasks: JoinSet<()>,
  foreground: JoinSet<()>,
  /// What this link has read. One dispatcher is one connection, so this is
  /// dropped when the link is, and a reconnect starts with nothing observed.
  watch: Arc<Watch>,
  commands: Link,
  transfers: Arc<crate::arcanegate::Gate>,
  #[cfg(any(target_os = "linux", windows))]
  shells: Arc<shell::resident::Sessions>,
  users: Arc<crate::workspace::usage::Consumers>,
}

impl Dispatcher {
  pub fn new(
    out: mpsc::Sender<WeavedToSigil>,
    backend: Arc<dyn Backend>,
    watch: Arc<Watch>,
  ) -> Self {
    Self {
      commands: Link::new(out.clone()),
      transfers: Arc::default(),
      #[cfg(any(target_os = "linux", windows))]
      shells: Arc::default(),
      users: Arc::default(),
      out,
      backend,
      slots: Arc::new(Mutex::new(HashMap::new())),
      tasks: JoinSet::new(),
      foreground: JoinSet::new(),
      watch,
    }
  }

  /// Run one request in the background.
  pub fn spawn(&mut self, request: Request) {
    let received = Instant::now();
    while self.tasks.try_join_next().is_some() {}
    while self.foreground.try_join_next().is_some() {}
    let stop = StopSignal::new();
    lock(&self.slots).insert(request.id.clone(), stop.clone());
    let out = self.out.clone();
    let slots = Arc::clone(&self.slots);
    if crate::arcanegate::handles(&request.method) {
      let id = request.id.clone();
      let work = match self.backend.transfer_workspaces() {
        Some(workspaces) => self.transfers.dispatch(request, workspaces, received, stop),
        None => {
          let error = methods::unknown(&request.method);
          Box::pin(async move { Terminal::Err(error) })
        }
      };
      self
        .tasks
        .spawn(async move { respond(id, work.await, &slots, &out).await });
      return;
    }
    if request.method == METHOD_COMMAND_REPLY {
      let commands = self.commands.clone();
      self.tasks.spawn(async move {
        if !stop.is_stopped() {
          let terminal = command_terminal(&request, |params| commands.reply(params));
          respond(request.id, terminal, &slots, &out).await;
        }
      });
      return;
    }
    if request.method == METHOD_COMMAND_REVOKE {
      let terminal = command_terminal(&request, |params| self.commands.revoke(params));
      self
        .tasks
        .spawn(async move { respond(request.id, terminal, &slots, &out).await });
      return;
    }
    if request.method == METHOD_SHELL_HANDOFF {
      let terminal = match decode::<sigil_protocol::rpc::shell::ShellHandoffParams>(&request) {
        Ok(params) => {
          let promoted = lock(&slots)
            .get(&params.request)
            .is_some_and(|signal| signal.promote(request.agent.as_deref()));
          Terminal::Ok(serde_json::json!({"requested":promoted}))
        }
        Err(error) => Terminal::Err(error),
      };
      self
        .tasks
        .spawn(async move { respond(request.id, terminal, &slots, &out).await });
      return;
    }
    if request.method == METHOD_SHELL_RELEASE {
      // Retire on the link loop, before a later request can lease this id.
      #[cfg(any(target_os = "linux", windows))]
      let terminal = self.shells.release(&request);
      #[cfg(not(any(target_os = "linux", windows)))]
      let terminal = Terminal::Err(methods::unknown(&request.method));
      self
        .tasks
        .spawn(async move { respond(request.id, terminal, &slots, &out).await });
      return;
    }
    let commands = if matches!(
      request.method.as_str(),
      METHOD_SHELL_RUN | METHOD_SHELL_START
    ) {
      let reservation = request
        .params
        .get("commands")
        .filter(|value| !value.is_null())
        .map(|commands| {
          self
            .commands
            .reserve_shell(commands.get("channel").and_then(Value::as_str))
        })
        .transpose();
      match reservation {
        Ok(commands) => commands,
        Err(error) => {
          self
            .tasks
            .spawn(async move { respond(request.id, Terminal::Err(error), &slots, &out).await });
          return;
        }
      }
    } else {
      None
    };
    let backend = Arc::clone(&self.backend);
    let watch = Arc::clone(&self.watch);
    let link = shell::LinkContext {
      channel: commands,
      #[cfg(any(target_os = "linux", windows))]
      sessions: Arc::clone(&self.shells),
      users: Arc::clone(&self.users),
      received,
    };
    let tasks = if request.method == METHOD_SHELL_RUN {
      &mut self.foreground
    } else {
      &mut self.tasks
    };
    tasks.spawn(async move {
      run(request, backend, out, slots, stop, watch, link).await;
    });
  }

  /// Take a live request's slot. `Some` means this cancel is the one that
  /// answers; `None` means the request already settled (or never existed), so
  /// the caller must stay quiet. The returned signal stops the work itself.
  pub fn cancel(&mut self, id: &str) -> Option<StopSignal> {
    lock(&self.slots).remove(id)
  }

  /// Abort every task and forget every slot: a lost link answers nothing.
  ///
  /// Each in-flight request is told to stop first. Aborting a task drops its
  /// future, but work already handed to the blocking pool cannot be aborted, so
  /// a tree search would otherwise keep walking a tree nobody can receive an
  /// answer about; the latch is what ends it at its next entry.
  pub fn abort_all(&mut self) {
    self.transfers.close();
    self.users.clear();
    #[cfg(any(target_os = "linux", windows))]
    self.shells.close();
    {
      let slots = lock(&self.slots);
      for stop in slots.values() {
        stop.stop();
      }
    }
    self.tasks.abort_all();
    // A foreground shell stops on the latch, then drains and seals its output
    // under the original owner. It has no authority to outlive the link.
    self.foreground.detach_all();
    lock(&self.slots).clear();
  }
}

impl Drop for Dispatcher {
  fn drop(&mut self) {
    self.commands.close();
    self.abort_all();
  }
}

fn command_terminal<P: DeserializeOwned>(
  request: &Request,
  apply: impl FnOnce(P) -> Result<(), ProtocolError>,
) -> Terminal {
  #[cfg(any(unix, windows))]
  let result = decode(request).and_then(apply);
  #[cfg(not(any(unix, windows)))]
  let result = {
    // With no broker, refuse command RPCs before decoding their parameters.
    let _ = (request, apply);
    Err(magehand::unsupported_error())
  };
  match result {
    Ok(()) => Terminal::Ok(serde_json::json!({})),
    Err(error) => Terminal::Err(error),
  }
}

async fn run(
  request: Request,
  backend: Arc<dyn Backend>,
  out: mpsc::Sender<WeavedToSigil>,
  slots: Arc<Slots>,
  stop: StopSignal,
  watch: Arc<Watch>,
  link: shell::LinkContext,
) {
  let id = request.id.clone();
  let deadline = Duration::from_millis(request.deadline_ms);

  // Admission is the one place a workspace that is closing refuses new work.
  // The guard then travels with the work itself — the streaming future or the
  // blocking thread — so a close drains what is really running, not just what
  // this caller is still waiting for.
  let admitted = match backend.admit(&request) {
    Ok(admitted) => admitted,
    Err(error) => {
      if lock(&slots).remove(&id).is_some() {
        let _ = out
          .send(WeavedToSigil::Response(Response::err(id, error)))
          .await;
      }
      return;
    }
  };

  let usage = backend.inline_usage(&request, &link.users);
  let streaming = backend.stream(
    StreamTask {
      request: request.clone(),
      out: out.clone(),
      stop: stop.clone(),
      watch: Arc::clone(&watch),
    },
    link,
  );
  let terminal = match streaming {
    // A streaming backend owns its events, its deadline and its cleanup: the
    // dispatcher only asks whether this task still owns the slot.
    Some(streaming) => {
      let terminal = streaming.await;
      // The stream ended, so the operation it streamed is over.
      drop(admitted);
      terminal
    }
    None => {
      // The blocking body carries the admission: a timeout or a cancel drops
      // this handle, not the work, and the thread keeps running. Releasing the
      // guard here instead would let a close drain to zero and stop a service
      // under an operation that is still executing.
      let work = move || {
        // Released when this thread ends, never when the handle is dropped.
        let _admitted = admitted;
        backend.execute(&request, &watch)
      };
      let joined = async move {
        match usage {
          Some(call) => {
            call
              .run(async move { workspace::usage::blocking(work).await })
              .await
          }
          None => tokio::task::spawn_blocking(work).await,
        }
      };
      tokio::select! {
          biased;
          // The loop already answered `cancelled`; this task only stops.
          () = stop.stopped() => return,
          () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
          outcome = joined => match outcome {
              Ok(terminal) => terminal,
              Err(error) => Terminal::Err(
                  ProtocolError::new(
                      ErrorCode::UpstreamError,
                      format!("request task failed: {error}"),
                  )
                  .with_data(serde_json::json!({ "reason": REASON_TASK_FAILED })),
              ),
          },
      }
    }
  };

  respond(id, terminal, &slots, &out).await;
}

async fn respond(id: String, terminal: Terminal, slots: &Slots, out: &mpsc::Sender<WeavedToSigil>) {
  // Losing the race to a cancel means the loop already settled this id.
  if lock(slots).remove(&id).is_none() {
    return;
  }
  let response = match terminal {
    Terminal::Ok(result) => Response::ok(id, result),
    Terminal::Err(error) => Response::err(id, error),
  };
  let _ = out.send(WeavedToSigil::Response(response)).await;
}

/// A poisoned slot map still holds valid data; recovering it is better than
/// failing a request because another task panicked.
fn lock(slots: &Slots) -> MutexGuard<'_, HashMap<String, StopSignal>> {
  slots
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}
