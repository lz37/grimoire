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

#[test]
fn renders_builtin_help_with_layer_selector_and_structure() {
  let view = serde_json::from_value(json!({
    "name": "memory recall",
    "kind": "builtin",
    "layer": "ws",
    "target": "ws:proj",
    "family": "memory",
    "tool": "recall",
    "aliases": [],
    "description": "Recall memories."
  }))
  .unwrap();
  let schema = json!({
    "properties": {"query": {"type": "string", "description": "Search query"}},
    "required": ["query"]
  });
  let text = command(&view, &schema, false);
  assert!(text.contains("targetcall memory recall [options]"));
  assert!(text.contains("targetcall memory recall --layer ws:proj [options]"));
  assert!(text.contains("targetcall help memory recall [--json]"));
  assert!(text.contains("--query <string>  (required)  Search query"));
  assert!(text.contains("The target is fixed by the command route."));
  assert!(text.contains("Pass --layer <target> immediately after the verb"));

  let doc: Value = serde_json::from_str(&command(&view, &schema, true)).unwrap();
  assert_eq!(doc["name"], "memory recall");
  assert_eq!(doc["kind"], "builtin");
  assert_eq!(doc["family"], "memory");
  assert_eq!(doc["layer"], "ws");
  assert_eq!(doc["target"], "ws:proj");
  assert_eq!(doc["tool"], "recall");
  assert_eq!(doc["aliases"], json!([]));

  let targetless = serde_json::from_value(json!({
    "name": "result read",
    "kind": "builtin",
    "family": "result",
    "tool": "read",
    "aliases": [],
    "description": "Read a result."
  }))
  .unwrap();
  let text = command(&targetless, &schema, false);
  assert!(text.contains("targetcall result read [options]"));
  assert!(!text.contains("--layer ws:proj"));
  let doc: Value = serde_json::from_str(&command(&targetless, &schema, true)).unwrap();
  assert_eq!(doc["kind"], "builtin");
  assert!(doc.get("layer").is_none());
  assert!(doc.get("target").is_none());
}

#[test]
fn renders_reload_help_with_its_explicit_layer_and_without_target_overrides() {
  let view = serde_json::from_value(json!({
    "name": "reload",
    "kind": "reload",
    "layer": "ws",
    "target": "ws:proj",
    "tool": "reload",
    "description": "Restart target services.",
    "aliases": []
  }))
  .unwrap();
  let schema = json!({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "component": {"type": "string", "enum": ["all", "mcp", "lsp", "shell"]},
      "server": {"type": "string"},
      "reason": {"type": "string"},
      "timeout_ms": {"type": "integer", "minimum": 1, "default": 60000}
    },
    "required": []
  });
  let text = command(&view, &schema, false);
  assert!(text.contains("targetcall reload <layer> [options]"));
  assert!(text.contains("targetcall reload ws [options]"));
  assert!(text.contains("targetcall help reload [--json]"));
  assert!(text.contains("--component <string>  (optional; enum:"));
  assert!(text.contains("--timeout_ms <integer>  (optional; default: 60000"));
  assert!(!text.contains("--target"));
  assert!(!text.contains("Pass --layer"));
  assert!(text.contains("The target is fixed by the command route."));
  assert!(text.contains("Choose the layer explicitly as ws, node, or global"));

  let doc: Value = serde_json::from_str(&command(&view, &schema, true)).unwrap();
  assert_eq!(doc["name"], "reload");
  assert_eq!(doc["kind"], "reload");
  assert_eq!(doc["layer"], "ws");
  assert_eq!(doc["target"], "ws:proj");
  assert_eq!(doc["tool"], "reload");
  assert_eq!(doc["aliases"], json!([]));
}

#[test]
fn renders_host_tool_help_without_a_target_layer() {
  let view = serde_json::from_value(json!({
    "name": "host todo_write",
    "kind": "builtin",
    "family": "host",
    "tool": "todo_write",
    "aliases": [],
    "description": "Replace this Agent's todo list."
  }))
  .unwrap();
  let schema = json!({
    "type": "object",
    "properties": {"todos": {"type": "array", "items": {"type": "object"}}},
    "required": ["todos"]
  });
  let text = command(&view, &schema, false);
  assert!(text.contains("targetcall host todo_write [options]"));
  assert!(text.contains("targetcall help host todo_write [--json]"));
  assert!(text.contains("--todos <json-or-value>  (required; repeatable)"));
  assert!(!text.contains("--layer"));
  assert!(!text.contains("The target is fixed by the command route."));

  let doc: Value = serde_json::from_str(&command(&view, &schema, true)).unwrap();
  assert_eq!(doc["name"], "host todo_write");
  assert_eq!(doc["kind"], "builtin");
  assert_eq!(doc["family"], "host");
  assert_eq!(doc["tool"], "todo_write");
  assert!(doc.get("layer").is_none());
  assert!(doc.get("target").is_none());
}
