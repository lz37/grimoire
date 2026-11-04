//! `search.glob` and `search.grep`: bounded, cancellable tree search.
//!
//! Five rules shape this module:
//!
//! * **One root, resolved first.** `path` names the root the walk starts at. A
//!   `workspace` makes it relative to that registered root; either way it is
//!   syntax-checked, canonicalized and checked against `deny_roots` before
//!   anything is opened, exactly like `fs.*`. `glob` needs a directory, `grep`
//!   accepts one file or one directory.
//! * **Nothing outside the tree.** The glob is matched against the root-relative
//!   path, never against the absolute one: a pattern that is absolute, carries a
//!   NUL byte or any `..` segment is a broken request, symlinks are never
//!   followed, and every subtree under a deny root is pruned. A match therefore
//!   cannot name something a `fs.read` of the same root would refuse.
//! * **The tree decides what exists.** Hidden entries and entries an ignore file
//!   excludes are skipped by default, and a file whose bytes are not UTF-8 text or
//!   that carries a NUL byte is skipped as binary rather than reported line by
//!   line — a grep over a mixed tree reports the text it could read, not an error
//!   per binary file.
//! * **Bounded and interruptible.** A search returns at most `max_results`
//!   entries and stops as soon as it has them. The traversal checks the request's
//!   stop latch between entries and between read chunks, so a cancel or the
//!   caller's deadline ends the work promptly instead of when the tree is
//!   exhausted; the answer itself is settled by the dispatcher.
//! * **Deterministic order.** Matches are sorted by `path` (then by `line`), so
//!   the same tree yields the same answer regardless of the target's directory
//!   order.
//!
//! Parameter problems use `bad_frame`, for the same reason `fs.*` does: the frozen
//! error table has no `invalid_argument`, and an empty pattern, an uncompilable
//! regex or an out-of-range `max_results` is a broken request rather than a search
//! outcome.

use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use globset::{GlobBuilder, GlobMatcher};
use ignore::{DirEntry, WalkBuilder};
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use serde_json::json;
use sigil_protocol::{
    EntryKind, ErrorCode, MAX_SEARCH_RESULTS, ProtocolError, SearchGlobParams, SearchGlobResult,
    SearchGrepParams, SearchGrepResult, SearchLineMatch, SearchPathMatch,
};

use crate::exec::{
    StopSignal, StreamTask, Terminal, associated, cancelled, deadline_error, decode, encode,
    routed_path,
};
use crate::fs::path;
use crate::fs::{self, DenyRoots};
use crate::workspace::Registry;

/// Longest single line `search.grep` keeps in memory.
///
/// A file with a longer "line" is not text a caller can read as lines, so it is
/// skipped as binary instead of being buffered: one pathological file must not be
/// able to exhaust the node.
pub const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// Bytes read from a file per `read` call while grepping.
const READ_CHUNK: usize = 64 * 1024;

/// `search.glob` as the dispatcher's streaming half.
///
/// The request streams nothing: a search answers in one terminal frame, but it
/// lives on the streaming side because it needs the stop latch and the relative
/// deadline, and a tree walk cannot be interrupted from the outside otherwise.
pub fn glob(
    task: StreamTask,
    deny: Arc<DenyRoots>,
    workspaces: Arc<Registry>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        let StreamTask {
            request,
            out: _out,
            stop,
        } = task;
        let params = match decode::<SearchGlobParams>(&request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        run_bounded(
            Duration::from_millis(request.deadline_ms),
            stop,
            move |stop| {
                let explicit = params.workspace.clone();
                let mut params = params;
                params.path = routed_path(&workspaces, &explicit, &params.path)?;
                let plan = plan_glob(&params, &explicit, &workspaces, &deny)?;
                walk_glob(&plan, &stop)
            },
        )
        .await
    })
}

/// `search.grep` as the dispatcher's streaming half.
pub fn grep(
    task: StreamTask,
    deny: Arc<DenyRoots>,
    workspaces: Arc<Registry>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        let StreamTask {
            request,
            out: _out,
            stop,
        } = task;
        let params = match decode::<SearchGrepParams>(&request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        run_bounded(
            Duration::from_millis(request.deadline_ms),
            stop,
            move |stop| {
                let explicit = params.workspace.clone();
                let mut params = params;
                params.path = routed_path(&workspaces, &explicit, &params.path)?;
                let plan = plan_grep(&params, &explicit, &workspaces, &deny)?;
                walk_grep(&plan, &stop)
            },
        )
        .await
    })
}

/// Run one search off the socket loop, answering `cancelled` or `timeout` as soon
/// as the stop latch is set or the deadline elapses.
///
/// The traversal itself checks the same latch, so the blocking task unwinds at its
/// next entry or read chunk instead of running to completion for an answer nobody
/// will read.
async fn run_bounded<T, F>(deadline: Duration, stop: StopSignal, job: F) -> Terminal
where
    T: Serialize + Send + 'static,
    F: FnOnce(StopSignal) -> Result<T, ProtocolError> + Send + 'static,
{
    // A request cancelled before its task started must not walk anything.
    if stop.is_stopped() {
        return Terminal::Err(cancelled("cancelled"));
    }
    let mut work = tokio::task::spawn_blocking({
        let stop = stop.clone();
        move || job(stop)
    });
    tokio::select! {
        biased;
        // The loop already answered `cancelled`; this task only stops.
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        () = tokio::time::sleep(deadline) => {
            // The frame is answered now; the walk notices the latch at its next
            // entry and drops the partial answer.
            stop.stop();
            Terminal::Err(deadline_error(deadline))
        }
        joined = &mut work => match joined {
            Ok(result) => encode(result),
            Err(error) => Terminal::Err(
                ProtocolError::new(
                    ErrorCode::UpstreamError,
                    format!("search task failed: {error}"),
                )
                .with_data(json!({ "reason": "task_failed" })),
            ),
        },
    }
}

// ---- plans ---------------------------------------------------------------

/// Everything `search.glob` decided before touching the tree.
#[derive(Debug)]
struct GlobPlan {
    /// Canonical root directory; also the `path` the result reports.
    root: PathBuf,
    pattern: Pattern,
    limit: usize,
    /// Resolved deny roots, so every entry is compared without canonicalizing.
    denied: Vec<PathBuf>,
    /// Workspace the node associated with `root`, when any.
    workspace: Option<String>,
}

/// Everything `search.grep` decided before touching the tree.
#[derive(Debug)]
struct GrepPlan {
    root: PathBuf,
    /// The root is one explicit file rather than a tree to walk.
    single: bool,
    regex: Regex,
    include: Option<Pattern>,
    limit: usize,
    denied: Vec<PathBuf>,
    workspace: Option<String>,
}

fn plan_glob(
    params: &SearchGlobParams,
    explicit: &Option<String>,
    workspaces: &Registry,
    deny: &DenyRoots,
) -> Result<GlobPlan, ProtocolError> {
    let method = "search.glob";
    let limit = limit_of(params.max_results, method)?;
    let pattern = Pattern::compile(&params.pattern, method, "pattern", false)?;
    let root = resolve_root(&params.path, deny)?;
    if !root.is_dir() {
        return Err(path::invalid(
            format!("not a directory on this node: {}", params.path),
            json!({
                "reason": path::REASON_NOT_A_DIRECTORY,
                "path": params.path,
                "method": method,
            }),
        ));
    }
    let display = path::display(&root);
    Ok(GlobPlan {
        pattern,
        limit,
        denied: deny.resolved(),
        workspace: associated(explicit.clone(), workspaces, &display),
        root,
    })
}

fn plan_grep(
    params: &SearchGrepParams,
    explicit: &Option<String>,
    workspaces: &Registry,
    deny: &DenyRoots,
) -> Result<GrepPlan, ProtocolError> {
    let method = "search.grep";
    let limit = limit_of(params.max_results, method)?;
    let regex = compile_regex(&params.pattern, params.ignore_case.unwrap_or(false), method)?;
    let include = params
        .include
        .as_deref()
        .map(|raw| Pattern::compile(raw, method, "include", true))
        .transpose()?;
    let root = resolve_root(&params.path, deny)?;
    let metadata =
        std::fs::metadata(&root).map_err(|error| path::from_io(&params.path, "stat", &error))?;
    let single = if metadata.is_dir() {
        false
    } else if metadata.is_file() {
        true
    } else {
        return Err(path::invalid(
            format!("not a regular file on this node: {}", params.path),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": "not_a_regular_file",
                "path": params.path,
                "method": method,
            }),
        ));
    };
    let display = path::display(&root);
    Ok(GrepPlan {
        single,
        regex,
        include,
        limit,
        denied: deny.resolved(),
        workspace: associated(explicit.clone(), workspaces, &display),
        root,
    })
}

/// The caller's result budget, refused when it is outside the protocol's range.
fn limit_of(max_results: u64, method: &str) -> Result<usize, ProtocolError> {
    if max_results == 0 || max_results > MAX_SEARCH_RESULTS {
        return Err(invalid_param(
            method,
            "max_results",
            &format!("must be between 1 and {MAX_SEARCH_RESULTS}"),
        ));
    }
    Ok(max_results as usize)
}

/// The canonical directory or file `raw` names, after policy.
fn resolve_root(raw: &str, deny: &DenyRoots) -> Result<PathBuf, ProtocolError> {
    path::validate(raw)?;
    let canonical =
        std::fs::canonicalize(raw).map_err(|error| path::from_io(raw, "resolve", &error))?;
    fs::ensure_allowed(&canonical, deny)?;
    Ok(canonical)
}

/// One validated root-relative glob.
#[derive(Debug)]
struct Pattern {
    matcher: GlobMatcher,
    /// True when the pattern names no directory, so it is matched against the
    /// basename at any depth: `*.rs` means the same as `**/*.rs`.
    basename: bool,
}

impl Pattern {
    /// Compile one root-relative glob.
    ///
    /// `positive_only` refuses the `!` negation prefix, which the `include`
    /// filter needs: a caller that asks which files to read cannot ask for the
    /// complement. A `search.glob` pattern keeps `!` as an ordinary character,
    /// because it names a file that may really start with one.
    fn compile(
        raw: &str,
        method: &str,
        field: &str,
        positive_only: bool,
    ) -> Result<Self, ProtocolError> {
        if raw.is_empty() {
            return Err(invalid_param(method, field, "must not be empty"));
        }
        if positive_only && raw.starts_with('!') {
            return Err(invalid_param(
                method,
                field,
                "must be a positive pattern; the negation prefix is not supported",
            ));
        }
        if raw.contains('\0') {
            return Err(invalid_param(method, field, "must not contain a NUL byte"));
        }
        if is_absolute_pattern(raw) {
            return Err(invalid_param(
                method,
                field,
                "must be relative to the searched root",
            ));
        }
        if raw.split(['/', '\\']).any(|segment| segment == "..") {
            return Err(invalid_param(
                method,
                field,
                "must not contain a `..` segment",
            ));
        }
        let glob = GlobBuilder::new(raw)
            // `*` and `?` stay inside one path segment, so a pattern means the
            // same shape of tree on every target.
            .literal_separator(true)
            .build()
            .map_err(|error| {
                invalid_param(method, field, &format!("is not a valid glob: {error}"))
            })?;
        Ok(Self {
            matcher: glob.compile_matcher(),
            basename: !raw.contains('/'),
        })
    }

    fn matches(&self, relative: &str, basename: &str) -> bool {
        if self.basename {
            self.matcher.is_match(basename)
        } else {
            self.matcher.is_match(relative)
        }
    }
}

/// True when a glob would name something above or beside the root.
///
/// A leading separator is absolute on every target, and a drive prefix is
/// absolute on Windows; neither can be a root-relative path.
fn is_absolute_pattern(raw: &str) -> bool {
    if raw.starts_with('/') || raw.starts_with('\\') {
        return true;
    }
    let mut characters = raw.chars();
    match (characters.next(), characters.next()) {
        (Some(drive), Some(':')) => drive.is_ascii_alphabetic(),
        _ => false,
    }
}

/// The compiled line matcher, or `bad_frame`.
fn compile_regex(raw: &str, ignore_case: bool, method: &str) -> Result<Regex, ProtocolError> {
    if raw.is_empty() {
        return Err(invalid_param(method, "pattern", "must not be empty"));
    }
    RegexBuilder::new(raw)
        .case_insensitive(ignore_case)
        .build()
        .map_err(|error| {
            invalid_param(
                method,
                "pattern",
                &format!("is not a valid regular expression: {error}"),
            )
        })
}

// ---- walks ---------------------------------------------------------------

fn walk_glob(plan: &GlobPlan, stop: &StopSignal) -> Result<SearchGlobResult, ProtocolError> {
    let mut matches: Vec<SearchPathMatch> = Vec::new();
    let mut truncated = false;
    for entry in walker(&plan.root, &plan.denied).build() {
        if stop.is_stopped() {
            break;
        }
        // An unreadable entry is skipped, not fatal: a search reports the tree it
        // could read, like it reports the text it could read.
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 {
            continue;
        }
        let Some(relative) = relative_of(&plan.root, entry.path()) else {
            continue;
        };
        let basename = entry.file_name().to_string_lossy().into_owned();
        if !plan.pattern.matches(&relative, &basename) {
            continue;
        }
        matches.push(SearchPathMatch {
            path: path::display(entry.path()),
            kind: kind_of(&entry),
        });
        if matches.len() >= plan.limit {
            truncated = true;
            break;
        }
    }
    matches.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(SearchGlobResult {
        path: path::display(&plan.root),
        matches,
        truncated,
        workspace: plan.workspace.clone(),
    })
}

fn walk_grep(plan: &GrepPlan, stop: &StopSignal) -> Result<SearchGrepResult, ProtocolError> {
    let mut matches: Vec<SearchLineMatch> = Vec::new();
    let mut truncated = false;
    if plan.single {
        // An explicitly named file is read even when it is hidden or matches an
        // ignore rule: the caller asked for this file, not for a tree it lives in.
        let basename = plan
            .root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let relative = basename.clone();
        if include_allows(plan, &relative, &basename) {
            let (hits, capped) = scan_file(&plan.root, &plan.regex, plan.limit, stop);
            matches = hits;
            truncated = capped;
        }
    } else {
        for entry in walker(&plan.root, &plan.denied).build() {
            if stop.is_stopped() {
                break;
            }
            let Ok(entry) = entry else { continue };
            if entry.depth() == 0 || !entry.file_type().is_some_and(|kind| kind.is_file()) {
                continue;
            }
            let Some(relative) = relative_of(&plan.root, entry.path()) else {
                continue;
            };
            let basename = entry.file_name().to_string_lossy().into_owned();
            if !include_allows(plan, &relative, &basename) {
                continue;
            }
            let remaining = plan.limit - matches.len();
            let (hits, capped) = scan_file(entry.path(), &plan.regex, remaining, stop);
            matches.extend(hits);
            if capped {
                truncated = true;
                break;
            }
        }
    }
    matches.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then_with(|| left.line.cmp(&right.line))
    });
    Ok(SearchGrepResult {
        path: path::display(&plan.root),
        matches,
        truncated,
        workspace: plan.workspace.clone(),
    })
}

fn include_allows(plan: &GrepPlan, relative: &str, basename: &str) -> bool {
    match &plan.include {
        Some(pattern) => pattern.matches(relative, basename),
        None => true,
    }
}

/// The walk every search shares: hidden and ignored entries skipped, symlinks not
/// followed, deny roots pruned, directory entries visited in path order.
fn walker(root: &Path, denied: &[PathBuf]) -> WalkBuilder {
    let mut builder = WalkBuilder::new(root);
    builder
        .standard_filters(true)
        .hidden(true)
        .parents(true)
        .ignore(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        // An ignore file describes the tree; it does not become true only when
        // the checkout happens to carry a `.git` directory.
        .require_git(false)
        .follow_links(false)
        .sort_by_file_path(|left, right| left.cmp(right));
    let denied = denied.to_vec();
    builder.filter_entry(move |entry: &DirEntry| {
        !denied.iter().any(|root| path::contains(root, entry.path()))
    });
    builder
}

/// The root-relative path of `path`, spelled with `/` on every target.
fn relative_of(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let mut text = String::new();
    for component in relative.components() {
        if !text.is_empty() {
            text.push('/');
        }
        text.push_str(&component.as_os_str().to_string_lossy());
    }
    Some(text)
}

fn kind_of(entry: &DirEntry) -> EntryKind {
    match entry.file_type() {
        Some(kind) if kind.is_file() => EntryKind::File,
        Some(kind) if kind.is_dir() => EntryKind::Directory,
        _ => EntryKind::Other,
    }
}

// ---- line scanning -------------------------------------------------------

/// Read one file and collect at most `capacity` matching lines.
///
/// Returns `(hits, capped)`. `capped` means the capacity was reached, which is
/// what turns the caller's `truncated` on. A file that turns out to be binary
/// yields no hits at all: its earlier lines are dropped rather than reported as
/// text the caller could not actually have read.
fn scan_file(
    path: &Path,
    regex: &Regex,
    capacity: usize,
    stop: &StopSignal,
) -> (Vec<SearchLineMatch>, bool) {
    if capacity == 0 {
        return (Vec::new(), true);
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        // A file the node cannot open is skipped, like a binary one.
        Err(_) => return (Vec::new(), false),
    };
    let display = path::display(path);
    let mut reader = BufReader::new(file);
    let mut chunk = vec![0u8; READ_CHUNK];
    let mut pending: Vec<u8> = Vec::new();
    let mut hits: Vec<SearchLineMatch> = Vec::new();
    let mut number = 0u64;
    loop {
        if stop.is_stopped() {
            return (hits, false);
        }
        let read = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => return (Vec::new(), false),
        };
        let mut rest = &chunk[..read];
        while let Some(index) = rest.iter().position(|byte| *byte == b'\n') {
            pending.extend_from_slice(&rest[..index]);
            number += 1;
            let text = match text_of(&pending) {
                Ok(text) => text,
                Err(()) => return (Vec::new(), false),
            };
            if regex.is_match(text) {
                hits.push(SearchLineMatch {
                    path: display.clone(),
                    line: number,
                    text: text.to_string(),
                });
                if hits.len() >= capacity {
                    return (hits, true);
                }
            }
            pending.clear();
            rest = &rest[index + 1..];
        }
        pending.extend_from_slice(rest);
        if pending.len() > MAX_LINE_BYTES {
            return (Vec::new(), false);
        }
    }
    // The last line may be unterminated; an empty tail is not a line.
    if !pending.is_empty() {
        number += 1;
        match text_of(&pending) {
            Ok(text) if regex.is_match(text) => {
                hits.push(SearchLineMatch {
                    path: display,
                    line: number,
                    text: text.to_string(),
                });
                if hits.len() >= capacity {
                    return (hits, true);
                }
            }
            Ok(_) => {}
            Err(()) => return (Vec::new(), false),
        }
    }
    (hits, false)
}

/// One line's text without its terminator, or `Err` when the line is not text.
fn text_of(bytes: &[u8]) -> Result<&str, ()> {
    if bytes.contains(&0) {
        return Err(());
    }
    let line = std::str::from_utf8(bytes).map_err(|_| ())?;
    Ok(line.strip_suffix('\r').unwrap_or(line))
}

// ---- errors --------------------------------------------------------------

/// A `bad_frame` failure for one broken parameter.
fn invalid_param(method: &str, field: &str, detail: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid {method} parameter `{field}`: {detail}"),
    )
    .with_data(json!({ "reason": "invalid_params", "field": field }))
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use sigil_protocol::{
        METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, Request, SearchGlobParams, SearchGrepParams,
    };
    use tokio::sync::mpsc;

    use super::*;
    use crate::test_support::temp_dir;

    fn write(path: PathBuf, bytes: impl AsRef<[u8]>) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parent");
        }
        std::fs::write(&path, bytes).expect("write fixture file");
    }

    /// One tree that carries every case a search has to tell apart: two depths of
    /// the same extension, a hidden directory, an ignore-file exclusion, a deny
    /// root, a binary file, a CRLF file and a non-Rust file.
    fn tree(label: &str) -> PathBuf {
        let root = std::fs::canonicalize(temp_dir(label)).expect("canonical root");
        write(root.join("a.rs"), "fn a() {}\n");
        write(root.join("b.txt"), "hello\n");
        write(root.join("src/c.rs"), "fn c() {}\n");
        write(root.join("src/deep/d.rs"), "fn d() {}\n");
        write(root.join(".hidden/h.rs"), "fn h() {}\n");
        write(root.join("ignored/i.rs"), "fn i() {}\n");
        write(root.join(".gitignore"), "ignored/\n");
        write(root.join("binary.dat"), b"\x00\x00fn b\n");
        write(root.join("latin1.dat"), b"fn \xff\n");
        write(root.join("crlf.txt"), "one\r\ntwo\r\n");
        write(root.join("secret/x.rs"), "fn x() {}\n");
        root
    }

    fn deny(root: &Path, relative: &str) -> DenyRoots {
        DenyRoots::new([path::display(&root.join(relative))])
    }

    fn glob_params(root: &Path, pattern: &str, limit: u64) -> SearchGlobParams {
        SearchGlobParams {
            path: path::display(root),
            pattern: pattern.to_string(),
            workspace: None,
            max_results: limit,
        }
    }

    fn grep_params(root: &Path, pattern: &str, limit: u64) -> SearchGrepParams {
        SearchGrepParams {
            path: path::display(root),
            pattern: pattern.to_string(),
            include: None,
            workspace: None,
            max_results: limit,
            ignore_case: None,
        }
    }

    fn run_glob(
        params: &SearchGlobParams,
        deny: &DenyRoots,
    ) -> Result<SearchGlobResult, ProtocolError> {
        let registry = Registry::new();
        let plan = plan_glob(params, &None, &registry, deny)?;
        walk_glob(&plan, &StopSignal::new())
    }

    fn run_grep(
        params: &SearchGrepParams,
        deny: &DenyRoots,
    ) -> Result<SearchGrepResult, ProtocolError> {
        let registry = Registry::new();
        let plan = plan_grep(params, &None, &registry, deny)?;
        walk_grep(&plan, &StopSignal::new())
    }

    fn glob_paths(root: &Path, result: &SearchGlobResult) -> Vec<String> {
        result
            .matches
            .iter()
            .map(|entry| {
                entry
                    .path
                    .strip_prefix(&path::display(root))
                    .expect("a match is below the root")
                    .trim_start_matches('/')
                    .to_string()
            })
            .collect()
    }

    fn grep_paths(root: &Path, result: &SearchGrepResult) -> Vec<(String, u64, String)> {
        result
            .matches
            .iter()
            .map(|entry| {
                (
                    entry
                        .path
                        .strip_prefix(&path::display(root))
                        .expect("a match is below the root")
                        .trim_start_matches('/')
                        .to_string(),
                    entry.line,
                    entry.text.clone(),
                )
            })
            .collect()
    }

    fn assert_bad_frame(error: &ProtocolError, field: &str) {
        assert_eq!(error.code.as_str(), "bad_frame", "{}", error.message);
        let data = error.data.as_ref().expect("structured data");
        assert_eq!(data["reason"], "invalid_params");
        assert_eq!(data["field"], field);
    }

    #[test]
    fn a_pattern_without_a_slash_matches_the_basename_at_any_depth() {
        let root = tree("search-glob-basename");
        let denied = deny(&root, "secret");
        let result = run_glob(&glob_params(&root, "*.rs", 100), &denied).expect("a walk");
        assert_eq!(
            glob_paths(&root, &result),
            vec!["a.rs", "src/c.rs", "src/deep/d.rs"],
            "`*.rs` must reach every depth, and only the Rust files"
        );
        assert!(!result.truncated);
        assert_eq!(result.path, path::display(&root));
        assert_eq!(
            result.matches.first().map(|entry| entry.kind),
            Some(EntryKind::File)
        );
    }

    #[test]
    fn a_pattern_with_a_slash_matches_the_root_relative_path() {
        let root = tree("search-glob-relative");
        let denied = deny(&root, "secret");
        let one_level = run_glob(&glob_params(&root, "src/*.rs", 100), &denied).expect("a walk");
        assert_eq!(glob_paths(&root, &one_level), vec!["src/c.rs"]);
        let deep = run_glob(&glob_params(&root, "src/**/*.rs", 100), &denied).expect("a walk");
        assert_eq!(glob_paths(&root, &deep), vec!["src/c.rs", "src/deep/d.rs"]);
        // A basename pattern is never applied to the absolute path, so it cannot
        // accidentally match a directory prefix.
        let directory = run_glob(&glob_params(&root, "src", 100), &denied).expect("a walk");
        assert_eq!(glob_paths(&root, &directory), vec!["src"]);
        assert_eq!(
            directory.matches.first().map(|entry| entry.kind),
            Some(EntryKind::Directory)
        );
    }

    #[test]
    fn hidden_ignored_and_denied_entries_are_skipped() {
        let root = tree("search-glob-filters");
        let denied = deny(&root, "secret");
        let result = run_glob(&glob_params(&root, "*.rs", 100), &denied).expect("a walk");
        let found = glob_paths(&root, &result);
        for skipped in [
            ".hidden/h.rs",
            "ignored/i.rs",
            "secret/x.rs",
            "binary.dat",
            "crlf.txt",
        ] {
            assert!(
                !found.iter().any(|entry| entry == skipped),
                "{skipped} must not be visited: {found:?}"
            );
        }
    }

    #[test]
    fn a_broken_pattern_or_budget_is_a_bad_frame() {
        let root = tree("search-glob-invalid");
        let denied = DenyRoots::default();
        for pattern in ["", "/etc/*", "../x", "src/../x", "a\0b", "C:/x"] {
            let error = run_glob(&glob_params(&root, pattern, 10), &denied)
                .expect_err("a broken pattern must be refused");
            assert_bad_frame(&error, "pattern");
        }
        // A leading `!` names a file, so a glob keeps it; only `include` reads it
        // as a negation it must refuse.
        let literal = run_glob(&glob_params(&root, "!*.rs", 10), &denied)
            .expect("`!` is an ordinary character in a glob");
        assert!(literal.matches.is_empty());
        for limit in [0, MAX_SEARCH_RESULTS + 1] {
            let error = run_glob(&glob_params(&root, "*.rs", limit), &denied)
                .expect_err("a budget outside the protocol range must be refused");
            assert_bad_frame(&error, "max_results");
        }
        // The extremes of the allowed range are accepted.
        for limit in [1, MAX_SEARCH_RESULTS] {
            let result = run_glob(&glob_params(&root, "*.rs", limit), &denied).expect("a walk");
            assert!(result.matches.len() <= limit as usize);
        }
    }

    #[test]
    fn glob_stops_at_the_limit_and_says_so() {
        let root = tree("search-glob-limit");
        let denied = deny(&root, "secret");
        let limited = run_glob(&glob_params(&root, "*.rs", 2), &denied).expect("a walk");
        assert_eq!(glob_paths(&root, &limited), vec!["a.rs", "src/c.rs"]);
        assert!(limited.truncated, "reaching the budget must be reported");

        let ample = run_glob(&glob_params(&root, "*.rs", 50), &denied).expect("a walk");
        assert!(!ample.truncated);
    }

    #[test]
    fn glob_needs_a_directory_root() {
        let root = tree("search-glob-file-root");
        let params = glob_params(&root.join("a.rs"), "*.rs", 10);
        let error = run_glob(&params, &DenyRoots::default()).expect_err("a file is not a root");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));
    }

    #[test]
    fn a_root_under_a_deny_root_is_refused() {
        let root = tree("search-denied-root");
        let denied = deny(&root, "secret");
        let params = glob_params(&root.join("secret"), "*.rs", 10);
        let error = run_glob(&params, &denied).expect_err("a denied root is not searched");
        assert_eq!(error.code.as_str(), "path_denied");
        assert_eq!(error.reason(), Some("deny_root"));
    }

    #[test]
    fn a_root_outside_every_grant_root_is_refused() {
        let root = tree("search-granted-root");
        let src = root.join("src");
        let granted = DenyRoots::default().scoped([path::display(&src)]);

        // A granted root is searched, and every match is below it: a walk can
        // never name something the same policy would refuse.
        let result = run_glob(&glob_params(&src, "*.rs", 10), &granted).expect("a granted walk");
        assert_eq!(glob_paths(&src, &result), vec!["c.rs", "deep/d.rs"]);

        let error = run_glob(&glob_params(&root, "*.rs", 10), &granted)
            .expect_err("a root outside the grant is not searched");
        assert_eq!(error.code.as_str(), "grant_denied");
        assert_eq!(error.reason(), Some("grant_root"));

        let error = run_grep(&grep_params(&root, "fn a", 10), &granted)
            .expect_err("grep resolves the same root");
        assert_eq!(error.code.as_str(), "grant_denied");
    }

    #[test]
    fn grep_reports_stable_ordered_lines_without_terminators() {
        let root = tree("search-grep-order");
        let denied = deny(&root, "secret");
        let result = run_grep(&grep_params(&root, "two|fn a", 100), &denied).expect("a walk");
        assert_eq!(
            grep_paths(&root, &result),
            vec![
                ("a.rs".to_string(), 1, "fn a() {}".to_string()),
                // The CRLF file reports the line without its `\r`.
                ("crlf.txt".to_string(), 2, "two".to_string()),
            ]
        );
        assert!(!result.truncated);
        assert_eq!(result.path, path::display(&root));
    }

    #[test]
    fn grep_skips_binary_and_non_utf8_files() {
        let root = tree("search-grep-binary");
        let denied = deny(&root, "secret");
        let result = run_grep(&grep_params(&root, "fn", 100), &denied).expect("a walk");
        let found: Vec<String> = grep_paths(&root, &result)
            .into_iter()
            .map(|(path, _, _)| path)
            .collect();
        assert!(!found.iter().any(|path| path == "binary.dat"));
        assert!(!found.iter().any(|path| path == "latin1.dat"));
        assert!(found.iter().any(|path| path == "a.rs"));
    }

    #[test]
    fn grep_include_narrows_the_files_it_reads() {
        let root = tree("search-grep-include");
        let denied = deny(&root, "secret");
        let mut params = grep_params(&root, "fn", 100);
        params.include = Some("*.rs".to_string());
        let basename = run_grep(&params, &denied).expect("a walk");
        assert_eq!(
            grep_paths(&root, &basename)
                .into_iter()
                .map(|(path, _, _)| path)
                .collect::<Vec<_>>(),
            vec!["a.rs", "src/c.rs", "src/deep/d.rs"]
        );

        params.include = Some("src/*.rs".to_string());
        let scoped = run_grep(&params, &denied).expect("a walk");
        assert_eq!(
            grep_paths(&root, &scoped)
                .into_iter()
                .map(|(path, _, _)| path)
                .collect::<Vec<_>>(),
            vec!["src/c.rs"]
        );
    }

    #[test]
    fn grep_reads_one_named_file_even_when_it_is_hidden() {
        let root = tree("search-grep-single");
        let file = root.join(".hidden/h.rs");
        let params = grep_params(&file, "fn h", 10);
        let result = run_grep(&params, &DenyRoots::default()).expect("a walk");
        assert_eq!(result.path, path::display(&file));
        assert_eq!(
            grep_paths(&file, &result),
            vec![("".to_string(), 1, "fn h() {}".to_string())]
        );
        // A rooted glob sees the explicitly named file by its own basename.
        let mut included = grep_params(&file, "fn h", 10);
        included.include = Some("**/*.rs".to_string());
        let included = run_grep(&included, &DenyRoots::default()).expect("a walk");
        assert_eq!(included.matches.len(), 1);
        // An `include` that cannot match the file's own name filters it out.
        let mut filtered = grep_params(&file, "fn h", 10);
        filtered.include = Some("*.txt".to_string());
        let empty = run_grep(&filtered, &DenyRoots::default()).expect("a walk");
        assert!(empty.matches.is_empty());
        assert!(!empty.truncated);
    }

    #[test]
    fn grep_refuses_a_broken_regex_or_include() {
        let root = tree("search-grep-invalid");
        let denied = DenyRoots::default();
        for pattern in ["", "(", "a{2,1}"] {
            let error = run_grep(&grep_params(&root, pattern, 10), &denied)
                .expect_err("a broken regex must be refused");
            assert_bad_frame(&error, "pattern");
        }
        for include in ["", "!*.rs", "../*.rs", "src/[", "C:/x"] {
            let mut params = grep_params(&root, "fn", 10);
            params.include = Some(include.to_string());
            let error = run_grep(&params, &denied).expect_err("a broken include must be refused");
            assert_bad_frame(&error, "include");
        }
        let error = run_grep(&grep_params(&root, "fn", 0), &denied)
            .expect_err("a zero budget must be refused");
        assert_bad_frame(&error, "max_results");
    }

    #[test]
    fn grep_ignores_case_only_when_asked() {
        let root = tree("search-grep-case");
        let denied = DenyRoots::default();
        let sensitive = run_grep(&grep_params(&root, "TWO", 10), &denied).expect("a walk");
        assert!(sensitive.matches.is_empty());
        let mut params = grep_params(&root, "TWO", 10);
        params.ignore_case = Some(true);
        let insensitive = run_grep(&params, &denied).expect("a walk");
        assert_eq!(
            grep_paths(&root, &insensitive),
            vec![("crlf.txt".to_string(), 2, "two".to_string())]
        );

        let unicode = root.join("unicode.txt");
        std::fs::write(&unicode, "ſ\n").expect("write Unicode case sample");
        let sensitive = run_grep(&grep_params(&unicode, "s", 10), &denied)
            .expect("case-sensitive Unicode control");
        assert!(sensitive.matches.is_empty());
        let mut params = grep_params(&unicode, "s", 10);
        params.ignore_case = Some(true);
        let folded = run_grep(&params, &denied).expect("Unicode simple case folding");
        assert_eq!(folded.matches.len(), 1);
    }

    #[test]
    fn grep_stops_at_the_limit_and_says_so() {
        let root = tree("search-grep-limit");
        let denied = deny(&root, "secret");
        let limited = run_grep(&grep_params(&root, "fn", 2), &denied).expect("a walk");
        assert_eq!(limited.matches.len(), 2);
        assert!(limited.truncated);
        // Still ordered by path even though the walk stopped early.
        let paths: Vec<String> = grep_paths(&root, &limited)
            .into_iter()
            .map(|(path, _, _)| path)
            .collect();
        let mut sorted = paths.clone();
        sorted.sort();
        assert_eq!(paths, sorted);
    }

    #[test]
    fn a_missing_root_is_path_invalid() {
        let root = tree("search-missing");
        let missing = root.join("nope");
        let error = run_grep(&grep_params(&missing, "fn", 10), &DenyRoots::default())
            .expect_err("a missing root cannot be searched");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
        let error = run_glob(&glob_params(&missing, "*.rs", 10), &DenyRoots::default())
            .expect_err("a missing root cannot be walked");
        assert_eq!(error.code.as_str(), "path_invalid");
    }

    fn stream_task(
        id: &str,
        method: &str,
        params: serde_json::Value,
        stop: StopSignal,
    ) -> (StreamTask, mpsc::Receiver<sigil_protocol::WeavedToSigil>) {
        let (out, rx) = mpsc::channel(4);
        let task = StreamTask {
            request: Request {
                id: id.to_string(),
                method: method.to_string(),
                params,
                agent: None,
                session: None,
                grant_roots: Some(vec![std::env::temp_dir().to_string_lossy().into_owned()]),
                grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
                deadline_ms: 5_000,
            },
            out,
            stop,
        };
        (task, rx)
    }

    #[tokio::test]
    async fn a_pre_cancelled_search_answers_cancelled_without_planning_or_walking() {
        let root = tree("search-cancel").join("missing");
        let params = serde_json::to_value(glob_params(&root, "*.rs", 100)).expect("params encode");
        let stop = StopSignal::new();
        stop.stop();
        let (task, _rx) = stream_task("g1", METHOD_SEARCH_GLOB, params, stop);
        let terminal = glob(
            task,
            Arc::new(DenyRoots::default()),
            Arc::new(Registry::new()),
        )
        .await;
        match terminal {
            Terminal::Err(error) => {
                assert_eq!(error.code.as_str(), "cancelled");
                assert_eq!(error.reason(), Some("cancelled"));
            }
            Terminal::Ok(result) => panic!("a cancelled search must not answer results: {result}"),
        }
    }

    #[tokio::test]
    async fn a_cancelled_grep_answering_mid_walk_is_also_cancelled() {
        let root = tree("search-cancel-grep");
        let params = serde_json::to_value(grep_params(&root, "fn", 100)).expect("params encode");
        let stop = StopSignal::new();
        stop.stop();
        let (task, _rx) = stream_task("g2", METHOD_SEARCH_GREP, params, stop);
        let terminal = grep(
            task,
            Arc::new(DenyRoots::default()),
            Arc::new(Registry::new()),
        )
        .await;
        match terminal {
            Terminal::Err(error) => assert_eq!(error.code.as_str(), "cancelled"),
            Terminal::Ok(result) => panic!("a cancelled search must not answer results: {result}"),
        }
    }

    #[tokio::test]
    async fn a_missed_deadline_answers_timeout_and_stops_the_walk() {
        let stop = StopSignal::new();
        let terminal = run_bounded(Duration::from_millis(20), stop.clone(), |stop| {
            // A walk that would take far longer than the deadline, and that only
            // ends because the latch is set for it.
            while !stop.is_stopped() {
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(())
        })
        .await;
        match terminal {
            Terminal::Err(error) => {
                assert_eq!(error.code.as_str(), "timeout");
                let data = error.data.expect("structured data");
                assert_eq!(data["reason"], "deadline");
                assert_eq!(data["deadline_ms"], 20);
            }
            Terminal::Ok(result) => panic!("a missed deadline must not answer results: {result}"),
        }
        assert!(
            stop.is_stopped(),
            "answering `timeout` must also stop the work behind it"
        );
    }

    #[test]
    fn a_walked_path_is_root_relative_and_slash_separated() {
        let root = Path::new("/work/proj");
        assert_eq!(
            relative_of(root, &root.join("src").join("deep").join("a.rs")).as_deref(),
            Some("src/deep/a.rs")
        );
        assert_eq!(relative_of(root, root).as_deref(), Some(""));
        assert_eq!(relative_of(root, Path::new("/other/a.rs")), None);
    }

    #[test]
    fn an_absolute_glob_names_something_beside_the_root() {
        for pattern in ["/etc/passwd", "\\windows", "C:/Users", "c:relative"] {
            assert!(is_absolute_pattern(pattern), "{pattern}");
        }
        for pattern in ["src/a.rs", "*.rs", "note:todo", "src/C:/x"] {
            assert!(!is_absolute_pattern(pattern), "{pattern}");
        }
    }
}
