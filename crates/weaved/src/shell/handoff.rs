//! A running foreground future stays on its original executor until the link owner
//! asks to detach. Only then make its stream durable, register it, and return an id.

use std::sync::{Mutex, OnceLock};

use sigil_protocol::frame::{Event, WeavedToSigil};
use tokio::sync::Notify;

use super::*;
use crate::job::{ForegroundJob, Job};
use crate::sync::lock;

struct Started {
  kind: ShellKind,
  stream: Arc<Stream>,
  directory: String,
  workspace: Option<plan::WorkspaceLabel>,
  at: i64,
}

#[derive(Default)]
struct State {
  start: OnceLock<Started>,
  ready: Notify,
  detached: AtomicBool,
  ownership: Mutex<Ownership>,
}

#[derive(Default)]
struct Ownership {
  /// The foreground tree until promotion claims it or the inline command ends.
  tree: Option<Tree>,
  /// The promoted job, once publication succeeded.
  job: Option<Arc<Job>>,
  /// The leader is gone and the pipes are still draining.
  draining: bool,
}

#[derive(Clone, Default)]
pub(crate) struct Ready(Arc<State>);

impl Ready {
  pub(super) fn started(
    &self,
    kind: ShellKind,
    output: &Foreground,
    dir: &Path,
    workspace: Option<plan::WorkspaceLabel>,
  ) {
    self.0.start.get_or_init(|| Started {
      kind,
      stream: Arc::clone(&output.stream),
      directory: fs::path::display(dir),
      workspace,
      at: crate::job::now_ms(),
    });
    self.0.ready.notify_one();
  }

  pub(super) fn detached(&self) -> bool {
    self.0.detached.load(Ordering::Acquire)
  }

  /// Put the foreground process tree where a promotion can claim it.
  pub(super) fn install_tree(&self, tree: Tree) {
    lock(&self.0.ownership).tree = Some(tree);
  }

  /// Give the promoted job the live tree and start its drain window if the
  /// leader already ended before publication.
  pub(super) fn promote(&self, job: &Arc<Job>) {
    let (tree, draining) = {
      let mut ownership = lock(&self.0.ownership);
      ownership.job = Some(Arc::clone(job));
      (ownership.tree.take(), ownership.draining)
    };
    if let Some(tree) = tree {
      job.attach_tree(tree, || None);
    }
    if draining {
      job.begin_drain();
    }
  }

  /// The leader ended: the promoted job is draining, while a tree still waiting
  /// for promotion stays armed until the pipes finish.
  pub(super) fn leader_exited(&self) {
    let job = {
      let mut ownership = lock(&self.0.ownership);
      ownership.draining = true;
      ownership.job.clone()
    };
    if let Some(job) = job {
      job.begin_drain();
    }
  }

  /// Kill the tree without losing it before a later promotion can claim it.
  pub(super) fn kill_tree(&self) {
    let mut ownership = lock(&self.0.ownership);
    if let Some(job) = ownership.job.clone() {
      drop(ownership);
      job.kill_group();
    } else if let Some(tree) = ownership.tree.as_mut() {
      tree.kill();
    }
  }

  /// An execution that never became a job must not leave a drop-triggered kill
  /// armed for descendants that lawfully outlive their leader.
  pub(super) fn finish_inline(&self) {
    let mut ownership = lock(&self.0.ownership);
    if ownership.job.is_none() {
      if let Some(tree) = ownership.tree.as_mut() {
        tree.disarm();
      }
      ownership.tree = None;
    }
  }
}

pub(crate) fn run(
  jobs: Arc<JobManager>,
  notices: Arc<Notices>,
  mut invocation: Invocation,
  shells: Arc<Shells>,
  workspaces: Arc<Registry>,
  streams: Arc<StreamStore>,
  global_shell: bool,
) -> BoxFuture<'static, Terminal> {
  let request = &invocation.task.request;
  if !request.params.get("handoff").is_some_and(|v| v == true) {
    return super::run(invocation, shells, workspaces, streams, global_shell);
  }
  let agent = request.agent.clone();
  let id = request.id.clone();
  let params = &request.params;
  let command = params["command"].as_str().unwrap_or_default().to_owned();
  let description = params["description"].as_str().map(str::to_owned);
  let timeout = Duration::from_millis(
    params["timeout_ms"]
      .as_u64()
      .unwrap_or_default()
      .min(request.deadline_ms),
  );
  let received = invocation.link.received;
  let caller = std::mem::take(&mut invocation.task.stop);
  let stop = invocation.task.stop.clone();
  let out = invocation.task.out.clone();
  let ready = Ready::default();
  invocation.handoff = Some(ready.clone());
  Box::pin(async move {
    let slot = match jobs.reserve_handoff() {
      Ok(slot) => slot,
      Err(error) => return Terminal::Err(error),
    };
    let signal = caller.enable_handoff(agent.clone());
    let mut running = super::run(invocation, shells, workspaces, streams, global_shell);
    let promotion = async {
      ready.0.ready.notified().await;
      let event = Event {
        id,
        stream: "shell_started".into(),
        seq: 0,
        data: String::new(),
        lost: None,
      };
      if out.send(WeavedToSigil::Event(event)).await.is_err() {
        return false;
      }
      signal.notified().await;
      true
    };
    let promoted = tokio::select! {
      biased;
      () = caller.stopped() => false,
      terminal = &mut running => return terminal,
      promote = promotion => promote,
    };
    if !promoted || caller.is_stopped() {
      stop.stop();
      return running.await;
    }
    if received.elapsed() >= timeout {
      return running.await;
    }
    let started = ready
      .0
      .start
      .get()
      .expect("supervisor announced the command");
    let spec = ForegroundJob {
      kind: started.kind,
      command,
      description,
      agent,
      stop: stop.clone(),
      started_at: started.at,
    };
    let job = match slot.publish(Arc::clone(&started.stream), spec) {
      Ok(job) => job,
      // Publication failed: retain the original, still-cancellable inline execution.
      Err(_) => {
        return tokio::select! {
          terminal = &mut running => terminal,
          () = caller.stopped() => { stop.stop(); running.await }
        };
      }
    };
    ready.promote(&job);
    ready.0.detached.store(true, Ordering::Release);
    let answer = ShellStartResult {
      resolved_as: started.kind,
      id: job.id().to_owned(),
      workdir: started.directory.clone(),
    };
    tokio::spawn(async move {
      let terminal = running.await;
      let (status, detail) = match terminal {
        Terminal::Ok(value) => {
          let code = value["facts"]["exit_code"]
            .as_i64()
            .and_then(|v| i32::try_from(v).ok());
          job.record_exit_code(code);
          if code == Some(0) {
            (JobStatus::Completed, None)
          } else {
            (JobStatus::Failed, Some(render_exit(code)))
          }
        }
        Terminal::Err(error) => (JobStatus::Failed, Some(error.message)),
      };
      job.settle(status, detail);
      if job.closed() {
        let snapshot = job.snapshot();
        let (bytes, lines) = (snapshot.bytes, snapshot.lines);
        let label = ready
          .0
          .start
          .get()
          .and_then(|start| start.workspace.as_ref());
        notices.post_job_finished(
          job.agent_label(),
          label.map(|ws| (ws.alias.clone(), ws.root.clone())),
          label.and_then(|ws| ws.registration.clone()),
          &snapshot,
          bytes,
          lines,
        );
      }
    });
    Terminal::Ok(json!(answer))
  })
}

fn render_exit(code: Option<i32>) -> String {
  code.map_or_else(
    || "command terminated by signal".to_owned(),
    |code| format!("exit {code}"),
  )
}
