//! `fs.apply_patch`: a multi-file textual patch applied to one target.
//!
//! The grammar is the model-facing patch format:
//!
//! ```text
//! *** Begin Patch
//! *** Add File: path
//! +line
//! *** Delete File: path
//! *** Update File: path
//! *** Move to: path
//! @@ [section hint]
//!  context
//! -removed
//! +added
//! *** End Patch
//! ```
//!
//! Rules:
//!
//! * **One target, one context.** A workspace call names every path relative to
//!   the registered workspace root; a node call names every path absolutely.
//!   Path syntax is validated and every target is resolved before anything is
//!   read or written.
//! * **Preflight before writing.** The whole input is parsed, every path is
//!   resolved, duplicate targets (including move destinations) are refused,
//!   every existing file is required to have a fresh ordinary connection
//!   observation matching its current version, and every update hunk is matched
//!   against the current text in memory. A failure anywhere returns an error and
//!   writes nothing.
//! * **Sequential conditional commit.** Files commit one at a time under the
//!   process mutation slot through the same atomic temp-file rename and guarded
//!   unlink `fs.write`/`fs.edit`/`fs.delete` use. The first commit failure stops
//!   the patch; earlier files stay, and the report names applied, failed and
//!   unattempted entries. There is no cross-file rollback.
//! * **Text, byte-exact endings.** Files are UTF-8 text. Context and removed
//!   lines match line content; untouched lines keep their own terminator, added
//!   lines use the file's existing newline style (LF when there is none), and an
//!   update preserves whether the original file ended with a newline. A new
//!   file's `+` lines end with LF (an empty Add File creates a zero-byte file).
//! * **Hunks are ordered and unambiguous.** A hunk with context or removed lines
//!   must match exactly one contiguous region at or after the previous hunk; a
//!   pure `+` hunk appends at end of file. Ambiguous or missing context is
//!   refused before any write.

use std::path::{Component, Path, PathBuf};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::fs::{
  PatchApplied, PatchFailure, PatchOperation, PatchReport, PatchTarget,
};

use super::mutate::{self, Exclusive, Guard, MAX_SYMLINK_DEPTH, Target};
use super::{invalid_param, path};
use crate::observe::{Observation, Watch, not_observed, watch_expired};

#[cfg(test)]
mod tests;

/// `data.reason` for an update hunk whose context does not occur.
pub const REASON_HUNK_NO_MATCH: &str = "patch_hunk_no_match";
/// `data.reason` for an update hunk whose context occurs more than once.
pub const REASON_HUNK_AMBIGUOUS: &str = "patch_hunk_ambiguous";

/// Apply one patch to a node or registered workspace target.
///
/// `workspace_root` is the canonical root of the workspace the call named, or
/// `None` for an absolute node call. The caller holds the connection's `Watch`
/// and the process mutation slot; preflight, all write guards and the commit
/// loop run inside that slot. Validation failures return `Err` with zero writes.
/// A commit failure returns `Ok` with the applied entries, the failure and the
/// remaining unattempted entries.
pub(crate) fn apply_patch_ordered(
  input: &str,
  workspace_root: Option<&Path>,
  watch: &Watch,
  _ordered: &Exclusive,
  synced: impl FnMut(&Path, &str),
) -> Result<PatchReport, ProtocolError> {
  let parsed = parse(input)?;
  let plans = preflight(parsed, workspace_root, watch)?;
  Ok(commit_with(plans, watch, synced))
}

/// `apply_patch` with the mutation slot taken here, for tests.
#[cfg(test)]
fn apply_patch(
  input: &str,
  workspace_root: Option<&Path>,
  watch: &Watch,
) -> Result<PatchReport, ProtocolError> {
  let ordered = mutate::exclusive();
  apply_patch_ordered(input, workspace_root, watch, &ordered, |_, _| {})
}

// ---- parsing --------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParsedOp {
  Add {
    path: String,
    lines: Vec<String>,
  },
  Delete {
    path: String,
  },
  Update {
    path: String,
    move_to: Option<String>,
    hunks: Vec<Hunk>,
  },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Hunk {
  line: usize,
  items: Vec<HunkItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HunkItem {
  Context(String),
  Remove(String),
  Add(String),
}

impl Hunk {
  fn old_lines(&self) -> Vec<&str> {
    self
      .items
      .iter()
      .filter_map(|item| match item {
        HunkItem::Context(text) | HunkItem::Remove(text) => Some(text.as_str()),
        HunkItem::Add(_) => None,
      })
      .collect()
  }

  fn changes_something(&self) -> bool {
    self
      .items
      .iter()
      .any(|item| matches!(item, HunkItem::Add(_) | HunkItem::Remove(_)))
  }
}

fn patch_invalid(message: impl Into<String>) -> ProtocolError {
  invalid_param("fs.apply_patch", "input", &message.into())
}

fn header_path(rest: &str, line: usize, kind: &str) -> Result<String, ProtocolError> {
  let name = rest.trim();
  if name.is_empty() {
    return Err(patch_invalid(format!(
      "line {line}: *** {kind} needs a path"
    )));
  }
  Ok(name.to_string())
}

fn parse(input: &str) -> Result<Vec<ParsedOp>, ProtocolError> {
  let lines: Vec<&str> = input.lines().collect();
  if lines.first().copied() != Some("*** Begin Patch") {
    return Err(patch_invalid(
      "patch must start with *** Begin Patch on the first line",
    ));
  }
  let mut ops = Vec::new();
  let mut index = 1;
  let mut ended = false;

  while index < lines.len() {
    let line_number = index + 1;
    let line = lines[index];
    if line == "*** End Patch" {
      index += 1;
      ended = true;
      break;
    }
    if let Some(rest) = line.strip_prefix("*** Add File:") {
      let file_path = header_path(rest, line_number, "Add File")?;
      index += 1;
      let mut content = Vec::new();
      while index < lines.len() && !lines[index].starts_with("*** ") {
        let Some(rest) = lines[index].strip_prefix('+') else {
          return Err(patch_invalid(format!(
            "line {}: Add File lines must start with '+'",
            index + 1
          )));
        };
        content.push(rest.to_string());
        index += 1;
      }
      ops.push(ParsedOp::Add {
        path: file_path,
        lines: content,
      });
    } else if let Some(rest) = line.strip_prefix("*** Delete File:") {
      let file_path = header_path(rest, line_number, "Delete File")?;
      index += 1;
      if index < lines.len() && !lines[index].starts_with("*** ") {
        return Err(patch_invalid(format!(
          "line {}: Delete File takes no body lines",
          index + 1
        )));
      }
      ops.push(ParsedOp::Delete { path: file_path });
    } else if let Some(rest) = line.strip_prefix("*** Update File:") {
      let file_path = header_path(rest, line_number, "Update File")?;
      index += 1;
      let mut move_to: Option<String> = None;
      let mut hunks = Vec::new();
      let mut current: Option<Hunk> = None;
      while index < lines.len() {
        let body_line_number = index + 1;
        let body = lines[index];
        if let Some(rest) = body.strip_prefix("*** Move to:") {
          if !hunks.is_empty() || current.is_some() || move_to.is_some() {
            return Err(patch_invalid(format!(
              "line {body_line_number}: *** Move to must appear once, before the first hunk"
            )));
          }
          let destination = header_path(rest, body_line_number, "Move to")?;
          move_to = Some(destination);
          index += 1;
          continue;
        }
        if body.starts_with("*** ") {
          break;
        }
        if body == "@@" || body.starts_with("@@ ") {
          if let Some(hunk) = current.take() {
            validate_hunk(&hunk)?;
            hunks.push(hunk);
          }
          current = Some(Hunk {
            line: body_line_number,
            items: Vec::new(),
          });
          index += 1;
          continue;
        }
        let Some(hunk) = current.as_mut() else {
          return Err(patch_invalid(format!(
            "line {body_line_number}: expected @@, *** Move to or a file header"
          )));
        };
        let item = match body.as_bytes().first() {
          Some(b' ') => HunkItem::Context(body[1..].to_string()),
          Some(b'-') => HunkItem::Remove(body[1..].to_string()),
          Some(b'+') => HunkItem::Add(body[1..].to_string()),
          _ => {
            return Err(patch_invalid(format!(
              "line {body_line_number}: hunk lines must start with ' ', '-' or '+'"
            )));
          }
        };
        hunk.items.push(item);
        index += 1;
      }
      if let Some(hunk) = current.take() {
        validate_hunk(&hunk)?;
        hunks.push(hunk);
      }
      if move_to.is_none() && hunks.is_empty() {
        return Err(patch_invalid(format!(
          "line {line_number}: Update File changes nothing"
        )));
      }
      ops.push(ParsedOp::Update {
        path: file_path,
        move_to,
        hunks,
      });
    } else {
      return Err(patch_invalid(format!(
        "line {line_number}: unknown patch directive `{line}`"
      )));
    }
  }

  if !ended {
    return Err(patch_invalid("patch is missing *** End Patch"));
  }
  for (offset, trailing) in lines[index..].iter().enumerate() {
    if !trailing.is_empty() {
      return Err(patch_invalid(format!(
        "line {}: unexpected text after *** End Patch",
        index + offset + 1
      )));
    }
  }
  if ops.is_empty() {
    return Err(patch_invalid("patch changes no files"));
  }
  Ok(ops)
}

fn validate_hunk(hunk: &Hunk) -> Result<(), ProtocolError> {
  if hunk.items.is_empty() {
    return Err(patch_invalid(format!("line {}: empty hunk", hunk.line)));
  }
  if !hunk.changes_something() {
    return Err(patch_invalid(format!(
      "line {}: hunk changes nothing",
      hunk.line
    )));
  }
  Ok(())
}

// ---- lines and hunks ------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ending {
  Lf,
  CrLf,
  None,
}

impl Ending {
  fn text(self) -> &'static str {
    match self {
      Self::Lf => "\n",
      Self::CrLf => "\r\n",
      Self::None => "",
    }
  }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Line {
  text: String,
  ending: Ending,
}

fn split_lines(text: &str) -> Vec<Line> {
  let bytes = text.as_bytes();
  let mut lines = Vec::new();
  let mut start = 0;
  for (index, byte) in bytes.iter().enumerate() {
    if *byte != b'\n' {
      continue;
    }
    let (end, ending) = if index > start && bytes[index - 1] == b'\r' {
      (index - 1, Ending::CrLf)
    } else {
      (index, Ending::Lf)
    };
    lines.push(Line {
      text: text[start..end].to_string(),
      ending,
    });
    start = index + 1;
  }
  if start < bytes.len() {
    lines.push(Line {
      text: text[start..].to_string(),
      ending: Ending::None,
    });
  }
  lines
}

fn apply_hunks(display: &str, original: &str, hunks: &[Hunk]) -> Result<String, ProtocolError> {
  let mut lines = split_lines(original);
  let style = lines
    .iter()
    .find_map(|line| (line.ending != Ending::None).then_some(line.ending))
    .unwrap_or(Ending::Lf);
  let mut cursor = 0usize;

  for (hunk_index, hunk) in hunks.iter().enumerate() {
    let old = hunk.old_lines();
    if old.is_empty() {
      let mut replacement: Vec<Line> = hunk
        .items
        .iter()
        .filter_map(|item| match item {
          HunkItem::Add(text) => Some(Line {
            text: text.clone(),
            ending: style,
          }),
          _ => None,
        })
        .collect();
      if lines.last().is_some_and(|line| line.ending == Ending::None)
        && let Some(last) = replacement.last_mut()
      {
        last.ending = Ending::None;
      }
      cursor = lines.len();
      lines.extend(replacement);
      continue;
    }
    if lines.len() < old.len() || cursor > lines.len() - old.len() {
      return Err(hunk_no_match(display, hunk, hunk_index + 1));
    }
    let matches: Vec<usize> = (cursor..=lines.len() - old.len())
      .filter(|&start| {
        lines[start..start + old.len()]
          .iter()
          .zip(old.iter())
          .all(|(line, expected)| line.text == *expected)
      })
      .collect();
    match matches.as_slice() {
      [] => return Err(hunk_no_match(display, hunk, hunk_index + 1)),
      [start] => {
        let start = *start;
        let reaches_eof = start + old.len() == lines.len();
        let old_last_ending = lines[start + old.len() - 1].ending;
        let mut old_index = 0usize;
        let mut region = Vec::new();
        for item in &hunk.items {
          match item {
            HunkItem::Context(_) => {
              region.push(lines[start + old_index].clone());
              old_index += 1;
            }
            HunkItem::Remove(_) => {
              old_index += 1;
            }
            HunkItem::Add(text) => region.push(Line {
              text: text.clone(),
              ending: style,
            }),
          }
        }
        if reaches_eof
          && old_last_ending == Ending::None
          && matches!(hunk.items.last(), Some(HunkItem::Add(_)))
          && let Some(last) = region.last_mut()
        {
          last.ending = Ending::None;
        }
        cursor = start + region.len();
        lines.splice(start..start + old.len(), region);
      }
      many => {
        return Err(hunk_ambiguous(display, hunk, hunk_index + 1, many.len()));
      }
    }
  }

  if let Some((_last, rest)) = lines.split_last_mut() {
    for line in rest.iter_mut() {
      if line.ending == Ending::None {
        line.ending = style;
      }
    }
  }

  let mut out = String::new();
  for line in lines {
    out.push_str(&line.text);
    out.push_str(line.ending.text());
  }
  Ok(out)
}

fn hunk_no_match(display: &str, hunk: &Hunk, index: usize) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::EditNoMatch,
    format!("{display}: hunk {index} does not match the file"),
  )
  .with_data(json!({
      "reason": REASON_HUNK_NO_MATCH,
      "path": display,
      "hunk": index,
      "line": hunk.line,
  }))
}

fn hunk_ambiguous(display: &str, hunk: &Hunk, index: usize, count: usize) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::EditAmbiguous,
    format!("{display}: hunk {index} matches {count} regions"),
  )
  .with_data(json!({
      "reason": REASON_HUNK_AMBIGUOUS,
      "path": display,
      "hunk": index,
      "line": hunk.line,
      "matches": count,
  }))
}

// ---- path resolution ------------------------------------------------

fn resolve_patch_path(raw: &str, root: Option<&Path>) -> Result<PathBuf, ProtocolError> {
  let Some(root) = root else {
    return path::validate(raw);
  };
  if raw.is_empty() {
    return Err(path::invalid(
      "workspace-relative path is empty",
      json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ));
  }
  if raw.contains('\0') {
    return Err(path::invalid(
      "workspace path contains a NUL byte",
      json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ));
  }
  #[cfg(windows)]
  path::validate_windows_components(raw)?;
  let mut nested = PathBuf::new();
  for component in Path::new(raw).components() {
    match component {
      Component::ParentDir => {
        return Err(path::invalid(
          format!("{raw} climbs out of the workspace"),
          json!({ "reason": "escapes_workspace", "path": raw }),
        ));
      }
      Component::RootDir | Component::Prefix(_) => {
        return Err(path::invalid(
          format!("{raw} is absolute; a workspace path must be relative"),
          json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": raw }),
        ));
      }
      Component::CurDir => {}
      Component::Normal(part) => nested.push(part),
    }
  }
  if nested.as_os_str().is_empty() {
    return Err(path::invalid(
      format!("{raw} does not name a file"),
      json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ));
  }
  // The caller already resolved the workspace root. Keep its native form
  // for I/O instead of converting an internal Windows prefix to wire text.
  Ok(root.join(nested))
}

fn resolve_target(raw: &str, root: Option<&Path>) -> Result<Target, ProtocolError> {
  let requested = resolve_patch_path(raw, root)?;
  mutate::resolve(&requested, MAX_SYMLINK_DEPTH)
}

// ---- preflight ------------------------------------------------------

enum PlanOp {
  Add {
    target: Target,
    content: String,
    to: String,
  },
  Delete {
    target: Target,
    version: String,
    path: String,
  },
  Update {
    target: Target,
    version: String,
    content: String,
    path: String,
  },
  Move {
    source: Box<Target>,
    destination: Target,
    version: String,
    content: String,
    from: String,
    to: String,
  },
}

impl PlanOp {
  fn operation(&self) -> PatchOperation {
    match self {
      Self::Add { .. } => PatchOperation::Add,
      Self::Delete { .. } => PatchOperation::Delete,
      Self::Update { .. } => PatchOperation::Update,
      Self::Move { .. } => PatchOperation::Move,
    }
  }

  fn target_model(&self) -> &str {
    match self {
      Self::Add { to, .. } => to,
      Self::Delete { path, .. } | Self::Update { path, .. } => path,
      Self::Move { to, .. } => to,
    }
  }

  fn source_model(&self) -> Option<&str> {
    match self {
      Self::Move { from, .. } => Some(from),
      _ => None,
    }
  }

  fn target(&self) -> PatchTarget {
    PatchTarget {
      operation: self.operation(),
      path: self.target_model().to_string(),
      from: self.source_model().map(str::to_string),
    }
  }
}

enum Resolved {
  Add {
    target: Target,
    lines: Vec<String>,
  },
  Delete {
    target: Target,
  },
  Update {
    target: Target,
    move_to: Option<Target>,
    hunks: Vec<Hunk>,
  },
}

fn preflight(
  parsed: Vec<ParsedOp>,
  root: Option<&Path>,
  watch: &Watch,
) -> Result<Vec<PlanOp>, ProtocolError> {
  let mut resolved = Vec::with_capacity(parsed.len());
  for op in parsed {
    match op {
      ParsedOp::Add { path, lines } => {
        let target = resolve_target(&path, root)?;
        resolved.push(Resolved::Add { target, lines });
      }
      ParsedOp::Delete { path } => {
        let target = resolve_target(&path, root)?;
        resolved.push(Resolved::Delete { target });
      }
      ParsedOp::Update {
        path,
        move_to,
        hunks,
      } => {
        let target = resolve_target(&path, root)?;
        let move_to = move_to
          .map(|destination| resolve_target(&destination, root))
          .transpose()?;
        resolved.push(Resolved::Update {
          target,
          move_to,
          hunks,
        });
      }
    }
  }
  let mut keys: Vec<String> = Vec::new();
  for op in &resolved {
    match op {
      Resolved::Add { target, .. } | Resolved::Delete { target } => {
        reject_duplicate(&mut keys, &target.path)?;
      }
      Resolved::Update {
        target, move_to, ..
      } => {
        reject_duplicate(&mut keys, &target.path)?;
        if let Some(destination) = move_to {
          reject_duplicate(&mut keys, &destination.path)?;
        }
      }
    }
  }

  let mut plans = Vec::with_capacity(resolved.len());
  for op in resolved {
    match op {
      Resolved::Add { target, lines } => {
        let display = path::display(&target.path);
        if target.existing.is_some() {
          return Err(mutate::already_exists(&display));
        }
        let content = render_add(&lines);
        plans.push(PlanOp::Add {
          to: path::model(&target.path, root),
          target,
          content,
        });
      }
      Resolved::Delete { target } => {
        let version = observe_existing(watch, &target)?;
        let display = path::display(&target.path);
        // Deleting still requires the file to be UTF-8 text: the observation
        // contract is a text read, so a non-text target cannot be deleted here.
        let _ = mutate::read_text(&target.path, &display)?;
        let path = path::model(&target.path, root);
        plans.push(PlanOp::Delete {
          target,
          version,
          path,
        });
      }
      Resolved::Update {
        target,
        move_to,
        hunks,
      } => {
        let version = observe_existing(watch, &target)?;
        let display = path::display(&target.path);
        let original = mutate::read_text(&target.path, &display)?;
        let content = if hunks.is_empty() {
          original
        } else {
          apply_hunks(&display, &original, &hunks)?
        };
        let from = path::model(&target.path, root);
        match move_to {
          Some(destination) => {
            let destination_display = path::display(&destination.path);
            if destination.existing.is_some() {
              return Err(mutate::already_exists(&destination_display));
            }
            let to = path::model(&destination.path, root);
            plans.push(PlanOp::Move {
              source: Box::new(target),
              destination,
              version,
              content,
              from,
              to,
            });
          }
          None => {
            plans.push(PlanOp::Update {
              target,
              version,
              content,
              path: from,
            });
          }
        }
      }
    }
  }
  Ok(plans)
}

fn render_add(lines: &[String]) -> String {
  let mut out = String::new();
  for line in lines {
    out.push_str(line);
    out.push('\n');
  }
  out
}

fn reject_duplicate(keys: &mut Vec<String>, target: &Path) -> Result<(), ProtocolError> {
  let display = path::display(target);
  let key = duplicate_key(&display);
  if keys.iter().any(|existing| existing == &key) {
    return Err(patch_invalid(format!(
      "patch targets {display} more than once"
    )));
  }
  keys.push(key);
  Ok(())
}

fn duplicate_key(display: &str) -> String {
  #[cfg(windows)]
  {
    display.to_ascii_lowercase()
  }
  #[cfg(not(windows))]
  {
    display.to_string()
  }
}

/// The fresh ordinary reading this connection holds for an existing file, with
/// the target proven to still match that reading.
fn observe_existing(watch: &Watch, target: &Target) -> Result<String, ProtocolError> {
  match watch.probe(&target.path) {
    Observation::Version(version) => {
      Guard::Version(version.clone()).observe(target)?;
      Ok(version)
    }
    Observation::Expired => Err(watch_expired(&target.path)),
    Observation::Never => Err(not_observed(&target.path)),
  }
}

// ---- commit ---------------------------------------------------------

fn commit_with(
  plans: Vec<PlanOp>,
  watch: &Watch,
  mut synced: impl FnMut(&Path, &str),
) -> PatchReport {
  let mut applied = Vec::new();
  let mut failed = None;
  let total = plans.len();
  let mut index = 0;
  while index < total {
    let plan = &plans[index];
    let before = applied.len();
    let outcome = apply_one(plan, watch, &mut applied);
    if applied.len() != before {
      match plan {
        PlanOp::Add {
          target, content, ..
        }
        | PlanOp::Update {
          target, content, ..
        }
        | PlanOp::Move {
          destination: target,
          content,
          ..
        } => synced(&target.path, content),
        PlanOp::Delete { .. } => {}
      }
    }
    match outcome {
      Ok(()) => index += 1,
      Err(failure) => {
        failed = Some(failure);
        index += 1;
        break;
      }
    }
  }
  let unattempted = plans[index..].iter().map(PlanOp::target).collect();
  PatchReport {
    applied,
    failed,
    unattempted,
  }
}

fn apply_one(
  plan: &PlanOp,
  watch: &Watch,
  applied: &mut Vec<PatchApplied>,
) -> Result<(), PatchFailure> {
  match plan {
    PlanOp::Add {
      target,
      content,
      to,
    } => {
      let version = mutate::replace(target, content.as_bytes(), &Guard::Absent)
        .map_err(|error| failure(plan, to.clone(), error))?;
      watch.record(&target.path, &version);
      applied.push(PatchApplied {
        operation: PatchOperation::Add,
        path: to.clone(),
        from: None,
        version: Some(version),
      });
      Ok(())
    }
    PlanOp::Update {
      target,
      version,
      content,
      path,
    } => {
      let guard = Guard::Version(version.clone());
      let new_version = mutate::replace(target, content.as_bytes(), &guard)
        .map_err(|error| failure(plan, path.clone(), error))?;
      watch.record(&target.path, &new_version);
      applied.push(PatchApplied {
        operation: PatchOperation::Update,
        path: path.clone(),
        from: None,
        version: Some(new_version),
      });
      Ok(())
    }
    PlanOp::Delete {
      target,
      version,
      path,
    } => {
      let guard = Guard::Version(version.clone());
      remove_guarded(target, &guard).map_err(|error| failure(plan, path.clone(), error))?;
      applied.push(PatchApplied {
        operation: PatchOperation::Delete,
        path: path.clone(),
        from: None,
        version: None,
      });
      Ok(())
    }
    PlanOp::Move {
      source,
      destination,
      version,
      content,
      from,
      to,
    } => {
      let guard = Guard::Version(version.clone());
      // Prove the source is still the observed file before the destination is
      // written; a conflict leaves neither copy created.
      guard
        .observe(source)
        .and_then(|()| guard.recheck(source))
        .map_err(|error| failure(plan, to.clone(), error))?;
      let dest_version = mutate::replace(destination, content.as_bytes(), &Guard::Absent)
        .map_err(|error| failure(plan, to.clone(), error))?;
      watch.record(&destination.path, &dest_version);
      applied.push(PatchApplied {
        operation: PatchOperation::Move,
        path: to.clone(),
        from: Some(from.clone()),
        version: Some(dest_version),
      });
      remove_guarded(source, &guard).map_err(|error| PatchFailure {
        operation: PatchOperation::Move,
        path: from.clone(),
        from: Some(to.clone()),
        error,
      })
    }
  }
}

fn failure(plan: &PlanOp, path: String, error: ProtocolError) -> PatchFailure {
  PatchFailure {
    operation: plan.operation(),
    path,
    from: plan.source_model().map(str::to_string),
    error,
  }
}

fn remove_guarded(target: &Target, guard: &Guard) -> Result<(), ProtocolError> {
  guard.recheck(target)?;
  std::fs::remove_file(&target.path)
    .map_err(|error| path::from_io(&path::display(&target.path), "delete", &error))
}
