#![cfg(any(target_os = "linux", windows))]

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Serialize;
use serde_json::json;
use sigil_protocol::error::{ErrorCode, REASON_ALREADY_EXISTS, REASON_STALE_VERSION};
use sigil_protocol::rpc::transfer::{
  TRANSFER_CHUNK_BYTES, TransferAbortParams, TransferChunk, TransferDestinationResult,
  TransferGitignore, TransferKind, TransferSkip, TransferSourceResult,
};
use sigil_protocol::version::MAX_FRAME_BYTES;

use super::*;

const ID: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8SA";

struct Peer {
  gate: Arc<Gate>,
  registry: Arc<Registry>,
  node: String,
}

impl Peer {
  fn new(node: &str) -> Self {
    Self {
      gate: Arc::default(),
      registry: Arc::new(Registry::new()),
      node: node.to_owned(),
    }
  }

  async fn call(&self, method: &str, payload: impl Serialize) -> Result<Value, ProtocolError> {
    self.as_agent(method, payload, "worker").await
  }

  async fn as_agent(
    &self,
    method: &str,
    payload: impl Serialize,
    agent: &str,
  ) -> Result<Value, ProtocolError> {
    let mut req = crate::test_support::request(
      "rpc",
      method,
      serde_json::to_value(payload).unwrap(),
      30_000,
    );
    req.agent = Some(agent.to_owned());
    req.binding = Some(RequestBinding {
      node_id: self.node.clone(),
      workspace: None,
      registration: None,
    });
    match self
      .gate
      .dispatch(
        req,
        Arc::clone(&self.registry),
        Instant::now(),
        StopSignal::new(),
      )
      .await
    {
      Terminal::Ok(value) => Ok(value),
      Terminal::Err(error) => Err(error),
    }
  }

  async fn source(
    &self,
    action: TransferSourceAction,
  ) -> Result<TransferSourceResult, ProtocolError> {
    self
      .call(
        METHOD_TRANSFER_SOURCE,
        TransferSourceParams {
          transfer_id: ID.into(),
          action,
        },
      )
      .await
      .map(|value| serde_json::from_value(value).unwrap())
  }

  async fn destination(
    &self,
    action: TransferDestinationAction,
  ) -> Result<TransferDestinationResult, ProtocolError> {
    self
      .call(
        METHOD_TRANSFER_DESTINATION,
        TransferDestinationParams {
          transfer_id: ID.into(),
          action,
        },
      )
      .await
      .map(|value| serde_json::from_value(value).unwrap())
  }

  async fn abort(&self, side: TransferSide) {
    self
      .call(
        METHOD_TRANSFER_ABORT,
        TransferAbortParams {
          transfer_id: ID.into(),
          side,
        },
      )
      .await
      .unwrap();
  }
}

fn source_open(at: &Path) -> TransferSourceAction {
  TransferSourceAction::Open {
    path: crate::fs::path::display(at),
    timeout_ms: 30_000,
    gitignore: false,
    include: Vec::new(),
    exclude: Vec::new(),
  }
}

fn destination_open(
  at: &Path,
  root_kind: TransferKind,
  overwrite: bool,
  local_source: bool,
) -> TransferDestinationAction {
  TransferDestinationAction::Open {
    path: crate::fs::path::display(at),
    root_kind,
    overwrite,
    local_source,
    timeout_ms: 30_000,
  }
}

fn file_entry(bytes: u64) -> TransferDestinationAction {
  TransferDestinationAction::Entry {
    entry: TransferEntry::File {
      path: vec![],
      bytes,
      version: "fixture-source".into(),
    },
  }
}

fn chunk(offset: u64, bytes: &[u8]) -> TransferDestinationAction {
  TransferDestinationAction::Chunk {
    chunk: TransferChunk {
      offset,
      base64: STANDARD.encode(bytes),
    },
  }
}

fn stages(root: &Path) -> Vec<PathBuf> {
  fs::read_dir(root)
    .unwrap()
    .map(|entry| entry.unwrap().path())
    .filter(|path| {
      path
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with(path::TEMP_PREFIX)
    })
    .collect()
}

#[tokio::test]
async fn independent_endpoints_relay_a_large_binary_and_an_empty_file() {
  let root = crate::test_support::temp_dir("transfer-large");
  let source = root.join("source");
  let target = root.join("copy");
  fs::create_dir(&source).unwrap();
  fs::create_dir_all(source.join("empty-directory")).unwrap();
  let bytes: Vec<_> = (0..MAX_FRAME_BYTES * 2 + 17)
    .map(|n| (n.wrapping_mul(31) >> 5) as u8)
    .collect();
  fs::write(source.join("data.bin"), &bytes).unwrap();
  fs::write(source.join("zero"), []).unwrap();
  fs::write(source.join("text"), "\u{96ea}\r\n").unwrap();
  let read = Peer::new("source-node");
  let write = Peer::new("destination-node");
  read.source(source_open(&source)).await.unwrap();
  write
    .destination(destination_open(
      &target,
      TransferKind::Directory,
      false,
      false,
    ))
    .await
    .unwrap();
  loop {
    match read.source(TransferSourceAction::Next).await.unwrap() {
      TransferSourceResult::Done => break,
      TransferSourceResult::Entry { entry } => {
        let count = match entry {
          TransferEntry::File { bytes, .. } => Some(bytes),
          _ => None,
        };
        write
          .destination(TransferDestinationAction::Entry { entry })
          .await
          .unwrap();
        if let Some(count) = count {
          let mut offset = 0;
          while offset < count {
            let TransferSourceResult::Chunk { chunk } = read
              .source(TransferSourceAction::Chunk { offset })
              .await
              .unwrap()
            else {
              panic!("expected source chunk");
            };
            let count = STANDARD.decode(&chunk.base64).unwrap().len();
            assert!(count > 0 && count <= TRANSFER_CHUNK_BYTES);
            offset += count as u64;
            assert_eq!(
              write
                .destination(TransferDestinationAction::Chunk { chunk })
                .await
                .unwrap(),
              TransferDestinationResult::Written { offset }
            );
          }
          write
            .destination(TransferDestinationAction::Seal)
            .await
            .unwrap();
          read.source(TransferSourceAction::Seal).await.unwrap();
          write
            .destination(TransferDestinationAction::Publish)
            .await
            .unwrap();
        }
      }
      other => panic!("unexpected source entry: {other:?}"),
    }
  }
  read.abort(TransferSide::Source).await;
  write.abort(TransferSide::Destination).await;
  assert_eq!(fs::read(target.join("data.bin")).unwrap(), bytes);
  assert_eq!(
    fs::read(target.join("text")).unwrap(),
    "\u{96ea}\r\n".as_bytes()
  );
  assert_eq!(fs::metadata(target.join("zero")).unwrap().len(), 0);
  assert_eq!(
    fs::read_dir(target.join("empty-directory"))
      .unwrap()
      .count(),
    0
  );
  assert!(stages(&target).is_empty());
}

#[tokio::test]
async fn publishing_never_overwrites_an_independently_created_or_changed_file() {
  let root = crate::test_support::temp_dir("transfer-conflict");
  let file = root.join("target");
  for overwrite in [false, true] {
    let node = Peer::new("destination");
    if overwrite {
      fs::write(&file, b"old").unwrap();
    }
    node
      .destination(destination_open(
        &file,
        TransferKind::File,
        overwrite,
        false,
      ))
      .await
      .unwrap();
    node.destination(file_entry(3)).await.unwrap();
    node.destination(chunk(0, b"new")).await.unwrap();
    node
      .destination(TransferDestinationAction::Seal)
      .await
      .unwrap();
    fs::write(&file, b"independent change").unwrap();
    let error = node
      .destination(TransferDestinationAction::Publish)
      .await
      .unwrap_err();
    assert_eq!(error.code, ErrorCode::PreconditionFailed);
    assert_eq!(
      error.data.unwrap()["reason"],
      if overwrite {
        REASON_STALE_VERSION
      } else {
        REASON_ALREADY_EXISTS
      }
    );
    assert_eq!(fs::read(&file).unwrap(), b"independent change");
    assert!(stages(&root).is_empty());
  }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn seal_rejects_same_size_tampering_before_publication() {
  let root = crate::test_support::temp_dir("transfer-stage-tamper");
  let file = root.join("target");
  fs::write(&file, b"old").unwrap();
  let node = Peer::new("destination");
  node
    .destination(destination_open(&file, TransferKind::File, true, false))
    .await
    .unwrap();
  node.destination(file_entry(3)).await.unwrap();
  node.destination(chunk(0, b"new")).await.unwrap();
  let stage = stages(&root).pop().expect("unpublished stage");
  fs::write(&stage, b"bad").unwrap(); // Same inode, different bytes, same length.
  let failure = node
    .destination(TransferDestinationAction::Seal)
    .await
    .unwrap_err();
  assert_eq!(failure.data.unwrap()["reason"], REASON_STALE_VERSION);
  assert_eq!(fs::read(&file).unwrap(), b"old");
  assert!(!stage.exists());
}

#[tokio::test]
async fn the_source_version_distinguishes_same_size_replacements_before_any_chunk() {
  let root = crate::test_support::temp_dir("transfer-open-version");
  let file = root.join("source");
  let replacement = root.join("replacement");
  fs::write(&file, b"one").unwrap();
  fs::write(&replacement, b"two").unwrap();
  let read = Peer::new("source");
  read.source(source_open(&file)).await.unwrap();
  let TransferSourceResult::Entry {
    entry: TransferEntry::File {
      version: before, ..
    },
  } = read.source(TransferSourceAction::Next).await.unwrap()
  else {
    panic!("expected a version from source metadata admission");
  };
  read.abort(TransferSide::Source).await;
  fs::rename(&replacement, &file).unwrap();
  read.source(source_open(&file)).await.unwrap();
  let TransferSourceResult::Entry {
    entry: TransferEntry::File { version: after, .. },
  } = read.source(TransferSourceAction::Next).await.unwrap()
  else {
    panic!("expected a version for the replacement");
  };
  read.abort(TransferSide::Source).await;
  assert_ne!(before, after);
}

#[tokio::test]
async fn a_source_change_after_the_last_chunk_cannot_be_sealed() {
  let root = crate::test_support::temp_dir("transfer-changing-source");
  let file = root.join("source");
  fs::write(&file, b"before").unwrap();
  let node = Peer::new("source");
  node.source(source_open(&file)).await.unwrap();
  node.source(TransferSourceAction::Next).await.unwrap();
  node
    .source(TransferSourceAction::Chunk { offset: 0 })
    .await
    .unwrap();
  fs::write(&file, b"after transfer read").unwrap();
  let error = node.source(TransferSourceAction::Seal).await.unwrap_err();
  assert_eq!(error.code, ErrorCode::PreconditionFailed);
  assert_eq!(error.data.unwrap()["reason"], REASON_STALE_VERSION);
}

#[tokio::test]
async fn abort_is_owner_bound_and_discards_the_stage_not_the_existing_destination() {
  let root = crate::test_support::temp_dir("transfer-abort");
  let file = root.join("target");
  fs::write(&file, b"original").unwrap();
  let node = Peer::new("destination");
  node
    .destination(destination_open(&file, TransferKind::File, true, false))
    .await
    .unwrap();
  node.destination(file_entry(3)).await.unwrap();
  node.destination(chunk(0, b"new")).await.unwrap();
  let abort = TransferAbortParams {
    transfer_id: ID.into(),
    side: TransferSide::Destination,
  };
  assert_eq!(
    node
      .as_agent(METHOD_TRANSFER_ABORT, &abort, "other")
      .await
      .unwrap_err()
      .code,
    ErrorCode::Gone
  );
  assert_eq!(stages(&root).len(), 1);
  node.abort(TransferSide::Destination).await;
  assert!(stages(&root).is_empty());
  assert_eq!(fs::read(&file).unwrap(), b"original");
  assert_eq!(
    node
      .destination(TransferDestinationAction::Publish)
      .await
      .unwrap_err()
      .code,
    ErrorCode::Gone
  );
}

#[tokio::test]
async fn reconnect_never_replays_a_destination_and_old_stages_are_reclaimed() {
  let root = crate::test_support::temp_dir("transfer-reconnect");
  let file = root.join("target");
  let old = Peer::new("destination");
  old
    .destination(destination_open(&file, TransferKind::File, false, false))
    .await
    .unwrap();
  old.destination(file_entry(3)).await.unwrap();
  old.destination(chunk(0, b"new")).await.unwrap();
  old
    .destination(TransferDestinationAction::Seal)
    .await
    .unwrap();
  let new = Peer::new("destination");
  old.gate.close();
  assert_eq!(
    new
      .destination(TransferDestinationAction::Publish)
      .await
      .unwrap_err()
      .code,
    ErrorCode::Gone
  );
  tokio::time::timeout(Duration::from_secs(2), async {
    while !stages(&root).is_empty() {
      tokio::task::yield_now().await;
    }
  })
  .await
  .expect("disconnect removes the private stage");
  assert!(!file.exists());
}

#[tokio::test]
async fn same_node_roots_cannot_overlap_and_path_aliases_cannot_escape() {
  let root = crate::test_support::temp_dir("transfer-overlap");
  let dir = root.join("tree");
  fs::create_dir(&dir).unwrap();
  let node = Peer::new("local");
  node.source(source_open(&dir)).await.unwrap();
  let child = dir.join("incoming");
  let error = node
    .destination(destination_open(
      &child,
      TransferKind::Directory,
      false,
      true,
    ))
    .await
    .unwrap_err();
  assert_eq!(error.data.unwrap()["reason"], "transfer_overlap");
  assert!(!child.exists());
  node.abort(TransferSide::Source).await;
  let error = node
    .source(source_open(&dir.join("..").join("tree")))
    .await
    .unwrap_err();
  assert_eq!(error.code, ErrorCode::PathInvalid);
}

#[cfg(unix)]
#[tokio::test]
async fn a_destination_parent_replaced_with_a_link_cannot_redirect_publish() {
  let root = crate::test_support::temp_dir("transfer-parent");
  let parent = root.join("parent");
  let outside = root.join("outside");
  let moved = root.join("moved");
  fs::create_dir(&parent).unwrap();
  fs::create_dir(&outside).unwrap();
  let node = Peer::new("destination");
  node
    .destination(destination_open(
      &parent.join("file"),
      TransferKind::File,
      false,
      false,
    ))
    .await
    .unwrap();
  node.destination(file_entry(3)).await.unwrap();
  node.destination(chunk(0, b"new")).await.unwrap();
  node
    .destination(TransferDestinationAction::Seal)
    .await
    .unwrap();
  fs::rename(&parent, &moved).unwrap();
  std::os::unix::fs::symlink(&outside, &parent).unwrap();
  node
    .destination(TransferDestinationAction::Publish)
    .await
    .unwrap_err();
  assert!(!outside.join("file").exists());
  assert!(!moved.join("file").exists());
  assert!(stages(&moved).is_empty());
}

#[tokio::test]
async fn git_selection_reports_ignored_paths_but_keeps_tracked_paths() {
  let root = crate::test_support::temp_dir("transfer-git-index");
  let git = |args: &[&str]| {
    let status = std::process::Command::new("git")
      .args(args)
      .current_dir(&root)
      .stdin(std::process::Stdio::null())
      .stdout(std::process::Stdio::null())
      .status()
      .expect("git is required for the indexed selection case");
    assert!(status.success());
  };
  git(&["init", "-q"]);
  fs::create_dir(root.join("data")).unwrap();
  fs::write(root.join("data/tracked.bin"), b"tracked").unwrap();
  git(&["add", "--", "data/tracked.bin"]);
  fs::write(root.join(".gitignore"), "data/\n").unwrap();
  fs::write(root.join("data/cache.bin"), b"untracked").unwrap();
  fs::write(root.join("data/excluded.bin"), b"excluded").unwrap();
  fs::write(root.join("not-included.txt"), b"not requested").unwrap();
  let node = Peer::new("source");
  let action = TransferSourceAction::Open {
    path: crate::fs::path::display(&root),
    timeout_ms: 30_000,
    gitignore: true,
    include: vec!["*.bin".into()],
    exclude: vec!["excluded.bin".into()],
  };
  assert!(matches!(
    node.source(action).await.unwrap(),
    TransferSourceResult::Opened {
      gitignore: TransferGitignore::Tracked,
      ..
    }
  ));
  let mut selected = Vec::new();
  let mut skipped = Vec::new();
  loop {
    match node.source(TransferSourceAction::Next).await.unwrap() {
      TransferSourceResult::Entry {
        entry: TransferEntry::File { path, .. },
      } => {
        selected.push(path.join("/"));
        node
          .source(TransferSourceAction::Chunk { offset: 0 })
          .await
          .unwrap();
        node.source(TransferSourceAction::Seal).await.unwrap();
      }
      TransferSourceResult::Entry { .. } => {}
      TransferSourceResult::Skipped { path, reason } => skipped.push((path.join("/"), reason)),
      TransferSourceResult::Done => break,
      other => panic!("unexpected selection record {other:?}"),
    }
  }
  assert_eq!(selected, ["data/tracked.bin"]);
  assert!(skipped.contains(&(".git".into(), TransferSkip::GitMetadata)));
  assert!(skipped.contains(&("data/cache.bin".into(), TransferSkip::Gitignore)));
  assert!(skipped.contains(&("data/excluded.bin".into(), TransferSkip::Excluded)));
  assert!(skipped.contains(&("not-included.txt".into(), TransferSkip::NotIncluded)));
}

#[tokio::test]
async fn gitignore_does_not_silently_prune_tracked_files_of_a_nested_repository() {
  let root = crate::test_support::temp_dir("transfer-nested-repo");
  let nested = root.join("nested");
  fs::create_dir_all(nested.join(".git")).unwrap();
  fs::write(nested.join(".gitignore"), "file.bin\n").unwrap();
  fs::write(nested.join("file.bin"), b"could be tracked").unwrap();
  let node = Peer::new("source");
  let TransferSourceAction::Open {
    path,
    timeout_ms,
    include,
    exclude,
    ..
  } = source_open(&root)
  else {
    unreachable!()
  };
  let error = node
    .source(TransferSourceAction::Open {
      path,
      timeout_ms,
      gitignore: true,
      include,
      exclude,
    })
    .await
    .unwrap_err();
  assert_eq!(error.data.unwrap()["reason"], "transfer_nested_repository");
}

#[tokio::test]
async fn malformed_offsets_destroy_the_stage_without_a_final_file() {
  let root = crate::test_support::temp_dir("transfer-offset");
  let file = root.join("target");
  let node = Peer::new("destination");
  node
    .destination(destination_open(&file, TransferKind::File, false, false))
    .await
    .unwrap();
  node.destination(file_entry(4)).await.unwrap();
  let error = node.destination(chunk(1, b"data")).await.unwrap_err();
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert!(!file.exists());
  assert!(stages(&root).is_empty());
  let error = node
    .call(
      METHOD_TRANSFER_SOURCE,
      json!({"transfer_id": "bad", "action": {"op": "next"}}),
    )
    .await
    .unwrap_err();
  assert_eq!(error.code, ErrorCode::BadFrame);
}

#[cfg(windows)]
#[tokio::test]
async fn two_source_spellings_cannot_replace_each_other_on_windows() {
  let root = crate::test_support::temp_dir("transfer-case-collision");
  let tree = root.join("tree");
  let node = Peer::new("destination");
  node
    .destination(destination_open(
      &tree,
      TransferKind::Directory,
      true,
      false,
    ))
    .await
    .unwrap();
  node
    .destination(TransferDestinationAction::Entry {
      entry: TransferEntry::Directory { path: vec![] },
    })
    .await
    .unwrap();
  node
    .destination(TransferDestinationAction::Entry {
      entry: TransferEntry::File {
        path: vec!["Readme".into()],
        bytes: 3,
        version: "first-source".into(),
      },
    })
    .await
    .unwrap();
  node.destination(chunk(0, b"one")).await.unwrap();
  node
    .destination(TransferDestinationAction::Seal)
    .await
    .unwrap();
  node
    .destination(TransferDestinationAction::Publish)
    .await
    .unwrap();
  let conflict = node
    .destination(TransferDestinationAction::Entry {
      entry: TransferEntry::File {
        path: vec!["README".into()],
        bytes: 3,
        version: "second-source".into(),
      },
    })
    .await
    .unwrap_err();
  assert_eq!(conflict.data.unwrap()["reason"], "transfer_name_collision");
  assert_eq!(fs::read(tree.join("Readme")).unwrap(), b"one");
  assert_eq!(fs::read_dir(&tree).unwrap().count(), 1);
}

#[test]
fn hostile_windows_names_are_not_transportable_as_windows_paths() {
  for name in [
    "AUX.txt",
    "com2",
    "lpt\u{b2}",
    "has:stream",
    "trailing.",
    "trailing ",
    "escape\\one",
  ] {
    assert!(!path::windows_name(name), "{name:?}");
  }
  for name in ["ordinary.txt", "config.COM3", "mixed Case", "\u{96ea}.txt"] {
    assert!(path::windows_name(name), "{name:?}");
  }
}
