//! Projection of upstream answer parts into the blocks and bodies this protocol
//! carries.
//!
//! A part this protocol cannot carry is named with its type and size, never
//! passed off as text. A resource answer keeps every part's identity in response
//! order and hands the layout its body: the authored text, or the base64 length
//! of a payload this protocol only names.

use rmcp::model::{CallToolResult, ContentBlock, ResourceContents};
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::McpResourceContents;
use sigil_protocol::rpc::result::FactPartKind;

use crate::workspace::mcp::{Block, REASON_MCP_ENCODE_FAILED};

/// The upstream's own objects, as JSON.
pub(super) fn encoded<T: serde::Serialize>(
  server: &str,
  items: Vec<T>,
) -> Result<Vec<Value>, ProtocolError> {
  items
    .into_iter()
    .map(|item| serde_json::to_value(item).map_err(|error| encode_failure(server, &error)))
    .collect()
}

/// What one resource part carries, as the document layout takes it.
pub(super) enum PartBody {
  /// Text the server authored, exactly as it sent it.
  Text(String),
  /// A payload this protocol does not carry: the base64 length it would have had.
  Binary { base64_chars: usize },
}

/// One part of a `resources/read` answer, projected for this protocol, together
/// with the block the facts describe and the body the document carries.
///
/// `ResourceContents` is `#[non_exhaustive]`, so a content kind this build has never
/// heard of is possible. It is skipped rather than described: its own `uri` is not
/// reachable through a variant this build does not know, and inventing one would be
/// worse than saying nothing about it.
pub(super) fn content_of(
  content: ResourceContents,
) -> Option<(McpResourceContents, Block, PartBody)> {
  match content {
    ResourceContents::TextResourceContents {
      uri,
      mime_type,
      text,
      ..
    } => {
      let block = Block {
        kind: FactPartKind::Text,
        mime: mime_type.clone(),
        bytes: text.len() as u64,
        // The document holds the page; a resource block keeps no second copy of
        // a text this protocol pages rather than stores.
        text: None,
      };
      Some((
        McpResourceContents { uri, mime_type },
        block,
        PartBody::Text(text),
      ))
    }
    ResourceContents::BlobResourceContents {
      uri,
      mime_type,
      blob,
      ..
    } => {
      // The projection, not the bytes: a caller can tell what it did not get
      // and how large it was without a payload this protocol does not carry.
      let chars = blob.chars().count();
      let block = Block {
        kind: FactPartKind::Resource,
        mime: mime_type.clone(),
        bytes: base64_bytes(&blob),
        text: None,
      };
      Some((
        McpResourceContents { uri, mime_type },
        block,
        PartBody::Binary {
          base64_chars: chars,
        },
      ))
    }
    _ => None,
  }
}

/// Every block of a call's answer, in response order.
///
/// Only a text block contributes text to the body. An image, an audio payload and
/// an embedded resource are named here and never written to the result, so the
/// stored file cannot hold a payload this protocol does not carry.
pub(super) fn call_blocks(result: &CallToolResult) -> Vec<Block> {
  let mut blocks = Vec::with_capacity(result.content.len() + 1);
  for block in &result.content {
    blocks.push(match block {
      ContentBlock::Text(text) => Block {
        kind: FactPartKind::Text,
        mime: None,
        bytes: text.text.len() as u64,
        text: Some(text.text.clone()),
      },
      ContentBlock::Image(image) => Block {
        kind: FactPartKind::Image,
        mime: Some(image.mime_type.clone()),
        bytes: base64_bytes(&image.data),
        text: None,
      },
      ContentBlock::Audio(audio) => Block {
        kind: FactPartKind::Audio,
        mime: Some(audio.mime_type.clone()),
        bytes: base64_bytes(&audio.data),
        text: None,
      },
      ContentBlock::Resource(embedded) => match &embedded.resource {
        ResourceContents::TextResourceContents {
          mime_type, text, ..
        } => Block {
          kind: FactPartKind::Resource,
          mime: mime_type.clone(),
          bytes: text.len() as u64,
          text: None,
        },
        ResourceContents::BlobResourceContents {
          mime_type, blob, ..
        } => Block {
          kind: FactPartKind::Resource,
          mime: mime_type.clone(),
          bytes: base64_bytes(blob),
          text: None,
        },
        _ => Block {
          kind: FactPartKind::Resource,
          mime: None,
          bytes: 0,
          text: None,
        },
      },
      // A link names a resource; it carries no payload of its own.
      ContentBlock::ResourceLink(resource) => Block {
        kind: FactPartKind::Resource,
        mime: resource.mime_type.clone(),
        bytes: 0,
        text: None,
      },
      // `ContentBlock` is `#[non_exhaustive]`, but an unknown `type` tag makes
      // the SDK fail to decode the whole answer, so no variant reaches here
      // that this build cannot name. It contributes no line and no part.
      _ => continue,
    });
  }
  // The structured half of a modern tool result is JSON text: it is the only
  // non-content member that is stored, so a spilled answer does not lose it.
  if let Some(value) = &result.structured_content
    && let Ok(text) = serde_json::to_string(value)
  {
    blocks.push(Block {
      kind: FactPartKind::Structured,
      mime: Some("application/json".to_string()),
      bytes: text.len() as u64,
      text: Some(text),
    });
  }
  blocks
}

/// Bytes a base64 payload decodes to, without decoding it.
fn base64_bytes(data: &str) -> u64 {
  let length = data
    .bytes()
    .filter(|byte| !byte.is_ascii_whitespace())
    .count() as u64;
  let padding = data
    .bytes()
    .rev()
    .take_while(|byte| *byte == b'=')
    .count()
    .min(2) as u64;
  (length / 4).saturating_mul(3).saturating_sub(padding)
}

pub(super) fn encode_failure(server: &str, error: &serde_json::Error) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("MCP server {server} returned an object that cannot be encoded: {error}"),
  )
  .with_data(json!({
      "reason": REASON_MCP_ENCODE_FAILED,
      "server": server,
  }))
}
