//! Shared launch policy for foreground and background shell requests.
//!
//! Target, working-directory, environment and shell-family resolution all
//! happen once here, before either path touches a process, spawn or job table.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::Request;
use sigil_protocol::rpc::shell::ShellKind;

use super::{REASON_GLOBAL_SHELL_DISABLED, Shells, cwd};
use crate::fs;
use crate::stream::ResultOwner;
use crate::workspace::{Environment, Registry};

/// One workspace registration captured when a shell call started.
///
/// `alias` and `root` are the durable result/notice labels; `registration` is
/// the admission token captured before the process starts and never re-read
/// while the job runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WorkspaceLabel {
  pub alias: String,
  pub root: String,
  pub registration: Option<String>,
}

/// One request's fully resolved launch facts.
pub(crate) struct Launch {
  pub owner: ResultOwner,
  pub workspace: Option<WorkspaceLabel>,
  pub workdir: PathBuf,
  pub environment: BTreeMap<String, String>,
  pub shell: ShellKind,
  pub program: PathBuf,
}

pub(crate) fn resolve(
  request: &Request,
  requested_shell: Option<ShellKind>,
  workspace: Option<&str>,
  workdir: Option<&str>,
  workspaces: &Registry,
  shells: &Shells,
  global_shell: bool,
) -> Result<Launch, ProtocolError> {
  let registration = match workspace {
    Some(name) => crate::exec::bound_registration(request, name)?,
    None => None,
  };
  let (owner, workspace_label) = resolve_target(
    request.agent.as_deref(),
    workspace,
    registration,
    workspaces,
  )?;
  let directory = cwd::resolve_workdir(workdir, workspace, workspaces, shells.node_cwd())?;
  let environment = shell_environment(&directory, workspace, workspaces, global_shell)?;
  let (shell, program) = select_shell(requested_shell, shells)?;
  Ok(Launch {
    owner,
    workspace: workspace_label,
    workdir: directory,
    environment: environment.env,
    shell,
    program,
  })
}

/// The result owner and (when workspace-scoped) the canonical workspace label a
/// shell call resolved at launch. Capturing both here keeps a job's output and
/// its finished notice on the original root even if the alias is reopened
/// elsewhere while the process runs.
pub(crate) fn resolve_target(
  agent: Option<&str>,
  workspace: Option<&str>,
  expected_registration: Option<&str>,
  workspaces: &Registry,
) -> Result<(ResultOwner, Option<WorkspaceLabel>), ProtocolError> {
  let Some(name) = workspace else {
    return Ok((ResultOwner::node(agent), None));
  };
  let root = workspaces.root(name)?;
  // The admission token from the request binding is authoritative; without a
  // bound token, capture the registration held under the active work guard
  // once here, before the process starts. Nothing re-reads it after launch.
  let registration = match expected_registration {
    Some(token) => Some(token.to_string()),
    None => workspaces.registration_token(name),
  };
  Ok((
    ResultOwner::workspace(agent, name, &root),
    Some(WorkspaceLabel {
      alias: name.to_string(),
      root: fs::path::display(&root),
      registration,
    }),
  ))
}

/// The environment a shell runs under.
///
/// A named workspace is the workspace the caller meant even when the workdir is
/// outside its root, so it keeps that workspace's environment and permission.
/// A node-scoped call is always subject to `global_shell`, even when its cwd is
/// inside an open workspace: the coincidence of a path never grants workspace
/// capability. Once the node permits it, the deepest open workspace containing
/// the workdir may still contribute its resolved environment; outside every
/// workspace the environment is the bare `BASE_ENV`.
fn shell_environment(
  workdir: &Path,
  requested: Option<&str>,
  workspaces: &Registry,
  global_shell: bool,
) -> Result<Environment, ProtocolError> {
  if let Some(name) = requested {
    return workspaces.environment(name);
  }
  if !global_shell {
    return Err(global_disabled(Some(&fs::path::display(workdir))));
  }
  if let Some((_, environment)) = workspaces.environment_for_path(workdir) {
    return Ok(environment);
  }
  Ok(Environment::skipped())
}

pub(super) fn global_disabled(workdir: Option<&str>) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::ShellUnavailable,
    "shell execution outside a workspace is disabled on this node",
  )
  .with_data(json!({ "reason": REASON_GLOBAL_SHELL_DISABLED, "path": workdir }))
}

/// Pick the family a request runs — the one it named or the node's own default
/// — and the executable that actually serves it.
fn select_shell(
  requested: Option<ShellKind>,
  shells: &Shells,
) -> Result<(ShellKind, PathBuf), ProtocolError> {
  let shell = requested.unwrap_or_else(super::platform_default);
  match shells.path(shell) {
    Some(path) => Ok((shell, path.to_path_buf())),
    None => Err(unavailable(shell, shells)),
  }
}

pub(crate) fn unavailable(shell: ShellKind, shells: &Shells) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::ShellUnavailable,
    format!("{} is not available on this node", shell.as_str()),
  )
  .with_data(json!({
      "shell": shell.as_str(),
      "available": shells.available(),
  }))
}
