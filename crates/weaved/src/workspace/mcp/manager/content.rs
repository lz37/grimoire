//! Projection of upstream answer parts into the blocks and text this protocol
//! carries.
//!
//! A part this protocol cannot carry is named with its type and size, never passed
//! off as text; the text of a resource is the one thing a selector pages, and a
//! multipart text answer is paged as the one document its parts spell.

use rmcp::model::{CallToolResult, ContentBlock, ResourceContents};
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::{McpResourceContents, McpResourceResult};
use sigil_protocol::rpc::result::FactPartKind;
use sigil_protocol::rpc::shared::REASON_SELECTOR_UNSUPPORTED;
use vfs_core::{MCP_RESOURCE_TEXT, TextPage, read_text};

use crate::workspace::mcp::{Block, REASON_MCP_ENCODE_FAILED, ResourcePage};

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

/// A resource answer with no text to page, which is complete by definition.
fn no_text_page() -> ResourcePage {
  ResourcePage {
    bytes_seen: 0,
    bytes_kept: 0,
    total_lines: 0,
    complete: true,
  }
}

/// Page the text of one resource, or reject a selector on a non-text answer.
///
/// `max_bytes` is the caller's page budget: text left unread comes back as the
/// page's `next_selector`, because a static resource is never stored as a result.
///
/// A multipart answer has one text page, not one per part: the parts' texts are
/// the one document in response order, so a page can cross a part boundary. The
/// page is carried by the first text part, whose own URI and media type stay
/// attached; every other text part keeps its URI and media type with an empty
/// text because the page, not that part, holds the lines. Every part is still
/// named in `facts.parts` with the payload size the server sent.
pub(super) fn select_resource_text(
  result: &mut McpResourceResult,
  blocks: &[Block],
  selector: Option<&[String]>,
  max_bytes: usize,
) -> Result<ResourcePage, ProtocolError> {
  let text_parts: Vec<usize> = (0..result.contents.len())
    .filter(|index| {
      blocks
        .get(*index)
        .is_some_and(|block| block.kind == FactPartKind::Text)
        && result.contents[*index].text.is_some()
    })
    .collect();
  if text_parts.is_empty() {
    if selector.is_some() {
      return Err(
        ProtocolError::new(
          ErrorCode::BadFrame,
          "mcp.resource selector needs a text resource",
        )
        .with_data(json!({
            "reason": REASON_SELECTOR_UNSUPPORTED,
            "field": "selector",
            "action": MCP_RESOURCE_TEXT.action,
            "accepted": [],
        })),
      );
    }
    return Ok(no_text_page());
  }
  // One document, because the protocol has one text page per resource: a page
  // that starts inside one part and ends inside the next is still one page. The
  // separator only continues a line the previous part left open, and an empty
  // part contributes no line at all, so the document holds exactly the lines the
  // parts spell and never an invented blank one.
  let mut bytes_seen = 0u64;
  let document = if text_parts.len() == 1 {
    let text = result.contents[text_parts[0]]
      .text
      .take()
      .unwrap_or_default();
    bytes_seen = text.len() as u64;
    text
  } else {
    let mut document = String::new();
    for index in &text_parts {
      let Some(text) = result.contents[*index].text.take() else {
        continue;
      };
      if !document.is_empty() && !document.ends_with('\n') && !text.is_empty() {
        document.push('\n');
      }
      bytes_seen += text.len() as u64;
      document.push_str(&text);
    }
    document
  };
  let page: TextPage = read_text(
    &document,
    selector.unwrap_or_default(),
    MCP_RESOURCE_TEXT,
    max_bytes,
  )
  .map_err(|error| error.protocol(&MCP_RESOURCE_TEXT.action))?;
  let bytes_kept = page.text.len() as u64;
  let carrier = text_parts[0];
  result.contents[carrier].text = Some(page.text);
  for index in &text_parts[1..] {
    result.contents[*index].text = Some(String::new());
  }
  result.first_line = Some(page.first_line);
  result.last_line = Some(page.last_line);
  result.total_lines = Some(page.total_lines);
  result.truncated = page.truncated;
  result.next_selector = page.next_selector;
  Ok(ResourcePage {
    bytes_seen,
    bytes_kept,
    total_lines: page.total_lines,
    complete: !page.truncated,
  })
}

/// One part of a `resources/read` answer, projected for this protocol, together
/// with the block the facts describe.
///
/// `ResourceContents` is `#[non_exhaustive]`, so a content kind this build has never
/// heard of is possible. It is skipped rather than described: its own `uri` is not
/// reachable through a variant this build does not know, and inventing one would be
/// worse than saying nothing about it.
pub(super) fn content_of(content: ResourceContents) -> Option<(McpResourceContents, Block)> {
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
        // The page is taken from the projection; a resource block keeps no
        // second copy of a text this protocol pages rather than stores.
        text: None,
      };
      Some((
        McpResourceContents {
          uri,
          mime_type,
          text: Some(text),
        },
        block,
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
      let mime = mime_type
        .clone()
        .unwrap_or_else(|| "application/octet-stream".to_string());
      let chars = blob.chars().count();
      let block = Block {
        kind: FactPartKind::Resource,
        mime: mime_type.clone(),
        bytes: base64_bytes(&blob),
        text: None,
      };
      Some((
        McpResourceContents {
          uri,
          mime_type,
          text: Some(format!("[Binary content: {mime}, {chars} base64 chars]")),
        },
        block,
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
