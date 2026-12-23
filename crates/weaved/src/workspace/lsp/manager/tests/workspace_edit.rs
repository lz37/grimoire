//! Workspace-edit ordering and version conflicts: steps are confined and
//! decided against the disk earlier steps produced, a superseded version is
//! refused, and no earlier step is left behind a failed or stale answer.

use sigil_protocol::error::REASON_ALREADY_EXISTS;
use sigil_protocol::rpc::lsp::LspRenameResult;

use super::*;
use crate::workspace::REASON_ESCAPES_WORKSPACE;

const RENAME: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME;
const RENAME_FILE: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME_FILE;

/// One rename edit that replaces `main` with `start` on the first line.
fn rename_main(uri: &str) -> serde_json::Value {
  edit(changes(
    uri,
    json!([{
        "range": {
            "start": { "line": 0, "character": 3 },
            "end": { "line": 0, "character": 7 },
        },
        "newText": "start",
    }]),
  ))
}

#[tokio::test]
async fn a_workspace_edit_that_names_both_spellings_is_applied_once() {
  // A server that answers with `documentChanges` may repeat the same text edits in
  // the legacy `changes` map. Applying both would rewrite one rename twice.
  let (root, services, registry, peer) = served("lsp-flat-both-forms");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let mut answer = edit(changes(
      &uri,
      json!([{
          "range": {
              "start": { "line": 0, "character": 3 },
              "end": { "line": 0, "character": 7 },
          },
          "newText": "other",
      }]),
    ));
    answer["documentChanges"] = json!([{
        "textDocument": { "uri": uri },
        "edits": [{
            "range": {
                "start": { "line": 0, "character": 3 },
                "end": { "line": 0, "character": 7 },
            },
            "newText": "start",
        }],
    }]);
    peer.answer_request("textDocument/rename", answer);
    let sync = peer.expect("textDocument/didChange");
    let changed = sync["params"]["contentChanges"][0]["text"]
      .as_str()
      .unwrap_or_default()
      .to_string();
    peer.expect("textDocument/didSave");
    (peer, changed)
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (_peer, changed) = driven.join().expect("peer");
  assert_eq!(
    changed, "fn start() {}\n",
    "one spelling is applied, not two"
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn start() {}\n"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied rename is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(answer.edits[0].edits.len(), 1);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_computed_against_a_superseded_version_writes_nothing() {
  // The server names the version it computed the edit against; this node has already
  // queued a newer one, so the edit describes replaced bytes.
  let (root, services, registry, peer) = served("lsp-flat-rename-stale");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version - 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "a stale edit changes nothing"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.code, ErrorCode::Gone);
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(0));
  assert_eq!(data["current"], json!(1));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_write_that_lands_before_the_rename_answers_refuses_the_edit() {
  // The request was computed against the version this call queued. A write landing
  // between the request and its answer replaces those bytes, and the answer must not
  // be applied to text the server never saw.
  let (root, services, registry, peer) = served("lsp-flat-rename-race");
  let text = "fn main() {}\n";
  let (canonical, display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (seen, requests) = std::sync::mpsc::channel();
  let (go, proceed) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.expect("textDocument/rename");
    let id = request["id"].clone();
    seen.send(()).expect("the test is listening");
    proceed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test wrote");
    // The superseding write queued a `didChange` and a `didSave` in between, so the
    // answer is written straight to the request that is already in hand.
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": rename_main(&uri) }));
    peer
  });
  let writer = {
    let services = Arc::clone(&services);
    let root = root.clone();
    let canonical = canonical.clone();
    let display = display.clone();
    std::thread::spawn(move || {
      requests
        .recv_timeout(Duration::from_secs(5))
        .expect("the rename was sent");
      let ordered = crate::fs::mutate::exclusive();
      let watch = crate::observe::Watch::new();
      crate::fs::mutate::write_ordered(
        &sigil_protocol::rpc::fs::FsWriteParams {
          path: display.clone(),
          content: "fn other() {}\n".to_string(),
          precondition: None,
          workspace: None,
          format: None,
        },
        &watch,
        &ordered,
      )
      .expect("the superseding write");
      services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &canonical,
        "fn other() {}\n",
        &ordered,
      );
      drop(ordered);
      go.send(()).expect("the peer answers now");
    })
  };
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  writer.join().expect("the writer");
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn other() {}\n",
    "the superseding write is what stays on disk"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_file_edit_that_deletes_outside_the_workspace_is_refused() {
  // A recursive delete outside the workspace is the destructive case: it is refused
  // while the answer is still only a description, before any step is read or run.
  let (root, services, registry, peer) = served("lsp-flat-delete-outside");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let outside = crate::test_support::temp_dir("lsp-flat-delete-outside-target");
  let kept = outside.join("keep.rs");
  std::fs::write(&kept, "kept\n").expect("write the outside file");
  let outside_uri = file_uri(&outside).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request(
      "workspace/willRenameFiles",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "delete",
              "uri": outside_uri,
              "options": { "recursive": true },
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "f1",
    RENAME_FILE,
    json!({ "workspace": "proj", "path": "src/main.rs", "new_name": "src/app.rs" }),
    5_000,
  );
  let terminal = answered(super::rename_file(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  let Terminal::Err(error) = terminal else {
    panic!("a workspace edit is confined before it is applied");
  };
  assert_eq!(error.code, ErrorCode::PathInvalid);
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert!(kept.exists(), "an outside tree is never removed");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the edit beside the refused step never landed"
  );
  assert!(canonical.exists());
  assert!(!root.join("src").join("app.rs").exists());
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_whose_later_step_fails_writes_nothing_at_all() {
  // The first step is a valid edit; the second names a file that already exists and
  // asked not to be replaced. The whole edit is decided before anything changes, so
  // the first step must not land behind an `applied: false`.
  let (root, services, registry, peer) = served("lsp-flat-rename-later");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let existing = root.join("src").join("lib.rs");
  std::fs::write(&existing, "mod main;\n").expect("write the existing file");
  let existing_uri = file_uri(&existing).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "create",
              "uri": existing_uri,
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the earlier step never landed"
  );
  assert_eq!(
    std::fs::read_to_string(&existing).expect("the existing file"),
    "mod main;\n",
    "the refused step changed nothing either"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
  assert_eq!(answer.edits.len(), 1, "the edit is still described");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_ordered_create_then_its_edit_is_applied_in_sequence() {
  // A server may create a file and then edit it in one ordered list. The edit has
  // nothing to read until the create has landed, so the steps are decided as they
  // are carried out rather than all against the disk the edit found.
  let (root, services, registry, peer) = served("lsp-flat-create-then-edit");
  let _ = document(&root, "fn main() {}\n");
  let created = root.join("src").join("created.rs");
  let created_uri = file_uri(&created).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "create",
              "uri": created_uri,
          }, {
              "textDocument": { "uri": created_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 0 },
                  },
                  "newText": "pub fn created() {}\n",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&created).expect("the created file"),
    "pub fn created() {}\n",
    "the create landed before the edit that reads it"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("created.rs"))
  );
  assert_eq!(answer.operations.len(), 1);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_ordered_move_then_its_edit_is_applied_in_sequence() {
  // The same ordering rule for a move: the edit names the file at its new path and
  // can only be read once the move has landed.
  let (root, services, registry, peer) = served("lsp-flat-move-then-edit");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let _ = document(&root, "fn main() {}\n");
  let from = root.join("src").join("lib.rs");
  std::fs::write(&from, "mod main;\n").expect("write the moved file");
  let from_uri = file_uri(&from).expect("file uri");
  let to = root.join("src").join("app.rs");
  let to_uri = file_uri(&to).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "rename",
              "oldUri": from_uri,
              "newUri": to_uri,
          }, {
              "textDocument": { "uri": to_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 4 },
                      "end": { "line": 0, "character": 8 },
                  },
                  "newText": "app",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert!(!from.exists(), "the move landed");
  assert_eq!(
    std::fs::read_to_string(&to).expect("the moved file"),
    "mod app;\n",
    "the edit landed on the moved file"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("app.rs"))
  );
  services.stop_workspace("proj");
}

#[cfg(unix)]
#[tokio::test]
async fn a_move_that_puts_a_link_over_a_later_target_is_not_followed() {
  // The confinement of a step is checked against the disk the earlier steps of the
  // same edit produced: a move may put a link at a path a later edit names, and that
  // edit must not write through it to wherever the link points.
  let (root, services, registry, peer) = served("lsp-flat-link-smuggle");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let _ = document(&root, "fn main() {}\n");
  let outside = crate::test_support::temp_dir("lsp-flat-link-smuggle-target");
  let victim = outside.join("victim.rs");
  std::fs::write(&victim, "outside\n").expect("write the outside file");
  let link = root.join("src").join("link.rs");
  std::os::unix::fs::symlink(&victim, &link).expect("link");
  let link_uri = file_uri(&link).expect("file uri");
  let target = root.join("src").join("target.rs");
  let target_uri = file_uri(&target).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "rename",
              "oldUri": link_uri,
              "newUri": target_uri,
          }, {
              "textDocument": { "uri": target_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 0 },
                  },
                  "newText": "pwned\n",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&victim).expect("the outside file"),
    "outside\n",
    "nothing was written through the link"
  );
  assert!(
    std::fs::symlink_metadata(&link).is_ok_and(|metadata| metadata.file_type().is_symlink()),
    "the refused step rolled the move back"
  );
  assert!(!target.exists(), "the link is not left at the later target");
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(
    error.data.expect("structured data")["detail"],
    "symlink_target"
  );
  services.stop_workspace("proj");
}

#[cfg(unix)]
#[tokio::test]
async fn a_tree_walk_that_stops_halfway_is_reported_as_applied() {
  // A recursive removal that stops halfway has already changed the workspace and no
  // `Undo` can describe it, so the call reports `applied: true` with the remaining
  // change named — never `applied: false` over a tree that lost entries.
  use std::os::unix::fs::PermissionsExt;

  // Root bypasses the permission that stops the walk, and there is nothing to
  // observe then.
  if unsafe { libc::geteuid() } == 0 {
    return;
  }
  let (root, services, registry, peer) = served("lsp-flat-partial-delete");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let (canonical, _display) = document(&root, "fn main() {}\n");
  let main_uri = file_uri(&canonical).expect("file uri");
  // `ro` cannot lose `sub`, but `sub` can lose its file: the walk removes the file
  // and then fails on the directory, which is a real partial removal.
  let tree = root.join("src").join("tree");
  let ro = tree.join("ro");
  let sub = ro.join("sub");
  std::fs::create_dir_all(&sub).expect("tree");
  std::fs::write(sub.join("file.rs"), "kept\n").expect("seed the file");
  std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o555)).expect("chmod");
  let tree_display = path::display(&tree);
  let tree_uri = file_uri(&tree).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": main_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "delete",
              "uri": tree_uri,
              "options": { "recursive": true },
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o755)).expect("restore");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the document"),
    "fn main() {}\n",
    "the landed edit was rolled back"
  );
  assert!(
    !sub.join("file.rs").exists(),
    "the walk removed part of the tree"
  );
  assert!(
    sub.exists(),
    "the tree it could not finish removing remains"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(
    answer.applied,
    "a step that landed partly is applied, not denied"
  );
  let error = answer.error.expect("the failure is reported");
  let data = error.data.expect("structured data");
  assert_eq!(data["partial"], json!(true));
  assert_eq!(
    data["landed"],
    json!([tree_display]),
    "the tree that may have lost entries is named"
  );
  services.stop_workspace("proj");
}

/// A served workspace whose document is one version past its first sync: the call
/// under test hands out version 2, so version 1 is genuinely superseded.
///
/// The peer must consume the setup sync (`expect_open`), then the call's own
/// `didChange`/`didSave`, before it answers the request.
fn served_with_superseded_version(
  label: &str,
) -> (
  PathBuf,
  Arc<LspRuntime>,
  Arc<Registry>,
  Peer,
  PathBuf,
  String,
) {
  let (root, services, registry, peer) = served(label);
  let (canonical, _display) = document(&root, "fn main() {}\n");
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &canonical,
    "fn main() {}\n",
    &crate::fs::mutate::exclusive(),
  );
  let model = path::model(&canonical, Some(&root));
  (root, services, registry, peer, canonical, model)
}

#[tokio::test]
async fn repeated_edits_naming_the_same_accepted_version_still_apply() {
  // A server may send several entries for one document, all computed against the
  // same bytes. The node's own write between them must not turn the second into a
  // stale answer.
  let (root, services, registry, peer) = served("lsp-flat-same-version-twice");
  let (canonical, _display) = document(&root, "fn main() {}\n");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 8 },
                  },
                  "newText": "begin",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn begin() {}\n",
    "both entries were applied in order"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.edits.len(), 2, "one entry per server step");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_write_exempts_only_the_version_it_superseded() {
  // The first entry is accepted at version 2 and writes; version 1 was replaced
  // before the call ever started, so the second entry is stale and refused.
  let (_root, services, registry, peer, canonical, model) =
    served_with_superseded_version("lsp-flat-write-then-stale");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let sync = peer.expect("textDocument/didChange");
    let version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    assert_eq!(version, 2, "the setup sync is version 1");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "textDocument": { "uri": uri, "version": 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "other",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the accepted write was rolled back"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(answer.path, model);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(1), "the stale version is named");
  assert_eq!(data["current"], json!(3));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_no_op_does_not_exempt_a_stale_version() {
  // A step that changed nothing recorded nothing, so it cannot excuse a later entry
  // computed against replaced bytes.
  let (_root, services, registry, peer, canonical, model) =
    served_with_superseded_version("lsp-flat-noop-then-stale");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let sync = peer.expect("textDocument/didChange");
    let version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    assert_eq!(version, 2, "the setup sync is version 1");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "main",
              }],
          }, {
              "textDocument": { "uri": uri, "version": 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "other",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "nothing was written"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(answer.path, model);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(1), "the stale version is named");
  assert_eq!(
    data["current"],
    json!(2),
    "the no-op left the version where the call queued it"
  );
  services.stop_workspace("proj");
}
