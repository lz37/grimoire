//! One selector grammar for every reading surface.
//!
//! A selector names a union of ranges inside one logical sequence plus the
//! `raw` modifier. The unit is decided by the caller's capability: real lines
//! for text, items for lists. Parsing, range normalization and continuation
//! token generation live here; no domain module owns a second reading grammar.

mod capability;
mod items;
mod lines;
mod selector;
mod text;

pub use capability::{
    Capability, FS_LIST, FS_READ, JOB_LIST, LSP_DEFINITION, LSP_DIAGNOSTICS, LSP_HOVER,
    LSP_REFERENCES, MCP_LIST, MCP_RESOURCE_TEXT, MCP_RESOURCES, RESULT_LIST, RESULT_READ,
    SEARCH_GLOB, SEARCH_GREP, WORKSPACE_LIST,
};
pub use items::{SelectedItems, SliceItems, read_items, select_items};
pub use lines::{LineError, LinePage, LineSource, read_lines};
pub use selector::{Selector, SelectorError, Span};
pub use text::{TextPage, read_text};

#[cfg(test)]
mod tests {
    #[test]
    fn selection_depends_on_no_domain_module() {
        let sources = [
            ("mod.rs", include_str!("mod.rs")),
            ("capability.rs", include_str!("capability.rs")),
            ("items.rs", include_str!("items.rs")),
            ("lines.rs", include_str!("lines.rs")),
            ("selector.rs", include_str!("selector.rs")),
            ("text.rs", include_str!("text.rs")),
        ];
        for (name, source) in sources {
            for domain in [
                "fs",
                "stream",
                "exec",
                "workspace",
                "search",
                "job",
                "shell",
                "mcp",
                "lsp",
            ] {
                let forbidden = format!("crate::{domain}");
                assert!(
                    !source.contains(&forbidden),
                    "{name} imports {forbidden}; selection must stay below every domain module"
                );
            }
        }
    }
}
