//! The workspace's `.lsp.json` and the language servers it configures.
//!
//! The pieces:
//!
//! * [`config`] reads one entry's program, arguments, file suffixes and language
//!   id, and decides which entries may ever start: every enabled entry with a
//!   `command` whose file types match. Open, reload and listing still start nothing.
//! * [`manager`] owns the process-wide services — one actor per workspace *and*
//!   server, since several servers may analyse one file — and the operations other
//!   code has on them: queue a written version for all of them, answer an explicit
//!   `lsp.diagnostics` per server, and ask the servers that already track a document
//!   for `lsp.definition`, `lsp.references` or `lsp.hover`.
//! * [`server`] is the session behind one server of one workspace — the handshake,
//!   the document sync, the publishes it collects, and one end of life for a crash, a
//!   close and a dropped weaved. Its transport is `async-lsp`; [`frame`] is the one
//!   limit that transport cannot enforce for itself.
//! * [`docs`] holds the versions and the published snapshots, and is what a query
//!   waits on.
//! * [`format`] resolves the `FormattingOptions` a formatter is handed and applies
//!   the edits it answers with, in UTF-16 coordinates.
//! * [`position`] converts between the characters the wire counts and the UTF-16
//!   units LSP counts, by reading the document text this crate does not store.
//! * [`process`] is how a child is started so it can always be ended.
//!
//! Nothing here executes anything on the dsh host, and nothing is downloaded: a
//! server that is not installed is reported, never fetched.

mod config;
mod docs;
mod format;
mod frame;
mod manager;
mod position;
mod process;
mod server;
mod workspace_edit;

#[cfg(test)]
mod test_server;

use std::path::Path;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::DETAIL_NOT_ABSOLUTE;

pub use self::config::LspServer;
pub(super) use self::config::build as reload_declarations;
pub(crate) use self::config::{Declarations, discover, observe};
pub use self::manager::{
  FormatSource, LspRuntime, REASON_LSP_EXITED, REASON_LSP_NAVIGATION_FAILED,
  REASON_LSP_NAVIGATION_TIMEOUT, REASON_LSP_NOT_TRACKING, REASON_LSP_SESSION_EXITED,
  REASON_LSP_SESSION_FAILED, REASON_LSP_SESSION_STOPPED, definition, diagnostics, hover,
  implementation, references, type_definition,
};
pub(crate) use self::manager::{
  ReloadTarget, RetiredWorkspace, capabilities, code_actions, reload, rename, rename_file, request,
  status, symbols,
};
use crate::fs::path;

/// `data.reason` for a version that was superseded before its publish arrived.
///
/// A caller that waited for one write's diagnostics is told the answer no longer
/// describes the file, rather than being handed a newer snapshot under the
/// version it asked for.
pub const REASON_STALE_LSP_VERSION: &str = "stale_lsp_version";

/// The `file://` URI a server is told about, built by the URL rules rather than by
/// hand: a path with a space, a `#`, or a non-ASCII character must round-trip
/// through `to_file_path` on the server's side unchanged.
pub(crate) fn file_uri(path: &Path) -> Result<String, ProtocolError> {
  url::Url::from_file_path(path)
    .map(|url| url.to_string())
    .map_err(|()| {
      let display = path::display(path);
      ProtocolError::new(
        ErrorCode::PathInvalid,
        format!("{display} cannot be addressed as a file URI"),
      )
      .with_data(json!({
          "reason": path::REASON_ILLEGAL_ON_TARGET,
          "detail": DETAIL_NOT_ABSOLUTE,
          "path": display,
      }))
    })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn a_file_uri_round_trips_every_awkward_name() {
    let root = Path::new(if cfg!(windows) { "C:/work" } else { "/work" });
    for raw in [
      "proj/src/main.rs",
      "my project/src/a b.rs",
      "proj/src/日本語.rs",
      "odd#name/x.rs",
    ] {
      let path = root.join(raw);
      let uri = file_uri(&path).expect("a file uri");
      assert!(uri.starts_with("file://"), "{uri}");
      let parsed = url::Url::parse(&uri).expect("valid url");
      let back = parsed.to_file_path().expect("a file path");
      assert_eq!(back, path, "{uri}");
    }
  }

  #[cfg(windows)]
  #[test]
  fn canonical_unc_uris_round_trip_as_ordinary_share_paths() {
    let canonical = Path::new(r"\\?\UNC\server\share\a b\#name.rs");
    let uri = file_uri(canonical).unwrap();
    assert_eq!(uri, "file://server/share/a%20b/%23name.rs");
    let remote = url::Url::parse(&uri).unwrap().to_file_path().unwrap();
    assert_eq!(remote, Path::new(r"\\server\share\a b\#name.rs"));
  }

  #[test]
  fn a_relative_path_has_no_file_uri() {
    let error = file_uri(Path::new("src/main.rs")).expect_err("relative");
    assert_eq!(error.code, ErrorCode::PathInvalid);
  }
}
