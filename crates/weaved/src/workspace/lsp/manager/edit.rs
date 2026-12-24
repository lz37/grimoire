//! The workspace-edit transaction: version gate, ordered steps and rollback.
//!
//! Everything one edit applies runs inside one critical section of the
//! mutation machinery, from the request-version check through the last step.
//! This module decides and carries out those steps; queries choose which
//! servers to ask and turn their answers into a description of the edit.
//!
//! Version gates, partial landings and reverse-order rollback stay in this one
//! place so no caller can apply an answer computed against bytes a later write
//! replaced, or leave an earlier step behind when a later one fails.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError, REASON_ALREADY_EXISTS};
use sigil_protocol::rpc::fs::FsWriteParams;

use super::{LspRuntime, task_failed};
use crate::fs::mutate::{self, Exclusive};
use crate::fs::path;
use crate::observe::Watch;
use crate::workspace::Environment;
use crate::workspace::lsp::docs::{Docs, VersionState, stale};
use crate::workspace::lsp::server::REASON_LSP_REQUEST_TIMEOUT;
use crate::workspace::lsp::workspace_edit::{Confine, Step};
use crate::workspace::lsp::{LspServer, file_uri, format};

/// `data.reason` for servers that disagree about the version one file is at.
pub(crate) const REASON_LSP_EDIT_VERSION_CONFLICT: &str = "lsp_edit_version_conflict";

/// What an applied workspace edit left behind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Outcome {
  /// Every step was carried out; a step that was already satisfied counts.
  complete: bool,
  /// At least one step changed the workspace and the change remains.
  landed: bool,
}

impl Outcome {
  /// Nothing was carried out and nothing remains.
  pub(super) fn none() -> Self {
    Self {
      complete: false,
      landed: false,
    }
  }

  /// Whether the workspace carries this edit: every step carried out, or a partial
  /// landing a rollback could not remove.
  pub(super) fn applied(self, steps: &[Step]) -> bool {
    self.landed || (self.complete && !steps.is_empty())
  }
}

/// The document version one call queued before it sent its request.
///
/// The answer describes those bytes. A write that lands afterwards bumps the
/// version, and applying the answer would then replace text the server never saw,
/// so the check runs inside the mutation slot before the first byte changes.
#[derive(Debug, Clone)]
pub(super) struct Gate {
  pub(super) uri: String,
  pub(super) version: u64,
  pub(super) display: String,
}

/// One step, decided but not carried out.
#[derive(Debug)]
enum Prepared {
  /// Replace one file's bytes, which the preflight already computed.
  Write {
    path: PathBuf,
    before: String,
    after: String,
  },
  Create {
    path: PathBuf,
  },
  Rename {
    from: PathBuf,
    to: PathBuf,
  },
  Delete {
    path: PathBuf,
    recursive: bool,
  },
  /// A step that is already satisfied and would change nothing.
  Nothing,
}

/// What one carried-out step left, and how to put it back.
#[derive(Debug)]
enum Undo {
  Write {
    path: PathBuf,
    before: String,
  },
  Created {
    path: PathBuf,
  },
  Renamed {
    from: PathBuf,
    to: PathBuf,
  },
  /// A removal this node cannot reverse; a rollback reports it as remaining.
  Deleted {
    path: PathBuf,
  },
}

/// Carry out one workspace edit, in the order the server asked for it.
///
/// The whole edit is one critical section of the mutation machinery: no write or
/// edit of this process can land between the version checks, the reads each step is
/// decided against and the writes that replace them. The steps are also decided and
/// carried out one at a time in that same slot, so a later step is read against what
/// an earlier one put on disk — an ordered `create` then edit of the created file,
/// or a move then an edit of the new name — and its confinement is checked against
/// that same state.
///
/// Each step that lands is remembered, so a failure later undoes it instead of
/// leaving an earlier change hidden behind `applied: false`. A change a rollback
/// cannot reverse — a removal, or a tree walk that stopped halfway — is reported
/// through the outcome and the error.
///
/// `own_move` is the node's own final move of a `lsp.rename_file` request. It runs as
/// the last step of the same slot, so no write can slip between the importer
/// rewrites and the move.
///
/// The work is blocking, so it runs on the blocking pool, and the caller's own
/// deadline bounds every step.
#[allow(clippy::too_many_arguments)]
pub(super) async fn apply_steps(
  runtime: &Arc<LspRuntime>,
  workspace: &str,
  root: &Path,
  server: &str,
  steps: &[Step],
  gate: Option<Gate>,
  own_move: Option<(PathBuf, PathBuf)>,
  servers: &[LspServer],
  access: &Environment,
  watch: &Arc<Watch>,
  deadline: Instant,
) -> (Outcome, Option<ProtocolError>) {
  if steps.is_empty() && own_move.is_none() {
    return (
      Outcome {
        complete: true,
        landed: false,
      },
      None,
    );
  }
  let runtime = Arc::clone(runtime);
  let workspace = workspace.to_string();
  let root = root.to_path_buf();
  let server = server.to_string();
  let steps = steps.to_vec();
  let servers = servers.to_vec();
  let access = access.clone();
  let watch = Arc::clone(watch);
  match tokio::task::spawn_blocking(move || {
    apply_blocking(
      runtime, workspace, root, server, steps, gate, own_move, servers, access, watch, deadline,
    )
  })
  .await
  {
    Ok(answer) => answer,
    // A worker that failed before answering left the workspace as its steps left
    // it; the failure is this call's error and never an applied edit.
    Err(error) => (Outcome::none(), Some(task_failed(error))),
  }
}

#[allow(clippy::too_many_arguments)]
fn apply_blocking(
  runtime: Arc<LspRuntime>,
  workspace: String,
  root: PathBuf,
  server: String,
  steps: Vec<Step>,
  gate: Option<Gate>,
  own_move: Option<(PathBuf, PathBuf)>,
  servers: Vec<LspServer>,
  access: Environment,
  watch: Arc<Watch>,
  deadline: Instant,
) -> (Outcome, Option<ProtocolError>) {
  let ordered: Exclusive = mutate::exclusive();
  let service = runtime.workspace(&workspace, &root, &access);
  let confine = Confine::new(&root);
  if let Err(error) = check_gate(&service.docs, &server, gate.as_ref()) {
    return (Outcome::none(), Some(error));
  }
  let applying = Applying {
    runtime: &runtime,
    workspace: &workspace,
    root: &root,
    servers: &servers,
    access: &access,
    watch: &watch,
    ordered: &ordered,
  };

  let mut done: Vec<Undo> = Vec::new();
  // The pre-write version this edit last superseded for each file it actually wrote.
  // A server that emits several entries for one document against one version must
  // not be refused by the node's own write; nothing else is exempted, and a step
  // that changed nothing records nothing.
  let mut exempt: Vec<(PathBuf, u64)> = Vec::new();
  for step in steps {
    if Instant::now() >= deadline {
      return applying.stop(done, None, timed_out());
    }
    let declared = declared_edit(&step);
    let prepared = match prepare(&service.docs, &confine, &server, &exempt, step) {
      Ok(prepared) => prepared,
      Err(error) => return applying.stop(done, None, error),
    };
    match applying.commit(prepared) {
      Ok(undo) => {
        if let Some(Undo::Write { path, .. }) = &undo {
          remember_exempt(&mut exempt, path, declared.and_then(|(_, version)| version));
        }
        done.extend(undo);
      }
      Err(failed) => return applying.stop(done, failed.landed, failed.error),
    }
  }
  if let Some((from, to)) = own_move {
    if Instant::now() >= deadline {
      return applying.stop(done, None, timed_out());
    }
    let prepared = match prepare_own_move(&confine, from, to) {
      Ok(prepared) => prepared,
      Err(error) => return applying.stop(done, None, error),
    };
    match applying.commit(prepared) {
      Ok(undo) => done.extend(undo),
      Err(failed) => return applying.stop(done, failed.landed, failed.error),
    }
  }
  (
    Outcome {
      complete: true,
      landed: !done.is_empty(),
    },
    None,
  )
}

/// The file a step rewrites and the version its server said it computed against.
fn declared_edit(step: &Step) -> Option<(PathBuf, Option<u64>)> {
  match step {
    Step::Edit { path, version, .. } => Some((path.clone(), *version)),
    _ => None,
  }
}

/// The pre-write version this edit last superseded for one file, if it wrote it.
fn exempt_version(exempt: &[(PathBuf, u64)], path: &Path) -> Option<u64> {
  exempt
    .iter()
    .find(|(seen, _)| seen == path)
    .map(|(_, version)| *version)
}

/// Record the version one write superseded, replacing what this edit knew for the
/// file.
///
/// A write whose server named no version clears the exemption: nothing was accepted
/// for those bytes, so no later answer can claim this write replaced its version.
fn remember_exempt(exempt: &mut Vec<(PathBuf, u64)>, path: &Path, version: Option<u64>) {
  let index = exempt.iter().position(|(seen, _)| seen == path);
  match (index, version) {
    (Some(index), Some(version)) => exempt[index].1 = version,
    (Some(index), None) => {
      exempt.remove(index);
    }
    (None, Some(version)) => exempt.push((path.to_path_buf(), version)),
    (None, None) => {}
  }
}

/// The outcome a failure left: nothing landed unless a change could not be undone.
fn stopped(remaining: &[String]) -> Outcome {
  Outcome {
    complete: false,
    landed: !remaining.is_empty(),
  }
}

/// Refuse an edit whose request document has moved on since the call queued it.
fn check_gate(docs: &Docs, server: &str, gate: Option<&Gate>) -> Result<(), ProtocolError> {
  let Some(gate) = gate else {
    return Ok(());
  };
  match docs.state(&gate.uri, gate.version) {
    VersionState::Superseded { current } => {
      Err(stale(Some(server), &gate.display, gate.version, current))
    }
    // `Unknown` is a document this node never queued, which cannot have been
    // superseded by a newer one; nothing about it can be checked here.
    VersionState::Current | VersionState::Unknown => Ok(()),
  }
}

/// Decide one step without carrying it out.
fn prepare(
  docs: &Docs,
  confine: &Confine,
  server: &str,
  exempt: &[(PathBuf, u64)],
  step: Step,
) -> Result<Prepared, ProtocolError> {
  match step {
    Step::Edit {
      path: target,
      version,
      edits,
    } => {
      // The confinement is checked here, immediately before the step is carried
      // out, against the disk the earlier steps of this same edit produced: a move
      // that put a link over this file must not be followed by a write through it.
      confine.through(server, &target)?;
      // A server that names the version it computed against is held to it: an
      // answer about already-replaced bytes is refused, exactly as a stale
      // diagnostics wait is. A server that names none has said nothing about the
      // bytes, and only the request's own version remains as a check.
      //
      // One answer is not stale by any measure: a server may send several entries
      // for one document, all computed against the bytes this node replaced with its
      // own earlier write of this same edit. Only the exact version the last write
      // superseded is exempt; every other mismatch is still refused, so a write
      // cannot launder an unrelated stale answer.
      if let Some(declared) = version
        && exempt_version(exempt, &target) != Some(declared)
      {
        let uri = file_uri(&target)?;
        if let Some(current) = docs.current(&uri)
          && current != declared
        {
          return Err(stale(
            Some(server),
            &path::display(&target),
            declared,
            current,
          ));
        }
      }
      let display = path::display(&target);
      let bytes =
        std::fs::read(&target).map_err(|error| path::from_io(&display, "read", &error))?;
      let text = String::from_utf8(bytes).map_err(|error| {
        path::invalid(
          format!("{display} is not UTF-8 text"),
          json!({
              "reason": path::REASON_ILLEGAL_ON_TARGET,
              "path": display,
              "byte_offset": error.utf8_error().valid_up_to(),
          }),
        )
      })?;
      let after = format::apply_edits(server, &text, &edits)?;
      if after == text {
        return Ok(Prepared::Nothing);
      }
      Ok(Prepared::Write {
        path: target,
        before: text,
        after,
      })
    }
    Step::Create {
      path: target,
      ignore_if_exists,
    } => {
      confine.through(server, &target)?;
      if target.exists() {
        return if ignore_if_exists {
          Ok(Prepared::Nothing)
        } else {
          Err(already_exists(&target))
        };
      }
      // The write lands in the file's own directory, so a missing parent is refused
      // before this step's write rather than as a partial create.
      let Some(parent) = target.parent() else {
        return Err(path::invalid(
          format!("{} names no directory", path::display(&target)),
          json!({
              "reason": path::REASON_ILLEGAL_ON_TARGET,
              "path": path::display(&target),
          }),
        ));
      };
      let parent_display = path::display(parent);
      let metadata = std::fs::metadata(parent)
        .map_err(|error| path::from_io(&parent_display, "read", &error))?;
      if !metadata.is_dir() {
        return Err(path::invalid(
          format!("{parent_display} is not a directory"),
          json!({
              "reason": path::REASON_NOT_A_DIRECTORY,
              "path": parent_display,
          }),
        ));
      }
      Ok(Prepared::Create { path: target })
    }
    Step::Rename {
      from,
      to,
      overwrite,
      ignore_if_missing,
    } => {
      // A move takes the entry it names; a link at either end is that entry.
      confine.entry(server, &from)?;
      confine.entry(server, &to)?;
      prepared_move(from, to, overwrite, ignore_if_missing)
    }
    Step::Delete {
      path: target,
      recursive,
      ignore_if_missing,
    } => {
      // A removal unlinks the entry, so a link at it is never followed.
      confine.entry(server, &target)?;
      let display = path::display(&target);
      let metadata = match std::fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if ignore_if_missing && path::is_missing(&error) => {
          return Ok(Prepared::Nothing);
        }
        Err(error) => return Err(path::from_io(&display, "delete", &error)),
      };
      if metadata.is_dir() && !recursive {
        let mut entries =
          std::fs::read_dir(&target).map_err(|error| path::from_io(&display, "read", &error))?;
        if entries.next().is_some() {
          return Err(path::invalid(
            format!("{display} still holds entries and the delete is not recursive"),
            json!({
                "reason": crate::fs::delete::REASON_NOT_EMPTY,
                "path": display,
            }),
          ));
        }
      }
      Ok(Prepared::Delete {
        path: target,
        recursive,
      })
    }
  }
}

/// Decide one move, whose two ends are already confined.
fn prepared_move(
  from: PathBuf,
  to: PathBuf,
  overwrite: bool,
  ignore_if_missing: bool,
) -> Result<Prepared, ProtocolError> {
  if from == to {
    return Ok(Prepared::Nothing);
  }
  if let Err(error) = std::fs::symlink_metadata(&from) {
    if ignore_if_missing && path::is_missing(&error) {
      return Ok(Prepared::Nothing);
    }
    return Err(path::from_io(&path::display(&from), "rename", &error));
  }
  if to.exists() && !overwrite {
    return Err(already_exists(&to));
  }
  Ok(Prepared::Rename { from, to })
}

/// Decide the node's own final move of a `lsp.rename_file` request.
///
/// The destination replaces whatever it names, and a move the server's own file
/// operations already made is nothing left to do.
fn prepare_own_move(
  confine: &Confine,
  from: PathBuf,
  to: PathBuf,
) -> Result<Prepared, ProtocolError> {
  confine.own_entry(&from)?;
  confine.own_entry(&to)?;
  prepared_move(from, to, true, true)
}

/// A step that failed, and the change it left behind when it could not finish.
struct Failed {
  error: ProtocolError,
  /// Set when this very step left a change no `Undo` can describe.
  landed: Option<Box<str>>,
}

impl Failed {
  /// A failure that changed nothing.
  fn clean(error: ProtocolError) -> Self {
    Self {
      error,
      landed: None,
    }
  }
}

/// The one critical section a workspace edit runs in.
///
/// Holding the slot is what makes the bytes each step is decided against the bytes
/// its write replaces; carrying the rest here is what lets a failing step undo the
/// ones that landed without ten arguments per call. `commit` and `rollback` are the
/// only places a step changes a file.
struct Applying<'a> {
  runtime: &'a LspRuntime,
  workspace: &'a str,
  root: &'a Path,
  servers: &'a [LspServer],
  access: &'a Environment,
  watch: &'a Watch,
  ordered: &'a Exclusive,
}

impl Applying<'_> {
  /// Carry out one prepared step, returning how to undo it.
  fn commit(&self, step: Prepared) -> Result<Option<Undo>, Failed> {
    match step {
      Prepared::Nothing => Ok(None),
      Prepared::Write {
        path,
        before,
        after,
      } => {
        write(&path::display(&path), &after, self.watch, self.ordered).map_err(Failed::clean)?;
        // The document's servers see the bytes the edit produced, under the same
        // version accounting a write uses.
        self.runtime.synced(
          self.workspace,
          self.root,
          self.servers,
          self.access,
          &path,
          &after,
          self.ordered,
        );
        Ok(Some(Undo::Write { path, before }))
      }
      Prepared::Create { path } => {
        write(&path::display(&path), "", self.watch, self.ordered).map_err(Failed::clean)?;
        Ok(Some(Undo::Created { path }))
      }
      Prepared::Rename { from, to } => {
        std::fs::rename(&from, &to)
          .map_err(|error| Failed::clean(path::from_io(&path::display(&from), "rename", &error)))?;
        Ok(Some(Undo::Renamed { from, to }))
      }
      Prepared::Delete { path, recursive } => {
        let display = path::display(&path);
        let metadata = std::fs::symlink_metadata(&path)
          .map_err(|error| Failed::clean(path::from_io(&display, "delete", &error)))?;
        // Only a tree walk can stop halfway: an unlink either happened or it did not.
        let tree = metadata.is_dir() && recursive;
        let removed = if metadata.is_dir() {
          if recursive {
            std::fs::remove_dir_all(&path)
          } else {
            std::fs::remove_dir(&path)
          }
        } else {
          std::fs::remove_file(&path)
        };
        if let Err(error) = removed {
          let failed = path::from_io(&display, "delete", &error);
          // A tree that is still there may have lost part of itself, which is a
          // change this step cannot hand back as an `Undo`.
          return Err(if tree && std::fs::symlink_metadata(&path).is_ok() {
            Failed {
              error: failed,
              landed: Some(display.into_boxed_str()),
            }
          } else {
            Failed::clean(failed)
          });
        }
        Ok(Some(Undo::Deleted { path }))
      }
    }
  }

  /// Undo the steps that landed, newest first.
  ///
  /// The returned names are the changes that could not be undone: an empty answer
  /// means the workspace is back exactly as the edit found it. A removal is the one
  /// step this node cannot reverse, so a delete that landed always remains.
  fn rollback(&self, done: Vec<Undo>) -> Vec<String> {
    let mut remaining = Vec::new();
    for undo in done.into_iter().rev() {
      match undo {
        Undo::Write { path, before } => {
          let display = path::display(&path);
          if write(&display, &before, self.watch, self.ordered).is_ok() {
            // The servers see the restored bytes, exactly as they saw the edit.
            self.runtime.synced(
              self.workspace,
              self.root,
              self.servers,
              self.access,
              &path,
              &before,
              self.ordered,
            );
          } else {
            remaining.push(display);
          }
        }
        Undo::Created { path } => {
          if std::fs::remove_file(&path).is_err() {
            remaining.push(path::display(&path));
          }
        }
        Undo::Renamed { from, to } => {
          if std::fs::rename(&to, &from).is_err() {
            remaining.push(path::display(&to));
          }
        }
        Undo::Deleted { path } => remaining.push(path::display(&path)),
      }
    }
    remaining
  }

  /// Undo what landed and describe the failure that stopped the edit.
  ///
  /// `current` is a change the failing step itself left behind: it never produced an
  /// `Undo`, so it is reported as remaining and folded into the outcome — which is
  /// why a step that stopped halfway leaves `applied: true` beside its error.
  fn stop(
    &self,
    done: Vec<Undo>,
    current: Option<Box<str>>,
    error: ProtocolError,
  ) -> (Outcome, Option<ProtocolError>) {
    let mut remaining = self.rollback(done);
    remaining.extend(current.map(String::from));
    let outcome = stopped(&remaining);
    (outcome, Some(partial(error, remaining)))
  }
}

/// One whole-file write through the mutation machinery, inside the caller's slot.
fn write(
  display: &str,
  content: &str,
  watch: &Watch,
  ordered: &Exclusive,
) -> Result<(), ProtocolError> {
  mutate::write_ordered(
    &FsWriteParams {
      path: display.to_string(),
      content: content.to_string(),
      precondition: None,
      workspace: None,
      format: None,
    },
    watch,
    ordered,
  )
  .map(|_| ())
}

/// `timeout` for an edit that could not be carried out inside the call's budget.
fn timed_out() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    "the workspace edit could not be applied inside the call's budget",
  )
  .with_data(json!({ "reason": REASON_LSP_REQUEST_TIMEOUT }))
}

/// Say what a failed rollback could not undo, on the error that stopped the edit.
///
/// A step this node could not reverse is the one case a call reports an error and
/// leaves the workspace changed; naming the change is what keeps that honest. A
/// step that already named its own partial change keeps that name.
fn partial(mut error: ProtocolError, remaining: Vec<String>) -> ProtocolError {
  if remaining.is_empty() {
    return error;
  }
  let mut data = match error.data.take() {
    Some(Value::Object(map)) => map,
    _ => serde_json::Map::new(),
  };
  let mut landed = match data.remove("landed") {
    Some(Value::Array(items)) => items,
    _ => Vec::new(),
  };
  landed.extend(remaining.into_iter().map(Value::from));
  data.insert("partial".to_string(), Value::Bool(true));
  data.insert("landed".to_string(), Value::Array(landed));
  error.data = Some(Value::Object(data));
  error
}

/// Merge several servers' steps into one deterministic list.
///
/// Text edits for one file are joined into one step, so every server's edits are
/// resolved against the same original bytes and applied once, together: applying
/// the second server's offsets to text the first one moved would rewrite the wrong
/// characters, while an overlap is refused by the applier instead. File operations
/// keep the order the servers were asked in, at the position the first server named
/// them.
pub(super) fn merge_steps(parts: Vec<Vec<Step>>) -> Result<Vec<Step>, ProtocolError> {
  let mut merged: Vec<Step> = Vec::new();
  for part in parts {
    for step in part {
      let Step::Edit {
        path,
        version,
        edits,
      } = step
      else {
        merged.push(step);
        continue;
      };
      let index = merged
        .iter()
        .position(|step| matches!(step, Step::Edit { path: seen, .. } if *seen == path));
      let Some(index) = index else {
        merged.push(Step::Edit {
          path,
          version,
          edits,
        });
        continue;
      };
      let Step::Edit {
        version: seen_version,
        edits: seen_edits,
        ..
      } = &mut merged[index]
      else {
        unreachable!("the index came from an edit step");
      };
      // Two servers cannot both be right about the version one file is at, so a
      // disagreement is refused rather than resolved by trusting one of them.
      *seen_version = match (*seen_version, version) {
        (Some(left), Some(right)) if left != right => {
          return Err(
            ProtocolError::new(
              ErrorCode::UpstreamError,
              format!(
                "language servers disagree about the version of {}: {left} and {right}",
                path::display(&path)
              ),
            )
            .with_data(json!({
                "reason": REASON_LSP_EDIT_VERSION_CONFLICT,
                "path": path::display(&path),
                "versions": [left, right],
            })),
          );
        }
        (Some(left), _) => Some(left),
        (None, other) => other,
      };
      seen_edits.extend(edits);
    }
  }
  Ok(merged)
}

/// `precondition_failed`/`already_exists` for a step whose destination the
/// server asked to keep.
fn already_exists(target: &Path) -> ProtocolError {
  let display = path::display(target);
  ProtocolError::precondition(REASON_ALREADY_EXISTS, format!("{display} already exists"))
    .with_data(json!({ "reason": REASON_ALREADY_EXISTS, "path": display }))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::workspace::lsp::format::{EditRange, Position, TextEdit};

  fn edit(path: &str, version: Option<u64>, line: u64) -> Step {
    Step::Edit {
      path: PathBuf::from(path),
      version,
      edits: vec![TextEdit {
        range: EditRange {
          start: Position { line, character: 0 },
          end: Position { line, character: 1 },
        },
        new_text: "x".to_string(),
        insert_text_format: None,
      }],
    }
  }

  #[test]
  fn merged_edits_for_one_file_join_and_keep_the_order_of_operations() {
    let merged = merge_steps(vec![
      vec![
        Step::Create {
          path: PathBuf::from("/root/b.rs"),
          ignore_if_exists: false,
        },
        edit("/root/a.rs", Some(3), 1),
      ],
      vec![edit("/root/a.rs", Some(3), 5)],
    ])
    .expect("matching versions merge");
    assert_eq!(merged.len(), 2);
    assert!(matches!(merged[0], Step::Create { .. }));
    let Step::Edit { version, edits, .. } = &merged[1] else {
      panic!("the second step is the merged edit");
    };
    assert_eq!(*version, Some(3));
    assert_eq!(edits.len(), 2);
  }

  #[test]
  fn merged_edits_refuse_two_servers_claiming_different_versions() {
    let error = merge_steps(vec![
      vec![edit("/root/a.rs", Some(3), 1)],
      vec![edit("/root/a.rs", Some(4), 5)],
    ])
    .expect_err("a version disagreement is refused");
    assert_eq!(
      error
        .data
        .as_ref()
        .and_then(|data| data.get("reason"))
        .and_then(Value::as_str),
      Some(REASON_LSP_EDIT_VERSION_CONFLICT)
    );
  }
}
