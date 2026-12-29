use serde_json::json;
use sigil_protocol::rpc::methods::METHOD_TRANSFER_DESTINATION;
use sigil_protocol::rpc::transfer::{
  TransferChunk, TransferDestinationAction, TransferDestinationParams, TransferDestinationResult,
  TransferEntry, TransferKind,
};

use super::*;

const TRANSFER: &str = "01JBQ6Z3K8V7Q2N4M5X6P7R8SA";

fn transfer(id: &str, node: &str, action: TransferDestinationAction) -> SigilToWeaved {
  let mut req = request(
    id,
    METHOD_TRANSFER_DESTINATION,
    serde_json::to_value(TransferDestinationParams {
      transfer_id: TRANSFER.to_owned(),
      action,
    })
    .unwrap(),
    5_000,
  );
  req.binding = Some(RequestBinding {
    node_id: node.to_owned(),
    workspace: None,
    registration: None,
  });
  SigilToWeaved::Request(req)
}

async fn stage(socket: &mut Server, node: &str, final_path: &std::path::Path) {
  for (request, answer) in [
    (
      TransferDestinationAction::Open {
        path: crate::fs::path::display(final_path),
        root_kind: TransferKind::File,
        overwrite: false,
        local_source: false,
        timeout_ms: 5_000,
      },
      TransferDestinationResult::Opened,
    ),
    (
      TransferDestinationAction::Entry {
        entry: TransferEntry::File {
          path: vec![],
          bytes: 3,
          version: "fixture-source".to_owned(),
        },
      },
      TransferDestinationResult::Ready,
    ),
    (
      TransferDestinationAction::Chunk {
        chunk: TransferChunk {
          offset: 0,
          base64: "AAH/".to_owned(),
        },
      },
      TransferDestinationResult::Written { offset: 3 },
    ),
    (
      TransferDestinationAction::Seal,
      TransferDestinationResult::Sealed,
    ),
  ] {
    send(socket, transfer("stage", node, request)).await;
    let Response::Ok { result, .. } = response(next_frame(socket).await) else {
      panic!("transfer stage request must succeed");
    };
    assert_eq!(result, serde_json::to_value(answer).unwrap());
  }
}

#[tokio::test]
async fn transfer_commit_wait_does_not_block_ping_or_cancellation() {
  let (listener, address) = bind().await;
  let node = node_id();
  let parent = temp_dir("wire-transfer-cancel");
  let final_path = parent.join("out.bin");
  let check_path = final_path.clone();
  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node).await;
    stage(&mut socket, &node, &final_path).await;
    assert!(!final_path.exists(), "a sealed stage is still private");

    let (locked, held) = tokio::sync::oneshot::channel();
    let (release, unlocked) = tokio::sync::oneshot::channel();
    let lock = tokio::task::spawn_blocking(move || {
      let _guard = crate::fs::mutate::exclusive();
      locked.send(()).unwrap();
      let _ = unlocked.blocking_recv();
    });
    held.await.unwrap();
    send(
      &mut socket,
      transfer("would-publish", &node, TransferDestinationAction::Publish),
    )
    .await;
    send(
      &mut socket,
      SigilToWeaved::Request(request("ping", METHOD_NODE_PING, json!({}), 1_000)),
    )
    .await;
    assert_eq!(response(next_frame(&mut socket).await).id(), "ping");
    send(
      &mut socket,
      SigilToWeaved::Cancel(Cancel {
        id: "would-publish".to_owned(),
        reason: "test_cancelled".to_owned(),
      }),
    )
    .await;
    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("commit must be cancelled");
    };
    assert_eq!(id, "would-publish");
    assert_eq!(error.code.as_str(), "cancelled");
    release.send(()).unwrap();
    lock.await.unwrap();
    close(&mut socket).await;
  });
  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.unwrap();
  tokio::time::timeout(Duration::from_secs(2), async {
    while std::fs::read_dir(&parent).unwrap().next().is_some() {
      assert!(
        !check_path.exists(),
        "the cancelled publish must not land after unlocking"
      );
      tokio::task::yield_now().await;
    }
  })
  .await
  .expect("link loss reclaims the cancelled stage");
  assert!(!check_path.exists());
}
