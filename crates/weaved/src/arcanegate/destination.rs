use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom, Write as _};
use std::path::Path;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use sha2::{Digest, Sha256};
use sigil_protocol::error::{ProtocolError, REASON_ALREADY_EXISTS};
use sigil_protocol::rpc::transfer::{
  REASON_TRANSFER_PUBLICATION_UNKNOWN, TRANSFER_CHUNK_BYTES, TRANSFER_MAX_POSITION, TransferChunk,
  TransferDestinationResult, TransferEntry, TransferKind,
};
use uuid::Uuid;

use super::path::{self, Directory, Identity, Place, Stamp};
use super::source::Source;
use super::{Check, MAX_ENTRIES, MAX_MANIFEST_BYTES, limit, sequence};

pub(super) struct Destination {
  root: Place,
  initial: Option<Stamp>,
  kind: TransferKind,
  overwrite: bool,
  staged: Option<Box<Stage>>,
  directories: HashMap<Vec<String>, Identity>,
  seen: HashSet<Vec<String>>,
  identities: HashSet<Identity>,
  manifest_bytes: usize,
}

impl Destination {
  pub fn open(
    root: Place,
    kind: TransferKind,
    overwrite: bool,
    source: Option<&Source>,
  ) -> Result<Self, ProtocolError> {
    let at = root.path();
    let initial = root.stat()?;
    if let Some(source) = source {
      let from = source.root.path();
      if crate::fs::path::contains(&from, &at)
        || crate::fs::path::contains(&at, &from)
        || initial
          .as_ref()
          .is_some_and(|s| s.identity == source.stamp.identity)
        || source.stamp.kind == Some(TransferKind::Directory)
          && (under(&root, source.stamp.identity)?
            || initial
              .as_ref()
              .is_some_and(|s| s.kind == Some(TransferKind::Directory))
              && under(
                &source.root,
                initial.as_ref().expect("directory exists").identity,
              )?)
      {
        return Err(ProtocolError::precondition(
          "transfer_overlap",
          "source and destination refer to overlapping paths on this node",
        ));
      }
    }
    if let Some(current) = &initial {
      check_kind(&at, current, kind)?;
      if kind == TransferKind::File && !overwrite {
        return Err(exists(&at));
      }
    }
    Ok(Self {
      root,
      initial,
      kind,
      overwrite,
      staged: None,
      directories: HashMap::new(),
      seen: HashSet::new(),
      identities: HashSet::new(),
      manifest_bytes: 0,
    })
  }

  pub fn entry(
    &mut self,
    entry: TransferEntry,
    check: &Check,
  ) -> Result<TransferDestinationResult, ProtocolError> {
    if self.staged.is_some() {
      return Err(sequence(
        "publish the active stage before preparing the next entry",
      ));
    }
    let (parts, bytes) = match entry {
      TransferEntry::Directory { path } => (path, None),
      TransferEntry::File { path, bytes, .. } => (path, Some(bytes)),
    };
    if bytes.is_some_and(|size| size > TRANSFER_MAX_POSITION) {
      return Err(limit("file is too large for an exact transfer position"));
    }
    path::validate_relative(&parts)?;
    let kind = if bytes.is_some() {
      TransferKind::File
    } else {
      TransferKind::Directory
    };
    if parts.is_empty() && kind != self.kind
      || !parts.is_empty() && self.kind != TransferKind::Directory
    {
      return Err(sequence("transfer entry does not belong to this root kind"));
    }
    let place = self.place(&parts)?;
    let at = place.path();
    self.manifest_bytes += parts.iter().map(|p| p.len() + 1).sum::<usize>();
    if self.seen.len() == MAX_ENTRIES || self.manifest_bytes > MAX_MANIFEST_BYTES {
      return Err(limit(
        "destination tree exceeds the transfer manifest limit",
      ));
    }
    let normalized = if cfg!(windows) {
      parts.iter().map(|part| part.to_lowercase()).collect()
    } else {
      parts.clone()
    };
    if !self.seen.insert(normalized) {
      return Err(collision(&at));
    }
    // Compatible with ordinary fs.write/edit/delete and other transfers.
    // No serial lock is held across chunks or while syncing a stage.
    let _ordered = crate::fs::mutate::exclusive();
    check.assert()?;
    place.dir.assert_current()?;
    let existing = place.stat()?;
    let unchanged_root = match (&self.initial, &existing) {
      (Some(before), Some(now)) if kind == TransferKind::Directory => {
        before.identity == now.identity
      }
      (before, now) => before == now,
    };
    if parts.is_empty() && !unchanged_root {
      return Err(path::stale(&at));
    }
    if let Some(stamp) = &existing {
      if self.identities.contains(&stamp.identity) {
        return Err(collision(&at));
      }
      check_kind(&at, stamp, kind)?;
    }
    if let Some(bytes) = bytes {
      if existing.is_some() && !self.overwrite {
        return Err(exists(&at));
      }
      self.staged = Some(Box::new(Stage::new(place, bytes, existing)?));
      return Ok(TransferDestinationResult::Ready);
    }
    let created = existing.is_none();
    let identity = match existing {
      Some(current) => current.identity,
      None => {
        check.assert()?;
        place.create_directory()?;
        // Don't report a pre-publication failure after the directory landed.
        place
          .directory()
          .map_err(|_| {
            ProtocolError::upstream(
              REASON_TRANSFER_PUBLICATION_UNKNOWN,
              "directory creation returned but its identity could not be confirmed",
            )
          })?
          .identity()
      }
    };
    self.directories.insert(parts, identity);
    self.identities.insert(identity);
    Ok(TransferDestinationResult::Directory { created })
  }

  pub fn chunk(
    &mut self,
    chunk: TransferChunk,
  ) -> Result<TransferDestinationResult, ProtocolError> {
    let stage = self
      .staged
      .as_mut()
      .ok_or_else(|| sequence("no active transfer destination file"))?;
    if stage.sealed.is_some() || chunk.offset != stage.written {
      return Err(sequence(
        "transfer write offset does not match the active file",
      ));
    }
    let bytes = STANDARD
      .decode(chunk.base64)
      .map_err(|_| sequence("invalid transfer chunk encoding"))?;
    if bytes.len() as u64 > stage.bytes - stage.written {
      return Err(sequence("transfer chunk exceeds the declared file length"));
    }
    stage
      .file
      .write_all(&bytes)
      .map_err(|e| path::io_error(&stage.place.path(), "write transfer stage", &e))?;
    stage.received.update(&bytes);
    stage.written += bytes.len() as u64;
    Ok(TransferDestinationResult::Written {
      offset: stage.written,
    })
  }

  pub fn seal(&mut self, check: &Check) -> Result<TransferDestinationResult, ProtocolError> {
    let stage = self
      .staged
      .as_mut()
      .ok_or_else(|| sequence("no active transfer destination file"))?;
    if stage.bytes != stage.written || stage.sealed.is_some() {
      return Err(sequence(
        "only a complete, unsealed transfer stage can be sealed",
      ));
    }
    let at = stage.place.path();
    stage
      .file
      .sync_all()
      .map_err(|e| path::io_error(&at, "sync transfer stage", &e))?;
    check.assert()?;
    let stamp = path::file_stamp(&stage.file, &at)?;
    if stamp.identity != stage.identity || stamp.bytes != stage.bytes {
      return Err(path::stale(&at));
    }
    // Verify on the same open handle before asking the controller to authorize
    // publication. Publish rechecks this sealed stamp and the stage name.
    stage
      .file
      .seek(SeekFrom::Start(0))
      .map_err(|e| path::io_error(&at, "rewind transfer stage", &e))?;
    let mut verified = Sha256::new();
    let mut remaining = stage.bytes;
    let mut block = vec![0; stage.bytes.min(TRANSFER_CHUNK_BYTES as u64) as usize];
    while remaining != 0 {
      check.assert()?;
      let count = remaining.min(block.len() as u64) as usize;
      stage
        .file
        .read_exact(&mut block[..count])
        .map_err(|e| path::io_error(&at, "verify transfer stage", &e))?;
      verified.update(&block[..count]);
      remaining -= count as u64;
    }
    if verified.finalize() != std::mem::take(&mut stage.received).finalize()
      || path::file_stamp(&stage.file, &at)? != stamp
    {
      return Err(path::stale(&at));
    }
    stage.sealed = Some(stamp);
    Ok(TransferDestinationResult::Sealed)
  }

  pub fn publish(&mut self, check: &Check) -> Result<TransferDestinationResult, ProtocolError> {
    let mut stage = self
      .staged
      .take()
      .ok_or_else(|| sequence("no active transfer destination file"))?;
    let sealed = stage
      .sealed
      .as_ref()
      .ok_or_else(|| sequence("cannot publish an unsealed transfer stage"))?;
    let _ordered = crate::fs::mutate::exclusive();
    check.assert()?;
    stage.place.dir.assert_current()?;
    let at = stage.place.path();
    let current = stage.place.stat()?;
    if current != stage.initial {
      return Err(
        if stage.initial.is_none() && current.is_some() && !self.overwrite {
          exists(&at)
        } else {
          path::stale(&at)
        },
      );
    }
    if &path::file_stamp(&stage.file, &at)? != sealed
      || &stage.place.temp_stamp(&stage.name)? != sealed
    {
      return Err(path::stale(&at));
    }
    check.assert()?;
    let replace = current.is_some();
    stage.renamed = stage.place.publish(&stage.name, replace)?;
    self.identities.insert(stage.identity);
    Ok(TransferDestinationResult::Published)
  }

  fn place(&self, parts: &[String]) -> Result<Place, ProtocolError> {
    let Some((name, ancestors)) = parts.split_last() else {
      return Place::open(&self.root.path()).and_then(|place| {
        if place.dir.identity() == self.root.dir.identity() {
          Ok(place)
        } else {
          Err(path::stale(&place.path()))
        }
      });
    };
    let mut directory = self.root.directory()?;
    self.check_directory(&[], &directory)?;
    for (index, ancestor) in ancestors.iter().enumerate() {
      directory = directory.child(OsStr::new(ancestor))?;
      self.check_directory(&ancestors[..=index], &directory)?;
    }
    Ok(Place::child(directory, OsString::from(name.as_str())))
  }

  fn check_directory(
    &self,
    parts: &[String],
    directory: &Arc<Directory>,
  ) -> Result<(), ProtocolError> {
    let expected = self
      .directories
      .get(parts)
      .ok_or_else(|| sequence("transfer entry precedes its parent directory"))?;
    if *expected != directory.identity() {
      return Err(path::stale(directory.path()));
    }
    Ok(())
  }
}

struct Stage {
  place: Place,
  initial: Option<Stamp>,
  name: String,
  file: File,
  identity: Identity,
  bytes: u64,
  written: u64,
  received: Sha256,
  sealed: Option<Stamp>,
  renamed: bool,
}

impl Stage {
  fn new(place: Place, bytes: u64, initial: Option<Stamp>) -> Result<Self, ProtocolError> {
    let name = format!("{}{}.tmp", path::TEMP_PREFIX, Uuid::new_v4());
    let file = place.temp_file(&name)?;
    let identity = match path::file_stamp(&file, &place.path()) {
      Ok(stamp) => stamp.identity,
      Err(error) => {
        drop(file);
        place.remove_temp(&name);
        return Err(error);
      }
    };
    Ok(Self {
      place,
      initial,
      name,
      file,
      identity,
      bytes,
      written: 0,
      received: Sha256::new(),
      sealed: None,
      renamed: false,
    })
  }
}

impl Drop for Stage {
  fn drop(&mut self) {
    if !self.renamed
      && self
        .place
        .temp_stamp(&self.name)
        .is_ok_and(|stamp| stamp.identity == self.identity)
    {
      self.place.remove_temp(&self.name);
    }
  }
}

fn under(place: &Place, identity: Identity) -> Result<bool, ProtocolError> {
  // Bind mounts and case/short-name aliases can obscure a common physical
  // ancestor even though neither root traversed a symbolic link.
  if place.dir.identity() == identity {
    return Ok(true);
  }
  for parent in place.dir.path().ancestors().skip(1) {
    if Directory::open(parent)?.identity() == identity {
      return Ok(true);
    }
  }
  Ok(false)
}

fn check_kind(at: &Path, current: &Stamp, expected: TransferKind) -> Result<(), ProtocolError> {
  if current.kind != Some(expected) {
    return Err(ProtocolError::precondition(
      "transfer_type_conflict",
      format!(
        "destination is not an ordinary {expected:?}: {}",
        crate::fs::path::display(at)
      ),
    ));
  }
  Ok(())
}

fn collision(at: &Path) -> ProtocolError {
  ProtocolError::precondition(
    "transfer_name_collision",
    format!(
      "multiple source entries name destination {}",
      crate::fs::path::display(at)
    ),
  )
}

fn exists(at: &Path) -> ProtocolError {
  ProtocolError::precondition(
    REASON_ALREADY_EXISTS,
    format!(
      "transfer destination already exists: {}",
      crate::fs::path::display(at)
    ),
  )
}
