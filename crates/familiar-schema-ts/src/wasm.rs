//! The WASM face of [`familiar_schema_ts`].
//!
//! The module adds one export and nothing else: a JSON request string in, the JSON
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
  crate::ENVELOPE_VERSION
}

/// Run one request envelope.
///
/// An unsupported schema construct is still a successful response; only the
/// envelope-level failures set `ok: false`.
#[wasm_bindgen]
pub fn render_json(input: &str) -> String {
  crate::render_json(input)
}

#[cfg(test)]
mod tests {
  use std::path::PathBuf;

  use serde_json::Value;

  fn corpus_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/parity.json")
  }

  #[test]
  fn the_wasm_exports_forward_the_core_byte_for_byte() {
    assert_eq!(super::envelope_version(), crate::ENVELOPE_VERSION);

    let text = std::fs::read_to_string(corpus_path()).expect("the corpus is readable");
    let corpus: Value = serde_json::from_str(&text).expect("the corpus is JSON");
    let cases = corpus["cases"].as_array().expect("the corpus has cases");
    assert!(!cases.is_empty(), "the corpus has no cases");

    for case in cases {
      let name = case["name"].as_str().expect("every case has a name");
      let bytes = serde_json::to_vec(&case["request"]).expect("the request serializes");
      let request = std::str::from_utf8(&bytes).expect("the request is UTF-8");
      assert_eq!(
        super::render_json(request),
        crate::render_json_bytes(&bytes),
        "{name}: the WASM export and the native entry disagree"
      );
    }
  }
}
