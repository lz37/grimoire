use familiar_schema_ts::{ToolSchema, render_code_mode_sdk, render_mcp_describe, render_tool};
use serde_json::json;

fn read_file_schema() -> serde_json::Value {
  json!({
    "type": "object",
    "description": "Read a file from the workspace.",
    "properties": {
      "path": {
        "type": "string",
        "description": "Absolute or workspace-relative path."
      },
      "mode": { "type": "string", "enum": ["text", "base64"] },
      "count": { "type": "integer" },
      "cursor": { "anyOf": [{ "type": "string" }, { "type": "null" }] },
      "match": { "oneOf": [{ "const": "all" }, { "const": "any" }] },
      "options": { "$ref": "#/$defs/Options" }
    },
    "required": ["path"],
    "additionalProperties": false,
    "$defs": {
      "Options": {
        "type": "object",
        "properties": { "encoding": { "type": "string" } },
        "additionalProperties": false
      }
    }
  })
}

fn tool<'a>(schema: &'a serde_json::Value) -> ToolSchema<'a> {
  ToolSchema {
    server: "e2e",
    name: "read_file",
    description: Some("Read a file from the workspace."),
    input_schema: schema,
    output_schema: None,
  }
}

#[test]
fn renders_objects_refs_unions_and_enums() {
  let schema = read_file_schema();
  let rendered = render_tool(&tool(&schema));

  assert_eq!(rendered.args_name, "E2e_ReadFileArgs");
  assert_eq!(
    rendered.args_type,
    "type E2e_ReadFileArgs = {\n  count?: number;\n  cursor?: string | null;\n  match?: \"all\" | \"any\";\n  mode?: \"text\" | \"base64\";\n  options?: {\n    encoding?: string;\n  };\n  /** Absolute or workspace-relative path. */\n  path: string;\n};"
  );
  assert!(rendered.raw_schema.starts_with("```json\n"));
  assert!(
    rendered.raw_schema.contains("\"inputSchema\"") || rendered.raw_schema.contains("\"$defs\"")
  );
  assert!(rendered.degraded.is_empty());
}

#[test]
fn describes_one_tool_with_type_call_and_raw_schema() {
  let schema = read_file_schema();
  let document = render_mcp_describe(&tool(&schema));

  assert!(document.contains("## read_file"));
  assert!(document.contains("Read a file from the workspace."));
  assert!(document.contains("type E2e_ReadFileArgs = {"));
  assert!(document.contains("mcp({"));
  assert!(document.contains("arguments: E2e_ReadFileArgs"));
  assert!(document.contains("```json"));
}

#[test]
fn renders_the_future_code_mode_sdk() {
  let empty = json!({ "type": "object" });
  let schema = read_file_schema();
  let tools = [
    tool(&schema),
    ToolSchema {
      server: "e2e",
      name: "tool-39",
      description: None,
      input_schema: &empty,
      output_schema: None,
    },
  ];
  let sdk = render_code_mode_sdk(&tools);

  assert!(sdk.contains("type E2e_ReadFileArgs = {"));
  assert!(sdk.contains("type E2e_Tool39Args = Record<string, unknown>;"));
  assert!(sdk.contains("declare const tools: {"));
  assert!(sdk.contains("read_file(input: E2e_ReadFileArgs): Promise<unknown>;"));
  assert!(sdk.contains("\"tool-39\"(input: E2e_Tool39Args): Promise<unknown>;"));
}

#[test]
fn rendering_is_byte_identical() {
  let schema = read_file_schema();
  let rendered = tool(&schema);
  assert_eq!(render_tool(&rendered), render_tool(&rendered));
  assert_eq!(
    render_mcp_describe(&rendered),
    render_mcp_describe(&rendered)
  );
}
