//! One reading core for every surface: selector grammar, folding, and paging.
//!
//! A selector names a union of ranges inside one sequence plus the `raw`
//! modifier. The capability decides what a unit is: real lines or items, or —
//! for a rendered document — logical lines with `folded:` addressing the same
//! text after the display fold. A filesystem read may instead name one exclusive
//! image token, whose grammar is here too. Parsing, range normalization,
//! continuation token generation, line folding and page planning live here and
//! nowhere else, so a native reader (`weaved`) and the WASM adapter cannot
//! drift.
//!
//! The crate is pure: no filesystem, network, clock or async runtime. Every
//! source and error projection is supplied by the caller.

mod capability;
mod image;
mod items;
mod lines;
mod selector;
mod text;

pub mod fold;

pub use capability::{
  Capability, CapabilityUnit, FS_LIST, FS_READ, JOB_LIST, LSP_CAPABILITIES, LSP_CODE_ACTIONS,
  LSP_CODE_ACTIONS_LOGICAL, LSP_DEFINITION, LSP_DEFINITION_LOGICAL, LSP_DIAGNOSTICS,
  LSP_DIAGNOSTICS_LOGICAL, LSP_HOVER, LSP_HOVER_LOGICAL, LSP_IMPLEMENTATION,
  LSP_IMPLEMENTATION_LOGICAL, LSP_LIST, LSP_REFERENCES, LSP_REQUEST, LSP_STATUS, LSP_SYMBOLS,
  LSP_TYPE_DEFINITION, MCP_LIST, MCP_RESOURCE_TEXT, MCP_RESOURCES, MCP_TOOL_DESCRIBE, NODE_INFO,
  RESULT_LIST, RESULT_READ, SEARCH_GLOB, SEARCH_GREP, SEARCH_GREP_COUNT, WORKSPACE_LIST,
  WORKSPACE_STATUS,
};
pub use image::{IMAGE_ACTION, ImageSelection, is_image_token};
pub use items::{
  ItemPage, ItemPlan, ItemSource, SelectedItems, SliceItems, plan_items, read_items, select_items,
};
pub use lines::{LineError, LinePage, LineSource, read_lines};
pub use selector::{Coordinate, Selector, SelectorError, Span};
pub use text::{TextPage, read_captured_text_page, read_text, read_text_page};

#[cfg(test)]
mod tests {
  #[test]
  fn the_core_depends_on_no_edge_module() {
    // `lib.rs` is not scanned: this test lives in it, so it necessarily spells
    // the names it forbids.
    let sources = [
      ("capability.rs", include_str!("capability.rs")),
      ("image.rs", include_str!("image.rs")),
      ("items.rs", include_str!("items.rs")),
      ("lines.rs", include_str!("lines.rs")),
      ("selector.rs", include_str!("selector.rs")),
      ("text.rs", include_str!("text.rs")),
      ("fold.rs", include_str!("fold.rs")),
    ];
    for (name, source) in sources {
      for forbidden in [
        "std::fs",
        "std::net",
        "std::time",
        "std::thread",
        "tokio",
        "async fn",
        ".await",
        "crate::fs",
        "crate::stream",
        "crate::exec",
        "crate::workspace",
        "crate::search",
        "crate::job",
        "crate::shell",
        "crate::mcp",
        "crate::lsp",
      ] {
        assert!(
          !source.contains(forbidden),
          "{name} contains {forbidden}; vfs-core must stay free of edge modules, I/O, clocks and async"
        );
      }
    }
  }
}
