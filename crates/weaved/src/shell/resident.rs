//! A resident shell belongs to an Agent incarnation on one authenticated link.
//! Slots serialize that Agent's turns for one physical target, not for an alias
//! handed from one registration or environment to the next.

#[cfg(target_os = "linux")]
mod process;
#[cfg(windows)]
#[path = "resident/windows.rs"]
mod process;
#[cfg(target_os = "linux")]
mod supervisor;

use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use process::{Outputs, Process};
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::reload::ReloadComponent;
use sigil_protocol::rpc::shell::{REASON_SHELL_STATE_LOST, ShellReleaseParams};
#[cfg(all(target_os = "linux", not(test)))]
pub(crate) use supervisor::maybe_run;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use super::*;
use crate::stream::ResultOwner;
use crate::workspace::usage::{Kind, Resource, Use};
use crate::workspace::{ShellSource, ShellTarget, stale_shell_turn};

const IDLE: Duration = Duration::from_secs(900);
const MAX_LIFETIMES: usize = 8_192;
const MAX_TARGETS: usize = 1_024;
const MAX_PROCESSES: usize = 64;
const MAX_SESSION_BYTES: usize = 128;

type LifetimeId = (String, String);
type Lifetimes = HashMap<LifetimeId, Option<Arc<Lifetime>>>;

#[cfg(target_os = "linux")]
pub(super) const KIND: ShellKind = ShellKind::Bash;
#[cfg(windows)]
pub(super) const KIND: ShellKind = ShellKind::Pwsh;

pub(super) fn supported(shells: &Shells) -> bool {
  if shells.path(KIND).is_none() {
    return false;
  }
  #[cfg(target_os = "linux")]
  {
    supervisor::supported()
  }
  #[cfg(windows)]
  {
    true
  }
}

/// None in the index is an irrevocable tombstone for the rest of this link.
/// `release` must fence even requests that reached dispatch but have not yet
/// been scheduled. Neither a different Agent nor a later link shares the map.
pub(crate) struct Sessions {
  identities: Mutex<Lifetimes>,
  closed: CancellationToken,
  targets: Arc<Semaphore>,
  processes: Arc<Semaphore>,
}

impl Default for Sessions {
  fn default() -> Self {
    Self {
      identities: Mutex::default(),
      closed: CancellationToken::new(),
      targets: Arc::new(Semaphore::new(MAX_TARGETS)),
      processes: Arc::new(Semaphore::new(MAX_PROCESSES)),
    }
  }
}

impl Sessions {
  fn lifetime(&self, request: &Request, session: &str) -> Result<Arc<Lifetime>, ProtocolError> {
    let identity = identity(request, session)?;
    let mut identities = crate::sync::lock(&self.identities);
    if self.closed.is_cancelled() {
      return Err(cancelled("disconnect"));
    }
    if let Some(lifetime) = identities.get(&identity) {
      return lifetime
        .clone()
        .ok_or_else(|| cancelled("shell_session_released"));
    }
    if identities.len() >= MAX_LIFETIMES {
      return Err(at_capacity());
    }
    let lifetime = Arc::new(Lifetime {
      stop: self.closed.child_token(),
      slots: Mutex::default(),
      channels: Mutex::default(),
      next_channel: AtomicU64::default(),
    });
    identities.insert(identity, Some(Arc::clone(&lifetime)));
    Ok(lifetime)
  }

  pub(crate) fn release(&self, request: &Request) -> Terminal {
    let retire = || {
      let params: ShellReleaseParams = decode(request)?;
      let key = identity(request, &params.session)?;
      let mut identities = crate::sync::lock(&self.identities);
      let lifetime = if let Some(entry) = identities.get_mut(&key) {
        entry.take()
      } else {
        if identities.len() >= MAX_LIFETIMES {
          return Err(at_capacity());
        }
        identities.insert(key, None);
        None
      };
      if let Some(lifetime) = lifetime {
        lifetime.revoke();
      }
      Ok(())
    };
    match retire() {
      Ok(()) => Terminal::Ok(json!({})),
      Err(error) => Terminal::Err(error),
    }
  }

  pub(crate) async fn reset(&self, scope: Option<&str>, agent: Option<&str>) -> bool {
    // The selected gate has drained active turns. Invalidate even queued turns
    // that already captured this slot before taking and stopping its process.
    let scope = scope.map(str::to_owned);
    let slots: Vec<_> = {
      let identities = crate::sync::lock(&self.identities);
      identities
        .iter()
        .filter_map(|((owner, _), life)| {
          if agent.is_some_and(|agent| owner != agent) {
            return None;
          }
          let life = life.as_ref()?;
          let slots = crate::sync::lock(&life.slots);
          let slot = slots.get(&scope)?;
          let mut epoch = crate::sync::lock(&slot.epoch);
          let _ = epoch.set("shell_reloaded");
          *epoch = Arc::default();
          Some(Arc::clone(slot))
        })
        .collect()
    };
    let mut reset = false;
    for slot in slots {
      let mut state = slot.turn.lock().await;
      if let Some(live) = state.live.take() {
        live.stop().await;
        reset = true;
      }
      // The committed reload itself is the reset receipt. The next turn can
      // start at the target baseline without a second lost-state handshake.
      state.reset = None;
    }
    reset
  }

  pub(crate) fn close(&self) {
    self.closed.cancel();
    for lifetime in crate::sync::lock(&self.identities)
      .drain()
      .filter_map(|(_, lifetime)| lifetime)
    {
      lifetime.revoke();
    }
  }
}

fn identity(request: &Request, session: &str) -> Result<LifetimeId, ProtocolError> {
  if session.is_empty() || session.len() > MAX_SESSION_BYTES || session.contains('\0') {
    return Err(invalid("session", "invalid foreground shell incarnation"));
  }
  let Some(agent) = request.agent.as_ref().filter(|agent| !agent.is_empty()) else {
    return Err(invalid(
      "session",
      "foreground shell incarnation requires an Agent",
    ));
  };
  Ok((agent.clone(), session.to_string()))
}

fn invalid(field: &str, message: &str) -> ProtocolError {
  ProtocolError::new(ErrorCode::BadFrame, message).with_data(json!({
    "reason": REASON_INVALID_PARAMS,
    "field": field,
  }))
}

fn at_capacity() -> ProtocolError {
  ProtocolError::new(ErrorCode::Overloaded, "foreground shell capacity reached")
    .with_data(json!({"reason": "shell_capacity"}))
}

struct Lifetime {
  stop: CancellationToken,
  slots: Mutex<HashMap<Option<String>, Arc<Slot>>>,
  channels: Mutex<HashMap<u64, CommandChannel>>,
  next_channel: AtomicU64,
}

impl Lifetime {
  fn revoke(&self) {
    self.stop.cancel();
    crate::sync::lock(&self.channels).clear();
    crate::sync::lock(&self.slots).clear();
  }

  fn attach(&self, channel: CommandChannel) -> Option<Bridge<'_>> {
    let mut channels = crate::sync::lock(&self.channels);
    if self.stop.is_cancelled() {
      return None;
    }
    let id = self.next_channel.fetch_add(1, Ordering::Relaxed);
    channels.insert(id, channel);
    Some(Bridge::Scoped(self, id))
  }
  fn slot(
    &self,
    scope: &Option<String>,
    capacity: &Arc<Semaphore>,
  ) -> Result<Arc<Slot>, ProtocolError> {
    let mut slots = crate::sync::lock(&self.slots);
    if self.stop.is_cancelled() {
      return Err(cancelled("shell_session_released"));
    }
    if let Some(slot) = slots.get(scope) {
      return Ok(Arc::clone(slot));
    }
    let permit = Arc::clone(capacity)
      .try_acquire_owned()
      .map_err(|_| at_capacity())?;
    let slot = Arc::new(Slot::new(Some(permit)));
    slots.insert(scope.clone(), Arc::clone(&slot));
    Ok(slot)
  }
}

/// Retain the per-turn broker, without giving it the residency lifetime.
enum Bridge<'a> {
  Scoped(&'a Lifetime, u64),
  Unscoped { _channel: CommandChannel },
}

impl Drop for Bridge<'_> {
  fn drop(&mut self) {
    if let Self::Scoped(lifetime, id) = self {
      drop(crate::sync::lock(&lifetime.channels).remove(id));
    }
  }
}

struct Slot {
  turn: tokio::sync::Mutex<State>,
  epoch: Mutex<Arc<OnceLock<&'static str>>>,
  _permit: Option<OwnedSemaphorePermit>,
}

impl Slot {
  fn new(permit: Option<OwnedSemaphorePermit>) -> Self {
    Self {
      turn: tokio::sync::Mutex::default(),
      epoch: Mutex::default(),
      _permit: permit,
    }
  }

  fn record_loss(&self, state: &mut State, reason: &'static str, reported: bool) {
    state.reset = Some(Loss { reason, reported });
    let mut epoch = crate::sync::lock(&self.epoch);
    let _ = epoch.set(reason);
    *epoch = Arc::default();
  }
}

#[derive(Default)]
struct State {
  live: Option<Live>,
  reset: Option<Loss>,
}

struct Loss {
  reason: &'static str,
  reported: bool,
}

struct Live {
  _residency: Option<Use>,
  process: Process,
  source: ShellSource,
  idle: CancellationToken,
  _permit: OwnedSemaphorePermit,
}

impl Live {
  async fn stop(self) {
    self.idle.cancel();
    self.process.stop().await;
  }
}

fn reap_idle(slot: &Arc<Slot>, live: &mut Live, lifetime: CancellationToken) {
  let slot = Arc::downgrade(slot);
  live.idle = CancellationToken::new();
  let idle = live.idle.clone();
  let source = live.source.clone();
  tokio::spawn(async move {
    let reason = tokio::select! {
      biased;
      () = idle.cancelled() => return,
      () = lifetime.cancelled() => "shell_session_released",
      reason = source.retired() => reason,
      () = tokio::time::sleep(IDLE) => "idle_reclaimed",
    };
    if let Some(slot) = slot.upgrade() {
      let mut state = slot.turn.lock().await;
      if !idle.is_cancelled()
        && let Some(live) = state.live.take()
      {
        slot.record_loss(&mut state, reason, false);
        live.stop().await;
      }
    }
  });
}

pub(super) async fn run(
  invocation: Invocation,
  params: ShellRunParams,
  shells: &Shells,
  workspaces: &Registry,
  streams: &Arc<StreamStore>,
  global_shell: bool,
  budget: RunBudget,
) -> Terminal {
  match attempt(
    invocation,
    params,
    Exec {
      shells,
      workspaces,
      streams,
      global_shell,
      budget,
    },
  )
  .await
  {
    Ok(terminal) => terminal,
    Err(error) => Terminal::Err(error),
  }
}

struct Exec<'a> {
  shells: &'a Shells,
  workspaces: &'a Registry,
  streams: &'a Arc<StreamStore>,
  global_shell: bool,
  budget: RunBudget,
}

async fn attempt(
  Invocation {
    task,
    link,
    handoff,
  }: Invocation,
  params: ShellRunParams,
  exec: Exec<'_>,
) -> Result<Terminal, ProtocolError> {
  let StreamTask { request, stop, .. } = task;
  let max_bytes = result_budget(params.max_bytes, exec.streams)?;
  if params.command.contains('\0') {
    return Err(invalid(
      "command",
      "foreground shell command contains a NUL byte",
    ));
  }
  let workspace = params.workspace.as_deref();
  let target = workspace
    .map(|name| {
      let bound = crate::exec::bound_registration(&request, name)?;
      exec.workspaces.shell_target(name, bound)
    })
    .transpose()?;
  let scope = workspace.zip(target.as_ref());
  if scope.is_none() {
    if let Some(name) = request
      .binding
      .as_ref()
      .and_then(|binding| binding.workspace.as_deref())
    {
      return Err(crate::workspace::stale_binding(name));
    }
    if !exec.global_shell {
      return Err(plan::global_disabled(params.workdir.as_deref()));
    }
  }
  let lifetime = params
    .session
    .as_deref()
    .map(|id| link.sessions.lifetime(&request, id))
    .transpose()?;
  let persistent = !params.fresh && lifetime.is_some();
  let queued_usage = persistent
    .then(|| {
      let gate = exec.workspaces.usage(workspace)?;
      let version = gate.stamp();
      Ok::<_, ProtocolError>((gate, version))
    })
    .transpose()?;
  let pinned_directory = if persistent && scope.is_none() {
    params
      .workdir
      .as_deref()
      .map(|raw| exec.directory(None, Some(raw)))
      .transpose()?
  } else {
    None
  };
  let revoked = lifetime
    .as_ref()
    .map_or(&link.sessions.closed, |life| &life.stop);
  let slot = match &lifetime {
    Some(life) if persistent => life.slot(&params.workspace, &link.sessions.targets)?,
    _ => Arc::new(Slot::new(None)),
  };
  let queued = Arc::clone(&crate::sync::lock(&slot.epoch));
  let mut state = tokio::select! {
    biased;
    end = exec.budget.interrupt(&stop, revoked) => return Err(end.refusal(exec.budget)),
    state = slot.turn.lock() => state,
  };
  if let Some(reason) = queued.get() {
    return Err(stale_shell_turn(reason));
  }
  let explicit = params
    .workdir
    .as_deref()
    .map(|raw| exec.directory(scope, Some(raw)))
    .transpose()?;
  if let Some(directory) = &pinned_directory
    && explicit.as_ref() != Some(directory)
  {
    return Err(stale_shell_turn("working_directory_changed"));
  }
  let actor = persistent.then(|| link.users.identify(request.agent.as_deref()));
  let resource =
    persistent.then(|| Resource::new(ReloadComponent::Shell, request.agent.as_deref()));
  let _running = match (&queued_usage, &resource) {
    (Some((gate, version)), Some(resource)) => Some(gate.enter(
      resource.clone(),
      actor.clone(),
      Kind::Active,
      Some(*version),
    )?),
    _ => None,
  };
  if let Some(reason) = queued.get() {
    return Err(stale_shell_turn(reason));
  }
  let mut previous_dir = None;
  if let Some(live) = &mut state.live {
    let directory = match live.source.reason() {
      Some(reason) => Err(reason),
      None => live
        .process
        .cwd()
        .map_err(|_| "working_directory_unavailable"),
    };
    match directory {
      Ok(dir) => previous_dir = Some(dir),
      Err(reason) => {
        let live = state.live.take().expect("checked above");
        slot.record_loss(&mut state, reason, false);
        live.stop().await;
      }
    }
  }
  if let Some(reset) = &mut state.reset
    && (!reset.reported || explicit.is_none())
  {
    // An explicit directory may have been queued before the host learned of
    // this loss. Refuse it too until this incarnation has reported the reset.
    reset.reported = true;
    return Err(state_lost(reset.reason, exec.baseline(scope)));
  }
  let workdir = match explicit.as_ref().cloned().or(previous_dir) {
    Some(dir) => dir,
    None => exec.directory(scope, None)?,
  };
  // A queued request must still resolve to its original registration, and a
  // Node turn never acquires a workspace from the directory it runs in.
  let applied = exec.workspaces.shell_admit(scope)?;
  let source = applied
    .as_ref()
    .map_or_else(ShellSource::default, |applied| applied.source.clone());
  if let Some(reason) = source.reason() {
    return Err(stale_shell_turn(reason));
  }
  if revoked.is_cancelled() {
    return Err(cancelled("shell_session_released"));
  }
  if let Some(end) = exec.budget.expired(&stop) {
    return Err(end.refusal(exec.budget));
  }
  let bridge = match params.commands {
    Some(commands) => MageHand::prepare(commands, link.channel, "", env!("CARGO_PKG_NAME"))?,
    None => None,
  };
  let mut live = if let Some(live) = state.live.take() {
    live.idle.cancel();
    live
  } else {
    let program = exec.shells.path(KIND).expect("resident shell was selected");
    let baseline = Environment::default();
    let environment = applied
      .as_ref()
      .map_or(&baseline, |applied| &applied.environment);
    let permit = Arc::clone(&link.sessions.processes)
      .try_acquire_owned()
      .map_err(|_| at_capacity())?;
    let process = tokio::select! {
      biased;
      end = exec.budget.interrupt(&stop, revoked) => return Err(end.refusal(exec.budget)),
      process = Process::start(program, &workdir, environment) => {
        process.map_err(|error| spawn_error(program, &error))?
      },
    };
    let residency = match (&queued_usage, resource) {
      (Some((gate, _)), Some(resource)) => {
        Some(gate.enter(resource, actor, Kind::Resident, None)?)
      }
      _ => None,
    };
    Live {
      _residency: residency,
      process,
      source,
      idle: CancellationToken::new(),
      _permit: permit,
    }
  };
  let owner = match scope {
    Some((name, target)) => ResultOwner::workspace(request.agent.as_deref(), name, target.root()),
    None => ResultOwner::node(request.agent.as_deref()),
  };
  let output = Foreground::new(
    exec.streams,
    owner,
    max_bytes,
    params.program_bytes,
    params.result_submission,
  );
  let attempted = Turn {
    workdir: explicit.as_deref(),
    command: &params.command,
    budget: exec.budget,
    stop: &stop,
    revoked,
    handoff: handoff.as_ref(),
  };
  if let Some(handoff) = &handoff {
    let label = scope.map(|(name, target)| plan::WorkspaceLabel {
      alias: name.to_owned(),
      root: fs::path::display(target.root()),
      registration: request
        .binding
        .as_ref()
        .and_then(|binding| binding.registration.clone()),
    });
    handoff.started(KIND, &output, &workdir, label);
  }
  let (end, clean, exited) = execute(
    &mut live.process,
    attempted,
    &output,
    bridge,
    lifetime.as_deref(),
  )
  .await;
  let mut reset = if exited {
    Some("interpreter_exited")
  } else {
    live.source.reason()
  };
  if persistent && reset.is_none() {
    if clean && matches!(&end, End::Exit(Ok(_)) | End::Directory(_)) && !revoked.is_cancelled() {
      if let Ok(dir) = live.process.cwd() {
        let receipt = ShellState {
          workdir: fs::path::display(&dir),
          reset: state.reset.take().map(|reset| reset.reason.to_owned()),
        };
        reap_idle(&slot, &mut live, revoked.clone());
        state.live = Some(live);
        return Ok(output.answer(
          KIND,
          end,
          clean,
          exec.budget,
          Some(receipt),
          stop.is_stopped(),
        ));
      }
      reset = Some("working_directory_unavailable");
    } else {
      reset = Some(match &end {
        End::CommandTimeout => "command_timeout",
        End::Deadline => "deadline",
        End::Stopped if revoked.is_cancelled() => "shell_session_released",
        End::Stopped => "cancelled",
        End::Ceiling => "output_too_large",
        _ => "cleanup_unconfirmed",
      });
    }
  }
  live.stop().await;
  let receipt = reset.filter(|_| persistent).map(|reason| {
    let reported = !stop.is_stopped() && !matches!(&end, End::Stopped | End::Deadline);
    slot.record_loss(&mut state, reason, reported);
    ShellState {
      workdir: fs::path::display(&exec.baseline(scope).unwrap_or(workdir)),
      reset: Some(reason.to_owned()),
    }
  });
  Ok(output.answer(
    KIND,
    end,
    clean,
    exec.budget,
    receipt,
    stop.is_stopped()
      || (revoked.is_cancelled() && !handoff.as_ref().is_some_and(|ready| ready.detached())),
  ))
}

impl Exec<'_> {
  fn directory(
    &self,
    scope: Option<(&str, &ShellTarget)>,
    raw: Option<&str>,
  ) -> Result<PathBuf, ProtocolError> {
    match scope {
      Some((name, target)) => cwd::directory(&fs::path::display(
        &target.workdir(name, raw.unwrap_or("."))?,
      )),
      None => cwd::resolve_workdir(raw, None, self.workspaces, self.shells.node_cwd()),
    }
  }

  fn baseline(&self, scope: Option<(&str, &ShellTarget)>) -> Option<PathBuf> {
    self.directory(scope, None).ok()
  }
}

fn state_lost(reason: &str, baseline: Option<PathBuf>) -> ProtocolError {
  let mut data = json!({ "reason": REASON_SHELL_STATE_LOST, "reset": reason });
  if let Some(workdir) = baseline {
    data["session"] = json!(ShellState {
      workdir: fs::path::display(&workdir),
      reset: Some(reason.to_owned())
    });
  }
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "resident shell state was lost (directory, variables, functions and aliases); specify workdir to start again",
  ).with_data(data)
}

struct Turn<'a> {
  workdir: Option<&'a Path>,
  command: &'a str,
  budget: RunBudget,
  stop: &'a StopSignal,
  revoked: &'a CancellationToken,
  handoff: Option<&'a super::handoff::Ready>,
}

impl Turn<'_> {
  async fn interrupt(&self) -> End {
    let end = self.budget.interrupt(self.stop, self.revoked).await;
    if matches!(end, End::Stopped)
      && self.revoked.is_cancelled()
      && !self.stop.is_stopped()
      && self.handoff.is_some_and(|ready| ready.detached())
    {
      // Release still revokes the bridge and fences future turns, but an
      // admitted job now owns this turn. Its own stop and clocks still apply.
      self
        .budget
        .interrupt(self.stop, &CancellationToken::new())
        .await
    } else {
      end
    }
  }
}

enum Reply {
  Exit(ExitStatus),
  DirectoryFailed,
}

async fn execute(
  process: &mut Process,
  turn: Turn<'_>,
  output: &Foreground,
  bridge: Option<MageHand>,
  lifetime: Option<&Lifetime>,
) -> (End, bool, bool) {
  let (mut pipes, [stdout, stderr]) = match Outputs::open() {
    Ok(pipes) => pipes,
    Err(error) => return (End::Exit(Err(error)), false, false),
  };
  let mut pumped = output.pump(stdout, stderr);
  let injection = bridge.as_ref().map(MageHand::injection);
  let channel = bridge.and_then(|bridge| {
    let channel = process.activate(bridge);
    match lifetime {
      Some(lifetime) => lifetime.attach(channel),
      None => Some(Bridge::Unscoped { _channel: channel }),
    }
  });
  let injection = injection.as_ref().filter(|_| channel.is_some());
  let result = tokio::select! {
    biased;
    end = turn.interrupt() => Err(end),
    Ok(_) = pumped.ceiling.wait_for(|hit| *hit) => Err(End::Ceiling),
    result = process.evaluate(&mut pipes, turn.workdir, injection, turn.command) => {
      result.map_err(|error| End::Exit(Err(error)))
    },
  };
  // Dropping Channel synchronously closes this turn's authority. Only then may
  // the platform collect its descendants, and no later broker exists yet.
  drop(channel);
  drop(pipes);
  let mut exited = false;
  let end = match result {
    Ok(result) => match tokio::time::timeout(DRAIN_GRACE, process.clean()).await {
      Ok(Ok(Some(status))) => {
        exited = true;
        End::Exit(Ok(status))
      }
      Ok(Ok(None)) => match result {
        Some(Reply::Exit(status)) => End::Exit(Ok(status)),
        Some(Reply::DirectoryFailed) => End::Directory(
          turn
            .workdir
            .expect("only an explicit directory change can be refused")
            .to_path_buf(),
        ),
        None => End::Exit(Err(io::Error::other("resident shell completion was lost"))),
      },
      Ok(Err(error)) => End::Exit(Err(error)),
      Err(error) => End::Exit(Err(io::Error::other(error))),
    },
    Err(end) => end,
  };
  if !matches!(end, End::Exit(Ok(_)) | End::Directory(_)) {
    process.close();
  }
  let clean = pumped.drain().await;
  (end, clean, exited)
}
