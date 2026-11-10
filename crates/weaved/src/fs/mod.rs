//! Target-native filesystem operations behind `fs.stat`, `fs.list`, `fs.read`,
//! `fs.write`, `fs.edit` and `fs.delete`.
//!
//! Three rules shape this module:
//!
//! * **Literal first.** A path may carry a line-selector suffix (`:120-180`).
//!   The literal path — suffix included — is tried first, and only a genuine
//!   `ENOENT` lets the selector apply to the base path. A real file whose name
//!   ends in a selector-like suffix therefore wins over the range.
//! * **Resolve before I/O.** Every path is syntax-checked and canonicalized
//!   (which follows symlinks) before any file is opened, so every result and
//!   every refusal names the path the node actually touched.
//! * **Bounded work.** A read scans the file for its exact line count but
//!   returns one page, bounded by its byte budget and cut only at a whole real
//!   line.
//!
//! Mutations add a fourth rule, which [`mutate`] owns: a `fs.write`/`fs.edit`
//! only ever lands through an atomic rename of a fully written temp file, so a
//! reader sees the old file or the new one and never a partial one.
//!
//! [`delete`] applies the same resolution before it removes anything and adds the one
//! rule a removal needs: the entry is what is deleted, never what a symlink at it
//! names, and a tree is enumerated and refused as a whole before the first
//! unlink.
//!
//! [`list`] answers one directory level at a time: the immediate entries, sorted
//! by name, with the entry's own kind and never a followed link.
//!
//! [`image`] is the one byte stream: it applies the same path rules, refuses a
//! file over its own size bound, and streams the bytes as base64 frames whose
//! count and version describe exactly what was sent.
//!
//! Parameter problems use `bad_frame`: the frozen error table has no
//! `invalid_argument`, and a malformed selector is a broken request rather than a
//! filesystem outcome.
//!
//! `read` renders one page through the selector grammar it shares with `result`:
//! the request's token list, or the `:...` suffix of a path whose literal
//! spelling did not exist.

pub mod delete;
pub mod image;
pub mod list;
pub mod mutate;
pub mod path;
pub mod read;
pub mod selector;

use std::path::PathBuf;

use crate::observe::Watch;

use serde_json::json;
use sigil_protocol::{
    DETAIL_NOT_A_REGULAR_FILE, DETAIL_NOT_UTF8, EntryKind, ErrorCode, FsReadParams, FsReadResult,
    FsStatParams, FsStatResult, ProtocolError, REASON_INVALID_PARAMS, REASON_INVALID_SELECTOR,
    ReadResolution,
};

use self::selector::Suffix;

/// `fs.stat`: canonical path, entry kind, size, opaque version and mtime.
pub fn stat(params: &FsStatParams) -> Result<FsStatResult, ProtocolError> {
    path::validate(&params.path)?;
    let canonical = std::fs::canonicalize(&params.path)
        .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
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

/// `fs.read`: a literal-file read, or the selector over its base path.
pub fn read(params: &FsReadParams, watch: &Watch) -> Result<FsReadResult, ProtocolError> {
    let selector = params.selector.clone().unwrap_or_default();
    let max_bytes = usize::try_from(params.max_bytes.unwrap_or(0)).unwrap_or(usize::MAX);

    path::validate(&params.path)?;
    let attempt = attempts(&params.path, params.selector_fallback.as_deref())?;
    path::validate(&attempt.literal)?;
    path::validate(&attempt.base)?;

    // Literal first: the full path, selector-like suffix included, may be a real
    // file. Only `NotFound` may fall through to the selector.
    match std::fs::canonicalize(&attempt.literal) {
        Ok(canonical) => {
            // A literal path keeps the request's selector: its own suffix-shaped
            // tail is part of the file's name, not a selection.
            let outcome = read::read_file(&canonical, &selector, max_bytes)?;
            // A read is the observation a later write is compared against, keyed by
            // the canonical path this node resolved rather than by its spelling.
            watch.record(&canonical, &outcome.version);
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
    let suffix = Suffix::parse(suffix).ok_or_else(|| invalid_selector(suffix))?;
    let selector = suffix.apply(&selector);
    let canonical = match std::fs::canonicalize(&attempt.base) {
        Ok(canonical) => canonical,
        Err(error) if path::is_missing(&error) => {
            return Err(path::not_found(&attempt.tried()));
        }
        Err(error) => return Err(path::from_io(&attempt.base, "resolve", &error)),
    };
    let outcome = read::read_file(&canonical, &selector, max_bytes)?;
    watch.record(&canonical, &outcome.version);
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
        text: outcome.text,
        first_line: outcome.first_line,
        last_line: outcome.last_line,
        total_lines: outcome.total_lines,
        next_selector: outcome.next_selector,
        truncated: outcome.truncated,
        version: outcome.version,
        resolved_as,
        workspace: None,
    }
}

/// A `bad_frame` failure for one broken parameter. The method names itself, so
/// every operation reports a malformed request the same way.
pub(crate) fn invalid_param(method: &str, field: &str, detail: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid {method} parameter `{field}`: {detail}"),
    )
    .with_data(json!({ "reason": REASON_INVALID_PARAMS, "field": field }))
}

/// `path_invalid` for a target that exists but is not a regular file.
fn not_a_file(display: &str, kind: &str) -> ProtocolError {
    path::invalid(
        format!("{display} is not a regular file"),
        json!({
            "reason": path::REASON_ILLEGAL_ON_TARGET,
            "detail": DETAIL_NOT_A_REGULAR_FILE,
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
            "detail": DETAIL_NOT_UTF8,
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
    .with_data(json!({ "reason": REASON_INVALID_SELECTOR, "selector": suffix }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::path::Path;

    use crate::test_support::temp_dir;

    fn stat_params(path: &Path) -> FsStatParams {
        FsStatParams {
            path: path.to_string_lossy().into_owned(),
            workspace: None,
        }
    }

    fn read_params(path: &str, selector: &[&str]) -> FsReadParams {
        FsReadParams {
            path: path.to_string(),
            selector_fallback: None,
            selector: tokens(selector),
            max_bytes: None,
            workspace: None,
        }
    }

    fn with_selector(path: &str, suffix: &str, selector: &[&str]) -> FsReadParams {
        FsReadParams {
            path: path.to_string(),
            selector_fallback: Some(suffix.to_string()),
            selector: tokens(selector),
            max_bytes: None,
            workspace: None,
        }
    }

    /// `None` is the default page, which is what an absent selector means.
    fn tokens(selector: &[&str]) -> Option<Vec<String>> {
        (!selector.is_empty()).then(|| selector.iter().map(|token| (*token).to_string()).collect())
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

        let file = stat(&stat_params(&path)).expect("stat file");
        assert_eq!(file.kind, EntryKind::File);
        assert_eq!(file.size, 6);
        assert_eq!(file.path, path.to_string_lossy());
        assert!(file.mtime_ms.is_some());
        assert!(file.version.starts_with("v1-"));

        let directory = stat(&stat_params(&dir)).expect("stat dir");
        assert_eq!(directory.kind, EntryKind::Directory);
        assert_eq!(directory.size, 0);
    }

    #[test]
    fn stat_of_a_missing_path_is_path_invalid() {
        let dir = temp_dir("stat-missing");
        let error = stat(&stat_params(&dir.join("nope"))).expect_err("missing");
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

            let observed = stat(&stat_params(&link)).expect("stat");
            assert_eq!(observed.path, real.to_string_lossy());
            assert_eq!(observed.kind, EntryKind::File);
        }
    }

    #[test]
    fn a_read_records_the_version_a_later_write_is_compared_against() {
        let path = file("read-watch", b"one\ntwo\n");
        let watch = crate::observe::Watch::default();
        let result = read(&read_params(&text(&path), &[]), &watch).expect("read");
        let canonical = std::fs::canonicalize(&path).expect("canonical");
        assert_eq!(
            watch.fresh(&canonical).expect("the read is an observation"),
            result.version
        );
    }

    #[test]
    fn read_returns_the_selected_lines_of_the_literal_path() {
        let path = file("read-literal", b"one\ntwo\nthree\n");
        let result = read(
            &read_params(&text(&path), &["2-2"]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.text, "2:two");
        assert_eq!(result.first_line, 1);
        assert_eq!(result.last_line, 2);
        assert_eq!(result.total_lines, 3);
        assert!(!result.truncated);
        assert_eq!(result.next_selector, None);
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
            &with_selector(&text(&base), ":1-1", &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.path, literal.to_string_lossy());
        assert_eq!(result.text, "1:literal only\n2:second");

        // A caller that kept the suffix in `path` gets the same answer.
        let result = read(
            &with_selector(&text(&literal), ":1-1", &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Literal);
        assert_eq!(result.text, "1:literal only\n2:second");
    }

    #[test]
    fn the_suffix_applies_only_after_the_literal_path_is_missing() {
        let path = file("read-fallback", b"one\ntwo\nthree\nfour\n");
        let result = read(
            &with_selector(&text(&path), ":2-3", &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.path, path.to_string_lossy());
        assert_eq!(result.text, "2:two\n3:three");
        assert_eq!(result.last_line, 3);
        assert_eq!(result.total_lines, 4);
    }

    #[test]
    fn a_suffix_range_replaces_the_request_selector() {
        let path = file("read-selector-wins", b"1\n2\n3\n4\n5\n");
        let result = read(
            &with_selector(&text(&path), ":4-5", &["1"]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.text, "4:4\n5:5");
        assert_eq!(result.last_line, 5);
    }

    #[test]
    fn a_range_less_suffix_only_adds_raw() {
        let path = file("read-raw", b"1\n2\n3\n4\n5\n");
        let result = read(
            &with_selector(&text(&path), ":raw", &["2-3"]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.resolved_as, ReadResolution::Lines);
        assert_eq!(result.text, "2\n3");
        assert_eq!(result.last_line, 3);
    }

    #[test]
    fn when_both_candidates_are_missing_the_error_names_both() {
        let dir = temp_dir("read-both-missing");
        let base = dir.join("nope.ts");
        let error = read(
            &with_selector(&text(&base), ":1-2", &[]),
            &crate::observe::Watch::default(),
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
            &read_params(&text(dir.join("nope")), &[]),
            &crate::observe::Watch::default(),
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
        let error = read(
            &read_params(&text(&target), &[]),
            &crate::observe::Watch::default(),
        )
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
            let error = read(&read_params(raw, &[]), &crate::observe::Watch::default())
                .expect_err("illegal path");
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
        let result = read(
            &read_params(&text(&path), &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.text, "1:percent");
    }

    #[test]
    fn a_unicode_name_round_trips() {
        let dir = temp_dir("read-unicode");
        let path = dir.join("说明 文件.ts");
        std::fs::write(&path, "unicode\n").expect("write");
        let result = read(
            &read_params(&text(&path), &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.path, path.to_string_lossy());
        assert_eq!(result.text, "1:unicode");
    }

    #[test]
    fn an_unusable_selector_is_a_malformed_request() {
        let path = file("read-bad-params", b"a\n");
        for selector in [&["0"][..], &["3-1"][..], &["1+"][..]] {
            let error = read(
                &read_params(&text(&path), selector),
                &crate::observe::Watch::default(),
            )
            .expect_err("bad selector");
            assert_eq!(error.code.as_str(), "bad_frame", "{selector:?}");
            assert_eq!(error.reason(), Some("invalid_selector"), "{selector:?}");
        }
    }

    #[test]
    fn an_invalid_suffix_is_only_an_error_when_it_is_needed() {
        let dir = temp_dir("read-bad-selector");
        let base = dir.join("a.ts");
        std::fs::write(&base, "one\n").expect("write");
        let error = read(
            &with_selector(&text(&base), ":nope", &[]),
            &crate::observe::Watch::default(),
        )
        .expect_err("needed and malformed");
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(error.reason(), Some("invalid_selector"));

        // A literal file that already exists never consults the suffix.
        let literal = dir.join("a.ts:nope");
        std::fs::write(&literal, "literal\n").expect("write");
        let result = read(
            &with_selector(&text(&literal), ":nope", &[]),
            &crate::observe::Watch::default(),
        )
        .expect("literal wins");
        assert_eq!(result.resolved_as, ReadResolution::Literal);

        // A suffix without its colon is never a selector.
        let error = read(
            &with_selector(&text(&base), "1-2", &[]),
            &crate::observe::Watch::default(),
        )
        .expect_err("malformed suffix");
        assert_eq!(error.reason(), Some("invalid_selector"));
    }

    #[test]
    fn the_default_page_is_the_first_three_hundred_lines() {
        let mut content = String::new();
        for index in 0..3000 {
            content.push_str(&format!("{index}\n"));
        }
        let path = file("read-default-page", content.as_bytes());
        let result = read(
            &read_params(&text(&path), &[]),
            &crate::observe::Watch::default(),
        )
        .expect("read");
        assert_eq!(result.total_lines, 3000);
        assert_eq!(result.last_line, 300);
        assert_eq!(result.text.lines().count(), 300);
        assert!(!result.truncated);
    }

    #[test]
    fn a_page_that_stops_at_its_budget_offers_the_rest() {
        let mut content = String::new();
        for index in 0..3000 {
            content.push_str(&format!("{index}\n"));
        }
        let path = file("read-page-budget", content.as_bytes());
        let params = FsReadParams {
            max_bytes: Some(64),
            ..read_params(&text(&path), &["1-20"])
        };
        let result = read(&params, &crate::observe::Watch::default()).expect("read");
        assert!(result.truncated);
        assert!(result.text.len() <= 64);
        assert!(result.last_line < 20);
        assert_eq!(
            result.next_selector,
            Some(vec![format!("{}-20", result.last_line + 1)])
        );
        assert!(result.text.starts_with("1:0\n2:1\n"));
    }
}
