//! The WASM adapter half of the shared parity corpus.
//!
//! The exported surface is compiled for the host here, where it is an ordinary
//! Rust function. It must answer exactly what the native entry point answers; the
//! package test then proves the generated JavaScript binding returns the same
//! bytes again.

use std::path::PathBuf;

use serde_json::Value;

fn corpus_path() -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../schema-ts/tests/fixtures/parity.json")
}

#[test]
fn the_wasm_exports_forward_the_core_byte_for_byte() {
  assert_eq!(
    schema_ts_wasm::envelope_version(),
    familiar_schema_ts::ENVELOPE_VERSION
  );

  let text = std::fs::read_to_string(corpus_path()).expect("the corpus is readable");
  let corpus: Value = serde_json::from_str(&text).expect("the corpus is JSON");
  let cases = corpus["cases"].as_array().expect("the corpus has cases");
  assert!(!cases.is_empty(), "the corpus has no cases");

  for case in cases {
    let name = case["name"].as_str().expect("every case has a name");
    let bytes = serde_json::to_vec(&case["request"]).expect("the request serializes");
    let request = std::str::from_utf8(&bytes).expect("the request is UTF-8");
    assert_eq!(
      schema_ts_wasm::render_json(request),
      familiar_schema_ts::render_json_bytes(&bytes),
      "{name}: the WASM export and the native entry disagree"
    );
  }
}
