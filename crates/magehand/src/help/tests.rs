use serde_json::json;

use super::*;

#[test]
fn renders_falsy_defaults_and_const_instead_of_enum() {
  let view = serde_json::from_value(json!({
    "name": "mcp__node__example_run",
    "kind": "mcp",
    "layer": "node",
    "target": "node:dev",
    "server": "example",
    "tool": "run",
    "aliases": ["mcp__node__example_run", "mcp__example_run"],
    "description": "Run a command."
  }))
  .unwrap();
  let schema = json!({
    "properties": {
      "enabled": {"type": "boolean", "const": false, "enum": [false, true], "default": false},
      "count": {"type": "number", "default": 0, "minimum": 0.000001, "maximum": 1e21},
      "mode": {"const": null, "default": null},
      "tags": {"type": "array", "minItems": 0}
    }
  });

  let text = command(&view, &schema, false);
  assert!(text.contains("  --enabled  (optional; boolean; default: false; enum: false)\n"));
  assert!(
    text
      .contains("  --count <number>  (optional; default: 0; minimum: 0.000001; maximum: 1e+21)\n")
  );
  assert!(text.contains("  --mode <null>  (optional; default: null; enum: null)\n"));
  assert!(text.contains("  --tags <json-or-value>  (optional; repeatable; minItems: 0)\n"));

  let doc: Value = serde_json::from_str(&command(&view, &schema, true)).unwrap();
  assert_eq!(
    doc["arguments"]["enabled"].get("default"),
    Some(&Value::Bool(false))
  );
  assert_eq!(doc["arguments"]["enabled"]["enum"], json!([false]));
  assert_eq!(doc["arguments"]["count"].get("default"), Some(&json!(0)));
  assert_eq!(doc["arguments"]["mode"].get("default"), Some(&Value::Null));
  assert_eq!(doc["arguments"]["mode"]["enum"], json!([null]));
  assert!(doc["arguments"]["tags"].get("default").is_none());
}
