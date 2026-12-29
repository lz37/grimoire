//! Attunement: choose one environment source per binding, resolve its trusted
//! export, and record the config files that export came from.
//!
//! A binding uses exactly one of three sources: `native` (the node's base
//! environment, with no project activation), `direnv`, or `mise`. The selected
//! manager runs once on open or reload. Its export is a string map injected into
//! children; values and unset names are never logged.
//!
//! Deleting a variable is part of an export: a null value becomes an entry in
//! [`Environment::unset`] so consumers can remove it from inherited or base
//! environments; a variable absent from a later export also leaves the map
//! (and therefore the next child). Comparison for generation changes uses
//! [`Environment::same_effective`], which ignores the config-file fingerprint
//! and source metadata: a reload that exports the same variables does not cut a
//! live shell.

mod export;
mod manager;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Duration;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::workspace::{EnvironmentSource, EnvironmentStatus};

use crate::config::{EnvironmentConfig, MAX_ENVIRONMENT_TIMEOUT_MS};

/// `data.reason` for a node that cannot run the selected manager at all.
pub const REASON_ENVIRONMENT_UNSUPPORTED: &str = "environment_unsupported";
/// `data.reason` for a manager run that outlived the request's budget.
pub const REASON_ENVIRONMENT_TIMEOUT: &str = "environment_timeout";
/// `data.reason` for a project config a human has not approved.
pub const REASON_ENVIRONMENT_UNTRUSTED: &str = "environment_untrusted";
/// `data.reason` for a manager run that failed or exported unusable values.
pub const REASON_ENVIRONMENT_INVALID: &str = "environment_invalid";

/// One config file name and its content fingerprint.
///
/// `None` is an absent file, `Some(fingerprint)` is a readable regular file,
/// and the two reserved values distinguish a non-regular or invalid input
/// (`INPUT_INVALID`) and an unreadable one (`INPUT_UNREADABLE`) from absence.
pub(crate) type Inputs = Vec<(&'static str, Option<u64>)>;

pub(crate) const INPUT_INVALID: u64 = u64::MAX;
pub(crate) const INPUT_UNREADABLE: u64 = u64::MAX - 1;

/// What one successful resolution produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
  pub source: EnvironmentSource,
  pub env: BTreeMap<String, String>,
  pub unset: BTreeSet<String>,
  pub timeout_ms: u64,
}

/// The environment one workspace runs its children with.
///
/// Variables to set live in [`Environment::env`]; names the manager removed
/// live in [`Environment::unset`]. `direnv` is retained as the wire-compatible
/// flag and is true only when direnv produced the environment; `source` reports
/// the exclusive selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Environment {
  /// Variables the manager exported, validated and normalized.
  pub env: BTreeMap<String, String>,
  /// Variables a null export removed from inherited/base environments.
  pub unset: BTreeSet<String>,
  /// Whether direnv produced this environment.
  pub direnv: bool,
  /// The exclusive source this binding selected.
  pub source: EnvironmentSource,
  /// Whether resolution ran, and why it did not when it did not.
  pub status: EnvironmentStatus,
  /// Fingerprints of the project config files this export came from.
  pub(crate) inputs: Inputs,
}

impl Default for Environment {
  fn default() -> Self {
    Self::skipped()
  }
}

impl Environment {
  /// The environment of a workspace whose activation was skipped or is native.
  pub fn skipped() -> Self {
    Self {
      env: BTreeMap::new(),
      unset: BTreeSet::new(),
      direnv: false,
      source: EnvironmentSource::Native,
      status: EnvironmentStatus::Skipped,
      inputs: Vec::new(),
    }
  }

  /// Resolve the environment of the workspace rooted at `root`.
  ///
  /// The node selects one manager in config; `open_direnv == Some(false)` opts
  /// this binding out of both managers and records `native`/`skipped`. A node
  /// with neither manager enabled is also native. Manager failure fails the
  /// open/reload and registers/changes nothing.
  pub fn activate(
    root: &Path,
    config: &EnvironmentConfig,
    open_direnv: Option<bool>,
    requested_timeout: Option<u64>,
    request_deadline: Option<Duration>,
  ) -> Result<Self, ProtocolError> {
    let configured = config
      .source()
      .map_err(|error| invalid(None, error.to_string()))?;
    if open_direnv == Some(false) || configured == EnvironmentSource::Native {
      return Ok(Self::skipped());
    }
    // Fingerprint before the manager reads the project and compare after it
    // exits: a file edited during resolution must not bind the old export to
    // the new contents as though they matched.
    let before = inputs(root, configured);
    let resolved = resolve(root, config, requested_timeout, request_deadline)?;
    let after = inputs(root, resolved.source);
    if before != after {
      return Err(config_changed(resolved.source, root));
    }
    Ok(Self {
      env: resolved.env,
      unset: resolved.unset,
      direnv: resolved.source == EnvironmentSource::Direnv,
      source: resolved.source,
      status: EnvironmentStatus::Resolved,
      inputs: before,
    })
  }

  /// Whether two environments produce the same child variables.
  ///
  /// A source change or a config-file edit that exports the same map is not an
  /// effective change and must not invalidate a live shell. The caller still
  /// installs the new record so its source and input fingerprints advance.
  #[cfg(all(test, target_os = "linux"))]
  pub fn same_effective(&self, other: &Self) -> bool {
    same_effective(self, other, cfg!(windows))
  }

  /// Look up a variable with the platform's case rule.
  pub fn lookup(&self, name: &str) -> Option<&str> {
    lookup(&self.env, name).map(String::as_str)
  }

  /// Whether the manager removed `name` from inherited/base environments.
  pub fn is_unset(&self, name: &str) -> bool {
    self
      .unset
      .iter()
      .any(|key| key_eq(key, name, cfg!(windows)))
  }

  /// Fingerprints of the config files this environment was resolved from.
  pub(crate) fn inputs(&self) -> &Inputs {
    &self.inputs
  }
}

/// Run the selected manager in `root`.
///
/// `requested_timeout` is the open's optional override; it is capped by the
/// node's configured limit. A missing binary, an unsupported platform, a
/// timeout, an unapproved config, and malformed output are distinct failures.
pub fn resolve(
  root: &Path,
  config: &EnvironmentConfig,
  requested_timeout: Option<u64>,
  request_deadline: Option<Duration>,
) -> Result<Resolved, ProtocolError> {
  let source = config
    .source()
    .map_err(|error| invalid(None, error.to_string()))?;
  if source == EnvironmentSource::Native {
    return Ok(Resolved {
      source,
      env: BTreeMap::new(),
      unset: BTreeSet::new(),
      timeout_ms: 0,
    });
  }
  let output = manager::run(root, source, config, requested_timeout, request_deadline)?;
  let parsed = export::parse(&output.stdout, source, cfg!(windows))?;
  Ok(Resolved {
    source,
    env: parsed.env,
    unset: parsed.unset,
    timeout_ms: output.timeout_ms,
  })
}

/// Files whose change makes a binding's applied environment stale.
pub(crate) fn watch_files(source: EnvironmentSource) -> &'static [&'static str] {
  match source {
    EnvironmentSource::Native => &[],
    EnvironmentSource::Direnv => &[".envrc"],
    EnvironmentSource::Mise => &[
      "mise.toml",
      ".mise.toml",
      "mise.local.toml",
      ".tool-versions",
      ".miserc.toml",
      "mise.lock",
    ],
  }
}

/// Fingerprint the source's project config files under `root`.
///
/// Observation is passive: a FIFO or other non-regular path is rejected before
/// reading rather than blocking the watcher or a status request, and an
/// unreadable or invalid path stays distinguishable from an absent one.
pub(crate) fn inputs(root: &Path, source: EnvironmentSource) -> Inputs {
  watch_files(source)
    .iter()
    .map(|name| {
      let path = root.join(name);
      let value = match crate::workspace::read_config_passive(&path) {
        Ok(bytes) => Some(hash(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => Some(INPUT_INVALID),
        Err(_) => Some(INPUT_UNREADABLE),
      };
      (*name, value)
    })
    .collect()
}

fn hash(bytes: &[u8]) -> u64 {
  let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
  for byte in bytes {
    hash ^= u64::from(*byte);
    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
  }
  // Keep real fingerprints out of the two reserved input-state values.
  if hash >= INPUT_UNREADABLE {
    hash -= 2;
  }
  hash
}

fn config_changed(source: EnvironmentSource, root: &Path) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::EnvironmentInvalid,
    format!(
      "{} configuration changed while the environment was being resolved; reload to apply the new contents",
      source_name(source)
    ),
  )
  .with_data(json!({
    "reason": REASON_ENVIRONMENT_INVALID,
    "source": source_name(source),
    "root": crate::fs::path::display(root),
    "config_changed": true,
  }))
}

#[cfg(test)]
fn same_effective(left: &Environment, right: &Environment, case_insensitive: bool) -> bool {
  if !case_insensitive {
    return left.env == right.env && left.unset == right.unset;
  }
  left.env.len() == right.env.len()
    && left.env.iter().all(|(key, value)| {
      right
        .env
        .iter()
        .find(|(other, _)| key_eq(key, other, true))
        .is_some_and(|(_, other)| other == value)
    })
    && left.unset.len() == right.unset.len()
    && left
      .unset
      .iter()
      .all(|key| right.unset.iter().any(|other| key_eq(key, other, true)))
}

fn key_eq(left: &str, right: &str, case_insensitive: bool) -> bool {
  if case_insensitive {
    left.eq_ignore_ascii_case(right)
  } else {
    left == right
  }
}

fn lookup<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a String> {
  if cfg!(windows) {
    env
      .iter()
      .find(|(key, _)| key_eq(key, name, true))
      .map(|(_, value)| value)
  } else {
    env.get(name)
  }
}

/// The per-request timeout for one manager run, capped by node and caller.
pub(super) fn budget(
  config: &EnvironmentConfig,
  source: EnvironmentSource,
  requested_timeout: Option<u64>,
  request_deadline: Option<Duration>,
) -> u64 {
  let configured = config.timeout_ms(source);
  let caller_budget = request_deadline.map(|deadline| {
    deadline
      .saturating_sub(Duration::from_secs(2))
      .as_millis()
      .max(1) as u64
  });
  requested_timeout
    .unwrap_or(configured)
    .min(configured)
    .min(caller_budget.unwrap_or(u64::MAX))
    .clamp(1, MAX_ENVIRONMENT_TIMEOUT_MS)
}

pub(super) fn source_name(source: EnvironmentSource) -> &'static str {
  match source {
    EnvironmentSource::Native => "native",
    EnvironmentSource::Direnv => "direnv",
    EnvironmentSource::Mise => "mise",
  }
}

pub(super) fn unsupported(source: EnvironmentSource, message: impl Into<String>) -> ProtocolError {
  ProtocolError::new(ErrorCode::EnvironmentUnsupported, message).with_data(json!({
    "reason": REASON_ENVIRONMENT_UNSUPPORTED,
    "source": source_name(source),
  }))
}

pub(super) fn invalid(
  source: Option<EnvironmentSource>,
  message: impl Into<String>,
) -> ProtocolError {
  let mut data = json!({ "reason": REASON_ENVIRONMENT_INVALID });
  if let Some(source) = source {
    data["source"] = json!(source_name(source));
  }
  ProtocolError::new(ErrorCode::EnvironmentInvalid, message).with_data(data)
}

pub(super) fn untrusted(source: EnvironmentSource, root: &Path, stderr: &str) -> ProtocolError {
  let (tool, prompt) = match source {
    EnvironmentSource::Mise => (
      "mise",
      "Read the mise config files, explain their commands, network and credential effects to the human, and ask them to run `mise trust` themselves. Do not trust or install tools on their behalf.",
    ),
    EnvironmentSource::Direnv => (
      "direnv",
      "Read .envrc, explain its commands, network and credential effects to the human, and ask them to approve it. Do not run `direnv allow` yourself.",
    ),
    EnvironmentSource::Native => (
      "environment",
      "No project configuration is trusted automatically.",
    ),
  };
  ProtocolError::new(
    ErrorCode::EnvironmentUntrusted,
    format!("the workspace {tool} configuration has not been approved by a human"),
  )
  .with_data(json!({
    "reason": REASON_ENVIRONMENT_UNTRUSTED,
    "source": source_name(source),
    "root": crate::fs::path::display(root),
    "prompt": prompt,
    "stderr": stderr,
  }))
}

#[cfg(test)]
mod tests;
