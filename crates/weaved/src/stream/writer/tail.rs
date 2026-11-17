//! The rendered tail: the suffix of the virtual file a caller sees.
//!
//! One budget for the whole result, not one per channel: a command that prints a
//! full budget on both pipes has still produced one result, and the memory it
//! costs has to be the same as for one channel. The longest tail gives up one
//! line at a time until the total fits, and the excess of one append is one
//! segment — so the memmove a trim costs is a line, not a budget.

use vfs_core::fold::CONTINUATION;

use super::sequencer::Fold;
use crate::stream::store::Channel;

/// One channel's rendered tail: the suffix of that channel's part of the virtual
/// file, with folded continuations marked.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tail {
  pub stdout: String,
  pub stderr: String,
  pub body: String,
}

impl Tail {
  /// Bytes the three channels hold, for the shared-budget assertion.
  #[cfg(test)]
  pub(super) fn total(&self) -> usize {
    self.stdout.len() + self.stderr.len() + self.body.len()
  }
}

/// The per-channel slots and the one cap they share.
pub(super) struct TailWindow {
  slots: [String; Channel::ALL.len()],
  cap: usize,
}

impl TailWindow {
  pub(super) fn new(cap: usize) -> Self {
    Self {
      slots: Default::default(),
      cap,
    }
  }

  /// Append one segment to its channel's tail, and trim the moment the shared
  /// budget is crossed.
  ///
  /// The tail is the rendered view's suffix: a real line follows the previous one
  /// after a newline, and a continuation follows its own line behind the marker,
  /// exactly as a read shows them, without the line number.
  pub(super) fn push(&mut self, fold: &Fold) {
    let slot = &mut self.slots[fold.channel.index()];
    if fold.continuation {
      slot.push('\n');
      slot.push_str(CONTINUATION);
    } else if !slot.is_empty() {
      slot.push('\n');
    }
    slot.push_str(&fold.text);
    if self.total() > self.cap {
      self.trim();
    }
  }

  /// Keep the slots within their one shared budget.
  pub(super) fn trim(&mut self) {
    let cap = self.cap;
    for channel in Channel::ALL {
      trim_from_the_front(self.slot(channel), cap);
    }
    let mut total = self.total();
    while total > cap {
      let mut longest = Channel::Stdout;
      let mut length = 0;
      for channel in Channel::ALL {
        let candidate = self.slot(channel).len();
        if candidate > length {
          length = candidate;
          longest = channel;
        }
      }
      if length == 0 {
        break;
      }
      let cut = trim_one_line(self.slot(longest));
      if cut == 0 {
        break;
      }
      total = total.saturating_sub(cut);
    }
  }

  /// The one place slots become the named shape a caller reads.
  pub(super) fn view(&self) -> Tail {
    Tail {
      stdout: self.slots[Channel::Stdout.index()].clone(),
      stderr: self.slots[Channel::Stderr.index()].clone(),
      body: self.slots[Channel::Body.index()].clone(),
    }
  }

  /// Bytes the slots hold together.
  pub(super) fn total(&self) -> usize {
    self.slots.iter().map(String::len).sum()
  }

  fn slot(&mut self, channel: Channel) -> &mut String {
    &mut self.slots[channel.index()]
  }
}

/// Cut a rendered tail down to `cap` bytes, on a real-line boundary.
fn trim_from_the_front(text: &mut String, cap: usize) {
  if text.len() <= cap {
    return;
  }
  let mut cut = text.len() - cap;
  while cut < text.len() && !text.is_char_boundary(cut) {
    cut += 1;
  }
  // A suffix has to start at a real line, not in the middle of a folded one: the
  // first line break at or after the cut is that boundary.
  match text[cut..].find('\n') {
    Some(index) => {
      cut += index + 1;
      text.drain(..cut);
    }
    // One line bigger than the whole budget: keep its tail as it is.
    None => {
      text.drain(..cut);
    }
  }
}

/// Drop the oldest line of one tail, and report how many bytes that freed.
fn trim_one_line(text: &mut String) -> usize {
  match text.find('\n') {
    Some(index) => {
      text.drain(..index + 1);
      index + 1
    }
    None => {
      let mut cut = text.len() / 2;
      while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
      }
      text.drain(..cut);
      cut
    }
  }
}
