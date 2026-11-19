//! One LSP answer as the protocol's page envelope.
//!
//! Rendering lives in [`vfs_render::lsp`]: one Markdown document per call, laid
//! out before anything is selected. This module is the boundary — it carries the
//! shared line core's page into [`ReadPage`] and projects a selector failure onto
//! the action the caller named — so an LSP page cannot disagree with `read` about
//! folding, numbering or the continuation.

use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::shared::ReadPage;
use vfs_core::{LineError, LinePage};

/// Carry one rendered page across the protocol boundary.
///
/// `action` names the method in the selector error, which is the same name the
/// capability declared.
///
/// # Errors
///
/// Returns the selector error, or the source error when the document could not be
/// rendered, projected as the protocol reports it.
pub(crate) fn read(
  page: Result<LinePage, LineError>,
  action: &str,
) -> Result<ReadPage, ProtocolError> {
  page
    .map(ReadPage::from)
    .map_err(|error| error.protocol(action))
}
