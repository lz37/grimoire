//! `search.glob` and `search.grep`: cancellable tree search.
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
//! * **Every match, and the page is the selector's.** A search keeps the whole
//!   match set and renders it as one Markdown document; the shared line core
//!   decides what one page holds, so no fixed count hides a match past a budget.
//!   `grep mode=count` counts a file's matching lines without keeping them. The
//!   traversal still checks the request's stop latch between entries and between
//!   read chunks, so a cancel or the caller's deadline ends the work promptly
//!   instead of when the tree is exhausted; the answer itself is settled by the
//!   dispatcher. `glob` alone may take `max_results`, a scan bound for an
//!   internal caller that needs a bounded fact set of its own — a hint probe, a
//!   context gatherer — never a model page.
//! * **Deterministic documents.** Matches are collected in walk order and the
//!   renderer orders them by path (then by line) in code-point order, so the same
//!   tree yields the same answer regardless of the target's directory order.
//!
//! Paths are model paths: target-native absolute for a node call, relative to the
//! workspace root for a call that named a workspace. The relative spelling is
//! always taken from the *workspace* root, never from the searched subdirectory,
//! so a result can be copied straight back into `read` or `edit`.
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
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::fs::EntryKind;
use sigil_protocol::rpc::search::{
  GrepMode, SearchFileCount, SearchGlobParams, SearchGlobResult, SearchGrepParams,
  SearchGrepResult, SearchGrepRows, SearchLineMatch, SearchPathMatch,
};
use sigil_protocol::rpc::shared::{
  DETAIL_NOT_A_REGULAR_FILE, MAX_SEARCH_RESULTS, REASON_IO_ERROR, REASON_TASK_FAILED,
};
use vfs_core::{Capability, SEARCH_GLOB, SEARCH_GREP, SEARCH_GREP_COUNT, Selector};

use crate::exec::{
  StopSignal, StreamTask, Terminal, associated, cancelled, deadline_error, decode, encode,
  model_root, replayable_path, routed_path,
};
use crate::fs::program::{ProgramItems, finish_object};
use crate::fs::{invalid_param, path};
use crate::shell::NodeCwd;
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
  workspaces: Arc<Registry>,
  node_cwd: NodeCwd,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    let mut params = match decode::<SearchGlobParams>(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    run_bounded(
      Duration::from_millis(request.deadline_ms),
      stop,
      move |stop| {
        let explicit = params.workspace.clone();
        resolve_search_path(&mut params.path, &explicit, &workspaces, &node_cwd)?;
        let plan = plan_glob(&params, &explicit, &workspaces)?;
        walk_glob(&plan, &stop)
      },
    )
    .await
  })
}

/// `search.grep` as the dispatcher's streaming half.
pub fn grep(
  task: StreamTask,
  workspaces: Arc<Registry>,
  node_cwd: NodeCwd,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    let mut params = match decode::<SearchGrepParams>(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    run_bounded(
      Duration::from_millis(request.deadline_ms),
      stop,
      move |stop| {
        let explicit = params.workspace.clone();
        resolve_search_path(&mut params.path, &explicit, &workspaces, &node_cwd)?;
        let plan = plan_grep(&params, &explicit, &workspaces)?;
        walk_grep(&plan, &stop)
      },
    )
    .await
  })
}

/// Resolve an omitted or explicit search root the way a filesystem call does.
///
/// A workspace call omits `path` to mean its own root; a bare node call asks the
/// node's safe default cwd, never the host process environment. Once resolved,
/// the path goes through the same workspace routing and validation as an
/// explicit root.
fn resolve_search_path(
  path: &mut Option<String>,
  explicit: &Option<String>,
  workspaces: &Registry,
  node_cwd: &NodeCwd,
) -> Result<(), ProtocolError> {
  let raw = match path.take() {
    Some(raw) => raw,
    None if explicit.is_some() => ".".to_string(),
    None => path::display(&node_cwd.resolve_omitted_field("path")?),
  };
  *path = Some(routed_path(workspaces, explicit, &raw)?);
  Ok(())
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

/// Everything `search.glob` decided before touching the tree.
#[derive(Debug)]
struct GlobPlan {
  /// Canonical root directory the walk visits.
  root: PathBuf,
  /// The root as the node accepted it, before canonicalization. Only used to
  /// keep the result's path replayable when a link takes the canonical root
  /// outside the workspace the caller named.
  requested: PathBuf,
  /// Registered root of the workspace the caller named, when it named one;
  /// every displayed path is relative to it.
  workspace_root: Option<PathBuf>,
  pattern: Pattern,
  /// Most matches the walk keeps, when the caller asked for a bounded scan.
  limit: Option<usize>,
  selector: Vec<String>,
  /// Raw program-data budget, when the call opted in.
  program_bytes: Option<u64>,
  /// Workspace the node associated with `root`, when any.
  workspace: Option<String>,
}

/// Everything `search.grep` decided before touching the tree.
#[derive(Debug)]
struct GrepPlan {
  root: PathBuf,
  /// The root as the node accepted it, before canonicalization; see [`GlobPlan`].
  requested: PathBuf,
  workspace_root: Option<PathBuf>,
  /// The root is one explicit file rather than a tree to walk.
  single: bool,
  regex: Regex,
  include: Option<Pattern>,
  mode: GrepMode,
  selector: Vec<String>,
  /// Raw program-data budget, when the call opted in.
  program_bytes: Option<u64>,
  workspace: Option<String>,
}

fn plan_glob(
  params: &SearchGlobParams,
  explicit: &Option<String>,
  workspaces: &Registry,
) -> Result<GlobPlan, ProtocolError> {
  let method = "search.glob";
  let limit = params
    .max_results
    .map(|max| limit_of(max, method))
    .transpose()?;
  let selector = params.selector.clone().unwrap_or_default();
  Selector::parse(selector.iter().map(String::as_str), SEARCH_GLOB)
    .map_err(|error| error.protocol(&SEARCH_GLOB.action))?;
  let pattern = Pattern::compile(&params.pattern, method, "pattern", false)?;
  let raw = params
    .path
    .as_deref()
    .ok_or_else(|| invalid_param(method, "path", "is required"))?;
  let root = resolve_root(raw)?;
  if !root.is_dir() {
    return Err(path::invalid(
      format!("not a directory on this node: {raw}"),
      json!({
          "reason": path::REASON_NOT_A_DIRECTORY,
          "path": raw,
          "method": method,
      }),
    ));
  }
  let display = path::display(&root);
  Ok(GlobPlan {
    pattern,
    limit,
    selector,
    program_bytes: params.program_bytes,
    requested: PathBuf::from(raw),
    workspace_root: model_root(workspaces, explicit.as_deref())?,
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
  let selector = params.selector.clone().unwrap_or_default();
  let mode = params.mode.unwrap_or_default();
  Selector::parse(selector.iter().map(String::as_str), mode_capability(mode))
    .map_err(|error| error.protocol(&mode_capability(mode).action))?;
  let regex = compile_regex(&params.pattern, params.ignore_case.unwrap_or(false), method)?;
  let include = params
    .include
    .as_deref()
    .map(|raw| Pattern::compile(raw, method, "include", true))
    .transpose()?;
  let raw = params
    .path
    .as_deref()
    .ok_or_else(|| invalid_param(method, "path", "is required"))?;
  let root = resolve_root(raw)?;
  let metadata = std::fs::metadata(&root).map_err(|error| path::from_io(raw, "stat", &error))?;
  let single = if metadata.is_dir() {
    false
  } else if metadata.is_file() {
    true
  } else {
    return Err(path::invalid(
      format!("not a regular file on this node: {raw}"),
      json!({
          "reason": path::REASON_ILLEGAL_ON_TARGET,
          "detail": DETAIL_NOT_A_REGULAR_FILE,
          "path": raw,
          "method": method,
      }),
    ));
  };
  let display = path::display(&root);
  Ok(GrepPlan {
    single,
    regex,
    include,
    mode,
    selector,
    program_bytes: params.program_bytes,
    requested: PathBuf::from(raw),
    workspace_root: model_root(workspaces, explicit.as_deref())?,
    workspace: associated(explicit.clone(), workspaces, &display),
    root,
  })
}

/// The document capability one grep mode renders: matching lines, or counts.
fn mode_capability(mode: GrepMode) -> Capability {
  match mode {
    GrepMode::Content => SEARCH_GREP,
    GrepMode::Count => SEARCH_GREP_COUNT,
  }
}

/// The caller's scan budget, refused when it is outside the protocol's range.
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
      .map_err(|error| invalid_param(method, field, &format!("is not a valid glob: {error}")))?;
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

/// One match's model path, rebased on the spelling of the search root.
///
/// Every walked entry is under the canonical search root, so a root the
/// workspace cannot name is still copyable: its matches keep the root's
/// accepted spelling followed by the canonical suffix. A bare node call and a
/// target that is not below the root keep their own absolute spelling instead of
/// an invented relative one.
fn match_path(
  canonical_root: &Path,
  shown_root: &str,
  workspace_root: Option<&Path>,
  target: &Path,
) -> String {
  let shown = path::model(target, workspace_root);
  if workspace_root.is_none() || !Path::new(&shown).is_absolute() {
    return shown;
  }
  let Ok(suffix) = target.strip_prefix(canonical_root) else {
    return shown;
  };
  if suffix.as_os_str().is_empty() {
    return shown_root.to_string();
  }
  if shown_root == "." {
    return path::display(suffix);
  }
  path::display(&Path::new(shown_root).join(suffix))
}

fn walk_glob(plan: &GlobPlan, stop: &StopSignal) -> Result<SearchGlobResult, ProtocolError> {
  let root = plan.workspace_root.as_deref();
  let shown_root = replayable_path(root, &plan.requested, path::model(&plan.root, root));
  let mut matches: Vec<SearchPathMatch> = Vec::new();
  let mut io_failed = false;
  for entry in walker(&plan.root).build() {
    if stop.is_stopped() {
      break;
    }
    // An unreadable entry is skipped, not fatal: a search reports the tree it
    // could read, like it reports the text it could read. Program data still
    // marks the answer partial so a read failure is not reported as a
    // complete zero-match walk.
    let entry = match entry {
      Ok(entry) => entry,
      Err(_) => {
        io_failed = true;
        continue;
      }
    };
    if entry.error().is_some_and(|error| error.is_io()) {
      io_failed = true;
    }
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
      path: match_path(&plan.root, &shown_root, root, entry.path()),
      kind: kind_of(&entry),
    });
    if plan.limit.is_some_and(|limit| matches.len() >= limit) {
      break;
    }
  }
  let total = u32::try_from(matches.len()).unwrap_or(u32::MAX);
  let program = plan.program_bytes.map(|max_bytes| {
    let mut order: Vec<usize> = (0..matches.len()).collect();
    order.sort_unstable_by(|left, right| matches[*left].path.cmp(&matches[*right].path));
    let mut items = ProgramItems::new(max_bytes);
    for index in order {
      if !items.push(&matches[index]) {
        break;
      }
    }
    let data = finish_object(items, max_bytes, |rows| {
      json!({
        "path": shown_root.as_str(),
        "matches": rows,
        "total": total,
      })
    });
    let data = if plan.limit.is_some_and(|limit| matches.len() >= limit) {
      data.incomplete("max_results")
    } else {
      data
    };
    if io_failed {
      data.incomplete(REASON_IO_ERROR)
    } else {
      data
    }
  });
  let rendered = vfs_render::search::read_glob(&matches, &plan.selector)
    .map_err(|error| error.protocol(&SEARCH_GLOB.action))?;
  Ok(SearchGlobResult {
    path: shown_root,
    matches: rendered
      .match_indices
      .iter()
      .map(|index| matches[*index].clone())
      .collect(),
    total,
    page: rendered.page.into(),
    workspace: plan.workspace.clone(),
    program,
  })
}

fn walk_grep(plan: &GrepPlan, stop: &StopSignal) -> Result<SearchGrepResult, ProtocolError> {
  let root = plan.workspace_root.as_deref();
  let shown_root = replayable_path(root, &plan.requested, path::model(&plan.root, root));
  let (rows, total, page, program) = match plan.mode {
    GrepMode::Content => {
      let mut program_items = plan.program_bytes.map(ProgramItems::new);
      let (matches, io_failed) = grep_lines(plan, root, &shown_root, stop, &mut program_items);
      let total = u32::try_from(matches.len()).unwrap_or(u32::MAX);
      let program = match (program_items, plan.program_bytes) {
        (Some(items), Some(max_bytes)) => Some({
          let data = finish_object(items, max_bytes, |mut rows| {
            rows.sort_by(|left, right| {
              row_path(left)
                .cmp(row_path(right))
                .then_with(|| row_line(left).cmp(&row_line(right)))
            });
            json!({
              "path": shown_root.as_str(),
              "matches": rows,
              "total": total,
            })
          });
          if io_failed {
            data.incomplete(REASON_IO_ERROR)
          } else {
            data
          }
        }),
        _ => None,
      };
      let rendered = vfs_render::search::read_matches(&matches, &plan.selector)
        .map_err(|error| error.protocol(&SEARCH_GREP.action))?;
      let served = rendered
        .match_indices
        .iter()
        .map(|index| matches[*index].clone())
        .collect();
      (
        SearchGrepRows::Content { matches: served },
        total,
        rendered.page,
        program,
      )
    }
    GrepMode::Count => {
      let (counts, io_failed) = grep_counts(plan, root, &shown_root, stop);
      let total = u32::try_from(counts.len()).unwrap_or(u32::MAX);
      let program = plan.program_bytes.map(|max_bytes| {
        let mut order: Vec<usize> = (0..counts.len()).collect();
        order.sort_unstable_by(|left, right| counts[*left].path.cmp(&counts[*right].path));
        let mut items = ProgramItems::new(max_bytes);
        for index in order {
          if !items.push(&counts[index]) {
            break;
          }
        }
        let data = finish_object(items, max_bytes, |rows| {
          json!({
            "path": shown_root.as_str(),
            "counts": rows,
            "total": total,
          })
        });
        if io_failed {
          data.incomplete(REASON_IO_ERROR)
        } else {
          data
        }
      });
      let rendered = vfs_render::search::read_counts(&counts, &plan.selector)
        .map_err(|error| error.protocol(&SEARCH_GREP_COUNT.action))?;
      let served = rendered
        .count_indices
        .iter()
        .map(|index| counts[*index].clone())
        .collect();
      (
        SearchGrepRows::Count { counts: served },
        total,
        rendered.page,
        program,
      )
    }
  };
  Ok(SearchGrepResult {
    path: shown_root,
    rows,
    total,
    page: page.into(),
    workspace: plan.workspace.clone(),
    program,
  })
}

fn row_path(row: &Value) -> &str {
  row.get("path").and_then(Value::as_str).unwrap_or("")
}

fn row_line(row: &Value) -> u64 {
  row.get("line").and_then(Value::as_u64).unwrap_or(0)
}

/// Every matching line the search keeps, in walk order.
fn grep_lines(
  plan: &GrepPlan,
  root: Option<&Path>,
  shown_root: &str,
  stop: &StopSignal,
  program: &mut Option<ProgramItems>,
) -> (Vec<SearchLineMatch>, bool) {
  let mut matches: Vec<SearchLineMatch> = Vec::new();
  let mut io_failed = false;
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
      io_failed |= collect_lines(
        plan,
        &plan.root,
        root,
        shown_root,
        stop,
        &mut matches,
        program,
      );
    }
    return (matches, io_failed);
  }
  for entry in walker(&plan.root).build() {
    if stop.is_stopped() {
      break;
    }
    let entry = match entry {
      Ok(entry) => entry,
      Err(_) => {
        io_failed = true;
        continue;
      }
    };
    if entry.error().is_some_and(|error| error.is_io()) {
      io_failed = true;
    }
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
    io_failed |= collect_lines(
      plan,
      entry.path(),
      root,
      shown_root,
      stop,
      &mut matches,
      program,
    );
  }
  (matches, io_failed)
}

/// One matched line waiting for its next-line context.
struct PendingProgramMatch {
  line: u64,
  column: u64,
  text: String,
  before: Option<String>,
}

/// One program grep row, borrowed while it is measured against the budget.
#[derive(Serialize)]
struct ProgramLineMatch<'a> {
  path: &'a str,
  line: u64,
  column: u64,
  text: &'a str,
  #[serde(skip_serializing_if = "Option::is_none")]
  before: Option<Vec<&'a str>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  after: Option<Vec<&'a str>>,
}

fn push_program_match(
  items: &mut ProgramItems,
  path: &str,
  done: &PendingProgramMatch,
  after: Option<&str>,
) {
  let row = ProgramLineMatch {
    path,
    line: done.line,
    column: done.column,
    text: &done.text,
    before: done.before.as_deref().map(|text| vec![text]),
    after: after.map(|text| vec![text]),
  };
  items.push(&row);
}

/// Append one file's matching lines, or nothing when the file is not text.
fn collect_lines(
  plan: &GrepPlan,
  file: &Path,
  root: Option<&Path>,
  shown_root: &str,
  stop: &StopSignal,
  matches: &mut Vec<SearchLineMatch>,
  program: &mut Option<ProgramItems>,
) -> bool {
  let shown = match_path(&plan.root, shown_root, root, file);
  let mut hits: Vec<SearchLineMatch> = Vec::new();
  let checkpoint = program.as_ref().map(ProgramItems::checkpoint);
  let mut pending: Option<PendingProgramMatch> = None;
  let want_context = program.as_ref().is_some_and(|items| !items.is_over());
  let scanned = {
    let mut visit = |line: u64, text: &str, column: Option<u64>, previous: Option<&str>| {
      if let Some(items) = program.as_mut() {
        if let Some(done) = pending.take() {
          push_program_match(items, &shown, &done, Some(text));
        }
        if let Some(column) = column
          && !items.is_over()
        {
          let base = ProgramLineMatch {
            path: &shown,
            line,
            column,
            text,
            before: previous.map(|line| vec![line]),
            after: None,
          };
          if items.fits(&base) {
            pending = Some(PendingProgramMatch {
              line,
              column,
              text: text.to_string(),
              before: previous.map(str::to_string),
            });
          }
        }
      }
      if column.is_some() {
        hits.push(SearchLineMatch {
          path: shown.clone(),
          line,
          text: text.to_string(),
        });
      }
      true
    };
    scan_file(file, &plan.regex, stop, want_context, &mut visit)
  };
  match scanned {
    Ok(true) => {
      if let (Some(items), Some(done)) = (program.as_mut(), pending.take()) {
        push_program_match(items, &shown, &done, None);
      }
      matches.append(&mut hits);
      false
    }
    Ok(false) => {
      // Binary or otherwise non-text content is deliberately skipped; its
      // earlier rows are rolled back exactly as before.
      if let (Some(items), Some(checkpoint)) = (program.as_mut(), checkpoint) {
        items.rollback(checkpoint);
      }
      false
    }
    Err(_) => {
      // A real open/read failure hides whatever the file held; keep the
      // partial display behavior but let program data report incompleteness.
      if let (Some(items), Some(checkpoint)) = (program.as_mut(), checkpoint) {
        items.rollback(checkpoint);
      }
      true
    }
  }
}

/// Every file with at least one match and its count, in walk order.
///
/// Counting keeps no line text: a file that matches a million times costs one
/// counter, so `mode=count` answers the complete set at the cost of the scan.
fn grep_counts(
  plan: &GrepPlan,
  root: Option<&Path>,
  shown_root: &str,
  stop: &StopSignal,
) -> (Vec<SearchFileCount>, bool) {
  let mut counts: Vec<SearchFileCount> = Vec::new();
  let mut io_failed = false;
  if plan.single {
    let basename = plan
      .root
      .file_name()
      .map(|name| name.to_string_lossy().into_owned())
      .unwrap_or_default();
    let relative = basename.clone();
    if include_allows(plan, &relative, &basename) {
      io_failed |= collect_count(plan, &plan.root, root, shown_root, stop, &mut counts);
    }
    return (counts, io_failed);
  }
  for entry in walker(&plan.root).build() {
    if stop.is_stopped() {
      break;
    }
    let entry = match entry {
      Ok(entry) => entry,
      Err(_) => {
        io_failed = true;
        continue;
      }
    };
    if entry.error().is_some_and(|error| error.is_io()) {
      io_failed = true;
    }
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
    io_failed |= collect_count(plan, entry.path(), root, shown_root, stop, &mut counts);
  }
  (counts, io_failed)
}

/// Append one file's count, or nothing when it is not text or never matched.
fn collect_count(
  plan: &GrepPlan,
  file: &Path,
  root: Option<&Path>,
  shown_root: &str,
  stop: &StopSignal,
  counts: &mut Vec<SearchFileCount>,
) -> bool {
  let mut found: u32 = 0;
  match scan_file(file, &plan.regex, stop, false, |_, _, column, _| {
    if column.is_some() {
      found = found.saturating_add(1);
    }
    true
  }) {
    Ok(true) => {
      if found > 0 {
        counts.push(SearchFileCount {
          path: match_path(&plan.root, shown_root, root, file),
          count: found,
        });
      }
      false
    }
    Ok(false) => false,
    Err(_) => true,
  }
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
///
/// This is the glob's own coordinate — what a pattern is matched against — not
/// the model path a result carries.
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

/// Visit every line of one file, passing its match column and optional previous
/// line when context is requested.
///
/// `Ok(false)` means the file is not text — not UTF-8, carrying a NUL byte, or
/// holding a line longer than [`MAX_LINE_BYTES`] — so the caller drops whatever
/// the visit collected for it: a binary file's earlier lines are not text the
/// caller could actually have read. `Err` is a real open or read failure, which
/// a caller still skips for the display document but must not confuse with a
/// complete scan. A visit that answers `false` stops reading that file, and the
/// lines already visited stay.
fn scan_file(
  path: &Path,
  regex: &Regex,
  stop: &StopSignal,
  want_context: bool,
  mut visit: impl FnMut(u64, &str, Option<u64>, Option<&str>) -> bool,
) -> std::io::Result<bool> {
  let file = std::fs::File::open(path)?;
  let mut reader = BufReader::new(file);
  let mut chunk = vec![0u8; READ_CHUNK];
  let mut pending: Vec<u8> = Vec::new();
  let mut previous: Vec<u8> = Vec::new();
  let mut has_previous = false;
  let mut number = 0u64;
  loop {
    if stop.is_stopped() {
      return Ok(true);
    }
    let read = match reader.read(&mut chunk) {
      Ok(0) => break,
      Ok(read) => read,
      Err(error) => return Err(error),
    };
    let mut rest = &chunk[..read];
    while let Some(index) = rest.iter().position(|byte| *byte == b'\n') {
      pending.extend_from_slice(&rest[..index]);
      number += 1;
      let Ok(text) = text_of(&pending) else {
        return Ok(false);
      };
      let previous_text = if want_context && has_previous {
        match text_of(&previous) {
          Ok(text) => Some(text),
          Err(()) => return Ok(false),
        }
      } else {
        None
      };
      let column = column_of(regex, text);
      if !visit(number, text, column, previous_text) {
        return Ok(true);
      }
      if want_context {
        std::mem::swap(&mut pending, &mut previous);
        pending.clear();
        has_previous = true;
      } else {
        pending.clear();
      }
      rest = &rest[index + 1..];
    }
    pending.extend_from_slice(rest);
    if pending.len() > MAX_LINE_BYTES {
      return Ok(false);
    }
  }
  // The last line may be unterminated; an empty tail is not a line.
  if !pending.is_empty() {
    number += 1;
    let Ok(text) = text_of(&pending) else {
      return Ok(false);
    };
    let previous_text = if want_context && has_previous {
      match text_of(&previous) {
        Ok(text) => Some(text),
        Err(()) => return Ok(false),
      }
    } else {
      None
    };
    let column = column_of(regex, text);
    visit(number, text, column, previous_text);
  }
  Ok(true)
}

/// The 1-based character column of the first match on one line.
fn column_of(regex: &Regex, text: &str) -> Option<u64> {
  regex
    .find(text)
    .map(|found| text[..found.start()].chars().count() as u64 + 1)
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
