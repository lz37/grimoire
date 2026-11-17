//! The WASM face of [`familiar_schema_ts`].
//!
//! The crate adds one export and nothing else: a JSON request string in, the JSON
//! response string out. Every rendering rule, every budget and every error code
//! lives in the core, so a host that renders through this adapter and a node that
//! renders through the crate answer the same bytes.

use wasm_bindgen::prelude::wasm_bindgen;

/// The envelope version this build speaks.
///
/// The loader asks for it once, after initialization, instead of restating the
/// number in TypeScript.
#[wasm_bindgen]
pub fn envelope_version() -> u32 {
  familiar_schema_ts::ENVELOPE_VERSION
}

/// Run one request envelope.
///
/// An unsupported schema construct is still a successful response; only the
/// envelope-level failures set `ok: false`.
#[wasm_bindgen]
pub fn render_json(input: &str) -> String {
  familiar_schema_ts::render_json(input)
}
