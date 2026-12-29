use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use sigil_protocol::frame::{Response, SigilToWeaved, WeavedToSigil};
use sigil_protocol::rpc::methods::{METHOD_TRANSFER_DESTINATION, METHOD_TRANSFER_SOURCE};
use sigil_protocol::rpc::transfer::{
  REASON_TRANSFER_PUBLICATION_UNKNOWN, TRANSFER_CHUNK_BYTES, TransferChunk,
  TransferDestinationAction, TransferDestinationParams, TransferDestinationResult,
  TransferSourceAction, TransferSourceParams, TransferSourceResult,
};

const VECTORS: &str = include_str!("../fixtures/transfer/frames.json");

#[test]
fn pull_and_push_frames_relay_the_same_bytes_in_opposite_directions() {
  let fixture: Value = serde_json::from_str(VECTORS).unwrap();
  for name in ["pull", "push"] {
    let frame: SigilToWeaved = serde_json::from_value(fixture[name].clone()).unwrap();
    assert_eq!(serde_json::to_value(&frame).unwrap(), fixture[name]);
    assert!(serde_json::from_value::<WeavedToSigil>(fixture[name].clone()).is_err());
  }
  for name in ["chunk", "ack", "ambiguous"] {
    let frame: WeavedToSigil = serde_json::from_value(fixture[name].clone()).unwrap();
    assert_eq!(serde_json::to_value(&frame).unwrap(), fixture[name]);
    assert!(serde_json::from_value::<SigilToWeaved>(fixture[name].clone()).is_err());
  }
  assert_eq!(fixture["pull"]["method"], METHOD_TRANSFER_SOURCE);
  assert_eq!(fixture["push"]["method"], METHOD_TRANSFER_DESTINATION);
  let pull: TransferSourceParams =
    serde_json::from_value(fixture["pull"]["params"].clone()).unwrap();
  let push: TransferDestinationParams =
    serde_json::from_value(fixture["push"]["params"].clone()).unwrap();
  let answer: TransferSourceResult =
    serde_json::from_value(fixture["chunk"]["result"].clone()).unwrap();
  let (TransferSourceAction::Chunk { offset }, TransferSourceResult::Chunk { chunk }) =
    (pull.action, answer)
  else {
    panic!("expected a pull and a chunk answer");
  };
  assert_eq!(chunk.offset, offset);
  assert_eq!(
    STANDARD.decode(&chunk.base64).unwrap(),
    [0, 1, 127, 128, 255]
  );
  assert_eq!(push.action, TransferDestinationAction::Chunk { chunk });
  let ack: TransferDestinationResult =
    serde_json::from_value(fixture["ack"]["result"].clone()).unwrap();
  assert_eq!(
    ack,
    TransferDestinationResult::Written { offset: offset + 5 }
  );
  let ambiguous: Response = serde_json::from_value(fixture["ambiguous"].clone()).unwrap();
  let Response::Err { error, .. } = ambiguous else {
    panic!("expected a publication failure");
  };
  assert_eq!(
    error.data.unwrap()["reason"],
    REASON_TRANSFER_PUBLICATION_UNKNOWN
  );
  assert!(
    serde_json::from_value::<TransferSourceResult>(fixture["bad_chunk"]["result"].clone()).is_err()
  );
}

#[test]
fn a_transfer_block_is_bounded_by_decoded_length_not_frame_length() {
  let count = TRANSFER_CHUNK_BYTES;
  for bytes in [count, count + 1] {
    let payload = json!({"offset": 0, "base64": STANDARD.encode(vec![255; bytes])});
    assert_eq!(
      serde_json::from_value::<TransferChunk>(payload).is_ok(),
      bytes == count
    );
  }
  for invalid in ["", "AA", "A_==", "AA==\n", "A==="] {
    assert!(serde_json::from_value::<TransferChunk>(json!({"offset":0,"base64":invalid})).is_err());
  }
}
