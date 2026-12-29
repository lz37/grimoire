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
/// A node shell borrowing the same applied environment need not rotate unless
/// the environment changed or its workspace closed.
#[derive(Clone, Debug, Default)]
pub(super) struct ShellEpochs {
  registration: Arc<ShellEpoch>,
  environment: Arc<ShellEpoch>,
}

impl ShellEpochs {
  pub(super) fn close(&self) {
    self.registration.retire("workspace_closed");
    self.environment.retire("workspace_closed");
  }

  pub(super) fn reload(&mut self, changed_environment: bool) {
    let reason = if changed_environment {
      self.environment.retire("environment_changed");
      self.environment = Arc::default();
      "environment_changed"
    } else {
      "workspace_registration_changed"
    };
    self.registration.retire(reason);
    self.registration = Arc::default();
  }
}

/// A bindable source without admitted work or a copy of the environment.
#[derive(Clone, Default)]
pub(crate) struct ShellSource(Option<Arc<ShellEpoch>>);

impl ShellSource {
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
  // A close drains an active shell that borrowed this environment as well as
  // a directly scoped call. An idle shell owns no workspace activity.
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

  pub(crate) fn node_shell_source(&self, directory: &Path) -> ShellSource {
    ShellSource(
      deepest_open(&self.read(), directory)
        .map(|workspace| Arc::clone(&workspace.shell_epochs.environment)),
    )
  }

  pub(crate) fn shell_admit(
    &self,
    scope: Option<(&str, &ShellTarget)>,
    directory: &Path,
    pinned_source: Option<&ShellSource>,
  ) -> Result<Option<ShellEnvironment>, ProtocolError> {
    let guard = self.read();
    let workspace = match scope {
      Some((name, target)) => Some(open_target(&guard, name, Some(&target.token))?),
      None => deepest_open(&guard, directory),
    };
    let source = ShellSource(workspace.map(|workspace| {
      let epochs = &workspace.shell_epochs;
      Arc::clone(if scope.is_some() {
        &epochs.registration
      } else {
        &epochs.environment
      })
    }));
    if let Some(pinned) = pinned_source
      && !pinned.same_as(&source)
    {
      return Err(stale_shell_turn(
        pinned.reason().unwrap_or("environment_source_changed"),
      ));
    }
    Ok(workspace.map(|workspace| ShellEnvironment {
      source,
      environment: Arc::clone(&workspace.environment),
      _admitted: workspace.activity.enter(),
    }))
  }
}

fn deepest_open<'a>(
  workspaces: &'a BTreeMap<String, Workspace>,
  directory: &Path,
) -> Option<&'a Workspace> {
  workspaces
    .values()
    .filter(|workspace| {
      matches!(workspace.state, WorkspaceState::Open { .. })
        && path::contains(&workspace.path, directory)
    })
    .max_by_key(|workspace| workspace.path.components().count())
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

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_queued_node_shell_cannot_use_a_closed_workspace_environment() {
    let root = std::fs::canonicalize(crate::test_support::temp_dir("shell-close-source")).unwrap();
    let registry = Registry::new();
    registry
      .open(&WorkspaceOpenParams {
        path: path::display(&root),
        name: Some("project".into()),
        direnv: None,
        timeout_ms: None,
      })
      .expect("open the project");
    let pinned = registry.node_shell_source(&root);
    registry
      .shell_admit(None, &root, Some(&pinned))
      .expect("the environment is available before close")
      .expect("the node shell borrows the project environment");

    registry
      .begin_close("project", ANONYMOUS_AGENT)
      .expect("accept the workspace close");
    let error = registry
      .shell_admit(None, &root, Some(&pinned))
      .err()
      .expect("the queued call cannot fall back to the native environment");
    assert_eq!(error.reason(), Some(REASON_SHELL_QUEUE_STALE));
    assert_eq!(error.data.unwrap()["reset"], "workspace_closed");
  }
}
