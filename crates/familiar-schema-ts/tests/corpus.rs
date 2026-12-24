//! The native half of the shared parity corpus.
//!
//! `tests/fixtures/parity.json` is one request envelope per case and
//! `parity.native.json` records this crate's answers. The WASM package test reads
//! the same native golden: neither side starts a subprocess or restates a
//! rendering rule. Setting `SCHEMA_TS_CORPUS_OUT` writes fresh observations for
//! an intentional golden update instead of running the comparison.

use std::path::PathBuf;

use serde_json::{Value, json};

fn fixture(name: &str) -> PathBuf {
  PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    .join("tests/fixtures")
    .join(name)
}

#[test]
fn the_shared_corpus_matches_the_native_golden() {
  let path = fixture("parity.json");
  let text = std::fs::read_to_string(&path)
    .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
  let corpus: Value = serde_json::from_str(&text).expect("the corpus is JSON");
  let cases = corpus["cases"].as_array().expect("the corpus has cases");
  assert!(!cases.is_empty(), "the corpus has no cases");

  let mut answers = Vec::with_capacity(cases.len());
  for case in cases {
    let name = case["name"].as_str().expect("every case has a name");
    let request = &case["request"];
    let bytes = serde_json::to_vec(request).expect("the request serializes");
    let response = familiar_schema_ts::render_json_bytes(&bytes);

    assert_eq!(
      response,
      familiar_schema_ts::render_json(std::str::from_utf8(&bytes).expect("request is UTF-8")),
      "{name}: the byte and text entries agree"
    );
    assert_eq!(
      response,
      familiar_schema_ts::render_json_bytes(&bytes),
      "{name}: rendering is deterministic"
    );

    let parsed: Value = serde_json::from_str(&response).expect("the response is an envelope");
    assert_eq!(
      parsed["version"].as_u64(),
      Some(u64::from(familiar_schema_ts::ENVELOPE_VERSION)),
      "{name}: version"
    );
    assert!(parsed["ok"].is_boolean(), "{name}: ok is a boolean");

    match serde_json::from_value::<familiar_schema_ts::RenderRequest>(request.clone()) {
      Ok(typed) => {
        let answered = serde_json::to_string(&familiar_schema_ts::render_request(&typed))
          .expect("the typed response serializes");
        assert_eq!(response, answered, "{name}: the typed and JSON paths agree");
      }
      Err(_) => {
        assert_eq!(
          parsed["error"]["code"].as_str(),
          Some("invalid_request"),
          "{name}: a request the typed path rejects is an invalid request"
        );
      }
    }

    answers.push(json!({ "name": name, "response": response }));
  }

  let actual = json!({ "cases": answers });
  if let Some(out) = std::env::var_os("SCHEMA_TS_CORPUS_OUT") {
    let body = serde_json::to_string_pretty(&actual).expect("the observations serialize");
    std::fs::write(&out, format!("{body}\n"))
      .unwrap_or_else(|error| panic!("cannot write {}: {error}", out.to_string_lossy()));
    return;
  }

  let path = fixture("parity.native.json");
  let text = std::fs::read_to_string(&path)
    .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
  let expected: Value = serde_json::from_str(&text).expect("the native golden is JSON");
  assert_eq!(
    actual, expected,
    "native answers changed; update the golden deliberately"
  );
}
