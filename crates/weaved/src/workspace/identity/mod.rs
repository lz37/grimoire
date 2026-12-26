//! Static observation of one workspace's physical identity and Git remote.
//!
//! The physical identity is the directory's own filesystem identity, not its
//! path: it survives rename, close/reopen, and a node restart, and it changes
//! when the directory at the path is replaced. It requires a filesystem birth
//! time and fails closed when no stable generation is available. The remote is
//! only a discovery candidate, never an authorization: it is read from
//! `.git/config` contained inside the workspace root through no-follow,
//! directory-relative bounded reads, without invoking Git, reading inherited
//! configuration, or making a network request. No raw URL, credential, or
//! arbitrary config value is returned or included in an error.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::workspace::WorkspaceIdentityResult;

mod git;

/// `data.reason` for a workspace root whose physical identity cannot be observed.
pub const REASON_IDENTITY_UNAVAILABLE: &str = "identity_unavailable";
/// `data.reason` for a workspace root that changed while it was being observed.
pub const REASON_DIRECTORY_CHANGED: &str = "directory_changed";

const MAX_GIT_CONFIG_BYTES: usize = 1024 * 1024;
const MAX_GIT_POINTER_BYTES: usize = 64 * 1024;

/// One Git observation: at most one normalized remote candidate or an ambiguity.
#[derive(Debug, Default, PartialEq, Eq)]
struct RemoteObservation {
  remote: Option<String>,
  ambiguous: Option<bool>,
}

/// Why one remote URL cannot be a normalized candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteRejection {
  Unsafe,
  Unsupported,
}

/// Observe `root` without following any network or invoking Git.
///
/// The physical directory identity is checked before and after the static Git
/// read; a directory replaced mid-observation is refused rather than pairing an
/// old identity with new repository data. Filesystems without a birth-time
/// generation identity fail closed instead of falling back to reusable inode
/// numbers.
pub fn observe(root: &Path) -> Result<WorkspaceIdentityResult, ProtocolError> {
  observe_within(root, None)
}

/// The RPC path: additionally require `root` to still resolve to the registered
/// canonical directory before observing it, even when it has no Git metadata.
pub fn observe_registered(
  root: &Path,
  registered: &Path,
) -> Result<WorkspaceIdentityResult, ProtocolError> {
  observe_within(root, Some(registered))
}

fn observe_within(
  root: &Path,
  registered: Option<&Path>,
) -> Result<WorkspaceIdentityResult, ProtocolError> {
  let requested = root;
  let canonical = fs::canonicalize(requested).map_err(|error| unavailable(error.to_string()))?;
  if let Some(registered) = registered
    && canonical != registered
  {
    return Err(directory_changed());
  }
  let before = physical_identity(&canonical)?;
  let remote = observe_remote(&canonical);
  let after = physical_identity(&canonical)?;
  let resolved_after = fs::canonicalize(requested).map_err(|_| directory_changed())?;
  if before != after || resolved_after != canonical {
    return Err(directory_changed());
  }
  if let Some(registered) = registered
    && resolved_after != registered
  {
    return Err(directory_changed());
  }
  Ok(WorkspaceIdentityResult {
    directory: before,
    remote: remote.remote,
    ambiguous: remote.ambiguous,
  })
}

fn directory_changed() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    "workspace root changed while its identity was observed",
  )
  .with_data(json!({ "reason": REASON_DIRECTORY_CHANGED }))
}

fn physical_identity(root: &Path) -> Result<String, ProtocolError> {
  let metadata = fs::metadata(root).map_err(|error| unavailable(error.to_string()))?;
  if !metadata.is_dir() {
    return Err(unavailable("workspace root is not a directory"));
  }
  physical_token(&metadata)
    .ok_or_else(|| unavailable("filesystem has no stable directory generation"))
}

fn unavailable(detail: impl Into<String>) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("workspace identity is unavailable: {}", detail.into()),
  )
  .with_data(json!({ "reason": REASON_IDENTITY_UNAVAILABLE }))
}

#[cfg(unix)]
fn physical_token(metadata: &fs::Metadata) -> Option<String> {
  use std::os::unix::fs::MetadataExt;
  let birth = birth_time(metadata)?;
  Some(format!("v1-{}-{}-b{birth}", metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn physical_token(metadata: &fs::Metadata) -> Option<String> {
  use std::os::windows::fs::MetadataExt;
  let volume = metadata.volume_serial_number()?;
  let index = metadata.file_index()?;
  let birth = birth_time(metadata)?;
  Some(format!("v1-{volume}-{index}-b{birth}"))
}

#[cfg(not(any(unix, windows)))]
fn physical_token(_metadata: &fs::Metadata) -> Option<String> {
  None
}

fn birth_time(metadata: &fs::Metadata) -> Option<u128> {
  metadata
    .created()
    .ok()?
    .duration_since(UNIX_EPOCH)
    .ok()
    .map(|elapsed| elapsed.as_nanos())
    .filter(|nanos| *nanos > 0)
}

enum GitConfig {
  Absent,
  Invalid,
  Present(Vec<u8>),
}

fn observe_remote(root: &Path) -> RemoteObservation {
  let config = match git::read_git_config(root) {
    GitConfig::Absent => return RemoteObservation::default(),
    GitConfig::Invalid => return ambiguous_remote(),
    GitConfig::Present(config) => config,
  };
  let Ok(text) = std::str::from_utf8(&config) else {
    return ambiguous_remote();
  };
  let Ok(remotes) = git_remote_urls(text) else {
    return ambiguous_remote();
  };
  if !remotes.declared {
    return RemoteObservation::default();
  }
  if remotes.incomplete || remotes.urls.is_empty() {
    return ambiguous_remote();
  }
  normalize_remote_urls(remotes.urls)
}

fn ambiguous_remote() -> RemoteObservation {
  RemoteObservation {
    remote: None,
    ambiguous: Some(true),
  }
}

fn normalize_remote_urls(urls: Vec<String>) -> RemoteObservation {
  if urls.is_empty() {
    return RemoteObservation::default();
  }
  let mut normalized = BTreeSet::new();
  let mut rejected = false;
  for raw in urls {
    match normalize_remote(&raw) {
      Ok(remote) => {
        normalized.insert(remote);
      }
      Err(_) => rejected = true,
    }
  }
  match (normalized.len(), rejected) {
    (0, _) => ambiguous_remote(),
    (1, false) => RemoteObservation {
      remote: normalized.into_iter().next(),
      ambiguous: None,
    },
    _ => ambiguous_remote(),
  }
}

/// Normalize one Git remote URL for discovery, never for authorization.
///
/// Supported forms are `ssh://`, `https://`, and Git's SCP-like
/// `[user@]host:path`. Credentials and schemes are removed, default SSH port
/// 22 and HTTPS port 443 are omitted, trailing slashes and one final `.git`
/// suffix are removed, and the full path (including groups/subgroups) is kept
/// with its original case. Local paths, other schemes, empty or one-segment
/// paths, dot segments, and control or whitespace characters are rejected.
fn normalize_remote(raw: &str) -> Result<String, RemoteRejection> {
  if raw.is_empty()
    || raw
      .chars()
      .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
  {
    return Err(RemoteRejection::Unsafe);
  }
  if raw.contains("::") {
    return Err(RemoteRejection::Unsupported);
  }
  if raw.contains("://") {
    if raw_url_path_has_dot_segment(raw) {
      return Err(RemoteRejection::Unsafe);
    }
    return normalize_url_remote(raw);
  }
  normalize_scp_remote(raw)
}

fn raw_url_path_has_dot_segment(raw: &str) -> bool {
  let Some((_, rest)) = raw.split_once("://") else {
    return false;
  };
  let Some(start) = rest.find('/') else {
    return false;
  };
  let path = &rest[start..];
  let path = path.split(['?', '#']).next().unwrap_or(path);
  path
    .split('/')
    .any(|segment| segment == "." || segment == "..")
}

fn normalize_url_remote(raw: &str) -> Result<String, RemoteRejection> {
  let url = url::Url::parse(raw).map_err(|_| RemoteRejection::Unsafe)?;
  let default_port = match url.scheme() {
    "https" => 443u16,
    "ssh" => 22u16,
    _ => return Err(RemoteRejection::Unsupported),
  };
  if url.query().is_some() || url.fragment().is_some() {
    return Err(RemoteRejection::Unsupported);
  }
  let host = url.host_str().ok_or(RemoteRejection::Unsafe)?;
  let host = host.to_ascii_lowercase();
  validate_host(&host)?;
  let port = url.port().unwrap_or(default_port);
  let effective = if port == default_port {
    host
  } else {
    format!("{host}:{port}")
  };
  let decoded = decode_url_path(url.path())?;
  let path = normalize_path(&decoded, true)?;
  Ok(format!("{effective}/{path}"))
}

fn normalize_scp_remote(raw: &str) -> Result<String, RemoteRejection> {
  let colon = raw.find(':').ok_or(RemoteRejection::Unsupported)?;
  if colon == 0 {
    return Err(RemoteRejection::Unsupported);
  }
  if colon == 1 && raw.as_bytes()[0].is_ascii_alphabetic() {
    return Err(RemoteRejection::Unsupported);
  }
  if raw.find('@').is_some_and(|at| raw[..at].contains(':')) {
    return Err(RemoteRejection::Unsafe);
  }
  let authority = &raw[..colon];
  let path = &raw[colon + 1..];
  if path.is_empty() || path.starts_with('~') {
    return Err(RemoteRejection::Unsupported);
  }
  if authority.matches('@').count() > 1 || authority.contains('/') {
    return Err(RemoteRejection::Unsafe);
  }
  if [
    "http", "https", "ssh", "git", "file", "ftp", "ftps", "sftp", "rsync", "ext",
  ]
  .iter()
  .any(|scheme| authority.eq_ignore_ascii_case(scheme))
  {
    return Err(RemoteRejection::Unsupported);
  }
  let host = authority
    .rsplit_once('@')
    .map_or(authority, |(_, host)| host);
  if host.is_empty() {
    return Err(RemoteRejection::Unsupported);
  }
  let host = host.to_ascii_lowercase();
  validate_host(&host)?;
  let path = normalize_path(path, false)?;
  Ok(format!("{host}/{path}"))
}

fn validate_host(host: &str) -> Result<(), RemoteRejection> {
  if host.is_empty()
    || host.len() > 255
    || host.chars().any(|ch| {
      ch.is_control() || ch.is_whitespace() || matches!(ch, '/' | '\\' | '@' | '?' | '#' | '%')
    })
  {
    return Err(RemoteRejection::Unsafe);
  }
  if host.starts_with('[') {
    return if host.ends_with(']') && host.len() > 2 {
      Ok(())
    } else {
      Err(RemoteRejection::Unsafe)
    };
  }
  if !host.is_ascii() || host.contains(':') {
    return Err(RemoteRejection::Unsafe);
  }
  if !host
    .chars()
    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
  {
    return Err(RemoteRejection::Unsafe);
  }
  if host.split('.').any(str::is_empty) {
    return Err(RemoteRejection::Unsafe);
  }
  Ok(())
}

fn decode_url_path(path: &str) -> Result<String, RemoteRejection> {
  let bytes = path.as_bytes();
  let mut decoded = Vec::with_capacity(bytes.len());
  let mut index = 0;
  while index < bytes.len() {
    if bytes[index] == b'%' {
      if index + 2 >= bytes.len() {
        return Err(RemoteRejection::Unsafe);
      }
      let high = hex_value(bytes[index + 1]).ok_or(RemoteRejection::Unsafe)?;
      let low = hex_value(bytes[index + 2]).ok_or(RemoteRejection::Unsafe)?;
      let byte = (high << 4) | low;
      if byte == 0 || byte == b'/' || byte == b'\\' || byte < 0x20 || byte == 0x7f {
        return Err(RemoteRejection::Unsafe);
      }
      decoded.push(byte);
      index += 3;
    } else {
      decoded.push(bytes[index]);
      index += 1;
    }
  }
  String::from_utf8(decoded).map_err(|_| RemoteRejection::Unsafe)
}

fn hex_value(byte: u8) -> Option<u8> {
  match byte {
    b'0'..=b'9' => Some(byte - b'0'),
    b'a'..=b'f' => Some(byte - b'a' + 10),
    b'A'..=b'F' => Some(byte - b'A' + 10),
    _ => None,
  }
}

fn normalize_path(raw: &str, from_url: bool) -> Result<String, RemoteRejection> {
  let body = if from_url {
    raw.strip_prefix('/').ok_or(RemoteRejection::Unsupported)?
  } else {
    raw.trim_start_matches('/')
  };
  let body = body.trim_end_matches('/');
  if body.is_empty() || body.contains("//") {
    return Err(RemoteRejection::Unsupported);
  }
  let mut segments: Vec<&str> = body.split('/').collect();
  if segments.len() < 2 {
    return Err(RemoteRejection::Unsupported);
  }
  for segment in &segments {
    if segment.is_empty() || *segment == "." || *segment == ".." {
      return Err(RemoteRejection::Unsafe);
    }
    if segment
      .chars()
      .any(|ch| ch.is_control() || ch.is_whitespace() || matches!(ch, '\\' | '?' | '#' | '%'))
    {
      return Err(RemoteRejection::Unsafe);
    }
  }
  if let Some(last) = segments.last().copied()
    && let Some(stripped) = last.strip_suffix(".git")
  {
    if stripped.is_empty() || stripped == "." || stripped == ".." {
      return Err(RemoteRejection::Unsupported);
    }
    let index = segments.len() - 1;
    segments[index] = stripped;
  }
  Ok(segments.join("/"))
}

struct GitRemotes {
  declared: bool,
  incomplete: bool,
  urls: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SectionHeader {
  Other,
  Remote { valid: bool },
}

/// Collect every `url` value from every `[remote "<name>"]` section.
///
/// Only the local config text is parsed. Includes and conditional includes are
/// deliberately ignored, as are URL rewrite sections; unknown keys and sections
/// are skipped after validating their syntax. Any malformed line rejects the
/// whole config so a damaged file cannot produce a partial candidate.
fn git_remote_urls(text: &str) -> Result<GitRemotes, ()> {
  let text = text.strip_prefix('\u{feff}').unwrap_or(text);
  if text.contains('\0') {
    return Err(());
  }
  let mut remotes = GitRemotes {
    declared: false,
    incomplete: false,
    urls: Vec::new(),
  };
  let mut in_remote = false;
  let mut section_has_url = false;
  for line in logical_lines(text) {
    let trimmed = line.trim_start();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
      continue;
    }
    if trimmed.starts_with('[') {
      if in_remote && !section_has_url {
        remotes.incomplete = true;
      }
      match parse_section_header(trimmed)? {
        SectionHeader::Remote { valid } => {
          remotes.declared = true;
          if !valid {
            remotes.incomplete = true;
          }
          in_remote = valid;
        }
        SectionHeader::Other => in_remote = false,
      }
      section_has_url = false;
      continue;
    }
    let (key, value) = parse_variable(trimmed)?;
    if in_remote && key.eq_ignore_ascii_case("url") {
      match value {
        Some(value) => {
          remotes.urls.push(value);
          section_has_url = true;
        }
        None => remotes.incomplete = true,
      }
    }
  }
  if in_remote && !section_has_url {
    remotes.incomplete = true;
  }
  Ok(remotes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LineKind {
  Unknown,
  Value,
  Comment,
  Section,
}

fn classify_line(line: &str) -> LineKind {
  let trimmed = line.trim_start_matches([' ', '\t']);
  match trimmed.chars().next() {
    None => LineKind::Unknown,
    Some('#') | Some(';') => LineKind::Comment,
    Some('[') => LineKind::Section,
    Some(_) => LineKind::Value,
  }
}

fn value_line_has_comment(line: &str, in_quotes: &mut bool) -> bool {
  let mut escaped = false;
  for ch in line.chars() {
    if *in_quotes {
      if escaped {
        escaped = false;
      } else if ch == '\\' {
        escaped = true;
      } else if ch == '"' {
        *in_quotes = false;
      }
    } else if escaped {
      escaped = false;
    } else if ch == '\\' {
      escaped = true;
    } else if ch == '"' {
      *in_quotes = true;
    } else if ch == '#' || ch == ';' {
      return true;
    }
  }
  false
}

fn logical_lines(text: &str) -> Vec<String> {
  let mut lines = Vec::new();
  let mut current = String::new();
  let mut active = false;
  let mut kind = LineKind::Unknown;
  let mut in_quotes = false;
  for raw in text.split('\n') {
    let line = raw.strip_suffix('\r').unwrap_or(raw);
    if !active {
      kind = classify_line(line);
      in_quotes = false;
      active = true;
    }
    let has_comment = kind == LineKind::Value && value_line_has_comment(line, &mut in_quotes);
    let continues = kind == LineKind::Value && !has_comment && ends_with_continuation(line);
    if continues {
      current.push_str(&line[..line.len() - 1]);
    } else {
      current.push_str(line);
      lines.push(std::mem::take(&mut current));
      active = false;
    }
  }
  if active {
    lines.push(current);
  }
  lines
}

fn ends_with_continuation(line: &str) -> bool {
  line.chars().rev().take_while(|ch| *ch == '\\').count() % 2 == 1
}

fn parse_section_header(line: &str) -> Result<SectionHeader, ()> {
  let mut in_quotes = false;
  let mut escaped = false;
  let mut close = None;
  for (index, ch) in line.char_indices().skip(1) {
    if in_quotes {
      if escaped {
        escaped = false;
      } else if ch == '\\' {
        escaped = true;
      } else if ch == '"' {
        in_quotes = false;
      }
    } else if ch == '"' {
      in_quotes = true;
    } else if ch == ']' {
      close = Some(index);
      break;
    }
  }
  let close = close.ok_or(())?;
  let trailing = line[close + 1..].trim_start();
  if !trailing.is_empty() && !trailing.starts_with('#') && !trailing.starts_with(';') {
    return Err(());
  }
  let inner = line[1..close].trim();
  if inner.is_empty() {
    return Err(());
  }
  let name_end = inner
    .char_indices()
    .take_while(|(_, ch)| ch.is_ascii_alphanumeric() || *ch == '-')
    .map(|(index, ch)| index + ch.len_utf8())
    .last()
    .unwrap_or(0);
  if name_end == 0 {
    return Err(());
  }
  let name = &inner[..name_end];
  let rest = inner[name_end..].trim_start();
  let valid_subsection = if let Some(legacy) = rest.strip_prefix('.') {
    !legacy.trim().is_empty()
  } else if let Some(quoted) = rest.strip_prefix('"') {
    let mut escaped = false;
    let mut close = None;
    let mut chars = 0usize;
    for (index, ch) in quoted.char_indices() {
      if escaped {
        escaped = false;
        chars += 1;
      } else if ch == '\\' {
        escaped = true;
      } else if ch == '"' {
        close = Some(index);
        break;
      } else {
        chars += 1;
      }
    }
    let close = close.ok_or(())?;
    if !quoted[close + 1..].trim().is_empty() {
      return Err(());
    }
    chars > 0
  } else if rest.is_empty() {
    false
  } else {
    return Err(());
  };
  Ok(if name.eq_ignore_ascii_case("remote") {
    SectionHeader::Remote {
      valid: valid_subsection,
    }
  } else {
    SectionHeader::Other
  })
}

fn parse_variable(line: &str) -> Result<(&str, Option<String>), ()> {
  let first = line.chars().next().ok_or(())?;
  if !first.is_ascii_alphabetic() {
    return Err(());
  }
  let mut name_end = 0;
  for (index, ch) in line.char_indices() {
    if ch.is_ascii_alphanumeric() || ch == '-' {
      name_end = index + ch.len_utf8();
    } else {
      break;
    }
  }
  if name_end == 0 {
    return Err(());
  }
  let key = &line[..name_end];
  let rest = line[name_end..].trim_start();
  if rest.is_empty() || rest.starts_with('#') || rest.starts_with(';') {
    return Ok((key, None));
  }
  let Some(raw) = rest.strip_prefix('=') else {
    return Err(());
  };
  Ok((key, Some(parse_value(raw)?)))
}

fn parse_value(raw: &str) -> Result<String, ()> {
  let chars: Vec<char> = raw.chars().collect();
  let mut out = String::new();
  let mut last_significant = 0usize;
  let mut in_quotes = false;
  let mut escaped = false;
  let mut started = false;
  let mut index = 0;
  while index < chars.len() && matches!(chars[index], ' ' | '\t') {
    index += 1;
  }
  while index < chars.len() {
    let ch = chars[index];
    index += 1;
    if escaped {
      let decoded = match ch {
        'n' => '\n',
        't' => '\t',
        'b' => '\u{8}',
        '\\' => '\\',
        '"' => '"',
        _ => return Err(()),
      };
      out.push(decoded);
      last_significant = out.len();
      escaped = false;
      started = true;
      continue;
    }
    if in_quotes {
      if ch == '\\' {
        escaped = true;
      } else if ch == '"' {
        in_quotes = false;
      } else {
        out.push(ch);
        last_significant = out.len();
      }
      started = true;
      continue;
    }
    match ch {
      '\\' => {
        escaped = true;
        started = true;
      }
      '"' => {
        in_quotes = true;
        started = true;
      }
      '#' | ';' => break,
      ' ' | '\t' => {
        if started {
          out.push(ch);
        }
      }
      _ => {
        out.push(ch);
        last_significant = out.len();
        started = true;
      }
    }
  }
  if escaped || in_quotes {
    return Err(());
  }
  if out.len() > last_significant {
    out.truncate(last_significant);
  }
  Ok(out)
}

#[cfg(test)]
mod tests;
