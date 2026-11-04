//! Target-native filesystem operations behind `fs.stat`, `fs.read`, `fs.write`,
//! `fs.edit` and `fs.delete`.
//!
//! Three rules shape this module:
//!
//! * **Literal first.** A path may carry a line-selector suffix (`:120-180`).
//!   The literal path — suffix included — is tried first, and only a genuine
//!   `ENOENT` lets the selector apply to the base path. A real file whose name
//!   ends in a selector-like suffix therefore wins over the range.
//! * **Policy before I/O.** Every path is syntax-checked, canonicalized (which
//!   follows symlinks), and checked against the request's policy — the grant
//!   roots that request declared, then the configured `deny_roots` — before any
//!   file is opened. A denied path never reaches `open`.
//! * **Bounded work.** A read scans the file for its exact line count but
//!   returns at most [`MAX_LIMIT`] lines and [`MAX_OUTPUT_BYTES`] of text.
//!
//! Mutations add a fourth rule, which [`mutate`] owns: a `fs.write`/`fs.edit`
//! only ever lands through an atomic rename of a fully written temp file, so a
//! reader sees the old file or the new one and never a partial one.
//!
//! [`delete`] applies the same policy before it removes anything and adds the one
//! rule a removal needs: the entry is what is deleted, never what a symlink at it
//! names, and a tree is enumerated and refused as a whole before the first
//! unlink.
//!
//! [`image`] is the one byte stream: it applies the same path policy, refuses a
//! file over its own size bound, and streams the bytes as base64 frames whose
//! count and version describe exactly what was sent.
//!
//! Parameter problems use `bad_frame`: the frozen error table has no
//! `invalid_argument`, and a malformed `offset`/`limit`/selector is a broken
//! request rather than a filesystem outcome.

pub mod delete;
pub mod image;
pub mod mutate;
pub mod path;
pub mod read;
pub mod selector;

use std::path::{Path, PathBuf};

use serde_json::json;
use sigil_protocol::{
    EntryKind, ErrorCode, FsReadParams, FsReadResult, FsStatParams, FsStatResult, ProtocolError,
    ReadResolution,
};

pub use self::path::DenyRoots;
use self::read::WindowRequest;
use self::selector::{Selector, Window};

/// Hard cap on lines returned by one read.
pub const MAX_LIMIT: u64 = selector::MAX_WINDOW;

/// `fs.stat`: canonical path, entry kind, size, opaque version and mtime.
pub fn stat(params: &FsStatParams, deny: &DenyRoots) -> Result<FsStatResult, ProtocolError> {
    path::validate(&params.path)?;
    let canonical = std::fs::canonicalize(&params.path)
        .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
    ensure_allowed(&canonical, deny)?;
    let metadata = std::fs::metadata(&canonical)
        .map_err(|error| path::from_io(&path::display(&canonical), "stat", &error))?;

    let kind = if metadata.is_file() {
        EntryKind::File
    } else if metadata.is_dir() {
        EntryKind::Directory
    } else {
        EntryKind::Other
    };
    let size = if kind == EntryKind::Directory {
        0
    } else {
        metadata.len()
    };
    Ok(FsStatResult {
        path: path::display(&canonical),
        kind,
        size,
        version: path::version(&metadata),
        mtime_ms: path::mtime_ms(&metadata),
        // Association is decided by the caller that knows the registry; the
        // filesystem layer reports only what it saw.
        workspace: None,
    })
}

/// `fs.read`: a literal-file read, or the selector window over its base path.
pub fn read(params: &FsReadParams, deny: &DenyRoots) -> Result<FsReadResult, ProtocolError> {
    if params.offset == 0 {
        return Err(invalid_param("fs.read", "offset", "must be at least 1"));
    }
    if params.limit == 0 {
        return Err(invalid_param("fs.read", "limit", "must be at least 1"));
    }
    let requested = Window::new(params.offset, params.limit.min(MAX_LIMIT));

    path::validate(&params.path)?;
    let attempt = attempts(&params.path, params.selector_fallback.as_deref())?;
    path::validate(&attempt.literal)?;
    path::validate(&attempt.base)?;

    // Literal first: the full path, selector-like suffix included, may be a real
    // file. Only `NotFound` may fall through to the selector.
    match std::fs::canonicalize(&attempt.literal) {
        Ok(canonical) => {
            ensure_allowed(&canonical, deny)?;
            let outcome = read::read_file(&canonical, WindowRequest::Fixed(requested))?;
            return Ok(result(canonical, outcome, ReadResolution::Literal));
        }
        Err(error) if path::is_missing(&error) && attempt.fallback.is_some() => {}
        Err(error) if path::is_missing(&error) => {
            return Err(path::not_found(&attempt.tried()));
        }
        Err(error) => return Err(path::from_io(&attempt.literal, "resolve", &error)),
    }

    let Some(suffix) = attempt.fallback.as_deref() else {
        return Err(path::not_found(&attempt.tried()));
    };
    let selector = Selector::parse(suffix).ok_or_else(|| invalid_selector(suffix))?;
    let canonical = match std::fs::canonicalize(&attempt.base) {
        Ok(canonical) => canonical,
        Err(error) if path::is_missing(&error) => {
            return Err(path::not_found(&attempt.tried()));
        }
        Err(error) => return Err(path::from_io(&attempt.base, "resolve", &error)),
    };
    ensure_allowed(&canonical, deny)?;
    let outcome = read::read_file(
        &canonical,
        WindowRequest::Selected {
            selector,
            default: requested,
        },
    )?;
    Ok(result(canonical, outcome, ReadResolution::Lines))
}

/// The two paths a selector-bearing read may name.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Attempt {
    /// The path with the selector-like suffix, as a real file could be named.
    literal: String,
    /// The path the selector applies to.
    base: String,
    fallback: Option<String>,
}

impl Attempt {
    fn tried(&self) -> Vec<String> {
        if self.literal == self.base {
            vec![self.base.clone()]
        } else {
            vec![self.literal.clone(), self.base.clone()]
        }
    }
}

/// Accept both conventions the caller may use: `path` already carrying the
/// suffix, or `path` stripped with the suffix beside it. Both describe the same
/// literal candidate and the same base, so one normalization serves both.
fn attempts(path: &str, fallback: Option<&str>) -> Result<Attempt, ProtocolError> {
    let Some(suffix) = fallback else {
        return Ok(Attempt {
            literal: path.to_string(),
            base: path.to_string(),
            fallback: None,
        });
    };
    if !suffix.starts_with(':') {
        return Err(invalid_selector(suffix));
    }
    let (literal, base) = match path.strip_suffix(suffix) {
        Some(base) if !base.is_empty() => (path.to_string(), base.to_string()),
        Some(_) => return Err(invalid_selector(suffix)),
        None => (format!("{path}{suffix}"), path.to_string()),
    };
    Ok(Attempt {
        literal,
        base,
        fallback: Some(suffix.to_string()),
    })
}

fn result(canonical: PathBuf, outcome: read::Outcome, resolved_as: ReadResolution) -> FsReadResult {
    FsReadResult {
        path: path::display(&canonical),
        offset: outcome.offset,
        lines: outcome.lines,
        total_lines: outcome.total_lines,
        version: outcome.version,
        resolved_as,
        workspace: None,
    }
}

/// Apply the request's policy to a canonical path: a target outside every grant
/// root the request declared is refused as `grant_denied` first, and a configured
/// deny root still refuses a target the grant list admitted. Every operation that
/// touches a target path calls this before using it, so the policy lives in one
/// place.
pub(crate) fn ensure_allowed(canonical: &Path, deny: &DenyRoots) -> Result<(), ProtocolError> {
    if let Some(roots) = deny.ungranted(canonical) {
        let denied = path::display(canonical);
        return Err(ProtocolError::new(
            ErrorCode::GrantDenied,
            format!("{denied} is outside every granted root"),
        )
        .with_data(json!({
            "reason": "grant_root",
            "path": denied,
            "roots": roots.iter().map(|root| path::display(root)).collect::<Vec<_>>(),
        })));
    }
    let Some(root) = deny.denied(canonical) else {
        return Ok(());
    };
    let denied = path::display(canonical);
    Err(ProtocolError::new(
        ErrorCode::PathDenied,
        format!("{denied} is under a denied root"),
    )
    .with_data(json!({
        "reason": "deny_root",
        "path": denied,
        "root": path::display(&root),
    })))
}

/// A `bad_frame` failure for one broken parameter. The method names itself, so
/// every operation reports a malformed request the same way.
fn invalid_param(method: &str, field: &str, detail: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid {method} parameter `{field}`: {detail}"),
    )
    .with_data(json!({ "reason": "invalid_params", "field": field }))
}

/// `path_invalid` for a target that exists but is not a regular file.
fn not_a_file(display: &str, kind: &str) -> ProtocolError {
    path::invalid(
        format!("{display} is not a regular file"),
        json!({
            "reason": path::REASON_ILLEGAL_ON_TARGET,
            "detail": "not_a_regular_file",
            "kind": kind,
            "path": display,
        }),
    )
}

/// `path_invalid` for a file whose bytes are not UTF-8 text.
fn not_utf8(display: &str, byte_offset: u64, line_number: u64) -> ProtocolError {
    path::invalid(
        format!("{display} is not UTF-8 text"),
        json!({
            "reason": path::REASON_ILLEGAL_ON_TARGET,
            "detail": "not_utf8",
            "path": display,
            "byte_offset": byte_offset,
            "line": line_number,
        }),
    )
}

fn invalid_selector(suffix: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid line selector `{suffix}`"),
    )
    .with_data(json!({ "reason": "invalid_selector", "selector": suffix }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn stat_params(path: &Path) -> FsStatParams {
        FsStatParams {
            path: path.to_string_lossy().into_owned(),
            workspace: None,
        }
    }

    fn read_params(path: &str, offset: u64, limit: u64) -> FsReadParams {
        FsReadParams {
            path: path.to_string(),
            selector_fallback: None,
            offset,
            limit,
            workspace: None,
        }
    }

    fn with_selector(path: &str, suffix: &str, offset: u64, limit: u64) -> FsReadParams {
        FsReadParams {
            path: path.to_string(),
            selector_fallback: Some(suffix.to_string()),
            offset,
            limit,
            workspace: None,
        }
    }

    fn file(name: &str, content: &[u8]) -> PathBuf {
        let dir = temp_dir(name);
        let path = dir.join("a.ts");
        std::fs::write(&path, content).expect("write sample");
        path
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_string_lossy().into_owned()
    }

    #[test]
    fn stat_reports_file_directory_and_other_kinds() {
        let dir = temp_dir("stat-kinds");
        let path = dir.join("a.ts");
        std::fs::write(&path, "hello\n").expect("write");

        let file = stat(&stat_params(&path), &DenyRoots::default()).expect("stat file");
        assert_eq!(file.kind, EntryKind::File);
        assert_eq!(file.size, 6);
        assert_eq!(file.path, path.to_string_lossy());
        assert!(file.mtime_ms.is_some());
        assert!(file.version.starts_with("v1-"));

        let directory = stat(&stat_params(&dir), &DenyRoots::default()).expect("stat dir");
        assert_eq!(directory.kind, EntryKind::Directory);
        assert_eq!(directory.size, 0);
    }

    #[test]
    fn stat_of_a_missing_path_is_path_invalid() {
        let dir = temp_dir("stat-missing");
        let error =
            stat(&stat_params(&dir.join("nope")), &DenyRoots::default()).expect_err("missing");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    }

    #[test]
    fn stat_follows_a_symlink_and_reports_the_canonical_path() {
        #[cfg(unix)]
        {
            let dir = temp_dir("stat-symlink");
            let real = dir.join("real.ts");
            std::fs::write(&real, "x\n").expect("write");
            let link = dir.join("link.ts");
            std::os::unix::fs::symlink(&real, &link).expect("symlink");

            let observed = stat(&stat_params(&link), &DenyRoots::default()).expect("stat");
            assert_eq!(observed.path, real.to_string_lossy());
            assert_eq!(observed.kind, EntryKind::File);
        }
    }

    #[test]
    fn stat_and_read_refuse_a_denied_root() {
        let dir = temp_dir("deny-read");
        let path = dir.join("a.ts");
        std::fs::write(&path, "one\ntwo\n").expect("write");
        let deny = DenyRoots::new([dir.to_string_lossy().into_owned()]);

        let error = stat(&stat_params(&path), &deny).expect_err("denied");
        assert_eq!(error.code.as_str(), "path_denied");
        assert_eq!(error.reason(), Some("deny_root"));

        let error = read(&read_params(&text(&path), 1, 10), &deny).expect_err("denied");
        assert_eq!(error.code.as_str(), "path_denied");
    }

    #[test]
    fn a_denied_root_cannot_be_reached_through_a_symlink() {
        #[cfg(unix)]
        {
            let dir = temp_dir("deny-symlink");
            let secret = dir.join("secret");
            std::fs::create_dir_all(&secret).expect("mkdir");
            let hidden = secret.join("a.ts");
            std::fs::write(&hidden, "secret\n").expect("write");
            let link = dir.join("innocent.ts");
            std::os::unix::fs::symlink(&hidden, &link).expect("symlink");

            let deny = DenyRoots::new([secret.to_string_lossy().into_owned()]);
            let error = stat(&stat_params(&link), &deny).expect_err("denied");
            assert_eq!(error.code.as_str(), "path_denied");
        }
    }

    /// The configured policy plus one grant root, as a request builds it.
    fn granting(root: &Path) -> DenyRoots {
        DenyRoots::default().scoped([text(root)])
    }

    #[test]
    fn a_grant_root_admits_targets_below_it_and_refuses_the_rest() {
        let dir = temp_dir("grant-read");
        let allowed = dir.join("allowed");
        std::fs::create_dir_all(&allowed).expect("mkdir");
        let inside = allowed.join("a.ts");
        std::fs::write(&inside, "one\ntwo\n").expect("write");
        let outside = dir.join("b.ts");
        std::fs::write(&outside, "no\n").expect("write");
        let policy = granting(&allowed);

        let observed = stat(&stat_params(&inside), &policy).expect("stat inside");
        assert_eq!(observed.kind, EntryKind::File);
        let window = read(&read_params(&text(&inside), 1, 10), &policy).expect("read inside");
        assert_eq!(window.lines.len(), 2);
        // The grant root itself is a legal target, not only its children.
        stat(&stat_params(&allowed), &policy).expect("stat the root");

        let error = stat(&stat_params(&outside), &policy).expect_err("outside");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert_eq!(error.code.as_str(), "grant_denied");
        assert_eq!(error.reason(), Some("grant_root"));
        assert_eq!(
            error
                .data
                .as_ref()
                .and_then(|data| data["roots"].as_array())
                .map(Vec::len),
            Some(1),
            "the refusal names the roots it enforced"
        );

        let error = read(&read_params(&text(&outside), 1, 10), &policy).expect_err("outside");
        assert_eq!(error.code, ErrorCode::GrantDenied);
    }

    #[test]
    fn a_write_outside_every_grant_root_never_creates_the_file() {
        let dir = temp_dir("grant-write");
        let allowed = dir.join("allowed");
        std::fs::create_dir_all(&allowed).expect("mkdir");
        let outside = dir.join("b.ts");
        let policy = granting(&allowed);

        let mut params = sigil_protocol::FsWriteParams {
            path: text(&outside),
            content: "x\n".to_string(),
            precondition: None,
            workspace: None,
            format: None,
            approval: None,
        };
        let error = crate::fs::mutate::write(&params, &policy).expect_err("outside");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert!(
            !outside.exists(),
            "a refused write must not create the file"
        );

        let inside = allowed.join("a.ts");
        params.path = text(&inside);
        crate::fs::mutate::write(&params, &policy).expect("a granted write lands");
        assert!(inside.exists());
    }

    #[test]
    fn a_grant_root_cannot_be_escaped_through_a_symlink() {
        #[cfg(unix)]
        {
            let dir = temp_dir("grant-symlink");
            let allowed = dir.join("allowed");
            std::fs::create_dir_all(&allowed).expect("mkdir");
            let secret = dir.join("secret");
            std::fs::create_dir_all(&secret).expect("mkdir");
            let hidden = secret.join("a.ts");
            std::fs::write(&hidden, "secret\n").expect("write");
            // The link itself is inside the granted tree; only canonicalizing it
            // reveals that the target is not.
            let link = allowed.join("link.ts");
            std::os::unix::fs::symlink(&hidden, &link).expect("symlink");

            let policy = granting(&allowed);
            let error = stat(&stat_params(&link), &policy).expect_err("escape");
            assert_eq!(error.code, ErrorCode::GrantDenied);
        }
    }

    #[test]
    fn a_target_outside_the_grant_list_is_grant_denied_before_a_deny_root() {
        let dir = temp_dir("grant-deny-order");
        let granted = dir.join("granted");
        std::fs::create_dir_all(&granted).expect("mkdir");
        let path = dir.join("a.ts");
        std::fs::write(&path, "x\n").expect("write");
        // Outside the grant and under the deny root at once: the refusal the
        // contract reports is `grant_denied`.
        let policy = DenyRoots::new([text(&dir)]).scoped([text(&granted)]);
        let error = stat(&stat_params(&path), &policy).expect_err("outside the grant");
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert_eq!(error.reason(), Some("grant_root"));

        // A granted target is still subject to the configured deny roots.
        let inside = granted.join("b.ts");
        std::fs::write(&inside, "x\n").expect("write");
        let error = stat(&stat_params(&inside), &policy).expect_err("denied");
        assert_eq!(error.code, ErrorCode::PathDenied);
        assert_eq!(error.reason(), Some("deny_root"));
    }

    #[test]
    fn a_policy_without_a_grant_scope_is_unconfined() {
        let path = file("grant-ungoverned", b"one\ntwo\n");
        // No grant scope: this lower-level policy is simply the configured one.
        // A request without grant roots is denied before it constructs this policy.
        let policy = DenyRoots::default();
        stat(&stat_params(&path), &policy).expect("stat");
        let window = read(&read_params(&text(&path), 1, 10), &policy).expect("read");
        assert_eq!(window.total_lines, 2);
    }

    #[test]
    fn an_explicitly_empty_grant_list_refuses_every_target() {
        let path = file("grant-empty", b"one\n");
        let policy = DenyRoots::default().scoped(Vec::<String>::new());
        assert_ne!(policy, DenyRoots::default());

        let errors = [
            stat(&stat_params(&path), &policy).expect_err("nothing is granted"),
            read(&read_params(&text(&path), 1, 10), &policy).expect_err("nothing is granted"),
        ];
        for error in errors {
            assert_eq!(error.code, ErrorCode::GrantDenied);
            assert_eq!(error.reason(), Some("grant_root"));
            assert_eq!(
                error
                    .data
                    .as_ref()
                    .and_then(|data| data["roots"].as_array())
                    .map(Vec::len),
                Some(0),
                "an empty grant list names no root"
            );
        }
    }

    #[test]
    fn read_returns_the_requested_literal_window() {
        let path = file("read-literal", b"one\ntwo\nthree\n");
        let result = read(&read_params(&text(&path), 2, 2), &DenyRoots::default()).expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.offset, 2);
        assert_eq!(result.total_lines, 3);
        assert_eq!(result.lines.len(), 2);
        assert_eq!(result.lines[0].text, "two");
    }

    #[test]
    fn a_literal_file_named_like_a_selector_wins() {
        let dir = temp_dir("read-literal-wins");
        let base = dir.join("a.ts");
        std::fs::write(&base, "base one\nbase two\n").expect("write base");
        let literal = dir.join("a.ts:1-1");
        std::fs::write(&literal, "literal only\nsecond\n").expect("write literal");

        // The caller stripped the suffix, so weaved reconstructs the full name.
        let result = read(
            &with_selector(&text(&base), ":1-1", 1, 10),
            &DenyRoots::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.path, literal.to_string_lossy());
        assert_eq!(result.lines[0].text, "literal only");

        // A caller that kept the suffix in `path` gets the same answer.
        let result = read(
            &with_selector(&text(&literal), ":1-1", 1, 10),
            &DenyRoots::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.lines[0].text, "literal only");
    }

    #[test]
    fn the_selector_applies_only_after_the_literal_path_is_missing() {
        let path = file("read-fallback", b"one\ntwo\nthree\nfour\n");
        let result = read(
            &with_selector(&text(&path), ":2-3", 1, 10),
            &DenyRoots::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.path, path.to_string_lossy());
        assert_eq!(result.offset, 2);
        assert_eq!(result.lines.len(), 2);
        assert_eq!(result.lines[0].text, "two");
        assert_eq!(result.total_lines, 4);
    }

    #[test]
    fn a_selector_window_wins_over_the_request_window() {
        let path = file("read-selector-wins", b"1\n2\n3\n4\n5\n");
        let result = read(
            &with_selector(&text(&path), ":4-5", 1, 1),
            &DenyRoots::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.offset, 4);
        assert_eq!(result.lines.len(), 2);
    }

    #[test]
    fn a_range_less_selector_uses_the_request_window() {
        let path = file("read-raw", b"1\n2\n3\n4\n5\n");
        let result = read(
            &with_selector(&text(&path), ":raw", 2, 2),
            &DenyRoots::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.offset, 2);
        assert_eq!(result.lines.len(), 2);
    }

    #[test]
    fn when_both_candidates_are_missing_the_error_names_both() {
        let dir = temp_dir("read-both-missing");
        let base = dir.join("nope.ts");
        let error = read(
            &with_selector(&text(&base), ":1-2", 1, 10),
            &DenyRoots::default(),
        )
        .expect_err("missing");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
        let attempted = error.data.as_ref().expect("data")["attempted"]
            .as_array()
            .expect("attempted array")
            .clone();
        assert_eq!(attempted.len(), 2);
        assert_eq!(attempted[0], format!("{}:1-2", base.to_string_lossy()));
        assert_eq!(attempted[1].as_str(), Some(base.to_string_lossy().as_ref()));
    }

    #[test]
    fn a_missing_path_without_a_selector_is_just_missing() {
        let dir = temp_dir("read-missing");
        let error = read(
            &read_params(&text(dir.join("nope")), 1, 10),
            &DenyRoots::default(),
        )
        .expect_err("missing");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
        let attempted = error.data.as_ref().expect("data")["attempted"]
            .as_array()
            .expect("array");
        assert_eq!(attempted.len(), 1);
    }

    #[test]
    fn a_directory_where_a_file_was_expected_fails_before_reading() {
        let dir = temp_dir("read-dir");
        let target = dir.join("sub");
        std::fs::create_dir_all(&target).expect("mkdir");
        let error = read(&read_params(&text(&target), 1, 10), &DenyRoots::default())
            .expect_err("directory");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(
            error.data.as_ref().and_then(|data| data["detail"].as_str()),
            Some("not_a_regular_file")
        );
    }

    #[test]
    fn illegal_paths_never_reach_the_filesystem() {
        for raw in ["", "relative/a.ts", "/tmp/a\0b", r"\\?\C:\a.ts"] {
            let error =
                read(&read_params(raw, 1, 10), &DenyRoots::default()).expect_err("illegal path");
            assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
            assert_eq!(
                error.reason(),
                Some(path::REASON_ILLEGAL_ON_TARGET),
                "{raw}"
            );
        }
    }

    #[test]
    fn a_percent_sequence_is_a_literal_file_name() {
        let dir = temp_dir("read-percent");
        let path = dir.join("a%20b.ts");
        std::fs::write(&path, "percent\n").expect("write");
        let result = read(&read_params(&text(&path), 1, 10), &DenyRoots::default()).expect("read");
        assert_eq!(result.lines[0].text, "percent");
    }

    #[test]
    fn a_unicode_name_round_trips() {
        let dir = temp_dir("read-unicode");
        let path = dir.join("说明 文件.ts");
        std::fs::write(&path, "unicode\n").expect("write");
        let result = read(&read_params(&text(&path), 1, 10), &DenyRoots::default()).expect("read");
        assert_eq!(result.path, path.to_string_lossy());
        assert_eq!(result.lines[0].text, "unicode");
    }

    #[test]
    fn zero_offset_or_limit_is_a_malformed_request() {
        let path = file("read-bad-params", b"a\n");
        for params in [
            read_params(&text(&path), 0, 1),
            read_params(&text(&path), 1, 0),
        ] {
            let error = read(&params, &DenyRoots::default()).expect_err("bad params");
            assert_eq!(error.code.as_str(), "bad_frame");
            assert_eq!(error.reason(), Some("invalid_params"));
        }
    }

    #[test]
    fn an_invalid_selector_is_only_an_error_when_it_is_needed() {
        let dir = temp_dir("read-bad-selector");
        let base = dir.join("a.ts");
        std::fs::write(&base, "one\n").expect("write");
        let error = read(
            &with_selector(&text(&base), ":nope", 1, 10),
            &DenyRoots::default(),
        )
        .expect_err("needed and malformed");
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(error.reason(), Some("invalid_selector"));

        // A literal file that already exists never consults the selector.
        let literal = dir.join("a.ts:nope");
        std::fs::write(&literal, "literal\n").expect("write");
        let result = read(
            &with_selector(&text(&literal), ":nope", 1, 10),
            &DenyRoots::default(),
        )
        .expect("literal wins");
        assert_eq!(result.resolved_as, ReadResolution::Literal);

        // A suffix without its colon is never a selector.
        let error = read(
            &with_selector(&text(&base), "1-2", 1, 10),
            &DenyRoots::default(),
        )
        .expect_err("malformed suffix");
        assert_eq!(error.reason(), Some("invalid_selector"));
    }

    #[test]
    fn a_limit_above_the_cap_is_clamped() {
        let mut content = String::new();
        for index in 0..3000 {
            content.push_str(&format!("{index}\n"));
        }
        let path = file("read-limit-cap", content.as_bytes());
        let result =
            read(&read_params(&text(&path), 1, 10_000), &DenyRoots::default()).expect("read");
        assert_eq!(result.lines.len() as u64, MAX_LIMIT);
        assert_eq!(result.total_lines, 3000);
    }
}
