//! The WASM adapter over [`vfs_core`].
//!
//! Every algorithm lives in `vfs-core`: this crate only translates one JSON
//! string into a capability plus its inputs, calls the same entry points the
//! native node calls, and projects the answer back to JSON. There is no
//! selector, fold or page logic here, and no filesystem, clock, network or
//! async runtime behind it.
//!
//! The exported surface is fixed by the host contract:
//!
//! * `validate_selector(inputJson) -> "{}"`
//! * `select_items(inputJson) -> {spans, total, truncated, nextSelector?}`
//! * `read_lines(inputJson) -> {text, firstLine, pageStart, lastLine,
//!   totalLines, nextSelector?, truncated}`
//! * `parse_image_selector(inputJson) -> {image, transform?}`
//! * `image_transform(inputJson) -> transform?`
//!
//! A failure is `Err(String)` whose string is the native protocol projection
//! `{code,message,data?}`, so the host can raise the same `CoreError` the node
//! would have produced.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::fs::FsImageTransform;
use vfs_core::{Capability, CapabilityUnit, ImageSelection, Selector, plan_items, read_text_page};
use wasm_bindgen::prelude::wasm_bindgen;

/// The item budget the span API uses: the contract gives the host no second
/// budget, so the core serves every unit the selector names up to `total`.
///
/// `usize::MAX` (not `u64::MAX`) keeps the native and the wasm32 reader on the
/// same arithmetic.
const NO_ITEM_BUDGET: usize = usize::MAX;

/// The declarative capability every input carries.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapabilityInput {
  /// Stable action name, used verbatim in errors.
  action: String,
  /// What one range unit means.
  unit: UnitInput,
  #[serde(default)]
  raw: bool,
  #[serde(default)]
  multiple_ranges: bool,
  /// The item count an absent selector names.
  default_items: u64,
}

/// The unit spelling the host sends.
#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum UnitInput {
  RealLine,
  Item,
  Logical,
}

impl CapabilityInput {
  /// Split the declaration into the core capability and the action name the
  /// error projection needs after the capability has been consumed.
  fn into_parts(self) -> (Capability, String) {
    let unit = match self.unit {
      UnitInput::RealLine => CapabilityUnit::RealLine,
      UnitInput::Item => CapabilityUnit::Item,
      UnitInput::Logical => CapabilityUnit::Logical,
    };
    let capability = Capability::owned(
      self.action.clone(),
      unit,
      self.raw,
      self.multiple_ranges,
      self.default_items,
    );
    (capability, self.action)
  }
}

/// `validate_selector` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateInput {
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
}

/// `select_items` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectItemsInput {
  total: u64,
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
  #[serde(default)]
  source_truncated: bool,
}

/// `read_lines` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadLinesInput {
  text: String,
  #[serde(default)]
  tokens: Vec<String>,
  capability: CapabilityInput,
  max_bytes: usize,
}

/// `parse_image_selector` and `image_transform` input.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageInput {
  #[serde(default)]
  tokens: Vec<String>,
}

/// The image decision, in the host's camelCase shape.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImageSelectionOutput {
  image: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  transform: Option<FsImageTransform>,
}

/// The span plan, in the host's camelCase shape.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SpansOutput {
  spans: Vec<[u64; 2]>,
  total: u64,
  truncated: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  next_selector: Option<Vec<String>>,
}

/// The core line page, in the host's camelCase shape.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinePageOutput {
  text: String,
  first_line: u64,
  page_start: u64,
  last_line: u64,
  total_lines: u64,
  #[serde(skip_serializing_if = "Option::is_none")]
  next_selector: Option<Vec<String>>,
  truncated: bool,
}

/// Parse a selector and report nothing else.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error, or a
/// `bad_frame` projection when the input itself is not the declared shape.
#[wasm_bindgen]
pub fn validate_selector(input_json: &str) -> Result<String, String> {
  let input: ValidateInput = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  Selector::parse(input.tokens.iter().map(String::as_str), capability)
    .map_err(|error| failure(error.protocol(&action)))?;
  Ok("{}".to_string())
}

/// Plan one item page and report the spans to slice.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error, or a
/// `bad_frame` projection when the input itself is not the declared shape.
#[wasm_bindgen]
pub fn select_items(input_json: &str) -> Result<String, String> {
  let input: SelectItemsInput = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  let selector = Selector::parse(input.tokens.iter().map(String::as_str), capability)
    .map_err(|error| failure(error.protocol(&action)))?;
  let plan = plan_items(&selector, input.total, NO_ITEM_BUDGET);
  encode(&SpansOutput {
    spans: plan
      .spans
      .iter()
      .map(|span| [span.start, span.end])
      .collect(),
    total: plan.total,
    truncated: plan.truncated(input.source_truncated),
    next_selector: plan.next_selector,
  })
}

/// Page one in-memory text and report the core line page.
///
/// # Errors
///
/// Returns the native protocol projection of the selector error, or a
/// `bad_frame` projection when the input itself is not the declared shape.
#[wasm_bindgen]
pub fn read_lines(input_json: &str) -> Result<String, String> {
  let input: ReadLinesInput = decode(input_json)?;
  let (capability, action) = input.capability.into_parts();
  let page = read_text_page(&input.text, &input.tokens, capability, input.max_bytes)
    .map_err(|error| failure(error.protocol(&action)))?;
  encode(&LinePageOutput {
    text: page.text,
    first_line: page.first_line,
    page_start: page.page_start,
    last_line: page.last_line,
    total_lines: page.total_lines,
    next_selector: page.next_selector,
    truncated: page.truncated,
  })
}

/// Decide whether one read selector is an image read and which transform it names.
///
/// The grammar is the core's; this export only carries the tokens across.
///
/// # Errors
///
/// Returns the native protocol projection of the image-selector refusal, or a
/// `bad_frame` projection when the input itself is not the declared shape.
#[wasm_bindgen]
pub fn parse_image_selector(input_json: &str) -> Result<String, String> {
  let input: ImageInput = decode(input_json)?;
  let selection = ImageSelection::parse(input.tokens.iter().map(String::as_str))
    .map_err(|error| failure(error.protocol(vfs_core::IMAGE_ACTION)))?;
  encode(&ImageSelectionOutput {
    image: selection.image,
    transform: selection.transform,
  })
}

/// The transform one image-mode read applies, or `null` for a raw image read.
///
/// # Errors
///
/// Returns the native protocol projection of the image-selector refusal, or a
/// `bad_frame` projection when the input itself is not the declared shape.
#[wasm_bindgen]
pub fn image_transform(input_json: &str) -> Result<String, String> {
  let input: ImageInput = decode(input_json)?;
  let transform = ImageSelection::transform_for_mode(input.tokens.iter().map(String::as_str))
    .map_err(|error| failure(error.protocol(vfs_core::IMAGE_ACTION)))?;
  encode(&transform)
}

/// Decode one input, reporting a malformed body as the protocol's own shape.
fn decode<T: DeserializeOwned>(input_json: &str) -> Result<T, String> {
  serde_json::from_str(input_json).map_err(|error| {
    failure(ProtocolError::new(
      ErrorCode::BadFrame,
      format!("invalid vfs-core input: {error}"),
    ))
  })
}

/// Serialize one successful answer.
fn encode<T: Serialize>(output: &T) -> Result<String, String> {
  serde_json::to_string(output).map_err(|error| {
    failure(ProtocolError::new(
      ErrorCode::BadFrame,
      format!("unserializable vfs-core output: {error}"),
    ))
  })
}

/// Render the native error body the host converts into `CoreError`.
fn failure(error: ProtocolError) -> String {
  serde_json::to_string(&error).unwrap_or_else(|_| {
    // A `ProtocolError` is three fields of a `String` and a JSON value, so this
    // arm is unreachable; it exists so a failure is still a protocol body.
    r#"{"code":"bad_frame","message":"vfs-core could not encode its error"}"#.to_string()
  })
}

#[cfg(test)]
mod tests {
  use serde_json::{Value, json};
  use vfs_core::fold::CONTINUATION;

  use super::{image_transform, parse_image_selector, read_lines, select_items, validate_selector};

  /// A text capability shaped like the node's `fs.read`.
  fn line_capability() -> Value {
    json!({
      "action": "global.read",
      "unit": "real-line",
      "raw": true,
      "multipleRanges": true,
      "defaultItems": 300,
    })
  }

  /// An item capability, which has no numbering to suppress.
  fn item_capability() -> Value {
    json!({
      "action": "global.list",
      "unit": "item",
      "raw": false,
      "multipleRanges": true,
      "defaultItems": 300,
    })
  }

  /// A logical capability shaped like the host's `node.info`.
  fn logical_capability() -> Value {
    json!({
      "action": "node.info",
      "unit": "logical",
      "raw": true,
      "multipleRanges": true,
      "defaultItems": 2000,
    })
  }

  fn read_line_page(text: &str, tokens: &[&str], max_bytes: usize) -> Value {
    let input = json!({
      "text": text,
      "tokens": tokens,
      "capability": line_capability(),
      "maxBytes": max_bytes,
    });
    let output = read_lines(&input.to_string()).expect("page");
    serde_json::from_str(&output).expect("json")
  }

  fn select(input: Value) -> Result<Value, Value> {
    match select_items(&input.to_string()) {
      Ok(output) => Ok(serde_json::from_str(&output).expect("json")),
      Err(error) => Err(serde_json::from_str(&error).expect("error json")),
    }
  }

  #[test]
  fn validate_accepts_the_grammar_and_answers_an_empty_object() {
    let input = json!({ "tokens": ["1-2", "raw"], "capability": line_capability() });
    assert_eq!(validate_selector(&input.to_string()).expect("valid"), "{}");
  }

  #[test]
  fn validate_projects_a_malformed_token_as_the_native_error() {
    let input = json!({ "tokens": ["0"], "capability": line_capability() });
    let error = validate_selector(&input.to_string()).expect_err("invalid");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"]["reason"], "invalid_selector");
    assert_eq!(body["data"]["token"], "0");
    assert_eq!(body["data"]["action"], "global.read");
    assert_eq!(body["data"]["field"], "selector");
  }

  #[test]
  fn validate_refuses_raw_on_an_item_capability() {
    let input = json!({ "tokens": ["raw"], "capability": item_capability() });
    let error = validate_selector(&input.to_string()).expect_err("invalid");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"]["reason"], "selector_unsupported");
    assert_eq!(body["data"]["kind"], "raw");
    assert_eq!(body["data"]["action"], "global.list");
  }

  #[test]
  fn a_body_outside_the_declared_shape_is_a_bad_frame() {
    let error = select_items("{not json").expect_err("invalid");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"], Value::Null, "an input error carries no data");
  }

  #[test]
  fn the_shared_selector_fixture_matches_the_span_api() {
    let cases: Vec<Value> =
      serde_json::from_str(include_str!("../../../conformance/selector-cases.json"))
        .expect("fixture");
    for case in cases {
      let output = select(json!({
        "total": case["total"],
        "tokens": case["tokens"],
        "capability": item_capability(),
      }))
      .expect("plan");
      assert_eq!(output["spans"], case["spans"], "{}", case["name"]);
      assert_eq!(output["total"], case["total"]);
      assert_eq!(output["truncated"], false);
      assert!(output.get("nextSelector").is_none());
    }
  }

  #[test]
  fn an_absent_selector_plans_the_capability_window_and_its_continuation() {
    let output = select(json!({
      "total": 400,
      "capability": item_capability(),
    }))
    .expect("plan");
    assert_eq!(output["spans"], json!([[1, 300]]));
    assert_eq!(output["total"], 400);
    assert_eq!(output["truncated"], true);
    assert_eq!(output["nextSelector"], json!(["301-400"]));
  }

  #[test]
  fn source_truncation_is_reported_without_a_continuation() {
    let output = select(json!({
      "total": 2,
      "tokens": ["1-2"],
      "capability": item_capability(),
      "sourceTruncated": true,
    }))
    .expect("plan");
    assert_eq!(output["spans"], json!([[1, 2]]));
    assert_eq!(output["truncated"], true);
    assert!(output.get("nextSelector").is_none());
  }

  #[test]
  fn an_explicit_range_serves_only_what_it_names() {
    let output = select(json!({
      "total": 9,
      "tokens": ["2-3", "7"],
      "capability": item_capability(),
    }))
    .expect("plan");
    assert_eq!(output["spans"], json!([[2, 3], [7, 7]]));
    assert_eq!(output["truncated"], false);
    assert!(output.get("nextSelector").is_none());
  }

  #[test]
  fn read_lines_numbers_folds_and_pages_like_the_node() {
    let page = read_line_page("a\nb\nc\n", &["2-3"], 1024);
    assert_eq!(page["text"], "2:b\n3:c");
    assert_eq!(page["firstLine"], 1);
    assert_eq!(page["pageStart"], 2);
    assert_eq!(page["lastLine"], 3);
    assert_eq!(page["totalLines"], 3);
    assert_eq!(page["truncated"], false);
    assert!(page.get("nextSelector").is_none());
  }

  #[test]
  fn read_lines_raw_drops_only_the_number() {
    let page = read_line_page("a\nb\n", &["1-2", "raw"], 1024);
    assert_eq!(page["text"], "a\nb");
  }

  #[test]
  fn read_lines_folds_a_long_line_behind_the_continuation_marker() {
    let text = format!("{}\n", "x".repeat(300));
    let page = read_line_page(&text, &["1-1"], 1024);
    let rendered = page["text"].as_str().expect("text");
    assert!(rendered.starts_with("1:xxx"));
    assert_eq!(rendered.matches('\n').count(), 1, "one continuation");
    assert!(rendered.contains(&format!("\n{CONTINUATION}")));
  }

  #[test]
  fn read_lines_clips_an_oversized_first_line_and_continues_after_it() {
    let page = read_line_page("xxxxxxxxxx\ny", &["1-2"], 8);
    assert_eq!(page["text"], "1:xxxxxx");
    assert_eq!(page["text"].as_str().expect("text").len(), 8);
    assert_eq!(page["pageStart"], 1);
    assert_eq!(page["lastLine"], 1);
    assert_eq!(page["totalLines"], 2);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["nextSelector"], json!(["2-2"]));
  }

  #[test]
  fn read_lines_keeps_a_valid_utf8_prefix_when_it_clips() {
    let page = read_line_page("a中b\n", &["raw"], 4);
    assert_eq!(page["text"], "a中");
    assert_eq!(page["lastLine"], 1);
    assert!(page.get("nextSelector").is_none());
  }

  #[test]
  fn read_lines_defaults_to_the_capability_window() {
    let page = read_line_page(&"x\n".repeat(301), &[], 1_000_000);
    assert_eq!(page["lastLine"], 300);
    assert_eq!(page["totalLines"], 301);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["nextSelector"], json!(["301-301"]));
  }

  #[test]
  fn read_lines_an_empty_text_has_no_lines() {
    let page = read_line_page("", &[], 1024);
    assert_eq!(page["text"], "");
    assert_eq!(page["firstLine"], 1);
    assert_eq!(page["pageStart"], 0);
    assert_eq!(page["lastLine"], 0);
    assert_eq!(page["totalLines"], 0);
    assert_eq!(page["truncated"], false);
    assert!(page.get("nextSelector").is_none());
  }

  #[test]
  fn read_lines_projects_a_bad_token_as_the_native_error() {
    let input = json!({
      "text": "a\n",
      "tokens": ["10-5"],
      "capability": line_capability(),
      "maxBytes": 1024,
    });
    let error = read_lines(&input.to_string()).expect_err("invalid");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"]["reason"], "invalid_selector");
    assert_eq!(body["data"]["token"], "10-5");
    assert_eq!(body["data"]["action"], "global.read");
  }

  #[test]
  fn a_logical_capability_pages_folded_lines_and_continues_in_them() {
    let text = format!(
      "{}\n",
      (1..=2_001)
        .map(|n| n.to_string())
        .collect::<Vec<_>>()
        .join("\n")
    );
    let input = json!({
      "text": text,
      "tokens": [],
      "capability": logical_capability(),
      "maxBytes": 1_000_000,
    });
    let page: Value =
      serde_json::from_str(&read_lines(&input.to_string()).expect("page")).expect("json");
    assert_eq!(page["lastLine"], 2_000);
    assert_eq!(page["totalLines"], 2_001);
    assert_eq!(page["truncated"], true);
    assert_eq!(page["nextSelector"], json!(["folded:2001-2001"]));
  }

  #[test]
  fn a_logical_capability_projects_a_mixed_coordinate_refusal() {
    let input = json!({
      "text": "a\nb\n",
      "tokens": ["1-2", "folded:1-1"],
      "capability": logical_capability(),
      "maxBytes": 1024,
    });
    let error = read_lines(&input.to_string()).expect_err("mixed");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["code"], "bad_frame");
    assert_eq!(body["data"]["reason"], "selector_unsupported");
    assert_eq!(body["data"]["kind"], "mixed_units");
    assert_eq!(body["data"]["action"], "node.info");
  }

  #[test]
  fn an_image_token_on_a_text_capability_is_a_typed_refusal() {
    let input = json!({
      "tokens": ["img:scale=2"],
      "capability": logical_capability(),
    });
    let error = validate_selector(&input.to_string()).expect_err("no images");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["data"]["reason"], "selector_unsupported");
    assert_eq!(body["data"]["kind"], "img_unsupported");
    assert_eq!(body["data"]["token"], "img:scale=2");
  }

  fn image(tokens: &[&str]) -> Result<Value, Value> {
    let input = json!({ "tokens": tokens });
    match parse_image_selector(&input.to_string()) {
      Ok(output) => Ok(serde_json::from_str(&output).expect("json")),
      Err(error) => Err(serde_json::from_str(&error).expect("error json")),
    }
  }

  #[test]
  fn the_image_selector_round_trips_every_token() {
    assert_eq!(image(&["img"]).expect("img"), json!({ "image": true }));
    assert_eq!(
      image(&["img:rect=10,20,30,40"]).expect("rect"),
      json!({
        "image": true,
        "transform": { "kind": "rect", "x": 10, "y": 20, "width": 30, "height": 40 },
      })
    );
    assert_eq!(
      image(&["img:scale=0.5"]).expect("scale"),
      json!({ "image": true, "transform": { "kind": "scale", "scale": 0.5 } })
    );
    assert_eq!(
      image(&["1-2", "raw"]).expect("text"),
      json!({ "image": false })
    );
  }

  #[test]
  fn the_image_selector_projects_conflicts_and_malformed_values() {
    let combined = image(&["img", "raw"]).expect_err("combined");
    assert_eq!(combined["data"]["kind"], "img_combined");
    assert_eq!(combined["data"]["accepted"], json!(["img"]));
    let conflict = image(&["img", "img:scale=2"]).expect_err("conflict");
    assert_eq!(conflict["data"]["kind"], "img_conflict");
    for token in [
      "img:rect=0,0,0,1",
      "img:rect=4294967296,0,1,1",
      "img:scale=0",
    ] {
      let malformed = image(&[token]).expect_err(token);
      assert_eq!(malformed["data"]["reason"], "invalid_selector");
      assert_eq!(malformed["data"]["token"], token);
      assert_eq!(malformed["data"]["action"], "read.img");
    }
  }

  #[test]
  fn image_mode_returns_a_null_transform_for_a_plain_image() {
    let plain = image_transform(&json!({ "tokens": ["img"] }).to_string()).expect("img");
    assert_eq!(plain, "null");
    let rect =
      image_transform(&json!({ "tokens": ["img:rect=1,2,3,4"] }).to_string()).expect("rect");
    let value: Value = serde_json::from_str(&rect).expect("json");
    assert_eq!(value["kind"], "rect");
    let error = image_transform(&json!({ "tokens": ["1-2"] }).to_string()).expect_err("text");
    let body: Value = serde_json::from_str(&error).expect("error json");
    assert_eq!(body["data"]["kind"], "img_combined");
  }
}
