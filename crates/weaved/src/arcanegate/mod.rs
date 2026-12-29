//! The node owns link-local source and destination lanes. No lane is resumed
//! after reconnect, and each chunk is an ordinary, bounded request/response.

mod destination;
mod path;
mod selection;
mod source;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::methods::{
  METHOD_TRANSFER_ABORT, METHOD_TRANSFER_DESTINATION, METHOD_TRANSFER_SOURCE,
};
use sigil_protocol::rpc::transfer::{
  REASON_TRANSFER_PUBLICATION_UNKNOWN, TRANSFER_MAX_DEPTH as MAX_DEPTH, TRANSFER_MAX_ENDPOINTS,
  TRANSFER_MAX_ENTRIES as MAX_ENTRIES, TRANSFER_MAX_TIMEOUT_MS, TransferAbortParams,
  TransferAbortResult, TransferDestinationAction, TransferDestinationParams,
  TransferDestinationResult, TransferEntry, TransferSide, TransferSourceAction,
  TransferSourceParams,
};
use sigil_protocol::rpc::workspace::RequestBinding;

use self::destination::Destination;
use self::source::Source;
use crate::exec::{StopSignal, Terminal, cancelled, deadline_error, encode};
use crate::workspace::Registry;

pub(crate) const SUPPORTED: bool = cfg!(any(target_os = "linux", windows));
const MAX_MANIFEST_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn handles(method: &str) -> bool {
  matches!(
    method,
    METHOD_TRANSFER_SOURCE | METHOD_TRANSFER_DESTINATION | METHOD_TRANSFER_ABORT
  )
}

#[derive(Debug, PartialEq, Eq)]
struct Owner {
  agent: String,
  binding: RequestBinding,
}

impl Owner {
  fn workspace(&self) -> Option<&str> {
    self.binding.workspace.as_deref()
  }
}

type Key = (String, TransferSide);

struct Slot {
  owner: Owner,
  expires: Instant,
  stop: StopSignal,
  state: Mutex<Option<Endpoint>>,
}

enum Endpoint {
  Source(Source),
  Destination(Destination),
}

#[derive(Default)]
pub(crate) struct Gate {
  slots: Mutex<HashMap<Key, Arc<Slot>>>,
}

enum Command {
  Source(TransferSourceAction),
  Destination(TransferDestinationAction),
}

impl Command {
  fn open_timeout(&self) -> Option<u64> {
    match self {
      Self::Source(TransferSourceAction::Open { timeout_ms, .. })
      | Self::Destination(TransferDestinationAction::Open { timeout_ms, .. }) => Some(*timeout_ms),
      _ => None,
    }
  }

  fn can_publish(&self) -> bool {
    matches!(
      self,
      Self::Destination(
        TransferDestinationAction::Publish
          | TransferDestinationAction::Entry {
            entry: TransferEntry::Directory { .. }
          }
      )
    )
  }
}

enum Admission {
  Work(Work),
  Abort(Option<Arc<Slot>>),
}

struct Work {
  key: Key,
  slot: Arc<Slot>,
  local_source: Option<Arc<Slot>>,
  command: Command,
}

impl Gate {
  /// Reserve and revoke on the link loop, in receive order. In particular a
  /// cancel immediately after Open cannot race ahead of a deferred reservation.
  pub(crate) fn dispatch(
    self: &Arc<Self>,
    request: Request,
    workspaces: Arc<Registry>,
    received: Instant,
    stop: StopSignal,
  ) -> BoxFuture<'static, Terminal> {
    let deadline = Duration::from_millis(request.deadline_ms.min(TRANSFER_MAX_TIMEOUT_MS));
    let admitted = self.admit(request, received);
    let gate = Arc::clone(self);
    Box::pin(async move {
      match admitted {
        Ok(Admission::Work(work)) => {
          gate
            .run(work, workspaces, received + deadline, deadline, stop)
            .await
        }
        Ok(Admission::Abort(slot)) => {
          if let Some(slot) = slot {
            let closed = tokio::task::spawn_blocking(move || drop(lock(&slot.state).take())).await;
            if closed.is_err() {
              return Terminal::Err(ProtocolError::upstream(
                "transfer_task_failed",
                "transfer cleanup stopped unexpectedly",
              ));
            }
          }
          encode(Ok(TransferAbortResult {}))
        }
        Err(error) => Terminal::Err(error),
      }
    })
  }

  fn admit(
    self: &Arc<Self>,
    request: Request,
    received: Instant,
  ) -> Result<Admission, ProtocolError> {
    let agent = request
      .agent
      .filter(|a| !a.is_empty())
      .ok_or_else(owner_required)?;
    let binding = request
      .binding
      .filter(|binding| {
        !binding.node_id.is_empty()
          && match (&binding.workspace, &binding.registration) {
            (None, None) => true,
            (Some(workspace), Some(registration)) => {
              !workspace.is_empty() && !registration.is_empty()
            }
            _ => false,
          }
      })
      .ok_or_else(owner_required)?;
    let owner = Owner { agent, binding };
    let transfer_id = request
      .params
      .get("transfer_id")
      .and_then(Value::as_str)
      .filter(|s| valid_id(s))
      .ok_or_else(|| sequence("transfer id must be a ULID"))?
      .to_owned();
    let (side, decoded) = match request.method.as_str() {
      METHOD_TRANSFER_ABORT => {
        let TransferAbortParams { side, .. } = decode(request.params)?;
        return self
          .withdraw((transfer_id, side), &owner)
          .map(Admission::Abort);
      }
      METHOD_TRANSFER_SOURCE => (
        TransferSide::Source,
        decode::<TransferSourceParams>(request.params).map(|p| Command::Source(p.action)),
      ),
      METHOD_TRANSFER_DESTINATION => (
        TransferSide::Destination,
        decode::<TransferDestinationParams>(request.params).map(|p| Command::Destination(p.action)),
      ),
      _ => unreachable!("transfer Methods are routed here"),
    };
    let key = (transfer_id, side);
    let command = match decoded {
      Ok(command) => command,
      Err(error) => {
        if let Ok(Some(slot)) = self.withdraw(key, &owner) {
          dispose(slot);
        }
        return Err(error);
      }
    };
    let mut slots = lock(&self.slots);
    let mut local_source = None;
    let slot = if let Some(timeout_ms) = command.open_timeout() {
      if timeout_ms == 0 || timeout_ms > TRANSFER_MAX_TIMEOUT_MS {
        return Err(sequence("transfer timeout is outside the supported range"));
      }
      if slots.contains_key(&key) {
        return Err(sequence("transfer endpoint already exists"));
      }
      if slots.len() == TRANSFER_MAX_ENDPOINTS {
        return Err(limit(
          "this link already has the maximum number of transfer endpoints",
        ));
      }
      if matches!(
        command,
        Command::Destination(TransferDestinationAction::Open {
          local_source: true,
          ..
        })
      ) {
        local_source = Some(
          slots
            .get(&(key.0.clone(), TransferSide::Source))
            .filter(|source| {
              source.owner.agent == owner.agent
                && source.owner.binding.node_id == owner.binding.node_id
            })
            .cloned()
            .ok_or_else(gone)?,
        );
      }
      let slot = Arc::new(Slot {
        owner,
        expires: received + Duration::from_millis(timeout_ms),
        stop: StopSignal::new(),
        state: Mutex::new(None),
      });
      slots.insert(key.clone(), Arc::clone(&slot));
      self.expire(key.clone(), &slot);
      slot
    } else {
      slots
        .get(&key)
        .filter(|slot| slot.owner == owner)
        .cloned()
        .ok_or_else(gone)?
    };
    Ok(Admission::Work(Work {
      key,
      slot,
      local_source,
      command,
    }))
  }

  async fn run(
    self: Arc<Self>,
    work: Work,
    workspaces: Arc<Registry>,
    expires: Instant,
    deadline: Duration,
    stop: StopSignal,
  ) -> Terminal {
    let key = work.key.clone();
    let slot = Arc::clone(&work.slot);
    let check = Check {
      expires: expires.min(slot.expires),
      deadline,
      request: stop,
      lane: slot.stop.clone(),
    };
    let blocking_check = check.clone();
    let publishing = work.command.can_publish();
    let worker = tokio::task::spawn_blocking(move || work.run(&workspaces, &blocking_check));
    let terminal = tokio::select! {
      biased;
      result = worker => match result {
        Ok(terminal) => terminal,
        Err(_) if publishing => uncertain(),
        Err(_) => Terminal::Err(ProtocolError::upstream("transfer_task_failed", "transfer worker stopped unexpectedly")),
      },
      error = check.interrupted() => {
        if publishing { uncertain() } else { Terminal::Err(error) }
      }
    };
    if matches!(terminal, Terminal::Err(_)) {
      self.retire(&key, &slot);
    }
    if let Some(slot) = Arc::into_inner(slot) {
      dispose(slot);
    }
    terminal
  }

  fn withdraw(&self, key: Key, owner: &Owner) -> Result<Option<Arc<Slot>>, ProtocolError> {
    let slot = {
      let mut slots = lock(&self.slots);
      if slots.get(&key).is_some_and(|slot| &slot.owner != owner) {
        return Err(gone());
      }
      slots.remove(&key)
    };
    if let Some(slot) = &slot {
      slot.stop.stop();
    }
    Ok(slot)
  }

  fn retire(&self, key: &Key, expected: &Arc<Slot>) {
    let mut slots = lock(&self.slots);
    if slots
      .get(key)
      .is_some_and(|slot| Arc::ptr_eq(slot, expected))
    {
      expected.stop.stop();
      slots.remove(key);
    }
  }

  fn expire(self: &Arc<Self>, key: Key, slot: &Arc<Slot>) {
    let gate = Arc::downgrade(self);
    let reference = Arc::downgrade(slot);
    let expires = slot.expires;
    let stop = slot.stop.clone();
    tokio::spawn(async move {
      tokio::select! {
        () = stop.stopped() => {},
        () = tokio::time::sleep_until(expires.into()) => {
          if let (Some(gate), Some(slot)) = (gate.upgrade(), reference.upgrade()) {
            gate.retire(&key, &slot);
            dispose(slot);
          }
        }
      }
    });
  }

  pub(crate) fn close(&self) {
    let slots = std::mem::take(&mut *lock(&self.slots));
    for slot in slots.values() {
      slot.stop.stop();
    }
    if !slots.is_empty() {
      dispose(slots);
    }
  }
}

impl Work {
  fn run(self, workspaces: &Registry, check: &Check) -> Terminal {
    let result = || {
      let mut endpoint = match self.slot.state.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(error)) => error.into_inner(),
        Err(TryLockError::WouldBlock) => {
          return Err(sequence(
            "a transfer endpoint only accepts one request at a time",
          ));
        }
      };
      check.assert()?;
      let binding = &self.slot.owner.binding;
      let workspace = self.slot.owner.workspace();
      let _admitted = workspace
        .map(|name| workspaces.begin_work_for(name, binding.registration.as_deref()))
        .transpose()?;
      match self.command {
        Command::Source(TransferSourceAction::Open {
          path,
          gitignore,
          include,
          exclude,
          ..
        }) => {
          let at = path::resolve(workspaces, workspace, &path)?;
          let root = workspace.map(|name| workspaces.root(name)).transpose()?;
          let (source, answer) = Source::open(
            path::Place::open(&at)?,
            root.as_deref(),
            gitignore,
            &include,
            &exclude,
            check,
          )?;
          check.assert()?;
          *endpoint = Some(Endpoint::Source(source));
          Ok(encode(Ok(answer)))
        }
        Command::Destination(TransferDestinationAction::Open {
          path,
          root_kind,
          overwrite,
          ..
        }) => {
          let at = path::resolve(workspaces, workspace, &path)?;
          let place = path::Place::open(&at)?;
          let destination = if let Some(local) = &self.local_source {
            // An open on this link must compare the source it was paired with,
            // not a same-named transfer owned by another caller or a new link.
            let state = local
              .state
              .try_lock()
              .map_err(|_| sequence("local source is still busy"))?;
            let Some(Endpoint::Source(source)) = &*state else {
              return Err(gone());
            };
            if local.stop.is_stopped() {
              return Err(gone());
            }
            Destination::open(place, root_kind, overwrite, Some(source))?
          } else {
            Destination::open(place, root_kind, overwrite, None)?
          };
          check.assert()?;
          *endpoint = Some(Endpoint::Destination(destination));
          Ok(encode(Ok(TransferDestinationResult::Opened)))
        }
        Command::Source(action) => {
          let Some(Endpoint::Source(source)) = &mut *endpoint else {
            return Err(gone());
          };
          let result = match action {
            TransferSourceAction::Next => source.next(check),
            TransferSourceAction::Chunk { offset } => source.chunk(offset),
            TransferSourceAction::Seal => source.seal(),
            TransferSourceAction::Open { .. } => unreachable!("open handled above"),
          };
          Ok(encode(result))
        }
        Command::Destination(action) => {
          let Some(Endpoint::Destination(destination)) = &mut *endpoint else {
            return Err(gone());
          };
          let result = match action {
            TransferDestinationAction::Entry { entry } => destination.entry(entry, check),
            TransferDestinationAction::Chunk { chunk } => destination.chunk(chunk),
            TransferDestinationAction::Seal => destination.seal(check),
            TransferDestinationAction::Publish => destination.publish(check),
            TransferDestinationAction::Open { .. } => unreachable!("open handled above"),
          };
          Ok(encode(result))
        }
      }
    };
    let terminal = result().unwrap_or_else(Terminal::Err);
    if matches!(terminal, Terminal::Err(_))
      && let Ok(mut endpoint) = self.slot.state.try_lock()
    {
      drop(endpoint.take());
    }
    terminal
  }
}

#[derive(Clone)]
struct Check {
  expires: Instant,
  deadline: Duration,
  request: StopSignal,
  lane: StopSignal,
}

impl Check {
  fn assert(&self) -> Result<(), ProtocolError> {
    if self.request.is_stopped() || self.lane.is_stopped() {
      return Err(cancelled("transfer_stopped"));
    }
    if Instant::now() >= self.expires {
      return Err(deadline_error(self.deadline));
    }
    Ok(())
  }

  async fn interrupted(&self) -> ProtocolError {
    tokio::select! {
      () = self.request.stopped() => cancelled("transfer_stopped"),
      () = self.lane.stopped() => cancelled("transfer_stopped"),
      () = tokio::time::sleep_until(self.expires.into()) => deadline_error(self.deadline),
    }
  }
}

fn decode<T: DeserializeOwned>(params: Value) -> Result<T, ProtocolError> {
  serde_json::from_value(params)
    .map_err(|error| sequence(format!("invalid transfer parameters: {error}")))
}

fn valid_id(value: &str) -> bool {
  value.len() == 26
    && value.as_bytes()[0] <= b'7'
    && value
      .bytes()
      .all(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&b))
}

fn uncertain() -> Terminal {
  Terminal::Err(ProtocolError::upstream(
    REASON_TRANSFER_PUBLICATION_UNKNOWN,
    "transfer publication was interrupted before confirmation",
  ))
}

fn sequence(message: impl Into<String>) -> ProtocolError {
  ProtocolError::new(ErrorCode::BadFrame, message)
}

fn limit(message: impl Into<String>) -> ProtocolError {
  ProtocolError::new(ErrorCode::Overloaded, message)
}

fn gone() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Gone,
    "transfer endpoint is no longer available on this link",
  )
}

fn owner_required() -> ProtocolError {
  ProtocolError::precondition(
    "transfer_owner_required",
    "transfer needs a bound agent and target",
  )
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
  value
    .lock()
    .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn dispose(value: impl Send + 'static) {
  // The last lane reference can close an open file or unlink a stage.
  if let Ok(handle) = tokio::runtime::Handle::try_current() {
    handle.spawn_blocking(move || drop(value));
  }
}
