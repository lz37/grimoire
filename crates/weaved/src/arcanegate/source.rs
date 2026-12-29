use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::File;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ignore::gitignore::Gitignore;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::transfer::{
  TRANSFER_CHUNK_BYTES, TRANSFER_MAX_POSITION, TRANSFER_PATH_BYTES, TransferChunk, TransferEntry,
  TransferKind, TransferSkip, TransferSourceResult,
};

use super::path::{self, Directory, Place, Stamp};
use super::selection::{Selection, ignored};
use super::{Check, MAX_DEPTH, MAX_ENTRIES, MAX_MANIFEST_BYTES, limit, sequence};

pub(super) struct Source {
  pub root: Place,
  pub stamp: Stamp,
  rows: VecDeque<Row>,
  directories: Vec<(PathBuf, Stamp)>,
  file: Option<Reading>,
}

struct Reading {
  absolute: PathBuf,
  place: Place,
  file: File,
  stamp: Stamp,
  offset: u64,
}

impl Source {
  pub fn open(
    root: Place,
    workspace_root: Option<&Path>,
    gitignore: bool,
    include: &[String],
    exclude: &[String],
    check: &Check,
  ) -> Result<(Self, TransferSourceResult), ProtocolError> {
    let absolute = root.path();
    let stamp = root
      .stat()?
      .ok_or_else(|| crate::fs::path::not_found(&[crate::fs::path::display(&absolute)]))?;
    let kind = stamp.kind.ok_or_else(|| {
      path::illegal(
        &absolute,
        "transfer source must be a regular file or ordinary directory",
      )
    })?;
    let base = match kind {
      TransferKind::File => root.dir.path(),
      TransferKind::Directory => &absolute,
    };
    let (selection, mut rules, inherited_ignore) =
      Selection::new(base, workspace_root, gitignore, include, exclude, check)?;
    let mut scan = Scan {
      selection: &selection,
      check,
      rows: VecDeque::new(),
      directories: Vec::new(),
      manifest_bytes: 0,
      pending_names: 0,
      pending_bytes: 0,
    };
    match kind {
      TransferKind::Directory => {
        let excluded = inherited_ignore || ignored(&rules, &absolute, true);
        scan.directory(
          root.directory()?,
          &stamp,
          &mut Vec::new(),
          &mut rules,
          excluded,
        )?;
      }
      TransferKind::File => {
        rules.extend(selection.rule(&root.dir)?);
        let name = absolute
          .file_name()
          .and_then(|p| p.to_str())
          .expect("validated source name");
        let row = scan.file(
          &absolute,
          name,
          name,
          stamp.clone(),
          inherited_ignore || ignored(&rules, &absolute, false),
        )?;
        scan.record(&[], row)?;
      }
    }
    root.dir.assert_current()?;
    if root.stat()?.as_ref() != Some(&stamp) {
      return Err(path::stale(&absolute));
    }
    let opened = TransferSourceResult::Opened {
      root_kind: kind,
      gitignore: selection.mode(),
      entries: scan.rows.len() as u32,
    };
    Ok((
      Self {
        root,
        stamp,
        rows: scan.rows,
        directories: scan.directories,
        file: None,
      },
      opened,
    ))
  }

  pub fn next(&mut self, check: &Check) -> Result<TransferSourceResult, ProtocolError> {
    if self.file.is_some() {
      return Err(sequence(
        "seal the active transfer file before pulling another entry",
      ));
    }
    let Some(Row { path, outcome }) = self.rows.pop_front() else {
      for (path, expected) in self.directories.drain(..) {
        check.assert()?;
        if Place::open(&path)?.stat()?.as_ref() != Some(&expected) {
          return Err(path::stale(&path));
        }
      }
      return Ok(TransferSourceResult::Done);
    };
    match outcome {
      Outcome::Directory => Ok(TransferSourceResult::Entry {
        entry: TransferEntry::Directory { path },
      }),
      Outcome::Skipped(reason) => Ok(TransferSourceResult::Skipped { path, reason }),
      Outcome::File(stamp) => {
        let mut absolute = self.root.path();
        absolute.extend(&path);
        let place = Place::open(&absolute)?;
        let file = place.read(&stamp)?;
        let bytes = stamp.bytes;
        let version = stamp.version();
        self.file = Some(Reading {
          absolute,
          place,
          file,
          stamp,
          offset: 0,
        });
        Ok(TransferSourceResult::Entry {
          entry: TransferEntry::File {
            path,
            bytes,
            version,
          },
        })
      }
    }
  }

  pub fn chunk(&mut self, offset: u64) -> Result<TransferSourceResult, ProtocolError> {
    let active = self
      .file
      .as_mut()
      .ok_or_else(|| sequence("no active transfer source file"))?;
    if offset != active.offset || offset == active.stamp.bytes {
      return Err(sequence(
        "transfer pull offset does not match the active file",
      ));
    }
    let size = (active.stamp.bytes - offset).min(TRANSFER_CHUNK_BYTES as u64) as usize;
    let mut bytes = vec![0; size];
    active
      .file
      .read_exact(&mut bytes)
      .map_err(|e| path::io_error(&active.absolute, "read transfer chunk", &e))?;
    if path::file_stamp(&active.file, &active.absolute)? != active.stamp {
      return Err(path::stale(&active.absolute));
    }
    active.offset += size as u64;
    Ok(TransferSourceResult::Chunk {
      chunk: TransferChunk {
        offset,
        base64: STANDARD.encode(bytes),
      },
    })
  }

  pub fn seal(&mut self) -> Result<TransferSourceResult, ProtocolError> {
    let active = self
      .file
      .take()
      .ok_or_else(|| sequence("no active transfer source file"))?;
    if active.offset != active.stamp.bytes {
      return Err(sequence("cannot seal an incomplete transfer source"));
    }
    active.place.dir.assert_current()?;
    if active.place.stat()?.as_ref() != Some(&active.stamp)
      || path::file_stamp(&active.file, &active.absolute)? != active.stamp
    {
      return Err(path::stale(&active.absolute));
    }
    Ok(TransferSourceResult::Sealed)
  }
}

struct Row {
  path: Vec<String>,
  outcome: Outcome,
}

enum Outcome {
  File(Stamp),
  Directory,
  Skipped(TransferSkip),
}

struct Scan<'a> {
  selection: &'a Selection,
  check: &'a Check,
  rows: VecDeque<Row>,
  directories: Vec<(PathBuf, Stamp)>,
  manifest_bytes: usize,
  pending_names: usize,
  pending_bytes: usize,
}

impl Scan<'_> {
  fn record(&mut self, parts: &[String], outcome: Outcome) -> Result<(), ProtocolError> {
    let path_bytes = parts.iter().map(|p| p.len() + 1).sum::<usize>();
    if parts.len() > MAX_DEPTH || path_bytes > TRANSFER_PATH_BYTES {
      return Err(limit(
        "source path exceeds the transfer manifest path limit",
      ));
    }
    self.manifest_bytes += path_bytes;
    if self.rows.len() + self.pending_names == MAX_ENTRIES
      || self.manifest_bytes + self.pending_bytes > MAX_MANIFEST_BYTES
    {
      return Err(limit("source tree exceeds the transfer manifest limit"));
    }
    self.rows.push_back(Row {
      path: parts.to_vec(),
      outcome,
    });
    Ok(())
  }

  fn file(
    &self,
    at: &Path,
    relative: &str,
    name: &str,
    stamp: Stamp,
    git_ignored: bool,
  ) -> Result<Outcome, ProtocolError> {
    if self.selection.exclude(relative, name) {
      Ok(Outcome::Skipped(TransferSkip::Excluded))
    } else if !self.selection.include(relative, name) {
      Ok(Outcome::Skipped(TransferSkip::NotIncluded))
    } else if git_ignored && !self.selection.tracked(at, false) {
      Ok(Outcome::Skipped(TransferSkip::Gitignore))
    } else if stamp.bytes > TRANSFER_MAX_POSITION {
      Err(limit(
        "source file is too large for an exact transfer position",
      ))
    } else {
      Ok(Outcome::File(stamp))
    }
  }

  fn directory(
    &mut self,
    dir: Arc<Directory>,
    version: &Stamp,
    parts: &mut Vec<String>,
    rules: &mut Vec<Gitignore>,
    git_ignored: bool,
  ) -> Result<bool, ProtocolError> {
    self.selection.reject_nested_repo(&dir)?;
    let row = self.rows.len();
    if git_ignored && !self.selection.tracked(dir.path(), true) {
      self.record(parts, Outcome::Skipped(TransferSkip::Gitignore))?;
      return Ok(false);
    }
    self.record(parts, Outcome::Directory)?;
    self.manifest_bytes += dir.path().as_os_str().len();
    if self.manifest_bytes + self.pending_bytes > MAX_MANIFEST_BYTES {
      return Err(limit("source tree exceeds the transfer manifest limit"));
    }
    self
      .directories
      .push((dir.path().to_owned(), version.clone()));
    let rule_count = rules.len();
    if !git_ignored {
      rules.extend(self.selection.rule(&dir)?);
    }
    let mut names = Vec::new();
    for entry in dir.entries()? {
      self.check.assert()?;
      let name = entry
        .map_err(|e| path::io_error(dir.path(), "list transfer directory", &e))?
        .file_name();
      self.pending_names += 1;
      self.pending_bytes += name.len();
      if self.pending_names + self.rows.len() > MAX_ENTRIES
        || self.pending_bytes + self.manifest_bytes > MAX_MANIFEST_BYTES
      {
        return Err(limit("source tree exceeds the transfer manifest limit"));
      }
      names.push(name);
    }
    names.sort_unstable();
    let mut selected = parts.is_empty()
      || (!git_ignored
        && self
          .selection
          .include(&parts.join("/"), parts.last().map_or("", String::as_str)));
    for name in names {
      self.check.assert()?;
      self.pending_names -= 1;
      self.pending_bytes -= name.len();
      let utf8 = name.to_str().is_some();
      parts.push(name.to_string_lossy().into_owned());
      selected |= self.visit_child(&dir, name, parts, rules, git_ignored, utf8)?;
      parts.pop();
    }
    rules.truncate(rule_count);
    if !selected {
      self.rows[row].outcome = Outcome::Skipped(if git_ignored {
        TransferSkip::Gitignore
      } else {
        TransferSkip::NotIncluded
      });
    }
    Ok(selected)
  }

  fn visit_child(
    &mut self,
    dir: &Arc<Directory>,
    name: OsString,
    parts: &mut Vec<String>,
    rules: &mut Vec<Gitignore>,
    git_ignored: bool,
    utf8: bool,
  ) -> Result<bool, ProtocolError> {
    let shown = parts.last().expect("child has a name");
    if let Some(reason) = (!utf8)
      .then_some(TransferSkip::NonUtf8Name)
      .or_else(|| path::reserved(shown))
    {
      self.record(parts, Outcome::Skipped(reason))?;
      return Ok(false);
    }
    path::validate_relative(parts)?;
    let relative = parts.join("/");
    if self.selection.exclude(&relative, shown) {
      self.record(parts, Outcome::Skipped(TransferSkip::Excluded))?;
      return Ok(false);
    }
    let place = Place::child(Arc::clone(dir), name);
    let at = place.path();
    let version = place.stat()?.ok_or_else(|| path::stale(&at))?;
    let outcome = match version.kind {
      Some(TransferKind::Directory) => {
        return self.directory(
          place.directory()?,
          &version,
          parts,
          rules,
          git_ignored || ignored(rules, &at, true),
        );
      }
      Some(TransferKind::File) => self.file(
        &at,
        &relative,
        shown,
        version,
        git_ignored || ignored(rules, &at, false),
      )?,
      None => Outcome::Skipped(TransferSkip::LinkOrSpecial),
    };
    let selected = matches!(outcome, Outcome::File(_));
    self.record(parts, outcome)?;
    Ok(selected)
  }
}
