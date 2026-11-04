//! `fs.write` and `fs.edit`: whole-file replacement through an atomic rename.
//!
//! Four rules shape this module:
//!
//! * **Serialized.** Every mutation holds one process-wide lock, so "observe,
//!   write, recheck, rename" is a single critical section. Two callers holding
//!   the same version would otherwise both pass the guard and the later rename
//!   would silently discard the earlier result.
//! * **Policy before I/O.** The path is syntax-checked, canonicalized (which
//!   follows symlinks) and checked against `deny_roots` before a temp file
//!   exists. A path that does not exist yet is resolved through its canonical
//!   parent, which is what the policy check applies to.
//! * **Atomic.** The new bytes go to a `create_new` temp file in the target's
//!   own directory, are written, given the mode of the file they replace, and
//!   synced; only then is the precondition checked once more and the temp file
//!   renamed over the target. A reader therefore sees the old file or the new
//!   one, and a failure at any step removes the temp file and leaves the target
//!   untouched.
//! * **Byte exact.** Content is written as given: no newline translation, no
//!   re-encoding, no trailing newline. `before` and `after` are the whole file,
//!   because a partial result would make the caller's next edit guess.
//!
//! A target whose bytes are not UTF-8 text has no representable `before`, so
//! overwriting it blindly is refused instead of reporting a lossy diff.
//!
//! `approval` is the one exception to the protected-surface rule: when the caller
//! supplies the request id of an approval the plugin already obtained, the
//! protection refusal is skipped — grant roots and deny roots are not. The node
//! cannot verify that decision; see [`FsWriteParams::approval`].

use std::fs::{File, Metadata, OpenOptions};
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde_json::json;
use sigil_protocol::{
    ErrorCode, FsEditParams, FsEditResult, FsWriteParams, FsWriteResult, Precondition,
    ProtocolError, REASON_ALREADY_EXISTS, REASON_STALE_VERSION, WriteOperation,
};

use super::delete::MAX_APPROVAL_CHARS;
use super::path::{self, DenyRoots};
use super::{ensure_allowed, invalid_param, not_a_file, not_utf8};
use crate::protect::ensure_mutable;

/// How far a chain of dangling symlinks is followed before it is called a loop.
const MAX_SYMLINK_DEPTH: u32 = 32;

/// Attempts to name an unused temp file beside the target.
const TEMP_ATTEMPTS: usize = 8;

/// The one lock every mutation holds. Mutations are rare, blocking, and already
/// run on the blocking pool, so a plain mutex is the whole coordination story.
static MUTATIONS: Mutex<()> = Mutex::new(());

/// A held mutation slot.
///
/// Holding one means no other mutation of this process can start. A caller that
/// must keep one further effect in the same order as the bytes it writes takes the
/// slot around both: it writes through [`write_ordered`]/[`edit_ordered`] and
/// performs that effect before the slot is released. The language-server sync is
/// the one such caller — a document version queued for a server has to arrive in
/// the order the versions landed on disk.
pub(crate) struct Exclusive {
    _guard: MutexGuard<'static, ()>,
}

/// Take the one mutation slot.
pub(crate) fn exclusive() -> Exclusive {
    Exclusive {
        _guard: serialize(),
    }
}

/// `fs.write` with the slot taken here, for a caller with no second effect to
/// order against it.
#[cfg(test)]
pub fn write(params: &FsWriteParams, deny: &DenyRoots) -> Result<FsWriteResult, ProtocolError> {
    let ordered = exclusive();
    write_ordered(params, deny, &ordered)
}

/// `fs.write` for a caller that already holds the mutation slot.
pub(crate) fn write_ordered(
    params: &FsWriteParams,
    deny: &DenyRoots,
    _ordered: &Exclusive,
) -> Result<FsWriteResult, ProtocolError> {
    let approval = checked_approval(&params.path, params.approval.as_deref())?;
    let check_protection = approval.is_none();

    let requested = path::validate(&params.path)?;
    let guard = Guard::of(params.precondition.as_ref());
    let target = resolve(&requested, deny, MAX_SYMLINK_DEPTH, check_protection)?;
    guard.observe(&target)?;
    let display = path::display(&target.path);

    let before = match &target.existing {
        Some(_) => Some(read_text(&target.path, &display)?),
        None => None,
    };
    let operation = if target.existing.is_some() {
        WriteOperation::Updated
    } else {
        WriteOperation::Created
    };

    let after = params.content.clone();
    let version = replace(&target, after.as_bytes(), &guard)?;
    Ok(FsWriteResult {
        path: display,
        operation,
        version,
        before,
        after,
        // The caller that owns the workspace registry fills these in, and the
        // caller that holds the mutation slot also owns the formatting pass.
        workspace: None,
        lsp: Vec::new(),
        format: None,
        approved_by: approval.map(str::to_string),
    })
}

/// `fs.edit` with the slot taken here, for a caller with no second effect to order
/// against it.
#[cfg(test)]
pub fn edit(params: &FsEditParams, deny: &DenyRoots) -> Result<FsEditResult, ProtocolError> {
    let ordered = exclusive();
    edit_ordered(params, deny, &ordered)
}

/// `fs.edit` for a caller that already holds the mutation slot.
pub(crate) fn edit_ordered(
    params: &FsEditParams,
    deny: &DenyRoots,
    _ordered: &Exclusive,
) -> Result<FsEditResult, ProtocolError> {
    // Request defects, never filesystem outcomes, and all of them are checked
    // before the path is even looked at.
    let approval = checked_approval(&params.path, params.approval.as_deref())?;
    let check_protection = approval.is_none();
    if params.old_string.is_empty() {
        return Err(invalid_param("fs.edit", "old_string", "must not be empty"));
    }
    if params.old_string == params.new_string {
        return Err(invalid_param(
            "fs.edit",
            "new_string",
            "must differ from old_string",
        ));
    }

    let requested = path::validate(&params.path)?;
    let guard = Guard::of(params.precondition.as_ref());
    let target = resolve(&requested, deny, MAX_SYMLINK_DEPTH, check_protection)?;
    guard.observe(&target)?;
    let display = path::display(&target.path);

    if target.existing.is_none() {
        // The guard may be satisfied, but there is nothing to edit: creating the
        // file is `fs.write`'s job, and guessing the content is not this
        // operation's.
        return Err(path::not_found(&[display]));
    }

    let before = read_text(&target.path, &display)?;
    let occurrences = before.matches(params.old_string.as_str()).count();
    if occurrences == 0 {
        return Err(no_match(&display, &params.old_string));
    }
    if occurrences > 1 && !params.replace_all {
        return Err(ambiguous(&display, &params.old_string, occurrences));
    }
    let (after, replacements) = if params.replace_all {
        (
            before.replace(params.old_string.as_str(), params.new_string.as_str()),
            occurrences as u64,
        )
    } else {
        (
            before.replacen(params.old_string.as_str(), params.new_string.as_str(), 1),
            1,
        )
    };

    let version = replace(&target, after.as_bytes(), &guard)?;
    Ok(FsEditResult {
        path: display,
        version,
        replacements,
        before,
        after,
        // The caller that owns the workspace registry fills these in, and the
        // caller that holds the mutation slot also owns the formatting pass.
        workspace: None,
        lsp: Vec::new(),
        format: None,
        approved_by: approval.map(str::to_string),
    })
}

/// The request id this call carried, after checking it is a plausible one.
///
/// An approval is opaque to the node, so only its transport-level shape is
/// checked: it is a non-empty string of at most [`MAX_APPROVAL_CHARS`] characters
/// with no NUL. Anything else is a broken request (`path_invalid` with
/// `illegal_on_target`), not a filesystem outcome. `fs.delete` applies the same
/// rule to the same field.
fn checked_approval<'a>(
    raw: &str,
    approval: Option<&'a str>,
) -> Result<Option<&'a str>, ProtocolError> {
    let Some(value) = approval else {
        return Ok(None);
    };
    if !value.is_empty() && !value.contains('\0') && value.chars().count() <= MAX_APPROVAL_CHARS {
        return Ok(Some(value));
    }
    let display = path::display(Path::new(raw));
    Err(path::invalid(
        format!("{display}: approval must be 1 to {MAX_APPROVAL_CHARS} characters with no NUL"),
        json!({
            "reason": path::REASON_ILLEGAL_ON_TARGET,
            "detail": "approval",
            "path": display,
        }),
    ))
}

/// The one mutation lock, recovered if a panicking test or bug poisoned it.
fn serialize() -> MutexGuard<'static, ()> {
    MUTATIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// One resolved mutation target.
struct Target {
    /// Canonical path the rename lands on: the file itself, never the symlink
    /// that named it.
    path: PathBuf,
    /// Metadata observed before the mutation; `None` means "does not exist yet".
    existing: Option<Metadata>,
}

/// Resolve what a mutation would touch, without touching it.
///
/// An existing path is canonicalized, which follows symlinks, so the policy
/// check and the rename both apply to the file the caller meant. A path that
/// does not exist is resolved through its canonical parent, and only then is
/// the file name appended.
///
/// `check_protection` is what a valid `approval` turns off: the protected
/// surface is skipped, while the request's grant roots and the configured deny
/// roots are applied either way.
fn resolve(
    raw: &Path,
    deny: &DenyRoots,
    depth: u32,
    check_protection: bool,
) -> Result<Target, ProtocolError> {
    let display = path::display(raw);
    if check_protection {
        ensure_mutable(raw)?;
    }
    match std::fs::canonicalize(raw) {
        Ok(canonical) => {
            let display = path::display(&canonical);
            ensure_allowed(&canonical, deny)?;
            if check_protection {
                ensure_mutable(&canonical)?;
            }
            let metadata = std::fs::metadata(&canonical)
                .map_err(|error| path::from_io(&display, "stat", &error))?;
            if metadata.is_dir() {
                return Err(not_a_file(&display, "directory"));
            }
            if !metadata.is_file() {
                return Err(not_a_file(&display, "special"));
            }
            Ok(Target {
                path: canonical,
                existing: Some(metadata),
            })
        }
        Err(error) if path::is_missing(&error) => {
            absent(raw, &display, deny, depth, check_protection)
        }
        Err(error) => Err(path::from_io(&display, "resolve", &error)),
    }
}

/// Resolve a path that does not exist yet.
fn absent(
    raw: &Path,
    display: &str,
    deny: &DenyRoots,
    depth: u32,
    check_protection: bool,
) -> Result<Target, ProtocolError> {
    // A dangling symlink is not an absent path: the entry exists, and a rename
    // would replace the link instead of creating the file it names. Opening the
    // path would create the link's target, so follow the link (bounded).
    match std::fs::symlink_metadata(raw) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            if depth == 0 {
                return Err(path::invalid(
                    format!("{display} nests too many symlinks"),
                    json!({
                        "reason": path::REASON_ILLEGAL_ON_TARGET,
                        "detail": "symlink_loop",
                        "path": display,
                    }),
                ));
            }
            let link = std::fs::read_link(raw)
                .map_err(|error| path::from_io(display, "read link", &error))?;
            let resolved = match raw.parent() {
                Some(parent) if !link.is_absolute() => parent.join(link),
                _ => link,
            };
            return resolve(&resolved, deny, depth - 1, check_protection);
        }
        // An entry that exists yet does not canonicalize is a vanishing path,
        // not a place to create: renaming on top of it would destroy an
        // observation the caller never saw.
        Ok(_) => return Err(path::not_found(&[display.to_string()])),
        Err(_) => {}
    }

    let name = file_name(raw, display)?;
    let parent = raw.parent().ok_or_else(|| {
        path::invalid(
            format!("{display} does not name a file inside a directory"),
            json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": display }),
        )
    })?;
    let parent_display = path::display(parent);
    let canonical_parent = std::fs::canonicalize(parent)
        .map_err(|error| path::from_io(&parent_display, "resolve", &error))?;
    let parent_display = path::display(&canonical_parent);
    ensure_allowed(&canonical_parent, deny)?;
    let target = canonical_parent.join(name);
    if check_protection {
        ensure_mutable(&target)?;
    }
    let metadata = std::fs::metadata(&canonical_parent)
        .map_err(|error| path::from_io(&parent_display, "stat", &error))?;
    if !metadata.is_dir() {
        return Err(path::invalid(
            format!("{parent_display} is not a directory"),
            json!({
                "reason": path::REASON_NOT_A_DIRECTORY,
                "detail": "not_a_directory",
                "path": parent_display,
            }),
        ));
    }

    Ok(Target {
        path: target,
        existing: None,
    })
}

/// The single component a path being created must end with. `..` and the root
/// name no file, and a trailing separator names a directory.
fn file_name<'a>(raw: &'a Path, display: &str) -> Result<&'a std::ffi::OsStr, ProtocolError> {
    raw.file_name().ok_or_else(|| {
        path::invalid(
            format!("{display} does not name a file"),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": "no_file_name",
                "path": display,
            }),
        )
    })
}

/// What a mutation promised about the target, checked before and after the new
/// bytes are written.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Guard {
    /// No promise: replace what is there.
    None,
    /// The target must not exist yet.
    Absent,
    /// The target must still be at exactly this version.
    Version(String),
}

impl Guard {
    fn of(precondition: Option<&Precondition>) -> Self {
        match precondition {
            None => Self::None,
            Some(Precondition::Absent) => Self::Absent,
            Some(Precondition::Version { version }) => Self::Version(version.clone()),
        }
    }

    /// Check the guard against the observation the mutation is built on. A
    /// version guard fails identically whether the target changed or vanished:
    /// both mean the caller's observation no longer describes the file.
    fn observe(&self, target: &Target) -> Result<(), ProtocolError> {
        let display = path::display(&target.path);
        match (self, &target.existing) {
            (Self::None, _) => Ok(()),
            (Self::Absent, None) => Ok(()),
            (Self::Absent, Some(_)) => Err(already_exists(&display)),
            (Self::Version(wanted), None) => Err(stale_version(&display, wanted, None)),
            (Self::Version(wanted), Some(metadata)) => {
                let observed = path::version(metadata);
                if observed == *wanted {
                    Ok(())
                } else {
                    Err(stale_version(&display, wanted, Some(&observed)))
                }
            }
        }
    }

    /// Check the guard again against the live target, with the new bytes already
    /// on disk: a change made while this mutation was writing stops the rename
    /// instead of being overwritten.
    fn recheck(&self, target: &Target) -> Result<(), ProtocolError> {
        let display = path::display(&target.path);
        match self {
            Self::None => Ok(()),
            Self::Absent => match std::fs::symlink_metadata(&target.path) {
                Err(error) if path::is_missing(&error) => Ok(()),
                Err(error) => Err(path::from_io(&display, "stat", &error)),
                Ok(_) => Err(already_exists(&display)),
            },
            Self::Version(wanted) => match std::fs::metadata(&target.path) {
                Err(error) if path::is_missing(&error) => {
                    Err(stale_version(&display, wanted, None))
                }
                Err(error) => Err(path::from_io(&display, "stat", &error)),
                Ok(metadata) => {
                    let observed = path::version(&metadata);
                    if observed == *wanted {
                        Ok(())
                    } else {
                        Err(stale_version(&display, wanted, Some(&observed)))
                    }
                }
            },
        }
    }
}

/// Replace the target with `bytes` atomically, then report the version the file
/// has afterwards.
fn replace(target: &Target, bytes: &[u8], guard: &Guard) -> Result<String, ProtocolError> {
    let display = path::display(&target.path);
    let Some(dir) = target.path.parent() else {
        return Err(path::invalid(
            format!("{display} does not name a file inside a directory"),
            json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": display }),
        ));
    };

    let mut temp = create_temp(dir, &display)?;
    {
        let file = temp.file();
        file.write_all(bytes)
            .map_err(|error| path::from_io(&display, "write", &error))?;
        if let Some(existing) = &target.existing {
            // A replacement keeps the mode of the file it replaces; a new file
            // keeps whatever the umask gave the temp file.
            file.set_permissions(existing.permissions())
                .map_err(|error| path::from_io(&display, "set permissions", &error))?;
        }
        // Durability before visibility: the rename must not expose bytes the
        // disk has not accepted.
        file.sync_all()
            .map_err(|error| path::from_io(&display, "sync", &error))?;
    }
    // Windows cannot rename (or delete) a file it still holds open, so the
    // handle is closed before the recheck and the rename.
    temp.close();

    guard.recheck(target)?;
    std::fs::rename(temp.path(), &target.path)
        .map_err(|error| path::from_io(&display, "rename", &error))?;
    temp.consumed();

    let metadata =
        std::fs::metadata(&target.path).map_err(|error| path::from_io(&display, "stat", &error))?;
    Ok(path::version(&metadata))
}

/// A temp file in the target's own directory, removed unless the rename took it.
///
/// Same directory matters twice: a rename is only atomic within one filesystem,
/// and the temp file must inherit the target directory's ownership rules. The
/// struct owns the handle as well as the name so cleanup can always close the
/// file before removing it — Windows refuses both operations otherwise.
struct Temp {
    file: Option<File>,
    path: Option<PathBuf>,
}

impl Temp {
    fn file(&mut self) -> &mut File {
        self.file.as_mut().expect("the handle exists until closed")
    }

    fn path(&self) -> &Path {
        self.path
            .as_deref()
            .expect("temp path exists until the rename")
    }

    /// Close the handle, keeping the file in place for the rename.
    fn close(&mut self) {
        self.file = None;
    }

    /// The rename moved the temp file: there is nothing left to clean up.
    fn consumed(mut self) {
        self.path = None;
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        self.file = None;
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Create a fresh temp file beside the target. `create_new` is the point: a
/// name that already exists is never reused or truncated.
fn create_temp(dir: &Path, display: &str) -> Result<Temp, ProtocolError> {
    for _ in 0..TEMP_ATTEMPTS {
        let candidate = dir.join(format!(".weaved-{}.tmp", uuid::Uuid::new_v4().simple()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                return Ok(Temp {
                    file: Some(file),
                    path: Some(candidate),
                });
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(path::from_io(display, "create temp file", &error)),
        }
    }
    Err(ProtocolError::upstream(
        "temp_unavailable",
        format!("cannot allocate a temp file beside {display}"),
    ))
}

/// Read a whole file as UTF-8 text. Everything a mutation reports about the old
/// content comes through here, so "not text" is one error, not several.
fn read_text(path: &Path, display: &str) -> Result<String, ProtocolError> {
    let bytes = std::fs::read(path).map_err(|error| path::from_io(display, "read", &error))?;
    String::from_utf8(bytes).map_err(|error| {
        let valid = error.utf8_error().valid_up_to();
        let line = 1 + error.as_bytes()[..valid]
            .iter()
            .filter(|byte| **byte == b'\n')
            .count() as u64;
        not_utf8(display, valid as u64, line)
    })
}

fn already_exists(display: &str) -> ProtocolError {
    ProtocolError::precondition(REASON_ALREADY_EXISTS, format!("{display} already exists"))
        .with_data(json!({ "reason": REASON_ALREADY_EXISTS, "path": display }))
}

fn stale_version(display: &str, wanted: &str, observed: Option<&str>) -> ProtocolError {
    let message = match observed {
        Some(_) => format!("{display} is not at the version the precondition requires"),
        None => format!("{display} no longer exists"),
    };
    let mut data = json!({
        "reason": REASON_STALE_VERSION,
        "path": display,
        "expected_version": wanted,
    });
    if let Some(observed) = observed {
        data["observed_version"] = json!(observed);
    }
    ProtocolError::precondition(REASON_STALE_VERSION, message).with_data(data)
}

fn no_match(display: &str, old_string: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::EditNoMatch,
        format!("{display} does not contain the text to replace"),
    )
    .with_data(json!({
        "reason": "edit_no_match",
        "path": display,
        "old_string_bytes": old_string.len(),
    }))
}

fn ambiguous(display: &str, old_string: &str, occurrences: usize) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::EditAmbiguous,
        format!("{display} contains {occurrences} occurrences of the text to replace"),
    )
    .with_data(json!({
        "reason": "edit_ambiguous",
        "path": display,
        "matches": occurrences,
        "old_string_bytes": old_string.len(),
    }))
}

#[cfg(test)]
mod tests {
    use sigil_protocol::FsReadParams;

    use crate::test_support::temp_dir;

    use super::*;

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    /// The canonical spelling weaved reports, which differs from the requested
    /// spelling on a platform whose temp directory is itself a symlink.
    fn canonical(path: &Path) -> String {
        path::display(&std::fs::canonicalize(path).expect("canonical path"))
    }

    fn bytes(path: &Path) -> Vec<u8> {
        std::fs::read(path).expect("read file")
    }

    /// Every entry name in a directory, sorted: a leftover temp file shows up.
    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        names.sort();
        names
    }

    fn file(label: &str, content: &[u8]) -> (PathBuf, PathBuf) {
        let dir = temp_dir(label);
        let path = dir.join("a.ts");
        std::fs::write(&path, content).expect("write sample");
        (dir, path)
    }

    fn version_of(path: &Path) -> String {
        crate::fs::stat(
            &sigil_protocol::FsStatParams {
                path: text(path),
                workspace: None,
            },
            &DenyRoots::default(),
        )
        .expect("stat")
        .version
    }

    fn write_params(path: &Path, content: &str) -> FsWriteParams {
        FsWriteParams {
            path: text(path),
            content: content.to_string(),
            precondition: None,
            workspace: None,
            format: None,
            approval: None,
        }
    }

    fn edit_params(path: &Path, old: &str, new: &str, replace_all: bool) -> FsEditParams {
        FsEditParams {
            path: text(path),
            old_string: old.to_string(),
            new_string: new.to_string(),
            replace_all,
            precondition: None,
            workspace: None,
            format: None,
            approval: None,
        }
    }

    fn failure<T>(result: Result<T, ProtocolError>, code: &str) -> ProtocolError {
        let error = match result {
            Ok(_) => panic!("the operation must fail with {code}"),
            Err(error) => error,
        };
        assert_eq!(error.code.as_str(), code, "{error:?}");
        error
    }

    fn data(error: &ProtocolError) -> &serde_json::Value {
        error.data.as_ref().expect("structured data")
    }

    // ---- fs.write -------------------------------------------------------

    /// A protected target is refused through the real mutation path, before
    /// anything is opened, with the frozen refusal shape rather than a
    /// filesystem error.
    fn refusal<T>(result: Result<T, ProtocolError>, path: &Path) {
        let error = failure(result, "path_denied");
        assert_eq!(data(&error)["reason"], "protected_config", "{error:?}");
        assert_eq!(error.data.as_ref().unwrap()["path"], path::display(path));
    }

    fn refused_write(path: &Path) -> Result<FsWriteResult, ProtocolError> {
        write(&write_params(path, "hijacked"), &DenyRoots::default())
    }

    fn refused_edit(path: &Path) -> Result<FsEditResult, ProtocolError> {
        edit(
            &edit_params(path, "original", "hijacked", false),
            &DenyRoots::default(),
        )
    }

    #[test]
    fn every_protected_name_is_refused_through_fs_write_and_fs_edit() {
        let dir = temp_dir("mutate-protected-names");
        let skill = dir.join(".agents/skills/review/SKILL.md");
        std::fs::create_dir_all(skill.parent().unwrap()).expect("skills dir");
        for path in [".weaved.toml", ".mcp.json", ".lsp.json", "AGENTS.md"]
            .map(|name| dir.join(name))
            .into_iter()
            .chain([skill.clone()])
        {
            std::fs::write(&path, "original\n").expect("seed");
            refusal(refused_write(&path), &path);
            refusal(refused_edit(&path), &path);
            assert_eq!(bytes(&path), b"original\n".to_vec(), "{path:?} unchanged");
        }
        assert_eq!(
            entries(&dir),
            vec![
                ".agents",
                ".lsp.json",
                ".mcp.json",
                ".weaved.toml",
                "AGENTS.md"
            ],
            "a refused mutation must leave no temp file"
        );
    }

    #[test]
    fn an_absent_protected_name_cannot_be_created_by_fs_write() {
        let dir = temp_dir("mutate-protected-absent");
        for name in [".mcp.json", ".lsp.json", "AGENTS.md"] {
            let path = dir.join(name);
            refusal(refused_write(&path), &path);
            assert!(!path.exists(), "{name} must not come into existence");
        }
        assert!(entries(&dir).is_empty(), "{:?}", entries(&dir));
    }

    #[test]
    fn an_ordinary_path_through_the_same_path_is_mutable() {
        let dir = temp_dir("mutate-ordinary");
        let path = dir.join("a.txt");
        write(&write_params(&path, "original"), &DenyRoots::default()).expect("create");
        edit(
            &edit_params(&path, "original", "changed", false),
            &DenyRoots::default(),
        )
        .expect("edit an ordinary file");
        assert_eq!(bytes(&path), b"changed".to_vec());
    }

    #[test]
    fn write_creates_a_file_with_exact_bytes() {
        let dir = temp_dir("write-create");
        let path = dir.join("a.ts");

        let result =
            write(&write_params(&path, "hi\r\nthere"), &DenyRoots::default()).expect("create");

        assert_eq!(result.operation, WriteOperation::Created);
        assert_eq!(result.before, None);
        assert_eq!(result.after, "hi\r\nthere");
        assert_eq!(result.path, canonical(&path));
        assert!(result.version.starts_with("v1-"));
        assert_eq!(result.version, version_of(&path));
        assert_eq!(bytes(&path), b"hi\r\nthere".to_vec());
        assert_eq!(
            entries(&dir),
            vec!["a.ts"],
            "the temp file must not survive"
        );
    }

    #[test]
    fn write_updates_a_file_and_reports_the_previous_content() {
        let (_dir, path) = file("write-update", b"old\n");
        let before_version = version_of(&path);

        let result = write(&write_params(&path, "new\n"), &DenyRoots::default()).expect("update");

        assert_eq!(result.operation, WriteOperation::Updated);
        assert_eq!(result.before.as_deref(), Some("old\n"));
        assert_eq!(result.after, "new\n");
        assert_ne!(
            result.version, before_version,
            "the version must describe the file after the write"
        );
        assert_eq!(result.version, version_of(&path));
        assert_eq!(bytes(&path), b"new\n".to_vec());
    }

    #[test]
    fn write_writes_an_empty_file_without_a_newline() {
        let dir = temp_dir("write-empty");
        let path = dir.join("empty.ts");

        let result = write(&write_params(&path, ""), &DenyRoots::default()).expect("create");

        assert_eq!(result.operation, WriteOperation::Created);
        assert_eq!(result.before, None);
        assert_eq!(result.after, "");
        assert!(bytes(&path).is_empty(), "content must be written verbatim");
    }

    #[test]
    fn write_keeps_multibyte_text_and_missing_final_newlines() {
        let (_dir, path) = file("write-utf8", b"old\n");
        let content = "第一行\r\n第二行 without newline";

        write(&write_params(&path, content), &DenyRoots::default()).expect("update");

        assert_eq!(bytes(&path), content.as_bytes().to_vec());
    }

    #[test]
    fn an_absent_guard_refuses_an_existing_file_and_writes_nothing() {
        let (dir, path) = file("write-absent-exists", b"keep\n");
        let mut params = write_params(&path, "clobber\n");
        params.precondition = Some(Precondition::Absent);

        let error = failure(write(&params, &DenyRoots::default()), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
        assert_eq!(data(&error)["path"], canonical(&path).as_str());
        assert_eq!(bytes(&path), b"keep\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn an_absent_guard_creates_a_missing_file() {
        let dir = temp_dir("write-absent-create");
        let path = dir.join("a.ts");
        let mut params = write_params(&path, "new\n");
        params.precondition = Some(Precondition::Absent);

        let result = write(&params, &DenyRoots::default()).expect("create");

        assert_eq!(result.operation, WriteOperation::Created);
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "new\n");
    }

    #[test]
    fn a_version_guard_accepts_the_current_version() {
        let (_dir, path) = file("write-version-ok", b"old\n");
        let mut params = write_params(&path, "new\n");
        params.precondition = Some(Precondition::Version {
            version: version_of(&path),
        });

        let result = write(&params, &DenyRoots::default()).expect("guard matches");

        assert_eq!(result.operation, WriteOperation::Updated);
        assert_eq!(result.before.as_deref(), Some("old\n"));
        assert_eq!(bytes(&path), b"new\n".to_vec());
    }

    #[test]
    fn a_version_guard_refuses_a_stale_target_and_leaves_it_alone() {
        let (dir, path) = file("write-version-stale", b"old\n");
        let stale = version_of(&path);
        std::fs::write(&path, "intruder\n").expect("external write");
        let mut params = write_params(&path, "new\n");
        params.precondition = Some(Precondition::Version { version: stale });

        let error = failure(write(&params, &DenyRoots::default()), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
        assert!(data(&error)["observed_version"].is_string());
        assert_eq!(bytes(&path), b"intruder\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn a_version_guard_on_a_missing_target_is_stale() {
        let dir = temp_dir("write-version-missing");
        let path = dir.join("a.ts");
        let mut params = write_params(&path, "new\n");
        params.precondition = Some(Precondition::Version {
            version: "v1-0-0-0-0".to_string(),
        });

        let error = failure(write(&params, &DenyRoots::default()), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
        assert!(!path.exists(), "a failed guard must not create the file");
        assert!(entries(&dir).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_replacement_keeps_the_mode_of_the_file_it_replaces() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, path) = file("write-mode", b"old\n");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).expect("chmod");

        write(&write_params(&path, "new\n"), &DenyRoots::default()).expect("update");

        let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o640, "the replacement must keep the original mode");
    }

    #[cfg(unix)]
    #[test]
    fn a_write_through_a_symlink_replaces_its_target() {
        let dir = temp_dir("write-symlink");
        let real = dir.join("real.ts");
        std::fs::write(&real, "old\n").expect("write");
        let link = dir.join("link.ts");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");

        let result = write(&write_params(&link, "new\n"), &DenyRoots::default()).expect("write");

        assert_eq!(result.path, canonical(&real));
        assert_eq!(bytes(&real), b"new\n".to_vec());
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("link")
                .file_type()
                .is_symlink(),
            "the link itself must survive"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_write_through_a_dangling_symlink_creates_the_link_target() {
        let dir = temp_dir("write-dangling");
        let real = dir.join("real.ts");
        let link = dir.join("link.ts");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");

        let result = write(&write_params(&link, "new\n"), &DenyRoots::default()).expect("create");

        assert_eq!(result.operation, WriteOperation::Created);
        assert_eq!(result.path, canonical(&real));
        assert_eq!(bytes(&real), b"new\n".to_vec());
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("link")
                .file_type()
                .is_symlink()
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_dangling_symlink_chain_resolves_to_its_missing_name() {
        let dir = temp_dir("write-symlink-chain");
        let first = dir.join("l0.ts");
        let second = dir.join("l1.ts");
        let real = dir.join("real.ts");
        std::os::unix::fs::symlink(&second, &first).expect("symlink");
        std::os::unix::fs::symlink(&real, &second).expect("symlink");

        let result = write(&write_params(&first, "new\n"), &DenyRoots::default()).expect("create");

        assert_eq!(result.operation, WriteOperation::Created);
        assert_eq!(result.path, canonical(&real));
        assert_eq!(bytes(&real), b"new\n".to_vec());
        assert!(
            std::fs::symlink_metadata(&first)
                .expect("link")
                .file_type()
                .is_symlink(),
            "the chain must be followed, not replaced"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_chain_past_the_depth_cap_is_refused() {
        let dir = temp_dir("write-symlink-depth");
        // One more link than the cap: the last one is only reached with no
        // depth left.
        let count = MAX_SYMLINK_DEPTH + 1;
        for index in 0..count {
            let link = dir.join(format!("l{index}.ts"));
            let target = dir.join(format!("l{}.ts", index + 1));
            std::os::unix::fs::symlink(&target, &link).expect("symlink");
        }

        let error = failure(
            write(
                &write_params(&dir.join("l0.ts"), "x\n"),
                &DenyRoots::default(),
            ),
            "path_invalid",
        );

        assert_eq!(data(&error)["detail"], "symlink_loop");
        assert_eq!(
            entries(&dir).len(),
            count as usize,
            "nothing may be created past the cap"
        );
    }

    #[test]
    fn a_denied_root_refuses_a_write_before_anything_is_created() {
        let dir = temp_dir("write-denied");
        let deny = DenyRoots::new([text(&dir)]);
        let path = dir.join("new.ts");

        let error = failure(write(&write_params(&path, "x\n"), &deny), "path_denied");
        assert_eq!(error.reason(), Some("deny_root"));
        assert!(entries(&dir).is_empty(), "a denied write creates nothing");

        std::fs::write(&path, "keep\n").expect("existing file");
        let error = failure(write(&write_params(&path, "x\n"), &deny), "path_denied");
        assert_eq!(error.reason(), Some("deny_root"));
        assert_eq!(bytes(&path), b"keep\n".to_vec());
    }

    #[test]
    fn a_missing_parent_directory_is_not_found() {
        let dir = temp_dir("write-missing-parent");
        let path = dir.join("nope").join("a.ts");

        let error = failure(
            write(&write_params(&path, "x\n"), &DenyRoots::default()),
            "path_invalid",
        );

        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
        assert!(!path.exists());
    }

    #[test]
    fn a_directory_target_is_refused() {
        let dir = temp_dir("write-directory");

        let error = failure(
            write(&write_params(&dir, "x\n"), &DenyRoots::default()),
            "path_invalid",
        );

        assert_eq!(data(&error)["detail"], "not_a_regular_file");
    }

    #[test]
    fn a_binary_target_is_refused_rather_than_misreported() {
        let (dir, path) = file("write-binary", &[0xff, 0xfe, b'a']);

        let error = failure(
            write(&write_params(&path, "x\n"), &DenyRoots::default()),
            "path_invalid",
        );

        assert_eq!(data(&error)["detail"], "not_utf8");
        assert_eq!(bytes(&path), vec![0xff, 0xfe, b'a']);
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn a_failed_recheck_keeps_the_target_and_cleans_the_temp() {
        let (dir, path) = file("write-recheck", b"original\n");
        let target = Target {
            path: path.clone(),
            existing: Some(std::fs::metadata(&path).expect("stat")),
        };
        // A real writer would have to change the file while the temp is being
        // written, which no test can schedule; the guard is handed a version it
        // can never observe so the recheck is the step that fails.
        let stale = Guard::Version("v1-0-0-0-0".to_string());

        let error = failure(replace(&target, b"new\n", &stale), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
        assert_eq!(bytes(&path), b"original\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"], "the temp file must be removed");
    }

    #[test]
    fn an_absent_recheck_fails_when_the_target_appeared() {
        let (dir, path) = file("write-recheck-absent", b"intruder\n");
        let target = Target {
            path: path.clone(),
            existing: None,
        };

        let error = failure(
            replace(&target, b"new\n", &Guard::Absent),
            "precondition_failed",
        );

        assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
        assert_eq!(bytes(&path), b"intruder\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"], "the temp file must be removed");
    }

    #[test]
    fn a_dropped_temp_file_removes_itself() {
        let dir = temp_dir("write-temp-drop");
        let temp = create_temp(&dir, "a.ts").expect("temp file");
        let temp_path = temp.path().to_path_buf();
        assert!(temp_path.exists());
        drop(temp);
        assert!(
            !temp_path.exists(),
            "an abandoned temp file must not survive"
        );
        assert!(entries(&dir).is_empty());
    }

    #[test]
    fn only_one_of_two_concurrent_version_guarded_writes_can_win() {
        let (_dir, path) = file("write-serialized", b"old\n");
        let mut params = write_params(&path, "new\n");
        params.precondition = Some(Precondition::Version {
            version: version_of(&path),
        });

        let (first, second) = std::thread::scope(|scope| {
            let other = params.clone();
            let handle = scope.spawn(move || write(&other, &DenyRoots::default()));
            let mine = write(&params, &DenyRoots::default());
            (mine, handle.join().expect("thread"))
        });

        let mut wins = 0;
        let mut losses = 0;
        for outcome in [first, second] {
            match outcome {
                Ok(result) => {
                    wins += 1;
                    assert_eq!(result.after, "new\n");
                }
                Err(error) => {
                    losses += 1;
                    assert_eq!(error.code.as_str(), "precondition_failed");
                    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
                }
            }
        }
        assert_eq!((wins, losses), (1, 1), "one version admits one write");
        assert_eq!(bytes(&path), b"new\n".to_vec());
    }

    #[test]
    fn a_read_sees_the_written_bytes_and_the_new_version() {
        let dir = temp_dir("write-read-back");
        let path = dir.join("a.ts");
        let written =
            write(&write_params(&path, "one\ntwo\n"), &DenyRoots::default()).expect("write");

        let read = crate::fs::read(
            &FsReadParams {
                path: text(&path),
                selector_fallback: None,
                offset: 1,
                limit: 10,
                workspace: None,
            },
            &DenyRoots::default(),
        )
        .expect("read back");

        assert_eq!(read.total_lines, 2);
        assert_eq!(read.lines[1].text, "two");
        assert_eq!(read.version, written.version);
    }

    // ---- fs.edit --------------------------------------------------------

    #[test]
    fn an_edit_replaces_one_occurrence_and_reports_whole_files() {
        let (_dir, path) = file("edit-unique", b"alpha\nbeta\ngamma\n");

        let result = edit(
            &edit_params(&path, "beta", "BETA", false),
            &DenyRoots::default(),
        )
        .expect("edit");

        assert_eq!(result.replacements, 1);
        assert_eq!(result.before, "alpha\nbeta\ngamma\n");
        assert_eq!(result.after, "alpha\nBETA\ngamma\n");
        assert_eq!(result.path, canonical(&path));
        assert_eq!(result.version, version_of(&path));
        assert_eq!(bytes(&path), b"alpha\nBETA\ngamma\n".to_vec());
        assert_eq!(entries(&_dir), vec!["a.ts"]);
    }

    #[test]
    fn replace_all_rewrites_every_occurrence() {
        let (_dir, path) = file("edit-all", b"x x x\n");

        let result =
            edit(&edit_params(&path, "x", "y", true), &DenyRoots::default()).expect("edit");

        assert_eq!(result.replacements, 3);
        assert_eq!(result.before, "x x x\n");
        assert_eq!(result.after, "y y y\n");
        assert_eq!(bytes(&path), b"y y y\n".to_vec());
    }

    #[test]
    fn an_ambiguous_match_without_replace_all_is_refused() {
        let (dir, path) = file("edit-ambiguous", b"x x\n");

        let error = failure(
            edit(&edit_params(&path, "x", "y", false), &DenyRoots::default()),
            "edit_ambiguous",
        );

        assert_eq!(data(&error)["matches"], 2);
        assert_eq!(bytes(&path), b"x x\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn a_missing_match_is_refused() {
        let (dir, path) = file("edit-no-match", b"alpha\n");

        let error = failure(
            edit(
                &edit_params(&path, "omega", "y", true),
                &DenyRoots::default(),
            ),
            "edit_no_match",
        );

        assert_eq!(data(&error)["old_string_bytes"], 5);
        assert_eq!(bytes(&path), b"alpha\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn an_empty_or_identical_edit_is_a_bad_frame() {
        let (dir, path) = file("edit-bad", b"alpha\n");

        let empty = failure(
            edit(&edit_params(&path, "", "y", false), &DenyRoots::default()),
            "bad_frame",
        );
        assert_eq!(empty.reason(), Some("invalid_params"));
        assert_eq!(data(&empty)["field"], "old_string");

        let identical = failure(
            edit(
                &edit_params(&path, "alpha", "alpha", true),
                &DenyRoots::default(),
            ),
            "bad_frame",
        );
        assert_eq!(identical.reason(), Some("invalid_params"));
        assert_eq!(data(&identical)["field"], "new_string");

        assert_eq!(bytes(&path), b"alpha\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn an_edit_keeps_crlf_and_multibyte_bytes_verbatim() {
        let (_dir, path) = file("edit-crlf", "第一行\r\nsecond\r\n".as_bytes());

        let result = edit(
            &edit_params(&path, "second", "第三", false),
            &DenyRoots::default(),
        )
        .expect("edit");

        assert_eq!(result.before, "第一行\r\nsecond\r\n");
        assert_eq!(result.after, "第一行\r\n第三\r\n");
        assert_eq!(bytes(&path), "第一行\r\n第三\r\n".as_bytes().to_vec());
    }

    #[test]
    fn an_edit_of_a_missing_file_is_not_found() {
        let dir = temp_dir("edit-missing");
        let path = dir.join("a.ts");

        let error = failure(
            edit(&edit_params(&path, "a", "b", false), &DenyRoots::default()),
            "path_invalid",
        );

        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
        assert!(!path.exists());
        assert!(entries(&dir).is_empty());
    }

    #[test]
    fn a_stale_version_guard_refuses_an_edit() {
        let (dir, path) = file("edit-stale", b"alpha\n");
        let stale = version_of(&path);
        std::fs::write(&path, "changed\n").expect("external write");
        let mut params = edit_params(&path, "alpha", "beta", false);
        params.precondition = Some(Precondition::Version { version: stale });

        let error = failure(edit(&params, &DenyRoots::default()), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
        assert_eq!(bytes(&path), b"changed\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[test]
    fn a_version_guard_refuses_an_edit_of_a_missing_file_as_stale() {
        let dir = temp_dir("edit-stale-missing");
        let path = dir.join("a.ts");
        let mut params = edit_params(&path, "a", "b", false);
        params.precondition = Some(Precondition::Version {
            version: "v1-0-0-0-0".to_string(),
        });

        let error = failure(edit(&params, &DenyRoots::default()), "precondition_failed");

        assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
        assert!(entries(&dir).is_empty());
    }

    #[test]
    fn an_edit_of_a_binary_file_is_refused() {
        let (dir, path) = file("edit-binary", &[0x00, 0xff, b'a']);

        let error = failure(
            edit(&edit_params(&path, "a", "b", true), &DenyRoots::default()),
            "path_invalid",
        );

        assert_eq!(data(&error)["detail"], "not_utf8");
        assert_eq!(bytes(&path), vec![0x00, 0xff, b'a']);
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }

    #[cfg(unix)]
    #[test]
    fn an_edit_through_a_symlink_rewrites_its_target() {
        let dir = temp_dir("edit-symlink");
        let real = dir.join("real.ts");
        std::fs::write(&real, "old\n").expect("write");
        let link = dir.join("link.ts");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");

        let result = edit(
            &edit_params(&link, "old", "new", false),
            &DenyRoots::default(),
        )
        .expect("edit");

        assert_eq!(result.path, canonical(&real));
        assert_eq!(bytes(&real), b"new\n".to_vec());
        assert!(
            std::fs::symlink_metadata(&link)
                .expect("link")
                .file_type()
                .is_symlink()
        );
    }

    #[test]
    fn a_denied_root_refuses_an_edit() {
        let dir = temp_dir("edit-denied");
        let path = dir.join("secret.ts");
        std::fs::write(&path, "secret\n").expect("write");
        let deny = DenyRoots::new([text(&dir)]);

        let error = failure(
            edit(&edit_params(&path, "secret", "leaked", true), &deny),
            "path_denied",
        );

        assert_eq!(error.reason(), Some("deny_root"));
        assert_eq!(bytes(&path), b"secret\n".to_vec());
    }

    #[test]
    fn a_path_that_names_no_file_is_refused() {
        let dir = temp_dir("edit-no-name");
        // `..` is not a file name, and the missing component keeps the path from
        // canonicalizing to the directory above it.
        let path = format!("{}/nope/..", text(&dir));

        let error = failure(
            write(
                &FsWriteParams {
                    path,
                    content: "x".to_string(),
                    precondition: None,
                    workspace: None,
                    format: None,
                    approval: None,
                },
                &DenyRoots::default(),
            ),
            "path_invalid",
        );

        assert_eq!(data(&error)["detail"], "no_file_name");
        assert!(entries(&dir).is_empty());
    }

    // ---- approval -------------------------------------------------------

    /// Write params carrying one approval request id.
    fn approving_write(path: &Path, content: &str, approval: Option<&str>) -> FsWriteParams {
        FsWriteParams {
            approval: approval.map(str::to_string),
            ..write_params(path, content)
        }
    }

    /// Edit params carrying one approval request id.
    fn approving_edit(path: &Path, old: &str, new: &str, approval: Option<&str>) -> FsEditParams {
        FsEditParams {
            approval: approval.map(str::to_string),
            ..edit_params(path, old, new, false)
        }
    }

    #[test]
    fn an_approved_write_and_edit_reach_the_protected_surface() {
        let dir = temp_dir("approval-protected");
        let config = dir.join(".weaved.toml");
        std::fs::write(&config, "grants = []\n").expect("seed");
        let rules = dir.join("AGENTS.md");
        std::fs::write(&rules, "be careful\n").expect("seed");

        let written = write(
            &approving_write(&config, "grants = [\"/tmp\"]\n", Some("req-9")),
            &DenyRoots::default(),
        )
        .expect("approved write");
        assert_eq!(written.approved_by.as_deref(), Some("req-9"));
        assert_eq!(bytes(&config), b"grants = [\"/tmp\"]\n".to_vec());

        let edited = edit(
            &approving_edit(&rules, "be careful", "be precise", Some("req-10")),
            &DenyRoots::default(),
        )
        .expect("approved edit");
        assert_eq!(edited.approved_by.as_deref(), Some("req-10"));
        assert_eq!(bytes(&rules), b"be precise\n".to_vec());
    }

    #[test]
    fn an_approval_never_bypasses_the_grant_roots() {
        let dir = temp_dir("approval-grant");
        let allowed = dir.join("allowed");
        std::fs::create_dir_all(&allowed).expect("mkdir");
        let inside = allowed.join(".lsp.json");
        std::fs::write(&inside, "{}\n").expect("seed");
        let outside = dir.join("AGENTS.md");
        std::fs::write(&outside, "rules\n").expect("seed");
        let policy = DenyRoots::default().scoped([text(&allowed)]);

        // The grant is satisfied, so the protected surface is the only refusal
        // left — and the approval lifts exactly that one.
        let written = write(&approving_write(&inside, "{}\n\n", Some("req-9")), &policy)
            .expect("approved write inside the grant");
        assert_eq!(written.approved_by.as_deref(), Some("req-9"));

        let error = failure(
            write(
                &approving_write(&outside, "rewritten\n", Some("req-9")),
                &policy,
            ),
            "grant_denied",
        );
        assert_eq!(error.reason(), Some("grant_root"));
        assert_eq!(bytes(&outside), b"rules\n".to_vec());

        let error = failure(
            edit(
                &approving_edit(&outside, "rules", "rewritten", Some("req-9")),
                &policy,
            ),
            "grant_denied",
        );
        assert_eq!(error.reason(), Some("grant_root"));
        assert_eq!(bytes(&outside), b"rules\n".to_vec());
    }

    #[test]
    fn an_approval_never_bypasses_the_deny_roots() {
        let dir = temp_dir("approval-deny");
        let config = dir.join(".mcp.json");
        std::fs::write(&config, "{}\n").expect("seed");
        let deny = DenyRoots::new([text(&dir)]);

        let error = failure(
            write(&approving_write(&config, "{}\n\n", Some("req-9")), &deny),
            "path_denied",
        );
        assert_eq!(error.reason(), Some("deny_root"));

        let error = failure(
            edit(&approving_edit(&config, "{}", "{ }", Some("req-9")), &deny),
            "path_denied",
        );
        assert_eq!(error.reason(), Some("deny_root"));
        assert_eq!(bytes(&config), b"{}\n".to_vec());
    }

    #[test]
    fn an_approval_must_be_a_plausible_request_id() {
        let dir = temp_dir("approval-shape");
        let config = dir.join(".weaved.toml");
        std::fs::write(&config, "original\n").expect("seed");
        let too_long = "x".repeat(MAX_APPROVAL_CHARS + 1);
        let nul = "req\0-9";

        for approval in ["", too_long.as_str(), nul] {
            let error = failure(
                write(
                    &approving_write(&config, "hijacked\n", Some(approval)),
                    &DenyRoots::default(),
                ),
                "path_invalid",
            );
            assert_eq!(
                error.reason(),
                Some(path::REASON_ILLEGAL_ON_TARGET),
                "{approval:?}"
            );
            assert_eq!(data(&error)["detail"], "approval");
            assert_eq!(data(&error)["path"], path::display(&config));

            let error = failure(
                edit(
                    &approving_edit(&config, "original", "hijacked", Some(approval)),
                    &DenyRoots::default(),
                ),
                "path_invalid",
            );
            assert_eq!(
                error.reason(),
                Some(path::REASON_ILLEGAL_ON_TARGET),
                "{approval:?}"
            );
            assert_eq!(data(&error)["detail"], "approval");
        }
        assert_eq!(bytes(&config), b"original\n".to_vec());

        // The bound is inclusive: a full-length id is still a plausible one.
        let longest = "x".repeat(MAX_APPROVAL_CHARS);
        let written = write(
            &approving_write(&config, "long\n", Some(&longest)),
            &DenyRoots::default(),
        )
        .expect("full-length approval");
        assert_eq!(written.approved_by.as_deref(), Some(longest.as_str()));
    }

    #[test]
    fn an_ordinary_write_and_edit_never_echo_an_approval() {
        let (dir, path) = file("approval-ordinary", b"one\n");

        let written = write(&write_params(&path, "two\n"), &DenyRoots::default()).expect("write");
        assert_eq!(written.operation, WriteOperation::Updated);
        assert_eq!(written.approved_by, None);
        assert_eq!(bytes(&path), b"two\n".to_vec());

        let edited = edit(
            &edit_params(&path, "two", "three", false),
            &DenyRoots::default(),
        )
        .expect("edit");
        assert_eq!(edited.replacements, 1);
        assert_eq!(edited.approved_by, None);
        assert_eq!(bytes(&path), b"three\n".to_vec());

        // An ordinary file needs no approval, and one that is present changes
        // nothing beyond the echo.
        let written = write(
            &approving_write(&path, "four\n", Some("req-11")),
            &DenyRoots::default(),
        )
        .expect("ordinary write with an approval");
        assert_eq!(written.approved_by.as_deref(), Some("req-11"));
        assert_eq!(bytes(&path), b"four\n".to_vec());
        assert_eq!(entries(&dir), vec!["a.ts"]);
    }
}
