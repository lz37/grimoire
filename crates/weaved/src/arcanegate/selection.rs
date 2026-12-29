use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use path::{Directory, Place};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::transfer::{TransferGitignore, TransferKind};
use tokio::io::AsyncReadExt as _;

use super::{Check, MAX_DEPTH, MAX_ENTRIES, MAX_MANIFEST_BYTES, limit, path};

const MAX_PATTERNS: usize = 64;
const MAX_PATTERN_BYTES: usize = 1024;
const MAX_IGNORE_BYTES: u64 = 64 * 1024;

pub(super) struct Selection {
  include: GlobSet,
  exclude: GlobSet,
  repo: Option<PathBuf>,
  tracked: BTreeSet<String>,
  mode: TransferGitignore,
}

impl Selection {
  pub fn new(
    base: &Path,
    workspace_root: Option<&Path>,
    gitignore: bool,
    include: &[String],
    exclude: &[String],
    check: &Check,
  ) -> Result<(Self, Vec<Gitignore>, bool), ProtocolError> {
    let mut selection = Self {
      include: patterns(include)?,
      exclude: patterns(exclude)?,
      repo: None,
      tracked: BTreeSet::new(),
      mode: TransferGitignore::Disabled,
    };
    if !gitignore {
      return Ok((selection, Vec::new(), false));
    }
    selection.repo = discover(base, workspace_root, check)?;
    let Some(repo) = &selection.repo else {
      selection.mode = TransferGitignore::RulesOnly;
      return Ok((selection, Vec::new(), false));
    };
    selection.mode = TransferGitignore::Tracked;
    selection.tracked = tokio::runtime::Handle::current().block_on(tracked(base, check))?;
    let mut rules = Vec::new();
    let mut inherited = false;
    let mut dir = Directory::open(repo)?;
    for part in base
      .strip_prefix(repo)
      .expect("repository is an ancestor")
      .components()
    {
      rules.extend(selection.rule(&dir)?);
      dir = dir.child(part.as_os_str())?;
      if ignored(&rules, dir.path(), true) {
        // Git cannot reinclude a child under a pruned parent directory.
        inherited = true;
        break;
      }
    }
    Ok((selection, rules, inherited))
  }

  pub fn mode(&self) -> TransferGitignore {
    self.mode
  }

  pub fn reject_nested_repo(&self, dir: &Arc<Directory>) -> Result<(), ProtocolError> {
    if self.mode != TransferGitignore::Disabled
      && self.repo.as_deref() != Some(dir.path())
      && has_git_marker(dir)?
    {
      return Err(ProtocolError::precondition(
        "transfer_nested_repository",
        format!(
          "Git filtering cannot safely include nested repository {}; select it separately or turn off gitignore",
          crate::fs::path::display(dir.path())
        ),
      ));
    }
    Ok(())
  }

  pub fn include(&self, relative: &str, name: &str) -> bool {
    self.include.is_empty() || self.include.is_match(relative) || self.include.is_match(name)
  }

  pub fn exclude(&self, relative: &str, name: &str) -> bool {
    self.exclude.is_match(relative) || self.exclude.is_match(name)
  }

  pub fn rule(&self, dir: &Arc<Directory>) -> Result<Option<Gitignore>, ProtocolError> {
    if self.mode == TransferGitignore::Disabled {
      return Ok(None);
    }
    let entry = Place::child(Arc::clone(dir), OsString::from(".gitignore"));
    let Some(stamp) = entry
      .stat()?
      .filter(|stat| stat.kind == Some(TransferKind::File))
    else {
      return Ok(None);
    };
    let mut input = String::new();
    entry
      .read(&stamp)?
      .take(MAX_IGNORE_BYTES + 1)
      .read_to_string(&mut input)
      .map_err(|e| path::io_error(&entry.path(), "read .gitignore", &e))?;
    if input.len() as u64 > MAX_IGNORE_BYTES {
      return Err(limit(".gitignore exceeds the transfer filter limit"));
    }
    let mut builder = GitignoreBuilder::new(dir.path());
    for line in input.lines() {
      builder
        .add_line(None, line)
        .map_err(|e| rule_error(e.to_string()))?;
    }
    builder
      .build()
      .map(Some)
      .map_err(|e| rule_error(e.to_string()))
  }

  pub fn tracked(&self, entry: &Path, is_dir: bool) -> bool {
    let Some(repo) = &self.repo else {
      return false;
    };
    let relative = entry
      .strip_prefix(repo)
      .expect("transfer source is below the repository");
    let mut key = slash_path(relative);
    if !is_dir {
      return self.tracked.contains(&key);
    }
    if key.is_empty() {
      return !self.tracked.is_empty();
    }
    key.push('/');
    self
      .tracked
      .range(key.clone()..)
      .next()
      .is_some_and(|name| name.starts_with(&key))
  }
}

pub(super) fn ignored(rules: &[Gitignore], entry: &Path, is_dir: bool) -> bool {
  for rule in rules.iter().rev() {
    let verdict = rule.matched(entry, is_dir);
    if !verdict.is_none() {
      return verdict.is_ignore();
    }
  }
  false
}

pub(super) fn slash_path(path: &Path) -> String {
  let mut key = String::new();
  for part in path.components() {
    if !key.is_empty() {
      key.push('/');
    }
    key.push_str(&part.as_os_str().to_string_lossy());
  }
  key
}

fn patterns(raw: &[String]) -> Result<GlobSet, ProtocolError> {
  if raw.len() > MAX_PATTERNS {
    return Err(limit("too many transfer selection patterns"));
  }
  let mut builder = GlobSetBuilder::new();
  for pattern in raw {
    if pattern.is_empty()
      || pattern.len() > MAX_PATTERN_BYTES
      || pattern.starts_with(['/', '\\', '!'])
      || pattern.contains('\0')
      || pattern.split('/').any(|part| part == "..")
      || pattern.as_bytes().get(1) == Some(&b':')
    {
      return Err(rule_error(
        "expected a nonempty root-relative selection glob",
      ));
    }
    builder.add(
      GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .map_err(|e| rule_error(e.to_string()))?,
    );
  }
  builder.build().map_err(|e| rule_error(e.to_string()))
}

fn rule_error(message: impl Into<String>) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("invalid transfer selection: {}", message.into()),
  )
}

fn discover(
  base: &Path,
  workspace_root: Option<&Path>,
  check: &Check,
) -> Result<Option<PathBuf>, ProtocolError> {
  for ancestor in base.ancestors().take(MAX_DEPTH + 1) {
    check.assert()?;
    let dir = Directory::open(ancestor)?;
    if has_git_marker(&dir)? {
      return Ok(Some(ancestor.to_owned()));
    }
    if workspace_root.is_some_and(|root| crate::fs::path::model(ancestor, Some(root)) == ".") {
      break;
    }
  }
  Ok(None)
}

fn has_git_marker(dir: &Arc<Directory>) -> Result<bool, ProtocolError> {
  let marker = Place::child(Arc::clone(dir), OsString::from(".git"));
  Ok(marker.stat()?.is_some_and(|stamp| stamp.kind.is_some()))
}

async fn tracked(base: &Path, check: &Check) -> Result<BTreeSet<String>, ProtocolError> {
  // ls-files reads the index; it does not run project hooks, filters or build
  // commands. Ignore daemon Git overrides so they cannot choose another index.
  let search = std::env::var_os("PATH").ok_or_else(|| index_error("daemon PATH is unset"))?;
  let executable = if cfg!(windows) { "git.exe" } else { "git" };
  let executable = std::env::split_paths(&search)
    .filter(|path| path.is_absolute())
    .map(|path| path.join(executable))
    .find(|path| path.is_file())
    .ok_or_else(|| index_error("git was not found in the daemon's absolute PATH entries"))?;
  let mut git = tokio::process::Command::new(executable);
  git
    .args([
      "--no-pager",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "--cached",
      "--full-name",
      "-z",
      "--",
      ".",
    ])
    .current_dir(base)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
  for (name, _) in std::env::vars_os() {
    if name
      .to_string_lossy()
      .get(..4)
      .is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_"))
    {
      git.env_remove(name);
    }
  }
  git
    .env("GIT_OPTIONAL_LOCKS", "0")
    .env("GIT_CONFIG_NOSYSTEM", "1")
    .env(
      "GIT_CONFIG_GLOBAL",
      if cfg!(windows) { "NUL" } else { "/dev/null" },
    )
    .env("GIT_TERMINAL_PROMPT", "0");
  let mut child = git
    .spawn()
    .map_err(|e| index_error(format!("cannot start git: {e}")))?;
  let stdout = child.stdout.take().expect("piped Git index listing");
  let mut output = Vec::new();
  let read = async {
    stdout
      .take(MAX_MANIFEST_BYTES as u64 + 1)
      .read_to_end(&mut output)
      .await
      .map_err(|e| index_error(format!("cannot read the Git index: {e}")))?;
    if output.len() > MAX_MANIFEST_BYTES {
      return Err(limit("Git index exceeds the transfer selection limit"));
    }
    if !child
      .wait()
      .await
      .map_err(|e| index_error(e.to_string()))?
      .success()
    {
      return Err(index_error("git ls-files failed for the source"));
    }
    Ok(())
  };
  tokio::select! {
    biased;
    error = check.interrupted() => return Err(error),
    result = read => result?,
  }
  let mut selected = BTreeSet::new();
  for name in output
    .split(|&byte| byte == 0)
    .filter(|name| !name.is_empty())
  {
    check.assert()?;
    // The transfer lists non-UTF-8 names as skipped, tracked or not.
    if let Ok(name) = std::str::from_utf8(name) {
      selected.insert(name.to_owned());
      if selected.len() > MAX_ENTRIES {
        return Err(limit("Git index exceeds the transfer entry limit"));
      }
    }
  }
  Ok(selected)
}

fn index_error(message: impl Into<String>) -> ProtocolError {
  ProtocolError::upstream("transfer_git_index_unavailable", message)
}
