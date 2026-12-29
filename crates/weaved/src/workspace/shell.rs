//! A shell's environment is a committed workspace snapshot, not a manager hook.

use std::sync::OnceLock;

use sigil_protocol::rpc::shell::REASON_SHELL_QUEUE_STALE;
use tokio_util::sync::CancellationToken;

use super::*;

#[derive(Debug, Default)]
struct ShellEpoch {
  stop: CancellationToken,
  reason: OnceLock<&'static str>,
}

impl ShellEpoch {
  fn retire(&self, reason: &'static str) {
    let _ = self.reason.set(reason);
    self.stop.cancel();
  }
}

/// An explicit workspace binding rotates on every full registration change.
#[derive(Clone, Debug, Default)]
pub(super) struct ShellEpochs {
  registration: Arc<ShellEpoch>,
}

impl ShellEpochs {
  pub(super) fn close(&self) {
    self.registration.retire("workspace_closed");
  }

  pub(super) fn reload(&mut self) {
    self.registration.retire("workspace_registration_changed");
    self.registration = Arc::default();
  }
}

/// A bindable source without admitted work or a copy of the environment.
#[derive(Clone, Default)]
pub(crate) struct ShellSource(Option<Arc<ShellEpoch>>);

impl ShellSource {
  #[cfg(all(test, target_os = "linux"))]
  pub(crate) fn same_as(&self, other: &Self) -> bool {
    match (&self.0, &other.0) {
      (Some(left), Some(right)) => Arc::ptr_eq(left, right),
      (None, None) => true,
      _ => false,
    }
  }

  pub(crate) fn reason(&self) -> Option<&'static str> {
    self
      .0
      .as_ref()
      .and_then(|epoch| epoch.reason.get().copied())
  }

  pub(crate) async fn retired(&self) -> &'static str {
    match &self.0 {
      Some(epoch) => {
        epoch.stop.cancelled().await;
        self
          .reason()
          .expect("retirement records its cause before signaling")
      }
      None => std::future::pending().await,
    }
  }
}

pub(crate) fn stale_shell_turn(reason: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "queued command was not run because its shell binding changed",
  )
  .with_data(json!({ "reason": REASON_SHELL_QUEUE_STALE, "reset": reason }))
}

/// The target captured before a request queues, including for an unbound caller.
pub(crate) struct ShellTarget {
  token: String,
  root: String,
}

impl ShellTarget {
  pub(crate) fn root(&self) -> &Path {
    Path::new(&self.root)
  }

  pub(crate) fn workdir(&self, workspace: &str, raw: &str) -> Result<PathBuf, ProtocolError> {
    relative(workspace, &self.root, raw)
  }
}

pub(crate) struct ShellEnvironment {
  pub(crate) source: ShellSource,
  pub(crate) environment: Arc<Environment>,
  // An idle shell owns no workspace activity.
  _admitted: WorkGuard,
}

impl Registry {
  pub(crate) fn shell_target(
    &self,
    name: &str,
    expected: Option<&str>,
  ) -> Result<ShellTarget, ProtocolError> {
    let guard = self.read();
    let workspace = open_target(&guard, name, expected)?;
    Ok(ShellTarget {
      token: workspace.registration_token.clone(),
      root: workspace.display.clone(),
    })
  }

  pub(crate) fn shell_admit(
    &self,
    scope: Option<(&str, &ShellTarget)>,
  ) -> Result<Option<ShellEnvironment>, ProtocolError> {
    let Some((name, target)) = scope else {
      return Ok(None);
    };
    let guard = self.read();
    let workspace = open_target(&guard, name, Some(&target.token))?;
    workspace.usage.allows_work()?;
    Ok(Some(ShellEnvironment {
      source: ShellSource(Some(Arc::clone(&workspace.shell_epochs.registration))),
      environment: Arc::clone(&workspace.environment),
      _admitted: workspace.activity.enter(),
    }))
  }
}

fn open_target<'a>(
  workspaces: &'a BTreeMap<String, Workspace>,
  name: &str,
  expected: Option<&str>,
) -> Result<&'a Workspace, ProtocolError> {
  let workspace = workspaces.get(name).ok_or_else(|| {
    if expected.is_some() {
      stale_binding(name)
    } else {
      unknown(name, workspaces)
    }
  })?;
  if expected.is_some_and(|token| workspace.registration_token != token) {
    return Err(stale_binding(name));
  }
  if matches!(workspace.state, WorkspaceState::Closing { .. }) {
    return Err(closing(name));
  }
  Ok(workspace)
}
