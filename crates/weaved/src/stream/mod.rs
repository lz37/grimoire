//! Native result storage: the node's adapter over `result-core`.
//!
//! Everything a result *is* — the JSONL records, ids, folding, the tail, the
//! `Y`/`Yp`/`D` thresholds, paging and the sweep decisions — lives in
//! `result-core`. This module owns only what a node has and the core may not: a
//! directory, real files, the process clock, the janitor's Tokio task, and the
//! conversion between the core's opaque keys and `PathBuf`s.
//!
//! `StreamStore` and `Stream` are the same names the rest of the node already
//! used: they are the core's types over [`FsStorage`], so a caller cannot tell
//! whether a page, a fact or a sweep was decided in the core or here.

pub mod janitor;
pub mod native;

pub use native::FsStorage;
#[cfg(test)]
pub use native::open_store;
pub use result_core::{Channel, EndReason, GROUP_BYTES, Tail, Verdict, valid_budget};
use result_core::{Store, Stream as CoreStream};

/// Every result this node has stored, one JSONL file each.
pub type StreamStore = Store<FsStorage>;

/// One result, over this node's storage.
pub type Stream = CoreStream<FsStorage>;

/// A node owns one store. Within it, a result belongs to its producing target
/// and agent, independent of the lifetime of a process, link or registration.
/// A workspace result is bound to the alias and the canonical root the original
/// call resolved, not to the transient registration it happened to run under:
/// a service reload and a same-name/same-root reopen keep the original binding
/// readable, while the same alias moved to another root does not transfer it.
/// A fresh result namespace starts from an unpredictable native epoch and each
/// restart increments the recorded one, so local ids never repeat. Keep the
/// filename bounded after result-core base32-encodes the owner.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ResultOwner {
  agent: Option<String>,
  workspace: Option<String>,
  root: Option<String>,
}

impl ResultOwner {
  /// A node-scoped result: only its producing agent owns it.
  pub(crate) fn node(agent: Option<&str>) -> Self {
    Self {
      agent: agent.map(str::to_owned),
      workspace: None,
      root: None,
    }
  }

  /// A workspace-scoped result, bound to the alias and canonical root the
  /// producing call resolved.
  pub(crate) fn workspace(agent: Option<&str>, workspace: &str, root: &std::path::Path) -> Self {
    Self {
      agent: agent.map(str::to_owned),
      workspace: Some(workspace.to_owned()),
      root: Some(crate::fs::path::display(root)),
    }
  }

  /// The owner for one result request as the registry holds its target now.
  ///
  /// A named workspace that is not registered has no resolvable root and gets
  /// no owner: a result request must never fall back to node ownership. A
  /// producer captures its owner at original target resolution instead of
  /// asking again after an asynchronous operation.
  #[cfg(test)]
  pub(crate) fn for_target(
    registry: &crate::workspace::Registry,
    agent: Option<&str>,
    workspace: Option<&str>,
  ) -> Option<Self> {
    match workspace {
      Some(name) => registry
        .root(name)
        .ok()
        .map(|root| Self::workspace(agent, name, &root)),
      None => Some(Self::node(agent)),
    }
  }

  pub(crate) fn agent(&self) -> Option<&str> {
    self.agent.as_deref()
  }

  pub(crate) fn key(&self) -> String {
    use base64::prelude::{BASE64_STANDARD, Engine as _};
    use sha2::{Digest, Sha256};

    let mut hash = Sha256::new();
    hash_field(&mut hash, self.agent.as_deref());
    match (&self.workspace, &self.root) {
      // The storage namespace binds this key to the producing node.
      (None, None) => hash_field(&mut hash, None),
      (Some(workspace), Some(root)) => {
        hash_field(&mut hash, Some(workspace));
        hash_field(&mut hash, Some(root));
      }
      // No constructed owner has only half a workspace identity. A malformed
      // one must not collide with either a node or a real workspace result.
      _ => hash.update([2]),
    }
    BASE64_STANDARD.encode(hash.finalize())
  }
}

fn hash_field(hash: &mut sha2::Sha256, value: Option<&str>) {
  use sha2::Digest;

  match value {
    None => hash.update([0]),
    Some(value) => {
      hash.update([1]);
      hash.update((value.len() as u64).to_le_bytes());
      hash.update(value.as_bytes());
    }
  }
}

/// The one thing a `PathBuf` is still needed for: a test that has to assert a
/// result file exists. Nothing on the node's result path uses a path any more —
/// the core addresses files by opaque key.
#[cfg(test)]
pub trait NativeStream {
  /// The file behind this result, once it has one.
  fn path(&self) -> Option<std::path::PathBuf>;
}

#[cfg(test)]
impl NativeStream for Stream {
  fn path(&self) -> Option<std::path::PathBuf> {
    native::stream_path(self)
  }
}

#[cfg(test)]
mod tests {
  use sigil_protocol::rpc::workspace::{WorkspaceNameParams, WorkspaceOpenParams};

  use super::*;
  use crate::test_support::temp_dir;
  use crate::workspace::Registry;

  fn open(registry: &Registry, dir: &std::path::Path, name: &str) {
    registry
      .open(&WorkspaceOpenParams {
        path: crate::fs::path::display(dir),
        name: Some(name.to_string()),
        direnv: None,
        timeout_ms: None,
      })
      .expect("open workspace");
  }

  fn close(registry: &Registry, name: &str) {
    registry
      .close(&WorkspaceNameParams {
        name: name.to_string(),
      })
      .expect("close workspace");
  }

  #[test]
  fn result_visibility_survives_reload_and_same_root_reopen_but_not_another_root() {
    let first = temp_dir("result-owner-first");
    let second = temp_dir("result-owner-second");
    let registry = Registry::new();
    open(&registry, &first, "proj");

    let before = ResultOwner::for_target(&registry, Some("caller"), Some("proj"))
      .expect("workspace owner")
      .key();
    // A service reload is a new registration, but results stay visible under
    // the same alias and canonical root.
    registry
      .reload(&WorkspaceNameParams {
        name: "proj".to_string(),
      })
      .expect("reload");
    assert_eq!(
      ResultOwner::for_target(&registry, Some("caller"), Some("proj"))
        .expect("owner after reload")
        .key(),
      before,
      "reload does not invalidate results"
    );

    // Same-name same-root reopen keeps the same visibility binding.
    close(&registry, "proj");
    open(&registry, &first, "proj");
    assert_eq!(
      ResultOwner::for_target(&registry, Some("caller"), Some("proj"))
        .expect("owner after reopen")
        .key(),
      before
    );

    // The same alias moved to another root does not carry the old results.
    close(&registry, "proj");
    open(&registry, &second, "proj");
    let moved = ResultOwner::for_target(&registry, Some("caller"), Some("proj"))
      .expect("owner after move")
      .key();
    assert_ne!(moved, before);
    assert_ne!(
      ResultOwner::workspace(Some("other"), "proj", &first).key(),
      before,
      "another agent never shares the owner"
    );
    assert_ne!(
      ResultOwner::workspace(Some("caller"), "other", &first).key(),
      before,
      "another workspace never shares the owner"
    );
    assert_ne!(
      ResultOwner::node(Some("caller")).key(),
      before,
      "node ownership never collides with a workspace owner"
    );

    close(&registry, "proj");
    open(&registry, &first, "proj");
    assert_eq!(
      ResultOwner::for_target(&registry, Some("caller"), Some("proj"))
        .expect("owner after restoring the binding")
        .key(),
      before,
      "returning the alias to the original root recovers the original binding"
    );

    close(&registry, "proj");
    assert!(
      ResultOwner::for_target(&registry, Some("caller"), Some("proj")).is_none(),
      "a closed alias has no owner and never falls back to node ownership"
    );
    assert!(ResultOwner::for_target(&registry, Some("caller"), Some("missing")).is_none());
  }
}
