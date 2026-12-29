//! One LSP `WorkspaceEdit`, understood as the steps this node carries out.
//!
//! A server answers a rename or a file move with a `WorkspaceEdit`, which is a
//! request to change the workspace: text edits per file, plus the file operations
//! a move needs. Nothing here touches a file — parsing and previewing only read —
//! so a preview and an applied edit are the same description of the same work, and
//! the caller that writes is the only place a file can change.
//!
//! Two spellings a server may use are read, and only one of them is used: the
//! ordered `documentChanges` list wins whenever it is present, because that is the
//! form a server that understands file operations writes and the legacy `changes`
//! map beside it describes the same text edits. Reading both would apply one
//! rename twice; `changes` is read only when `documentChanges` is absent.
//!
//! Every `file:` URI in either spelling names a path this node would change on the
//! server's behalf, so every one is confined to the workspace root ([`Confine`])
//! before it becomes a step. A server that names a path outside the workspace —
//! directly, through `..`, or through a link — is refused here, before anything is
//! read for a preview and long before anything is written; the caller checks the
//! same confinement again immediately before it carries each step out, because an
//! earlier step of the same edit can put a link at a path a later one names.
//!
//! Every edit is an LSP `TextEdit`, addressing text by zero-based line and UTF-16
//! code unit. [`super::format::apply_edits`] is what turns that into bytes, and it
//! is the only applier in this crate: a rename and a formatter cannot disagree
//! about what an edit means. A `documentChanges` entry that names the
//! `textDocument.version` it was computed against carries it into [`Step::Edit`],
//! so the caller can refuse an edit about bytes that have already been replaced.

use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{LspFileEdits, LspFileOperation, LspFileOperationKind, LspTextEdit};

use super::format::TextEdit;
use super::position::Files;
use crate::fs::path;
use crate::workspace::REASON_ESCAPES_WORKSPACE;

/// `data.reason` for a workspace edit this node cannot interpret.
pub(crate) const REASON_LSP_EDIT_INVALID: &str = "lsp_edit_invalid";
/// `data.detail` for a path that is not absolute, which no workspace entry is.
const DETAIL_RELATIVE: &str = "not_absolute";
/// `data.detail` for a path whose `..` components climb above the filesystem root.
const DETAIL_CLIMBS_OUT: &str = "climbs_out";
/// `data.detail` for a path that names no entry inside a directory.
const DETAIL_NOT_A_FILE_NAME: &str = "not_a_file_name";
/// `data.detail` for a path whose resolved parent lies outside the workspace.
const DETAIL_OUTSIDE: &str = "outside_workspace";
/// `data.detail` for an entry whose link target lies outside the workspace.
const DETAIL_SYMLINK_TARGET: &str = "symlink_target";
/// `data.detail` for a link that names no existing target, which a write would
/// create wherever the link points.
const DETAIL_DANGLING_SYMLINK: &str = "dangling_symlink";

/// One step of a workspace edit, in the order the server asked for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Step {
  /// Replace text in one file.
  ///
  /// `version` is the `textDocument.version` the server says it computed the edit
  /// against; `None` is a server that named none, whose edit can only be checked
  /// against the version this node queued for the request.
  Edit {
    path: PathBuf,
    version: Option<u64>,
    edits: Vec<TextEdit>,
  },
  /// Create a file the edit names.
  Create {
    path: PathBuf,
    ignore_if_exists: bool,
  },
  /// Move one file.
  Rename {
    from: PathBuf,
    to: PathBuf,
    overwrite: bool,
    ignore_if_missing: bool,
  },
  /// Remove one entry.
  Delete {
    path: PathBuf,
    recursive: bool,
    ignore_if_missing: bool,
  },
}

/// Every text edit of a workspace edit, grouped by file, for a preview.
///
/// The file operations travel beside the edits because a preview that hid them
/// would describe a different workspace edit than the one an apply performs.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Preview {
  pub(crate) edits: Vec<LspFileEdits>,
  pub(crate) operations: Vec<LspFileOperation>,
}

/// Narrow a `WorkspaceEdit` result to the steps this node can carry out.
///
/// `null` is a server that found nothing to change, which is a valid answer and an
/// empty step list. Anything whose shape is not a workspace edit is refused, so a
/// malformed answer is reported instead of half-applied. Every file path is
/// confined to `root`, which is the workspace this call was made in.
pub(crate) fn parse(server: &str, root: &Path, result: &Value) -> Result<Vec<Step>, ProtocolError> {
  if result.is_null() {
    return Ok(Vec::new());
  }
  let object = result.as_object().ok_or_else(|| {
    invalid(
      server,
      "the answer is not a workspace edit object".to_string(),
    )
  })?;
  let confine = Confine::new(root);
  let mut steps = Vec::new();
  // The ordered list wins whenever it is present: a server that understood the
  // request uses it, and the `changes` map a server sends beside it repeats the
  // same text edits. Applying both would carry one edit out twice. A `null` is a
  // server serializing an absent field, which is not the list.
  if let Some(changes) = object
    .get("documentChanges")
    .filter(|value| !value.is_null())
  {
    let changes = changes.as_array().ok_or_else(|| {
      invalid(
        server,
        "`documentChanges` is not a list of document changes".to_string(),
      )
    })?;
    for (index, change) in changes.iter().enumerate() {
      steps.push(document_change(server, &confine, index, change)?);
    }
    return Ok(steps);
  }
  if let Some(changes) = object.get("changes").filter(|value| !value.is_null()) {
    let changes = changes.as_object().ok_or_else(|| {
      invalid(
        server,
        "`changes` is not a mapping of file URIs to edits".to_string(),
      )
    })?;
    for (uri, edits) in changes {
      let target = uri_path(server, uri)?;
      confine.through(server, &target)?;
      steps.push(Step::Edit {
        path: target,
        version: None,
        edits: text_edits(server, uri, edits)?,
      });
    }
  }
  Ok(steps)
}

/// One entry of `documentChanges`.
fn document_change(
  server: &str,
  confine: &Confine,
  index: usize,
  change: &Value,
) -> Result<Step, ProtocolError> {
  let object = change
    .as_object()
    .ok_or_else(|| invalid(server, format!("document change {index} is not an object")))?;
  if let Some(document) = object.get("textDocument") {
    let uri = document
      .get("uri")
      .and_then(Value::as_str)
      .ok_or_else(|| invalid(server, format!("document change {index} names no URI")))?;
    let target = uri_path(server, uri)?;
    confine.through(server, &target)?;
    let version = document_version(server, index, document)?;
    let edits = text_edits(server, uri, object.get("edits").unwrap_or(&Value::Null))?;
    return Ok(Step::Edit {
      path: target,
      version,
      edits,
    });
  }
  let kind = object
    .get("kind")
    .and_then(Value::as_str)
    .ok_or_else(|| invalid(server, format!("document change {index} names no kind")))?;
  let options = object.get("options");
  match kind {
    "create" => {
      let target = uri_path(server, uri_field(server, index, object, "uri")?)?;
      confine.through(server, &target)?;
      Ok(Step::Create {
        path: target,
        ignore_if_exists: flag(options, "ignoreIfExists"),
      })
    }
    "rename" => {
      let from = uri_path(server, uri_field(server, index, object, "oldUri")?)?;
      // A move takes the entry it names, never what a link at it points at.
      confine.entry(server, &from)?;
      let to = uri_path(server, uri_field(server, index, object, "newUri")?)?;
      confine.entry(server, &to)?;
      Ok(Step::Rename {
        from,
        to,
        overwrite: flag(options, "overwrite"),
        ignore_if_missing: flag(options, "ignoreIfExists"),
      })
    }
    "delete" => {
      let target = uri_path(server, uri_field(server, index, object, "uri")?)?;
      // A removal unlinks the entry, so only its directory has to be inside.
      confine.entry(server, &target)?;
      Ok(Step::Delete {
        path: target,
        recursive: flag(options, "recursive"),
        ignore_if_missing: flag(options, "ignoreIfNotExists"),
      })
    }
    other => Err(invalid(
      server,
      format!("document change {index} names the unknown kind {other:?}"),
    )),
  }
}

/// The document version one `textDocument` entry was computed against.
///
/// LSP makes it optional. A server that names none has told this node nothing
/// about which bytes its edit describes, and only the version this node queued for
/// the request remains as a check; a server that names one is held to it, exactly
/// as a diagnostics wait is.
fn document_version(
  server: &str,
  index: usize,
  document: &Value,
) -> Result<Option<u64>, ProtocolError> {
  let Some(version) = document.get("version").filter(|value| !value.is_null()) else {
    return Ok(None);
  };
  version
    .as_i64()
    .and_then(|number| u64::try_from(number).ok())
    .map(Some)
    .ok_or_else(|| {
      invalid(
        server,
        format!("document change {index} names {version} as its version"),
      )
    })
}

/// One change's required URI string.
fn uri_field<'a>(
  server: &str,
  index: usize,
  object: &'a serde_json::Map<String, Value>,
  field: &str,
) -> Result<&'a str, ProtocolError> {
  object.get(field).and_then(Value::as_str).ok_or_else(|| {
    invalid(
      server,
      format!("document change {index} names no `{field}`"),
    )
  })
}

/// One optional boolean option.
fn flag(options: Option<&Value>, name: &str) -> bool {
  options
    .and_then(|options| options.get(name))
    .and_then(Value::as_bool)
    .unwrap_or(false)
}

/// One file's edit list, refusing snippet templates.
fn text_edits(server: &str, uri: &str, value: &Value) -> Result<Vec<TextEdit>, ProtocolError> {
  let edits: Vec<TextEdit> = Deserialize::deserialize(value).map_err(|error| {
    invalid(
      server,
      format!("the edits for {uri} are not a list of text edits: {error}"),
    )
  })?;
  if let Some(edit) = edits.iter().find(|edit| edit.insert_text_format == Some(2)) {
    return Err(invalid(
      server,
      format!(
        "the edit for {uri} asks for snippet expansion at {}:{}",
        edit.range.start.line, edit.range.start.character
      ),
    ));
  }
  Ok(edits)
}

/// The target-native path one `file:` URI names.
fn uri_path(server: &str, uri: &str) -> Result<PathBuf, ProtocolError> {
  let path = url::Url::parse(uri)
    .ok()
    .and_then(|url| url.to_file_path().ok())
    .ok_or_else(|| {
      invalid(
        server,
        format!("{uri} is not a file URI this node can address"),
      )
    })?;
  #[cfg(windows)]
  {
    let text = path.to_str().ok_or_else(|| {
      invalid(
        server,
        format!("{uri} does not name a Unicode Windows path"),
      )
    })?;
    crate::fs::path::validate_windows_components(text)
      .map_err(|error| invalid(server, error.message))?;
  }
  Ok(path)
}

/// The one workspace a `WorkspaceEdit` may name.
///
/// A workspace edit arrives with absolute `file:` URIs and says nothing about the
/// workspace this node selected, so every one of them is checked against `root`
/// before it becomes a step and again before anything is written. Two shapes of
/// naming are distinguished because they reach the filesystem differently: an
/// entry that is moved or removed is unlinked as the entry it is, while a file
/// whose bytes are replaced is reached *through* a link at its path.
#[derive(Debug, Clone)]
pub(crate) struct Confine {
  root: PathBuf,
}

impl Confine {
  /// Confine to `root`, which registration already canonicalized; canonicalizing
  /// again is what makes a root reached through a link compare equal to a resolved
  /// path.
  pub(crate) fn new(root: &Path) -> Self {
    Self {
      root: std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()),
    }
  }

  /// A file whose bytes are replaced: the write follows a link at the path, so the
  /// link's target is what has to stay inside the workspace.
  pub(crate) fn through(&self, server: &str, path: &Path) -> Result<(), ProtocolError> {
    self.check(Some(server), path, Following::Through)
  }

  /// An entry that is moved or removed: the entry is taken, so only the directory
  /// that holds it has to be inside.
  pub(crate) fn entry(&self, server: &str, path: &Path) -> Result<(), ProtocolError> {
    self.check(Some(server), path, Following::Entry)
  }

  /// A path this node itself named — a move's destination — confined the same way
  /// as an entry a server named.
  pub(crate) fn own_entry(&self, path: &Path) -> Result<(), ProtocolError> {
    self.check(None, path, Following::Entry)
  }

  fn check(
    &self,
    server: Option<&str>,
    path: &Path,
    following: Following,
  ) -> Result<(), ProtocolError> {
    if !path.is_absolute() {
      return Err(self.escape(server, path, DETAIL_RELATIVE));
    }
    let Some(normalized) = normalized(path) else {
      return Err(self.escape(server, path, DETAIL_CLIMBS_OUT));
    };
    let (Some(parent), Some(name)) = (normalized.parent(), normalized.file_name()) else {
      return Err(self.escape(server, path, DETAIL_NOT_A_FILE_NAME));
    };
    let display = path::display(path);
    let parent = match resolved_prefix(parent) {
      Ok(parent) => parent,
      Err(error) if path::is_missing(&error) => return Err(path::not_found(&[display])),
      Err(error) => return Err(path::from_io(&path::display(parent), "resolve", &error)),
    };
    if !path::contains(&self.root, &parent) {
      return Err(self.escape(server, path, DETAIL_OUTSIDE));
    }
    if following == Following::Entry {
      return Ok(());
    }
    let entry = parent.join(name);
    match std::fs::canonicalize(&entry) {
      // An existing path is what a write reaches: a link at the entry that points
      // outside would put the bytes there instead.
      Ok(target) if !path::contains(&self.root, &target) => {
        Err(self.escape(server, path, DETAIL_SYMLINK_TARGET))
      }
      Ok(_) => Ok(()),
      // A missing entry is what a create makes, and its directory is inside.
      Err(error) if path::is_missing(&error) => match std::fs::symlink_metadata(&entry) {
        // A dangling link would create its target wherever the link points, which
        // this node cannot prove is inside.
        Ok(metadata) if metadata.file_type().is_symlink() => {
          Err(self.escape(server, path, DETAIL_DANGLING_SYMLINK))
        }
        _ => Ok(()),
      },
      Err(error) => Err(path::from_io(&path::display(&entry), "resolve", &error)),
    }
  }

  fn escape(&self, server: Option<&str>, path: &Path, detail: &str) -> ProtocolError {
    let display = path::display(path);
    let root = path::display(&self.root);
    let outside = if detail == DETAIL_DANGLING_SYMLINK {
      format!("{display} is a link that reaches outside workspace {root}")
    } else {
      format!("{display} is not inside workspace {root}")
    };
    let message = match server {
      Some(server) => format!("language server {server} names a path this node refuses: {outside}"),
      None => format!("this node refuses to change {outside}"),
    };
    let mut data = json!({
        "reason": REASON_ESCAPES_WORKSPACE,
        "path": display,
        "root": root,
        "detail": detail,
    });
    if let Some(server) = server {
      data["server"] = Value::from(server);
    }
    path::invalid(message, data)
  }
}

/// Which filesystem relation a confinement check has to prove.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Following {
  /// The entry itself is taken; a link at it is the entry.
  Entry,
  /// The entry is written through; a link at it leads to the bytes.
  Through,
}

/// The same absolute path with `.` and `..` resolved lexically.
///
/// `None` means a `..` climbed above the root of the path, which no spelling of
/// the same entry exists for.
fn normalized(path: &Path) -> Option<PathBuf> {
  let mut out = PathBuf::new();
  for component in path.components() {
    match component {
      Component::Prefix(_) | Component::RootDir => out.push(component.as_os_str()),
      Component::CurDir => {}
      Component::ParentDir => {
        if !out.pop() {
          return None;
        }
      }
      Component::Normal(part) => out.push(part),
    }
  }
  Some(out)
}

/// `path` with its deepest existing ancestor canonicalized, and the components
/// that do not exist yet appended unchanged.
///
/// Canonicalizing the existing prefix is what follows every link and `..` the
/// filesystem really has, so a destination that does not exist yet cannot hide an
/// escape behind a directory link.
fn resolved_prefix(path: &Path) -> std::io::Result<PathBuf> {
  let mut tail: Vec<OsString> = Vec::new();
  let mut current = path.to_path_buf();
  loop {
    match std::fs::canonicalize(&current) {
      Ok(mut canonical) => {
        for part in tail.iter().rev() {
          canonical.push(part);
        }
        return Ok(canonical);
      }
      Err(error) if path::is_missing(&error) => {
        let Some(name) = current.file_name().map(|name| name.to_os_string()) else {
          return Err(error);
        };
        tail.push(name);
        let Some(parent) = current.parent() else {
          return Err(error);
        };
        current = parent.to_path_buf();
      }
      Err(error) => return Err(error),
    }
  }
}

/// Report the same steps in the characters the wire counts.
///
/// A text edit is read against the file it names: the line is exact even when the
/// file cannot be read, and only the column then falls back to the server's own
/// UTF-16 offset, exactly as a navigation answer does. Every path is the model
/// path of that workspace: relative to its root, or the server's own absolute
/// spelling when the path lies beside the root.
pub(crate) fn preview(steps: &[Step], root: &Path) -> Preview {
  let mut files = Files::new();
  let mut preview = Preview::default();
  for step in steps {
    match step {
      Step::Edit { path, edits, .. } => {
        let shown = path::model(path, Some(root));
        preview.edits.push(LspFileEdits {
          path: shown,
          edits: edits
            .iter()
            .map(|edit| LspTextEdit {
              start: files.point(
                path,
                u32::try_from(edit.range.start.line).unwrap_or(u32::MAX) + 1,
                u32::try_from(edit.range.start.character).unwrap_or(u32::MAX),
              ),
              end: files.point(
                path,
                u32::try_from(edit.range.end.line).unwrap_or(u32::MAX) + 1,
                u32::try_from(edit.range.end.character).unwrap_or(u32::MAX),
              ),
              new_text: edit.new_text.clone(),
            })
            .collect(),
        });
      }
      Step::Create {
        path,
        ignore_if_exists,
      } => preview.operations.push(LspFileOperation {
        kind: LspFileOperationKind::Create,
        path: path::model(path, Some(root)),
        to: None,
        ignore: *ignore_if_exists,
      }),
      Step::Rename {
        from,
        to,
        ignore_if_missing,
        ..
      } => preview.operations.push(LspFileOperation {
        kind: LspFileOperationKind::Rename,
        path: path::model(from, Some(root)),
        to: Some(path::model(to, Some(root))),
        ignore: *ignore_if_missing,
      }),
      Step::Delete {
        path,
        ignore_if_missing,
        ..
      } => preview.operations.push(LspFileOperation {
        kind: LspFileOperationKind::Delete,
        path: path::model(path, Some(root)),
        to: None,
        ignore: *ignore_if_missing,
      }),
    }
  }
  preview
}

fn invalid(server: &str, detail: String) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("language server {server} sent an unusable workspace edit: {detail}"),
  )
  .with_data(serde_json::json!({
      "reason": REASON_LSP_EDIT_INVALID,
      "server": server,
  }))
}

#[cfg(test)]
mod tests;
