//! Markdown line sources for generated reading surfaces.

pub mod directory;
pub mod host;
pub mod jobs;
pub mod lsp;
mod markdown;
pub mod mcp;
pub mod results;
pub mod search;
#[cfg(any(test, target_arch = "wasm32"))]
mod wasm;
pub mod workspace;
