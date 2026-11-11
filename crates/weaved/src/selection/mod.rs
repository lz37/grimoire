//! One selector grammar for every reading surface.
//!
//! A selector names a union of ranges inside one logical sequence plus the
//! `raw` modifier. The unit is decided by the caller's capability: real lines
//! for text, items for lists. Parsing, range normalization and continuation
//! token generation live here; no domain module owns a second reading grammar.

mod capability;
mod items;
mod selector;

pub use capability::{
    FS_LIST, FS_READ, JOB_LIST, LSP_DEFINITION, LSP_DIAGNOSTICS, LSP_HOVER, LSP_REFERENCES,
    RESULT_LIST, RESULT_READ, SEARCH_GLOB, SEARCH_GREP, WORKSPACE_LIST,
};
pub use items::{SelectedItems, SliceItems, read_items, select_items};
pub use selector::{Selector, SelectorError, Span};
