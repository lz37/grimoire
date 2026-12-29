use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::lsp::{LspFormat, LspSync};
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::{IMAGE_CHUNK_BYTES, MAX_DELETE_ENTRIES};
use super::shared::{ProgramData, ReadPage};

/// What kind of entry a path names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
  File,
  Directory,
  Other,
}

impl EntryKind {
  /// Every kind, in emitted order.
  pub const ALL: [Self; 3] = [Self::File, Self::Directory, Self::Other];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::File => "file",
      Self::Directory => "directory",
      Self::Other => "other",
    }
  }
}

/// `fs.stat` parameters. `path` is a target-native absolute path unless
/// `workspace` names a workspace, in which case it is workspace-relative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsStatParams {
  pub path: String,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// `fs.stat` result. `version` is an opaque string the caller echoes back as a
/// precondition; it is never compared or parsed by sigil.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsStatResult {
  /// The path the stat describes: target-native absolute for a node call,
  /// relative to the workspace root when the call named a workspace.
  pub path: String,
  pub kind: EntryKind,
  /// Size in bytes. `0` for directories.
  pub size: u64,
  /// Opaque observation token for preconditions; not a timestamp.
  pub version: String,
  /// Modification time in milliseconds since the Unix epoch, when known.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub mtime_ms: Option<i64>,
  /// Workspace the node associated with this path, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// What one `fs.list` entry is.
///
/// Deliberately narrower than [`EntryKind`]: a listing tells a caller whether it
/// may descend (`dir`), read (`file`), or is looking at a link it must decide
/// about, and nothing here follows that link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ListEntryKind {
  File,
  Dir,
  Link,
}

impl ListEntryKind {
  /// Every kind, in emitted order.
  pub const ALL: [Self; 3] = [Self::File, Self::Dir, Self::Link];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::File => "file",
      Self::Dir => "dir",
      Self::Link => "link",
    }
  }
}

/// `fs.list` parameters: one directory, with the same `workspace`/`path` rules
/// `fs.stat` uses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListParams {
  pub path: String,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Entry ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Opt-in raw program-data budget. Absent keeps the ordinary display answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One immediate entry of a listed directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListEntry {
  /// Entry name, never a path: the caller already knows the directory.
  pub name: String,
  pub kind: ListEntryKind,
  /// Size in bytes for a regular file. Absent for a directory and for a link,
  /// whose own length is not content the caller asked about.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub size: Option<u64>,
}

/// `fs.list` result.
///
/// `page` is the rendered listing: a Markdown table of every entry in `name`
/// order, folded and selected by the shared line core. `entries` are the rows
/// that page served, in the same order; `total` counts every entry in the
/// directory, so nothing is hidden by a cap — a page shorter than `total` means
/// the selector served only part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListResult {
  /// The listed directory: target-native absolute, or relative to the workspace
  /// root when the call named a workspace.
  pub path: String,
  pub entries: Vec<FsListEntry>,
  /// Number of entries in the directory, not the number of rows served.
  pub total: u32,
  /// The rendered page.
  pub page: ReadPage,
  /// Exact program data, present only when the request asked for it with
  /// `program_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}

/// `fs.read` parameters.
///
/// `selector` is the shared line-selector token list — `"100-200"`, `"100-"`,
/// `"-100"`, `"100+20"` and the `"raw"` modifier — and an absent or empty list is
/// the default page.
///
/// `selector_fallback` carries only the raw `:...` suffix of a path the model
/// wrote; weaved tries the literal path first and falls back to the suffix only
/// when the literal path does not exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsReadParams {
  pub path: String,
  /// Raw `:...` selector suffix, when the caller split one off.
  #[serde(
    rename = "selectorFallback",
    default,
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub selector_fallback: Option<String>,
  /// Line ranges, plus `"raw"` to suppress line numbers.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Opt-in raw program-data budget. Absent keeps the ordinary display answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// How a read resolved the path it was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReadResolution {
  /// The path was a real file; no selector was applied.
  Literal,
  /// The literal path did not exist and the selector suffix resolved.
  Lines,
}

impl ReadResolution {
  /// Every resolution, in emitted order.
  pub const ALL: [Self; 2] = [Self::Literal, Self::Lines];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Literal => "literal",
      Self::Lines => "lines",
    }
  }
}

/// `fs.read` result: one page of a file, rendered the way a stored result is.
///
/// `text` is the page: `N:` before each real line unless the selector carried
/// `raw`, every folded continuation of a line on its own line behind `↳`, and a
/// cut only at a whole real line. `last_line` is the last line this page
/// returned, `0` when it returned none; `first_line` is the first line the file
/// holds, which a real file never drops. `next_selector` is present only when
/// the selector left whole lines unread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsReadResult {
  pub path: String,
  /// The rendered page.
  pub text: String,
  /// First line the file holds.
  pub first_line: u64,
  /// Last line this page returned, or `0` when it returned none.
  pub last_line: u64,
  /// Number of lines in the file, not the number returned.
  pub total_lines: u64,
  /// What to read next, when whole lines remain unread.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
  /// The page left lines unread.
  pub truncated: bool,
  /// Opaque observation token for preconditions.
  pub version: String,
  pub resolved_as: ReadResolution,
  /// Workspace the node associated with this path, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Exact program data, present only when the request asked for it with
  /// `program_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}

/// The existing directory selected for a node-scoped project resource write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsResourceProject {
  /// Canonical, absolute project directory (not its `.agents` child).
  pub path: String,
  /// The directory version returned by `fs.stat` when it was selected.
  pub version: String,
}

/// A condition a write or edit must satisfy before it is applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Precondition {
  /// The path must not exist yet.
  Absent,
  /// The path must still be at exactly this version.
  Version { version: String },
  /// The path must still be at the version this connection last read it at.
  ///
  /// The node keeps what each `fs.read` and `fs.image` returned for a bounded
  /// window (ten minutes), keyed by canonical path and scoped to the connection.
  /// `Observed` says "compare against that": the read is the caller's own, so a
  /// write cannot be authorised by a version the caller obtained elsewhere. A
  /// connection that never read an **existing** file answers
  /// `precondition_failed` with `data.reason: "not_observed"`, and one whose last
  /// read is older than the window answers `"watch_expired"`; both mean "read it
  /// again". A path that does not exist yet needs no observation: `Observed` then
  /// creates the file, and fails as `already_exists` if something appears first.
  Observed,
  /// An absent guard whose result only confirms an explicit version.
  ExplicitAbsent,
  /// A version guard whose result only confirms an explicit version.
  ExplicitVersion { version: String },
  /// Internal `fs.write` create-only guard for Skill and Command resources.
  ///
  /// The node may create missing parents only inside the bound workspace or
  /// node `.agents` hierarchy. A node-scoped project selection pins a different
  /// existing project directory and likewise starts creation at its `.agents`.
  /// Existing entries (including dangling links) are conflicts, and no path
  /// component may redirect the write through a symlink.
  ResourceAbsent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    project: Option<FsResourceProject>,
  },
}

impl Precondition {
  /// Keep scoped editor and program receipts out of ordinary `Observed` writes.
  pub fn explicit_only(&self) -> bool {
    matches!(
      self,
      Self::ExplicitAbsent | Self::ExplicitVersion { .. } | Self::ResourceAbsent { .. }
    )
  }
}

/// `fs.write` parameters. The whole file is replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsWriteParams {
  pub path: String,
  pub content: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub precondition: Option<Precondition>,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Ask the workspace's language servers to format the new bytes.
  ///
  /// Absent, `null` and `false` all mean the write lands exactly as sent. `true`
  /// adds one `textDocument/formatting` round trip inside the same mutation: the
  /// node writes the given bytes, syncs them, formats them, writes the
  /// formatter's result and syncs that. A formatter that is unsupported, slow or
  /// broken never fails the write and never loses it — the given bytes stay on
  /// disk.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub format: Option<bool>,
}

/// What a write did to the path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WriteOperation {
  Created,
  Updated,
}

impl WriteOperation {
  /// Every operation, in emitted order.
  pub const ALL: [Self; 2] = [Self::Created, Self::Updated];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Created => "created",
      Self::Updated => "updated",
    }
  }
}

/// `fs.write` result. `before` is `null` when the file did not exist.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsWriteResult {
  pub path: String,
  pub operation: WriteOperation,
  /// Version of the file after the write, for the next precondition.
  pub version: String,
  /// Previous contents; `null` when the write created the file.
  pub before: Option<String>,
  /// Final contents: what was written, or the formatter's result on top of it.
  pub after: String,
  /// The held project directory's new version after initializing `.agents`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub project_version: Option<String>,
  /// Workspace the node associated with this path, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Receipts for the language servers this new version is queued for.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub lsp: Vec<LspSync>,
  /// The formatting pass this write asked for, when a server could perform one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub format: Option<LspFormat>,
}

/// `fs.edit` parameters. The whole file is read, edited and written back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsEditParams {
  pub path: String,
  pub old_string: String,
  pub new_string: String,
  pub replace_all: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub precondition: Option<Precondition>,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Ask the workspace's language servers to format the edited file.
  ///
  /// The same contract as [`FsWriteParams::format`]: the edit lands first, the
  /// formatter's result is written afterwards when it differs, and no formatting
  /// outcome can turn a successful edit into a failed one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub format: Option<bool>,
}

/// `fs.edit` result. `before` and `after` are the whole file, not the delta.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsEditResult {
  pub path: String,
  /// Version of the file after the edit, for the next precondition.
  pub version: String,
  /// How many occurrences were replaced.
  pub replacements: u64,
  pub before: String,
  /// Final contents: the edited file, or the formatter's result on top of it.
  pub after: String,
  /// Workspace the node associated with this path, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Receipts for the language servers this new version is queued for.
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  pub lsp: Vec<LspSync>,
  /// The formatting pass this edit asked for, when a server could perform one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub format: Option<LspFormat>,
}

/// What one removed entry was.
///
/// A symlink is reported as [`DeletedKind::Link`] and was itself removed: the
/// link is the entry, so deleting one never resolves, follows or touches what it
/// names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeletedKind {
  File,
  Dir,
  Link,
}

impl DeletedKind {
  /// Every kind, in emitted order.
  pub const ALL: [Self; 3] = [Self::File, Self::Dir, Self::Link];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::File => "file",
      Self::Dir => "dir",
      Self::Link => "link",
    }
  }
}

/// Version evidence for guarded removal. A regular file, including any member
/// of a recursive removal, must have its own complete observation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DeleteGuard {
  /// The version of the named entry when it is a regular file.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub version: Option<String>,
  /// File versions for a tree, indexed by each file's node-native or
  /// workspace-relative path.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub descendants: Option<BTreeMap<String, String>>,
}

/// `fs.delete` parameters. The path names one entry; `recursive` widens it to the
/// whole tree below a directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsDeleteParams {
  pub path: String,
  /// Remove a directory and everything below it.
  ///
  /// Absent, `null` and `false` all mean "one entry": a file, a symlink, or a
  /// directory that is already empty. A non-empty directory without this flag is
  /// refused as `path_invalid` with `data.reason: "not_empty"`, and nothing is
  /// removed.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub recursive: Option<bool>,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub guard: Option<DeleteGuard>,
}

/// One entry the node removed, as it saw it before removal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DeletedEntry {
  /// The removed entry's model path: target-native absolute for a node call,
  /// relative to the workspace root when the call named a workspace.
  pub path: String,
  pub kind: DeletedKind,
  /// Size in bytes for a regular file; absent for a directory or a symlink,
  /// whose own bytes are not content the caller asked about.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub bytes: Option<u64>,
}

/// One entry the node did not remove, and why.
///
/// A failure is reported next to the entries that were removed rather than
/// aborting the call: a tree that is partly gone is described as it is, and the
/// caller can retry exactly the paths named here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DeleteFailure {
  /// The model path of the entry that stayed in place: target-native absolute
  /// for a node call, relative to the workspace root when the call named one.
  pub path: String,
  /// Why it was not removed, in the node's own words.
  pub reason: String,
}

/// `fs.delete` result.
///
/// `deleted` lists every entry that is gone, deepest first, and `count` is its
/// length: a directory appears once it is empty, after the entries that were
/// inside it. `failed` lists what was left behind. A refused call — a missing
/// path, a non-empty directory without `recursive`, or a tree over
/// [`MAX_DELETE_ENTRIES`] — removes nothing and fails as a whole instead of
/// answering here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsDeleteResult {
  /// The requested entry's model path: target-native absolute for a node call,
  /// relative to the workspace root when the call named a workspace.
  pub path: String,
  pub deleted: Vec<DeletedEntry>,
  /// Number of entries removed, equal to `deleted.len()`.
  pub count: u32,
  pub failed: Vec<DeleteFailure>,
  /// Workspace the node associated with this path, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// `fs.image` parameters. `path` follows the `fs.*` rule: a target-native absolute
/// path when `workspace` is absent, and a path relative to that workspace otherwise.
///
/// `transform` is absent for a raw read: the bytes and media type are streamed
/// exactly as the file holds them, with no decode. When it is present the node
/// decodes the file, applies the EXIF orientation, runs the one named transform,
/// and streams PNG bytes instead; the source file is never written.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsImageParams {
  pub path: String,
  /// The crop or scale to apply, if any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub transform: Option<FsImageTransform>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// The one pixel operation `fs.image` may apply to an image it read.
///
/// A request names a rect or a scale, never a string to be parsed later, so a
/// value that cannot be honoured is rejected as a typed parameter instead of
/// being reinterpreted by whichever layer sees it next.
///
/// A `rect` is expressed in the pixels of the image **as displayed**: the node
/// applies any EXIF orientation before interpreting it. `x` and `y` are
/// zero-based, `width` and `height` must be greater than zero, and the rectangle
/// must lie entirely inside the image — nothing is clamped.
///
/// A `scale` keeps the aspect ratio; `scale` must be finite and greater than
/// zero, each side is multiplied and rounded independently, and each rounded
/// side is at least one pixel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FsImageTransform {
  /// Crop exactly `width`x`height` display pixels starting at `x`,`y`.
  Rect {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
  },
  /// Resize the whole image by `scale`, keeping the aspect ratio.
  Scale { scale: f64 },
}

/// The four image types `fs.image` serves, as media-type strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ImageMediaType {
  #[serde(rename = "image/png")]
  Png,
  #[serde(rename = "image/jpeg")]
  Jpeg,
  #[serde(rename = "image/webp")]
  Webp,
  #[serde(rename = "image/gif")]
  Gif,
}

impl ImageMediaType {
  /// Every media type, in emitted order.
  pub const ALL: [Self; 4] = [Self::Png, Self::Jpeg, Self::Webp, Self::Gif];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Png => "image/png",
      Self::Jpeg => "image/jpeg",
      Self::Webp => "image/webp",
      Self::Gif => "image/gif",
    }
  }
}

/// `fs.image` result, sent after exactly `chunks` `image` events.
///
/// `bytes` is the size of what was streamed and `chunks` its length divided by
/// [`IMAGE_CHUNK_BYTES`], rounded up, so a caller can tell that it reassembled
/// the whole stream. Without a transform those bytes are the file's own, and
/// `width`/`height` are absent because the node never decoded it. With a
/// transform they are the encoded PNG, `media_type` is `image/png`, and
/// `width`/`height` describe the pixels those bytes really hold.
///
/// `version` is the opaque observation token of the **source file**: a
/// transform is a view of that file, not a second file, so a later write is
/// still compared against the read that produced this answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsImageResult {
  pub path: String,
  pub media_type: ImageMediaType,
  pub bytes: u64,
  pub chunks: u64,
  /// Pixel width of the transformed image; absent for a raw read.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub width: Option<u32>,
  /// Pixel height of the transformed image; absent for a raw read.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub height: Option<u32>,
  pub version: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// A single ordered edit document. Node-side parsing validates every entry before commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsPatchParams {
  pub input: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
}

/// The planned operation of one patch file entry.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PatchOperation {
  Add,
  Update,
  Delete,
  Move,
}

/// One completed file operation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PatchApplied {
  pub operation: PatchOperation,
  /// Model path: workspace-relative for a workspace call, absolute otherwise.
  pub path: String,
  /// Move source, in model form, when `operation` is `Move`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub from: Option<String>,
  /// Version of the written file after the write. Absent for a deletion.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub version: Option<String>,
}

/// The first operation that failed during commit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PatchFailure {
  pub operation: PatchOperation,
  /// Path whose step failed, in model form.
  pub path: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub from: Option<String>,
  pub error: crate::error::ProtocolError,
}

/// One file entry that was not attempted because an earlier commit failed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PatchTarget {
  pub operation: PatchOperation,
  pub path: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub from: Option<String>,
}

/// The result of one `apply_patch`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PatchReport {
  pub applied: Vec<PatchApplied>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub failed: Option<PatchFailure>,
  pub unattempted: Vec<PatchTarget>,
}
