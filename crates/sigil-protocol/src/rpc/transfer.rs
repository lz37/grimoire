//! A pull/ack window of one chunk on an authenticated link. A coordinator
//! pulls and relays the same bytes, then waits for the write acknowledgement
//! before pulling again. No transfer frame kind or global frame limit changes.

use serde::{Deserialize, Deserializer, Serialize};
use ts_rs::TS;

pub const CAPABILITY_TRANSFER: &str = "transfer";
pub const TRANSFER_CHUNK_BYTES: usize = 64 * 1024;
pub const TRANSFER_PATH_BYTES: usize = 16 * 1024;
pub const TRANSFER_MAX_TIMEOUT_MS: u64 = 86_400_000;
pub const TRANSFER_MAX_POSITION: u64 = (1 << 53) - 1;
pub const TRANSFER_MAX_ENDPOINTS: usize = 8;
pub const TRANSFER_MAX_ENTRIES: usize = 32_768;
pub const TRANSFER_MAX_DEPTH: usize = 128;
pub const REASON_TRANSFER_PUBLICATION_UNKNOWN: &str = "transfer_publication_unknown";

/// Both sides use the same id, but each owns its own state and abort.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TransferSide {
  Source,
  Destination,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TransferKind {
  File,
  Directory,
}

/// A path is a sequence of names, not a path interpreted by the controller.
/// An empty sequence names the root. The destination validates its own names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TransferEntry {
  File {
    path: Vec<String>,
    bytes: u64,
    /// Opaque source version verified against its opened handle at `next`.
    version: String,
  },
  Directory {
    path: Vec<String>,
  },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TransferSkip {
  GitMetadata,
  TransferTemporary,
  Gitignore,
  Excluded,
  NotIncluded,
  LinkOrSpecial,
  NonUtf8Name,
}

/// `.gitignore` rules alone do not say whether an ignored file was tracked.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TransferGitignore {
  Disabled,
  RulesOnly,
  Tracked,
}

/// Standard padded base64, nonempty and bounded; an empty file has no chunks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TransferChunk {
  pub offset: u64,
  #[serde(deserialize_with = "deserialize_chunk")]
  pub base64: String,
}

fn deserialize_chunk<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
  let payload = String::deserialize(deserializer)?;
  let bytes = payload.as_bytes();
  let alphabet = |b: u8| match b {
    b'A'..=b'Z' => Some(b - b'A'),
    b'a'..=b'z' => Some(b - b'a' + 26),
    b'0'..=b'9' => Some(b - b'0' + 52),
    b'+' => Some(62),
    b'/' => Some(63),
    _ => None,
  };
  let padding = bytes
    .iter()
    .rev()
    .take(2)
    .take_while(|&&b| b == b'=')
    .count();
  if bytes.is_empty()
    || bytes.len() > TRANSFER_CHUNK_BYTES.div_ceil(3) * 4
    || !bytes.len().is_multiple_of(4)
    || bytes.len() / 4 * 3 - padding > TRANSFER_CHUNK_BYTES
    || !bytes[..bytes.len() - padding]
      .iter()
      .all(|&b| alphabet(b).is_some())
    || (padding != 0
      && (alphabet(bytes[bytes.len() - padding - 1]).unwrap_or(0) & ((1 << (2 * padding)) - 1))
        != 0)
  {
    return Err(serde::de::Error::custom(
      "invalid or oversized transfer chunk",
    ));
  }
  Ok(payload)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TransferSourceParams {
  pub transfer_id: String,
  pub action: TransferSourceAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum TransferSourceAction {
  Open {
    path: String,
    timeout_ms: u64,
    gitignore: bool,
    include: Vec<String>,
    exclude: Vec<String>,
  },
  Next,
  Chunk {
    offset: u64,
  },
  /// Prove that the bytes already sent still name the same source version.
  Seal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TransferSourceResult {
  Opened {
    root_kind: TransferKind,
    gitignore: TransferGitignore,
    /// Manifest entries (selected or skipped), without their paths or bytes.
    entries: u32,
  },
  Entry {
    entry: TransferEntry,
  },
  Skipped {
    path: Vec<String>,
    reason: TransferSkip,
  },
  Chunk {
    chunk: TransferChunk,
  },
  Sealed,
  Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TransferDestinationParams {
  pub transfer_id: String,
  pub action: TransferDestinationAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum TransferDestinationAction {
  Open {
    path: String,
    root_kind: TransferKind,
    overwrite: bool,
    /// Both streams are on this link, so the node can compare physical roots.
    local_source: bool,
    timeout_ms: u64,
  },
  Entry {
    entry: TransferEntry,
  },
  Chunk {
    chunk: TransferChunk,
  },
  /// Flush all bytes to the private stage before a publication is authorized.
  Seal,
  Publish,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TransferDestinationResult {
  Opened,
  Ready,
  Sealed,
  Written { offset: u64 },
  Published,
  Directory { created: bool },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TransferAbortParams {
  pub transfer_id: String,
  pub side: TransferSide,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TransferAbortResult {}
