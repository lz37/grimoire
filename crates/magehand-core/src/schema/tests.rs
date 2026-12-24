use serde_json::{Value, json};

use super::{effective, label, scalar, types, validate};

#[test]
fn scalar_respects_union_order_and_missing_schema() {
  assert_eq!(
    scalar(&json!({"type": ["string", "integer"]}), "3", "arg"),
    Ok(json!("3"))
  );
  assert_eq!(
    scalar(&json!({"type": ["integer", "string"]}), "3", "arg"),
    Ok(json!(3))
  );
  assert_eq!(scalar(&Value::Null, "[1]", "arg"), Ok(json!("[1]")));
  assert_eq!(scalar(&json!({}), "[1]", "arg"), Ok(json!([1])));
  let nullable = json!({"type": ["integer", "null"]});
  assert_eq!(
    scalar(&nullable, "null", "arg"),
    Err("--arg expects integer | null, got \"null\"".to_owned())
  );
  assert_eq!(validate(&nullable, &Value::Null, false), Ok(()));
}

#[test]
fn enum_inference_preserves_flag_type_hints() {
  let array = json!({"enum": [[], [true], null]});
  let hint = types(&array);
  assert_eq!(
    (hint.names.as_slice(), hint.nullable, hint.loose),
    (&["array"][..], true, false)
  );
  assert_eq!(label(&array), "array | null");

  let mixed = json!({"enum": [[1], {}, null]});
  let hint = types(&mixed);
  assert_eq!(
    (hint.names.as_slice(), hint.nullable, hint.loose),
    (&[] as &[&str], true, false)
  );
  assert_eq!(label(&mixed), "object | null");
}

#[test]
fn literal_matching_uses_binary64_and_js_key_order() {
  let schema = json!({"const": {"2": "two", "1": "one", "z": 1, "a": 0}});
  let parsed = scalar(&schema, r#"{"z":1.0,"2":"two","1":"one","a":-0}"#, "arg").unwrap();
  assert_eq!(parsed["z"].as_f64(), Some(1.0));
  assert_eq!(validate(&schema, &parsed, false), Ok(()));
  assert_eq!(
    scalar(&schema, r#"{"a":0,"2":"two","1":"one","z":1}"#, "arg"),
    Err(
      concat!(
        "--arg must be one of [{\"1\":\"one\",\"2\":\"two\",\"z\":1,\"a\":0}], ",
        "got \"{\\\"a\\\":0,\\\"2\\\":\\\"two\\\",\\\"1\\\":\\\"one\\\",\\\"z\\\":1}\""
      )
      .to_owned()
    )
  );
}

#[test]
fn raw_schema_checks_code_points_in_schema_defined_extras() {
  let schema = json!({"additionalProperties": {"type": "string", "minLength": 2}});
  let input = json!({"2": "x", "1": "\u{1f642}"});
  assert_eq!(
    validate(&schema, &input, false),
    Err("argument '1' must have at least 2 characters".to_owned())
  );
}

#[test]
fn lsp_contract_reports_unsafe_integer_before_later_required_field() {
  let schema = json!({
    "type": "object",
    "properties": {"id": {"type": "integer"}, "path": {"type": "string"}},
    "required": ["path"],
    "additionalProperties": false
  });
  let input = json!({"id": 9_007_199_254_740_992i64});
  assert_eq!(
    validate(&schema, &input, true),
    Err("argument 'id' must be a safe integer, got number".to_owned())
  );
  assert_eq!(
    validate(&schema, &input, false),
    Err("argument 'path' is required".to_owned())
  );
  assert_eq!(
    validate(
      &schema,
      &json!({"id": 9_007_199_254_740_991.0, "path": "a.ts"}),
      true
    ),
    Ok(())
  );
}

#[test]
fn raw_depth_limit_does_not_apply_to_lsp_contracts() {
  let mut child = json!({"type": "boolean"});
  let mut value = json!(true);
  for _ in 0..32 {
    child = json!({"type": "array", "items": child});
    value = json!([value]);
  }
  let schema = json!({
    "type": "object",
    "properties": {"nested": child},
    "required": [],
    "additionalProperties": false
  });
  let input = json!({"nested": value});
  assert_eq!(
    validate(&schema, &input, false),
    Err(format!(
      "argument 'nested{}' is nested too deeply",
      "[0]".repeat(32)
    ))
  );
  assert_eq!(validate(&schema, &input, true), Ok(()));
}

#[test]
fn effective_lsp_schema_keeps_nested_target_as_business_input() {
  let mut schema = json!({
    "properties": {
      "first": {},
      "target": {"type": "string"},
      "config": {"properties": {"target": {"type": "string"}}, "required": ["target"]},
      "last": {}
    },
    "required": ["target", "config"]
  });
  effective(&mut schema, true);
  assert_eq!(
    serde_json::to_string(&schema).unwrap(),
    concat!(
      r#"{"properties":{"first":{},"config":{"properties":{"target":{"type":"string"}},"required":["target"]},"#,
      r#""last":{}},"required":["config"]}"#
    )
  );
}
