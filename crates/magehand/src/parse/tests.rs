use serde_json::{Value, json};

use super::parse;
use crate::schema::Mode;

fn args(items: &[&str]) -> Vec<String> {
  items.iter().map(|item| (*item).to_string()).collect()
}

fn lsp_schema() -> Value {
  json!({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "path": { "type": "string" },
      "line": { "type": "integer", "minimum": 1 },
      "apply": { "type": "boolean" },
      "selector": { "type": "array", "items": { "type": "string" } },
      "list": { "type": "array" },
      "config": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "mode": { "type": "string", "enum": ["fast", "slow"], "default": "fast" },
          "count": { "type": "integer", "minimum": 0 }
        },
        "required": ["mode"]
      }
    },
    "required": ["path"]
  })
}

fn open_schema() -> Value {
  json!({ "type": "object", "additionalProperties": true, "properties": {} })
}

#[test]
fn parses_typed_flags_arrays_nested_fields_and_last_value_wins() {
  let parsed = parse(
    &args(&[
      "--path",
      "a.ts",
      "--path",
      "b.ts",
      "--line",
      "3",
      "--apply",
      "--no-apply",
      "--selector",
      "x",
      "--selector",
      r#"["y","z"]"#,
      "--config.mode",
      "slow",
      "--config.count",
      "2",
    ]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert!(!parsed.help);
  assert!(!parsed.json);
  assert_eq!(
    parsed.input,
    json!({
      "path": "b.ts",
      "line": 3,
      "apply": false,
      "selector": ["x", "y", "z"],
      "config": { "mode": "slow", "count": 2 }
    })
  );
}

#[test]
fn parses_boolean_forms_inline_values_and_string_looking_values() {
  let parsed = parse(
    &args(&["--path=42", "--line=5", "--apply=false"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert_eq!(
    parsed.input,
    json!({ "path": "42", "line": 5, "apply": false })
  );

  let parsed = parse(
    &args(&["--path", "true", "--apply", "true"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({ "path": "true", "apply": true }));

  let parsed = parse(
    &args(&["--path", "a", "--apply", "--json"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert!(parsed.json);
  assert_eq!(parsed.input, json!({ "path": "a", "apply": true }));

  let err = parse(
    &args(&["--path", "a", "--apply", "maybe"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap_err();
  assert_eq!(
    err,
    "unexpected argument 'maybe'; arguments are named (--name value) or -j <json>"
  );
}

#[test]
fn array_values_fall_back_to_one_item_and_missing_item_schema_keeps_raw_text() {
  let parsed = parse(
    &args(&[
      "--path",
      "a",
      "--selector",
      "[oops",
      "--list",
      "1",
      "--list",
      "2",
    ]),
    &lsp_schema(),
    Mode::Open,
  )
  .unwrap();
  assert_eq!(
    parsed.input,
    json!({ "path": "a", "selector": ["[oops"], "list": ["1", "2"] })
  );

  let parsed = parse(
    &args(&["--path", "a", "--selector", "[]"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({ "path": "a", "selector": [] }));
}

#[test]
fn merges_and_rejects_scalar_nested_containers() {
  let parsed = parse(
    &args(&[
      "--path",
      "a",
      "--config",
      r#"{"mode":"slow","count":1}"#,
      "--config.mode",
      "fast",
    ]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert_eq!(
    parsed.input,
    json!({ "path": "a", "config": { "mode": "fast", "count": 1 } })
  );

  let mut schema = lsp_schema();
  schema["properties"]["config"]["type"] = json!(["object", "string"]);
  let err = parse(
    &args(&["--path", "a", "--config", "plain", "--config.mode", "fast"]),
    &schema,
    Mode::Lsp,
  )
  .unwrap_err();
  assert_eq!(
    err,
    "argument 'config' is not an object; cannot set 'config.mode'"
  );
}

#[test]
fn help_returns_empty_input_before_validation_and_reads_trailing_json() {
  let parsed = parse(&args(&["--help"]), &lsp_schema(), Mode::Lsp).unwrap();
  assert!(parsed.help);
  assert!(!parsed.json);
  assert_eq!(parsed.input, json!({}));

  let parsed = parse(&args(&["--help", "--json"]), &lsp_schema(), Mode::Lsp).unwrap();
  assert!(parsed.help);
  assert!(parsed.json);
  assert_eq!(parsed.input, json!({}));

  let parsed = parse(
    &args(&["--path", "a", "--help", "--json"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert!(parsed.help);
  assert!(parsed.json);
  assert_eq!(parsed.input, json!({}));

  let parsed = parse(
    &args(&["-j", r#"{"path":"a"}"#, "--help"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert!(parsed.help);

  // A later --help must not mask the original option error. The JS catalog
  // tests the host's declaration order in the diagnostic.
  let schema = lsp_schema();
  let err = parse(&args(&["--bogus", "--help"]), &schema, Mode::Lsp).unwrap_err();
  assert_eq!(
    err,
    parse(&args(&["--bogus"]), &schema, Mode::Lsp).unwrap_err()
  );
}

#[test]
fn json_input_accepts_one_object_and_rejects_bad_values() {
  let parsed = parse(
    &args(&["-j", "{\n  \"path\": \"a.ts\",\n  \"line\": 2\n}", "--json"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap();
  assert!(parsed.json);
  assert_eq!(parsed.input, json!({ "path": "a.ts", "line": 2 }));

  for bad in [
    vec!["-j"],
    vec!["-j", "not json"],
    vec!["-j", "[]"],
    vec!["-j", "null"],
    vec!["-j", "\"text\""],
    vec!["-j", "{}", "-j", "{}"],
  ] {
    let err = parse(&args(&bad), &lsp_schema(), Mode::Lsp).unwrap_err();
    assert!(err.contains("-j"), "unexpected error for {bad:?}: {err}");
  }

  let err = parse(
    &args(&["--path", "a", "-j", r#"{"path":"b"}"#]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap_err();
  assert_eq!(err, "-j cannot be combined with named arguments");

  let err = parse(
    &args(&["-j", r#"{"path":"b"}"#, "--path", "a"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap_err();
  assert_eq!(err, "-j cannot be combined with named arguments");
}

#[test]
fn lsp_target_is_fixed_for_flags_and_json_but_allowed_for_mcp() {
  for bad in [
    vec!["--path", "a", "--target", "global"],
    vec!["--path", "a", "--target=node:dev"],
    vec!["--path", "a", "--no-target"],
    vec!["--path", "a", "--target.foo", "x"],
    vec!["--path", "a", "--no-target.foo"],
    vec!["-j", r#"{"path":"a","target":"global"}"#],
  ] {
    let err = parse(&args(&bad), &lsp_schema(), Mode::Lsp).unwrap_err();
    assert_eq!(
      err, "argument 'target' is fixed by the command route",
      "unexpected error for {bad:?}"
    );
  }

  let parsed = parse(
    &args(&["-j", r#"{"target":"global","query":"x"}"#]),
    &open_schema(),
    Mode::Open,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({ "target": "global", "query": "x" }));
}

#[test]
fn json_input_is_not_modified_by_defaults_and_keeps_proto_keys() {
  let parsed = parse(&args(&["--path", "a"]), &lsp_schema(), Mode::Lsp).unwrap();
  assert_eq!(parsed.input, json!({ "path": "a" }));

  let parsed = parse(
    &args(&["-j", r#"{"__proto__":{"polluted":true},"query":"x"}"#]),
    &open_schema(),
    Mode::Open,
  )
  .unwrap();
  assert_eq!(
    parsed.input.get("__proto__"),
    Some(&json!({ "polluted": true }))
  );
  assert_eq!(parsed.input.get("query"), Some(&json!("x")));
}

#[test]
fn rejects_unknown_options_positionals_empty_names_and_bad_values() {
  let err = parse(&args(&["--bogus"]), &open_schema(), Mode::Open).unwrap_err();
  assert_eq!(err, "unknown argument '--bogus'; allowed arguments: (none)");

  assert_eq!(
    parse(&args(&["-x"]), &lsp_schema(), Mode::Lsp).unwrap_err(),
    "unknown option '-x'"
  );
  assert_eq!(
    parse(&args(&["extra"]), &lsp_schema(), Mode::Lsp).unwrap_err(),
    "unexpected argument 'extra'; arguments are named (--name value) or -j <json>"
  );
  assert_eq!(
    parse(&args(&["--"]), &lsp_schema(), Mode::Lsp).unwrap_err(),
    "unexpected positional argument after --; use named arguments"
  );
  assert_eq!(
    parse(&args(&["--path"]), &lsp_schema(), Mode::Lsp).unwrap_err(),
    "--path expects a value"
  );
  assert_eq!(
    parse(&args(&["--=x"]), &lsp_schema(), Mode::Lsp).unwrap_err(),
    "invalid empty option name"
  );
  assert_eq!(
    parse(
      &args(&["--path", "a", "--no-apply=true"]),
      &lsp_schema(),
      Mode::Lsp
    )
    .unwrap_err(),
    "--no-apply does not take a value"
  );
  let err = parse(&args(&["--no-path"]), &lsp_schema(), Mode::Lsp).unwrap_err();
  assert!(err.starts_with("unknown argument '--no-path'"));
  let err = parse(
    &args(&["--path", "a", "--apply=maybe"]),
    &lsp_schema(),
    Mode::Lsp,
  )
  .unwrap_err();
  assert!(err.starts_with("--apply expects boolean"));
}

#[test]
fn builtin_mode_fixes_target_and_reserves_layer() {
  for bad in [
    vec!["--path", "a", "--target", "global"],
    vec!["--path", "a", "--target=node:dev"],
    vec!["--path", "a", "--no-target"],
    vec!["--path", "a", "--target.foo", "x"],
    vec!["-j", r#"{"path":"a","target":"global"}"#],
  ] {
    let err = parse(&args(&bad), &lsp_schema(), Mode::Builtin).unwrap_err();
    assert_eq!(
      err, "argument 'target' is fixed by the command route",
      "unexpected error for {bad:?}"
    );
  }
  for bad in [
    vec!["--path", "a", "--layer", "global"],
    vec!["--path", "a", "--layer=ws:proj"],
    vec!["--path", "a", "--no-layer"],
    vec!["--path", "a", "--layer.name", "x"],
    vec!["-j", r#"{"path":"a","layer":"global"}"#],
  ] {
    let err = parse(&args(&bad), &lsp_schema(), Mode::Builtin).unwrap_err();
    assert_eq!(
      err, "argument 'layer' is reserved by the command route",
      "unexpected error for {bad:?}"
    );
  }
  let parsed = parse(
    &args(&["--path", "a", "--line", "2"]),
    &lsp_schema(),
    Mode::Builtin,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({ "path": "a", "line": 2 }));
}

#[test]
fn host_tools_reject_route_fields_and_accept_unknown_schemas() {
  let host_schema = json!({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "todos": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {"id": {"type": "string"}},
          "required": ["id"]
        }
      }
    },
    "required": ["todos"]
  });
  let parsed = parse(
    &args(&["-j", r#"{"todos":[{"id":"one"}]}"#]),
    &host_schema,
    Mode::Builtin,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({"todos": [{"id": "one"}]}));

  for bad in [
    vec!["--todos", "[]", "--target", "global"],
    vec!["-j", r#"{"todos":[],"layer":"global"}"#],
  ] {
    let err = parse(&args(&bad), &host_schema, Mode::Builtin).unwrap_err();
    assert!(
      err.contains("fixed by the command route") || err.contains("reserved by the command route"),
      "unexpected error for {bad:?}: {err}"
    );
  }

  let unknown = json!({"type": "unknown"});
  let parsed = parse(
    &args(&["-j", r#"{"arbitrary":1}"#]),
    &unknown,
    Mode::Builtin,
  )
  .unwrap();
  assert_eq!(parsed.input, json!({"arbitrary": 1}));
  assert_eq!(crate::schema::label(&unknown), "unknown");
}
