//! The item-window driver shared by every structured reading surface.

use sigil_protocol::error::ProtocolError;

use super::capability::Capability;
use super::selector::{Selector, SelectorError, Span};

/// One owned item page, ready to become a wire result.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SelectedItems<T> {
  /// The selected items, in source order.
  pub items: Vec<T>,
  /// Number of items in the whole logical source.
  pub total: u32,
  /// The source was truncated, or the selector left items unread.
  pub truncated: bool,
  /// The selector for what this page did not return.
  pub next_selector: Option<Vec<String>>,
}

/// A bounded logical sequence a selector can address.
pub trait ItemSource {
  /// One item in the sequence.
  type Item;

  /// Number of items the source currently holds.
  fn len(&self) -> u64;

  /// Whether the source currently holds no items.
  fn is_empty(&self) -> bool {
    self.len() == 0
  }

  /// Whether the source stopped at its own scan limit.
  fn source_truncated(&self) -> bool;

  /// Visit the items in one inclusive span.
  fn visit<'a>(&'a self, span: Span, sink: &mut dyn FnMut(&'a Self::Item));
}

/// One item page.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ItemPage<'a, T> {
  /// The selected items, in source order.
  pub items: Vec<&'a T>,
  /// Number of items in the whole logical source.
  pub total: u64,
  /// The source was truncated, or the selector left items unread.
  pub truncated: bool,
  /// The selector for what this page did not return.
  pub next_selector: Option<Vec<String>>,
}

/// The spans one item selector serves, and what it leaves behind.
///
/// This is the whole range plan: the native item reader and the WASM adapter
/// both consume it, so neither can invent its own clamp, merge or continuation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ItemPlan {
  /// The spans this page serves, in source order and already clamped.
  pub spans: Vec<Span>,
  /// Number of items in the whole logical source.
  pub total: u64,
  /// The selector for what this plan did not include.
  pub next_selector: Option<Vec<String>>,
}

impl ItemPlan {
  /// Whether the page this plan describes left anything unread.
  ///
  /// A source that stopped early is reported as truncated without inventing a
  /// continuation: there is nothing further the selector could name.
  #[must_use]
  pub fn truncated(&self, source_truncated: bool) -> bool {
    source_truncated || self.next_selector.is_some()
  }
}

/// Plan one item page: which spans are served and what continues.
///
/// A range is evaluated against the source's current item count. The budget
/// cuts a range at an item boundary; the continuation starts at the first
/// unserved item.
#[must_use]
pub fn plan_items(selector: &Selector, total: u64, item_budget: usize) -> ItemPlan {
  let ranges = selector.normalize(total);
  let mut remaining = item_budget.max(1);
  let mut served = Vec::new();
  for span in ranges {
    if remaining == 0 {
      break;
    }
    let take = span.len().min(remaining as u64);
    if take == 0 {
      continue;
    }
    let end = span.start.saturating_add(take).saturating_sub(1);
    let part = Span {
      start: span.start,
      end,
    };
    served.push(part);
    remaining = remaining.saturating_sub(take as usize);
  }
  let next_selector = selector.next_selector(total, 1, &served);
  ItemPlan {
    spans: served,
    total,
    next_selector,
  }
}

/// Apply one selector to an item source with an item budget.
///
/// A range is evaluated against the source's current item count. The budget
/// cuts a range at an item boundary; the continuation starts at the first
/// unserved item. Source truncation is reported separately and never invents a
/// continuation.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or the action
/// cannot honor it.
pub fn read_items<'a, S: ItemSource>(
  source: &'a S,
  tokens: &[String],
  capability: Capability,
  item_budget: usize,
) -> Result<ItemPage<'a, S::Item>, SelectorError> {
  let selector = Selector::parse(tokens.iter().map(String::as_str), capability)?;
  let plan = plan_items(&selector, source.len(), item_budget);
  let mut items = Vec::new();
  for span in &plan.spans {
    source.visit(*span, &mut |item| items.push(item));
  }
  let truncated = plan.truncated(source.source_truncated());
  Ok(ItemPage {
    items,
    total: plan.total,
    truncated,
    next_selector: plan.next_selector,
  })
}

/// Apply one selector to owned items and project the page for a wire DTO.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn select_items<T: Clone>(
  items: Vec<T>,
  tokens: &[String],
  capability: Capability,
  item_budget: usize,
) -> Result<SelectedItems<T>, ProtocolError> {
  let source = SliceItems {
    items: &items,
    source_truncated: false,
  };
  let action = capability.action.clone();
  let page = read_items(&source, tokens, capability, item_budget)
    .map_err(|error| error.protocol(&action))?;
  Ok(SelectedItems {
    items: page.items.into_iter().cloned().collect(),
    total: page.total as u32,
    truncated: page.truncated,
    next_selector: page.next_selector,
  })
}

/// A borrowed slice as an item source.
#[derive(Clone, Copy, Debug)]
pub struct SliceItems<'a, T> {
  /// The items one list call produced.
  pub items: &'a [T],
  /// Whether the producer stopped before the source did.
  pub source_truncated: bool,
}

impl<T> ItemSource for SliceItems<'_, T> {
  type Item = T;

  fn len(&self) -> u64 {
    self.items.len() as u64
  }

  fn source_truncated(&self) -> bool {
    self.source_truncated
  }

  fn visit<'a>(&'a self, span: Span, sink: &mut dyn FnMut(&'a T)) {
    let start = span.start.saturating_sub(1) as usize;
    let end = span.end.min(self.items.len() as u64) as usize;
    for item in &self.items[start.min(end)..end] {
      sink(item);
    }
  }
}

#[cfg(test)]
mod tests {
  use super::{ItemSource, SliceItems, plan_items, read_items};
  use crate::{Selector, SelectorError, Span, WORKSPACE_LIST};

  fn page<'a>(items: &'a [&'a str], tokens: &[&str], budget: usize) -> (Vec<String>, u64, bool) {
    let source = SliceItems {
      items,
      source_truncated: false,
    };
    let tokens: Vec<String> = tokens.iter().map(|token| token.to_string()).collect();
    let page = read_items(&source, &tokens, WORKSPACE_LIST, budget).expect("valid selector");
    (
      page
        .items
        .into_iter()
        .map(|item| (*item).to_string())
        .collect(),
      page.total,
      page.truncated,
    )
  }

  #[test]
  fn a_range_selects_items_and_counts_the_whole_source() {
    let items = ["a", "b", "c", "d"];
    let (selected, total, truncated) = page(&items, &["2-3"], 10);
    assert_eq!(selected, vec!["b".to_string(), "c".to_string()]);
    assert_eq!(total, 4);
    assert!(!truncated);
  }

  #[test]
  fn overlapping_ranges_are_one_sorted_union() {
    let items = ["a", "b", "c", "d"];
    let (selected, _, _) = page(&items, &["3-4", "1-2", "2-2"], 10);
    assert_eq!(
      selected,
      vec![
        "a".to_string(),
        "b".to_string(),
        "c".to_string(),
        "d".to_string()
      ]
    );
  }

  #[test]
  fn a_budget_cuts_at_an_item_and_offers_the_rest() {
    let items = ["a", "b", "c", "d"];
    let source = SliceItems {
      items: &items,
      source_truncated: false,
    };
    let tokens = vec!["1-4".to_string()];
    let page = read_items(&source, &tokens, WORKSPACE_LIST, 2).expect("valid");
    assert_eq!(
      page.items.iter().map(|item| **item).collect::<Vec<_>>(),
      vec!["a", "b"]
    );
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["3-4".to_string()]));
  }

  #[test]
  fn the_plan_and_the_reader_agree_on_the_same_window() {
    let items: Vec<String> = (1..=9).map(|value| value.to_string()).collect();
    let source = SliceItems {
      items: &items,
      source_truncated: false,
    };
    let tokens = vec!["2-6".to_string(), "8-9".to_string()];
    let selector =
      Selector::parse(tokens.iter().map(String::as_str), WORKSPACE_LIST).expect("valid");
    let plan = plan_items(&selector, source.len(), 3);
    let page = read_items(&source, &tokens, WORKSPACE_LIST, 3).expect("valid");

    assert_eq!(plan.spans, vec![Span { start: 2, end: 4 }]);
    assert_eq!(plan.next_selector, page.next_selector);
    assert_eq!(
      page
        .items
        .iter()
        .map(|item| (*item).clone())
        .collect::<Vec<_>>(),
      vec!["2".to_string(), "3".to_string(), "4".to_string()]
    );
    assert_eq!(plan.total, page.total);
    assert_eq!(plan.truncated(false), page.truncated);
  }

  #[test]
  fn source_truncation_is_reported_without_inventing_a_continuation() {
    let items = ["a", "b"];
    let source = SliceItems {
      items: &items,
      source_truncated: true,
    };
    let tokens = vec!["1-2".to_string()];
    let page = read_items(&source, &tokens, WORKSPACE_LIST, 32).expect("valid");
    assert!(page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn an_absent_selector_uses_the_capability_window() {
    let source = SliceItems {
      items: &["a", "b", "c"],
      source_truncated: false,
    };
    let page = read_items(&source, &[], WORKSPACE_LIST, 300).expect("default");
    assert_eq!(
      page.items.iter().map(|item| **item).collect::<Vec<_>>(),
      vec!["a", "b", "c"],
      "the default window covers the source"
    );
  }

  #[test]
  fn an_item_source_refuses_raw() {
    let source = SliceItems {
      items: &["a"],
      source_truncated: false,
    };
    let error = read_items(&source, &["raw".to_string()], WORKSPACE_LIST, 10)
      .expect_err("items have no line numbers");
    assert!(matches!(error, SelectorError::RawUnsupported { .. }));
  }

  #[test]
  fn an_absent_selector_continues_after_its_default_window() {
    let items: Vec<String> = (1..=301).map(|value| value.to_string()).collect();
    let source = SliceItems {
      items: &items,
      source_truncated: false,
    };
    let page = read_items(&source, &[], WORKSPACE_LIST, 300).expect("default");
    assert_eq!(page.items.len(), 300);
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["301-301".to_string()]));
  }

  #[test]
  fn a_range_past_the_end_serves_nothing() {
    let source = SliceItems {
      items: &["a", "b"],
      source_truncated: false,
    };
    let page = read_items(&source, &["10-20".to_string()], WORKSPACE_LIST, 10).expect("valid");
    assert!(page.items.is_empty());
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
    assert_eq!(
      Span { start: 10, end: 20 }.len(),
      11,
      "spans count inclusively"
    );
  }

  #[test]
  fn a_plan_without_a_budget_cut_still_merges_and_clamps() {
    let selector = Selector::parse(["4-5", "1-2"], WORKSPACE_LIST).expect("valid");
    let plan = plan_items(&selector, 5, usize::MAX);
    assert_eq!(
      plan.spans,
      vec![Span { start: 1, end: 2 }, Span { start: 4, end: 5 }]
    );
    assert_eq!(plan.next_selector, None);
    assert!(!plan.truncated(false));

    let beyond = Selector::parse(["100-200"], WORKSPACE_LIST).expect("valid");
    let plan = plan_items(&beyond, 40, usize::MAX);
    assert!(plan.spans.is_empty());
    assert!(!plan.truncated(false));
  }
}
