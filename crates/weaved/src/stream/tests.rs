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
