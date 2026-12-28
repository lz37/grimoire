//! The JSONL record kinds and their byte format.
//!
//! The format is JSONL v1 with three record kinds — `meta`, `r`, `end`:
//!
//! ```jsonl
//! {"k":"meta","v":1,"t":1762761600}
//! {"k":"r","l":1,"f":false,"c":"stdout","p":false,"ts":1762761601,"d":"$ pnpm test"}
//! {"k":"r","l":2,"f":false,"c":"stderr","p":false,"ts":1762761601,"d":"warn"}
//! {"k":"end","t":1762761609,"reason":"source-end"}
//! ```
//!
//! * `l` is one monotonic ordinal over the merged stream, from 1, shared by every
//!   channel; the segments of one real line all carry the same `l` and are
//!   contiguous, because they are appended as one group.
//! * `c` only records provenance (`stdout`, `stderr`, `body`). It never numbers
//!   anything.
//! * `f` marks a folded continuation; `d` is the segment text without its line
//!   terminator.
//! * `p` marks the first segment of an MCP content block.
//! * `partial` marks the first segment a compaction kept of a single real line
//!   that is larger than the whole retention budget.
//!
//! Rendering and parsing live here and nowhere else: an adapter moves bytes and
//! never reads a record.

use std::io::{self, Write};

use serde::{Deserialize, Serialize};

/// The only format version this core writes.
pub const FORMAT_VERSION: u32 = 1;

/// Which source produced a segment. Provenance only: it numbers nothing.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
  Stdout,
  Stderr,
  Body,
}

impl Channel {
  /// Every channel, in the order a tail reports them.
  pub const ALL: [Self; 3] = [Self::Stdout, Self::Stderr, Self::Body];

  /// Index into a per-channel array.
  pub fn index(self) -> usize {
    match self {
      Self::Stdout => 0,
      Self::Stderr => 1,
      Self::Body => 2,
    }
  }
}

/// Why a stream stopped growing.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndReason {
  /// Every source reached EOF.
  SourceEnd,
  /// The output crossed the stop threshold and the command was cancelled.
  Ceiling,
  /// The link or the node lost the command.
  Disconnect,
  /// Bytes were not decodable, so the text is not a faithful copy.
  Decode,
  /// The node stopped with this file still open.
  NodeShutdown,
}

/// One JSONL record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "k")]
pub enum Record {
  /// The first line of every file.
  #[serde(rename = "meta")]
  Meta { v: u32, t: i64 },
  /// One folded segment.
  #[serde(rename = "r")]
  R {
    l: u64,
    f: bool,
    c: Channel,
    p: bool,
    ts: i64,
    d: String,
    #[serde(default, skip_serializing_if = "is_false")]
    partial: bool,
  },
  /// The last line of a closed file.
  #[serde(rename = "end")]
  End {
    t: i64,
    reason: EndReason,
    /// Only an executing foreground writer can attest to this submission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    submission: Option<String>,
  },
}

impl Record {
  /// The record kind, without paying for a full parse at a call site that only
  /// needs to know whether a file is closed.
  #[cfg(test)]
  pub fn kind(&self) -> &'static str {
    match self {
      Self::Meta { .. } => "meta",
      Self::R { .. } => "r",
      Self::End { .. } => "end",
    }
  }
}

/// Write one record as one line.
pub fn write_record<W: Write>(out: &mut W, record: &Record) -> io::Result<()> {
  let text = serde_json::to_string(record)
    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
  out.write_all(text.as_bytes())?;
  out.write_all(b"\n")
}

/// Render one record as a JSONL line.
pub fn render_record(record: &Record) -> io::Result<String> {
  let mut text = serde_json::to_string(record)
    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
  text.push('\n');
  Ok(text)
}

/// Parse one JSONL line.
pub fn parse_record(line: &str) -> Option<Record> {
  serde_json::from_str(line).ok()
}

fn is_false(value: &bool) -> bool {
  !*value
}
