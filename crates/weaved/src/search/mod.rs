//! `search.glob` and `search.grep`: bounded, cancellable tree search.
//!
//! Five rules shape this module:
//!
//! * **One root, resolved first.** `path` names the root the walk starts at. A
//!   `workspace` makes it relative to that registered root; either way it is
//!   syntax-checked and canonicalized before anything is opened, exactly like
//!   `fs.*`. `glob` needs a directory, `grep` accepts one file or one directory.
//! * **Nothing outside the tree.** The glob is matched against the root-relative
//!   path, never against the absolute one: a pattern that is absolute, carries a
//!   NUL byte or any `..` segment is a broken request, and symlinks are never
//!   followed, so a match cannot name something a `fs.read` of the same root
//!   would not reach either.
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
    DETAIL_NOT_A_REGULAR_FILE, EntryKind, ErrorCode, MAX_SEARCH_RESULTS, ProtocolError,
    REASON_TASK_FAILED, SearchGlobParams, SearchGlobResult, SearchGrepParams, SearchGrepResult,
    SearchLineMatch, SearchPathMatch,
};

use crate::exec::{
    StopSignal, StreamTask, Terminal, associated, cancelled, deadline_error, decode, encode,
    routed_path,
};
use crate::fs::{invalid_param, path};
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
pub fn glob(task: StreamTask, workspaces: Arc<Registry>) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        let StreamTask {
            request,
            out: _out,
            stop,
            ..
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
                let plan = plan_glob(&params, &explicit, &workspaces)?;
                walk_glob(&plan, &stop)
            },
        )
        .await
    })
}

/// `search.grep` as the dispatcher's streaming half.
pub fn grep(task: StreamTask, workspaces: Arc<Registry>) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        let StreamTask {
            request,
            out: _out,
            stop,
            ..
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
                let plan = plan_grep(&params, &explicit, &workspaces)?;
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
                .with_data(json!({ "reason": REASON_TASK_FAILED })),
            ),
        },
    }
}

// ---- plans ---------------------------------------------------------------

use crate::selection::{SEARCH_GLOB, SEARCH_GREP, Selector, SliceItems, read_items};

/// Everything `search.glob` decided before touching the tree.
#[derive(Debug)]
struct GlobPlan {
    /// Canonical root directory; also the `path` the result reports.
    root: PathBuf,
    pattern: Pattern,
    limit: usize,
    selector: Vec<String>,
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
    selector: Vec<String>,
    workspace: Option<String>,
}

fn plan_glob(
    params: &SearchGlobParams,
    explicit: &Option<String>,
    workspaces: &Registry,
) -> Result<GlobPlan, ProtocolError> {
    let method = "search.glob";
    let limit = limit_of(params.max_results, method)?;
    let selector = params.selector.clone().unwrap_or_default();
    Selector::parse(selector.iter().map(String::as_str), SEARCH_GLOB)
        .map_err(|error| error.protocol(SEARCH_GLOB.action))?;
    let pattern = Pattern::compile(&params.pattern, method, "pattern", false)?;
    let root = resolve_root(&params.path)?;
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
        selector,
        workspace: associated(explicit.clone(), workspaces, &display),
        root,
    })
}

fn plan_grep(
    params: &SearchGrepParams,
    explicit: &Option<String>,
    workspaces: &Registry,
) -> Result<GrepPlan, ProtocolError> {
    let method = "search.grep";
    let limit = limit_of(params.max_results, method)?;
    let selector = params.selector.clone().unwrap_or_default();
    Selector::parse(selector.iter().map(String::as_str), SEARCH_GREP)
        .map_err(|error| error.protocol(SEARCH_GREP.action))?;
    let regex = compile_regex(&params.pattern, params.ignore_case.unwrap_or(false), method)?;
    let include = params
        .include
        .as_deref()
        .map(|raw| Pattern::compile(raw, method, "include", true))
        .transpose()?;
    let root = resolve_root(&params.path)?;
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
                "detail": DETAIL_NOT_A_REGULAR_FILE,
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
        selector,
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

/// The canonical directory or file `raw` names.
fn resolve_root(raw: &str) -> Result<PathBuf, ProtocolError> {
    path::validate(raw)?;
    std::fs::canonicalize(raw).map_err(|error| path::from_io(raw, "resolve", &error))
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
    for entry in walker(&plan.root).build() {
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
    let source = SliceItems {
        items: &matches,
        source_truncated: truncated,
    };
    let page = read_items(
        &source,
        &plan.selector,
        SEARCH_GLOB,
        SEARCH_GLOB.default_items as usize,
    )
    .map_err(|error| error.protocol(SEARCH_GLOB.action))?;
    Ok(SearchGlobResult {
        path: path::display(&plan.root),
        matches: page.items.into_iter().cloned().collect(),
        total: page.total as u32,
        truncated: page.truncated,
        next_selector: page.next_selector,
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
        for entry in walker(&plan.root).build() {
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
    let source = SliceItems {
        items: &matches,
        source_truncated: truncated,
    };
    let page = read_items(
        &source,
        &plan.selector,
        SEARCH_GREP,
        SEARCH_GREP.default_items as usize,
    )
    .map_err(|error| error.protocol(SEARCH_GREP.action))?;
    Ok(SearchGrepResult {
        path: path::display(&plan.root),
        matches: page.items.into_iter().cloned().collect(),
        total: page.total as u32,
        truncated: page.truncated,
        next_selector: page.next_selector,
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
/// followed, directory entries visited in path order.
fn walker(root: &Path) -> WalkBuilder {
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

#[cfg(test)]
mod tests;
