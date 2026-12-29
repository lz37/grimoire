use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};

#[cfg(windows)]
use process_wrap::tokio::JobObjectHandle;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::{
  NOTIFY_COMMAND_CANCELLED, NOTIFY_COMMAND_CHANNEL_CLOSED, NOTIFY_COMMAND_REQUEST, Notify,
  WeavedToSigil,
};
use sigil_protocol::rpc::command::{
  CommandCancelled, CommandChannelClosed, CommandReplyParams, CommandRequest, CommandRevokeParams,
  MAX_COMMAND_CLIENTS,
};
use sigil_protocol::rpc::shared::REASON_INVALID_PARAMS;
use tokio::sync::{Semaphore, SemaphorePermit, mpsc, oneshot};
use tokio_util::sync::{CancellationToken, DropGuard};

use super::{Invocation, Output, unavailable};

/// One authenticated connection. A background job may outlive this link; its
/// command channel never does, and cannot be resumed on a replacement link.
#[derive(Clone, Debug)]
pub struct Link(Arc<Inner>);

#[derive(Debug)]
struct Inner {
  out: mpsc::Sender<WeavedToSigil>,
  // `None` means the dispatcher closed; a live link can admit new channels.
  table: Mutex<Option<Live>>,
  clients: Semaphore,
}

impl Inner {
  fn lock_table(&self) -> MutexGuard<'_, Option<Live>> {
    self
      .table
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

#[derive(Debug, Default)]
struct Live {
  channels: HashMap<Arc<str>, Waiting>,
  next_id: u64,
}

#[derive(Debug)]
struct Waiting {
  stop: DropGuard,
  replies: HashMap<String, oneshot::Sender<Output>>,
  #[cfg(windows)]
  job: Option<JobObjectHandle>,
}

impl Link {
  pub fn new(out: mpsc::Sender<WeavedToSigil>) -> Self {
    Self(Arc::new(Inner {
      out,
      table: Mutex::new(Some(Live::default())),
      clients: Semaphore::new(MAX_COMMAND_CLIENTS),
    }))
  }

  pub fn close(&self) {
    drop(self.0.lock_table().take());
  }

  /// Reserve before launching the async shell task: a revoke arriving next on
  /// the wire must see this channel even if the task has not started yet.
  pub fn reserve_shell(&self, channel: Option<&str>) -> Result<Channel, ProtocolError> {
    let id = channel
      .filter(|id| !id.is_empty() && id.len() <= 256)
      .ok_or_else(|| {
        ProtocolError::upstream(REASON_INVALID_PARAMS, "invalid command channel id")
      })?;
    self
      .open(id)
      .map_err(|error| unavailable(error.to_string()))
  }

  fn open(&self, id: &str) -> io::Result<Channel> {
    let id: Arc<str> = id.into();
    let mut table = self.0.lock_table();
    let live = table.as_mut().ok_or_else(closed)?;
    match live.channels.entry(Arc::clone(&id)) {
      std::collections::hash_map::Entry::Occupied(_) => Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "command channel is already open on this link",
      )),
      std::collections::hash_map::Entry::Vacant(entry) => {
        let stop = CancellationToken::new();
        entry.insert(Waiting {
          stop: stop.clone().drop_guard(),
          replies: HashMap::new(),
          #[cfg(windows)]
          job: None,
        });
        Ok(Channel(Scope {
          id,
          link: self.clone(),
          stop,
        }))
      }
    }
  }

  pub fn reply(&self, params: CommandReplyParams) -> Result<(), ProtocolError> {
    let CommandReplyParams {
      channel,
      id,
      stdout,
      stderr,
      exit_code,
    } = params;
    let delivered = self
      .0
      .lock_table()
      .as_mut()
      .and_then(|live| live.channels.get_mut(channel.as_str()))
      .and_then(|waiting| waiting.replies.remove(&id))
      .is_some_and(|sender| {
        sender
          .send(Output {
            stdout,
            stderr,
            exit_code,
          })
          .is_ok()
      });
    if delivered {
      Ok(())
    } else {
      Err(ProtocolError::new(
        ErrorCode::Gone,
        "command invocation is no longer waiting",
      ))
    }
  }

  pub fn revoke(&self, params: CommandRevokeParams) -> Result<(), ProtocolError> {
    self.close_channel(&params.channel, |_| true);
    Ok(())
  }

  fn close_channel(&self, id: &str, owns: impl FnOnce(&Arc<str>) -> bool) {
    let mut table = self.0.lock_table();
    let Some(live) = table.as_mut() else { return };
    if !live
      .channels
      .get_key_value(id)
      .is_some_and(|(key, _)| owns(key))
    {
      return;
    }
    let (id, waiting) = live
      .channels
      .remove_entry(id)
      .expect("channel found while locked");
    drop(waiting.stop);
    #[cfg(windows)]
    drop(waiting.job);
    drop(table);
    drop(waiting.replies);
    let frame = notice(
      NOTIFY_COMMAND_CHANNEL_CLOSED,
      CommandChannelClosed {
        channel: id.to_string(),
      },
    );
    // The close follows all admitted invocations on the same writer. A full
    // writer may defer the notice but must not keep the local bridge alive.
    if let Err(mpsc::error::TrySendError::Full(frame)) = self.0.out.try_send(frame) {
      let out = self.0.out.clone();
      tokio::spawn(async move {
        let _ = out.send(frame).await;
      });
    }
  }
}

/// Ownership handed to the foreground shell or its background job record.
#[derive(Debug)]
pub struct Channel(Scope);

impl Channel {
  pub(super) fn is_closed(&self) -> bool {
    self.0.stop.is_cancelled()
  }

  pub(super) fn scope(&self) -> Scope {
    self.0.clone()
  }
}

impl Drop for Channel {
  fn drop(&mut self) {
    self.0.close();
  }
}

#[derive(Clone, Debug)]
pub(super) struct Scope {
  id: Arc<str>,
  link: Link,
  pub(super) stop: CancellationToken,
}

impl Scope {
  pub(super) fn close(&self) {
    self
      .link
      .close_channel(&self.id, |key| Arc::ptr_eq(key, &self.id));
  }

  pub(super) fn admit_client(&self) -> Option<SemaphorePermit<'_>> {
    self.link.0.clients.try_acquire().ok()
  }

  /// Keep the query handle in the revocable link entry, never in a pipe task.
  /// Revocation releases it immediately so pipe cleanup cannot keep a job alive.
  #[cfg(windows)]
  pub(super) fn attach_job(&self, job: &JobObjectHandle) {
    let mut table = self.link.0.lock_table();
    if !self.stop.is_cancelled()
      && let Some(waiting) = table
        .as_mut()
        .and_then(|live| live.channels.get_mut(&self.id))
    {
      waiting.job = Some(job.clone());
    }
  }

  #[cfg(windows)]
  pub(super) fn check_peer(
    &self,
    check: impl FnOnce(&JobObjectHandle) -> io::Result<()>,
  ) -> io::Result<()> {
    let table = self.link.0.lock_table();
    if self.stop.is_cancelled() {
      return Err(closed());
    }
    let job = table
      .as_ref()
      .and_then(|live| live.channels.get(&self.id))
      .and_then(|waiting| waiting.job.as_ref())
      .ok_or_else(closed)?;
    check(job)
  }

  pub(super) async fn submit(
    &self,
    invocation: Invocation,
    #[cfg(unix)] owns_peer: impl FnOnce() -> bool,
    #[cfg(windows)] check_peer: impl FnOnce(&JobObjectHandle) -> io::Result<()>,
  ) -> io::Result<AwaitReply<'_>> {
    let mut data = serde_json::to_value(CommandRequest {
      channel: self.id.to_string(),
      id: String::new(),
      command: invocation.command,
      args: invocation.args,
      stdin: None,
    })
    .expect("command request only contains JSON values");
    let permit = self.link.0.out.reserve().await.map_err(|_| closed())?;
    let mut table = self.link.0.lock_table();
    let live = table.as_mut().ok_or_else(closed)?;
    let waiting = live.channels.get_mut(&self.id).ok_or_else(closed)?;
    // The socket peer may have stopped since accept. Allocate the id under
    // the link lock so ids are monotonic in the order the host sees them.
    if self.stop.is_cancelled() {
      return Err(closed());
    }
    #[cfg(unix)]
    if !owns_peer() {
      return Err(closed());
    }
    #[cfg(windows)]
    check_peer(waiting.job.as_ref().ok_or_else(closed)?)?;
    let id = live.next_id.to_string();
    live.next_id += 1;
    data["id"] = serde_json::Value::String(id.clone());
    let (sender, response) = oneshot::channel();
    waiting.replies.insert(id.clone(), sender);
    permit.send(WeavedToSigil::Notify(Notify {
      kind: NOTIFY_COMMAND_REQUEST.to_string(),
      data,
    }));
    Ok(AwaitReply {
      scope: self,
      id,
      response,
    })
  }
}

pub(super) struct AwaitReply<'a> {
  scope: &'a Scope,
  id: String,
  pub(super) response: oneshot::Receiver<Output>,
}

impl AwaitReply<'_> {
  fn remove(&self) -> bool {
    self
      .scope
      .link
      .0
      .lock_table()
      .as_mut()
      .and_then(|live| live.channels.get_mut(&self.scope.id))
      .and_then(|waiting| waiting.replies.remove(&self.id))
      .is_some()
  }

  pub(super) async fn cancel(&mut self) {
    if self.remove() {
      let frame = notice(
        NOTIFY_COMMAND_CANCELLED,
        CommandCancelled {
          channel: self.scope.id.to_string(),
          id: self.id.clone(),
        },
      );
      let _ = self.scope.link.0.out.send(frame).await;
    }
  }
}

impl Drop for AwaitReply<'_> {
  fn drop(&mut self) {
    self.remove();
  }
}

pub(super) fn closed() -> io::Error {
  io::Error::new(io::ErrorKind::BrokenPipe, "command channel is closed")
}

fn notice(kind: &str, data: impl serde::Serialize) -> WeavedToSigil {
  WeavedToSigil::Notify(Notify {
    kind: kind.to_string(),
    data: serde_json::to_value(data).expect("command payload only contains JSON values"),
  })
}
