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
    r#"type E2e_ReadFileArgs = {
  count?: number;
  cursor?: string | null;
  match?: "all" | "any";
  mode?: "text" | "base64";
  options?: {
    encoding?: string;
  };
  /** Absolute or workspace-relative path. */
  path: string;
};"#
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
  assert!(document.contains("mcp_tool_call({"));
  assert!(document.contains("arguments: E2e_ReadFileArgs"));
  assert!(document.contains("timeout_ms: 30000"));
  assert!(document.contains("```json"));
}

#[test]
fn sdk_groups_raw_names_by_server_without_merging_same_named_tools() {
  let text = json!({ "type": "string" });
  let number = json!({ "type": "integer" });
  let unsupported = json!({ "type": "object", "patternProperties": { "^x": {} } });
  let first = ToolSchema {
    server: "svc.beta",
    name: "query/one",
    description: None,
    input_schema: &text,
    output_schema: None,
  };
  let tools = [
    first,
    ToolSchema {
      server: "svc-alpha",
      input_schema: &number,
      ..first
    },
    ToolSchema {
      name: "look\"up",
      description: Some("Look up a value."),
      input_schema: &unsupported,
      ..first
    },
  ];
  assert_eq!(
    render_code_mode_sdk(&tools),
    r#"type SvcBeta_QueryOneArgs = string;
type SvcAlpha_QueryOneArgs = number;
type SvcBeta_LookUpArgs = unknown;

type McpCatalogTarget = {
  mcp: {
    "svc.beta": {
      "query/one"(input: SvcBeta_QueryOneArgs): Promise<unknown>;
      /** Look up a value. */
      "look\"up"(input: SvcBeta_LookUpArgs): Promise<unknown>;
    };
    "svc-alpha": {
      "query/one"(input: SvcAlpha_QueryOneArgs): Promise<unknown>;
    };
  };
};
"#
  );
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

fn render_named(schema: &serde_json::Value, name: &str) -> familiar_schema_ts::RenderedTool {
  render_tool(&ToolSchema {
    server: "s",
    name,
    description: None,
    input_schema: schema,
    output_schema: None,
  })
}

#[test]
fn nullable_and_primitive_type_arrays() {
  let schema = json!({
    "type": "object",
    "properties": {
      "cursor": { "type": ["string", "null"] },
      "legacy": { "type": "string", "nullable": true }
    },
    "additionalProperties": false
  });
  let rendered = render_named(&schema, "t");
  assert!(rendered.args_type.contains("cursor?: string | null;"));
  assert!(rendered.args_type.contains("legacy?: string | null;"));
}

#[test]
fn type_arrays_with_structured_members_degrade() {
  let rendered = render_named(&json!({ "type": ["string", "object"] }), "t");
  assert_eq!(rendered.args_type, "type S_TArgs = unknown;");
  assert!(
    rendered
      .degraded
      .iter()
      .any(|reason| reason == "unsupported_type_array_member")
  );
}

#[test]
fn prefix_and_draft_tuples_preserve_trailing_items() {
  let closed = render_named(
    &json!({
      "type": "array",
      "prefixItems": [{ "type": "string" }, { "type": "number" }],
      "items": false
    }),
    "t",
  );
  assert_eq!(closed.args_type, "type S_TArgs = [string, number];");

  let open = render_named(
    &json!({
      "type": "array",
      "prefixItems": [{ "type": "string" }],
      "items": true
    }),
    "t",
  );
  assert_eq!(open.args_type, "type S_TArgs = [string, ...unknown[]];");

  let typed = render_named(
    &json!({
      "type": "array",
      "prefixItems": [{ "type": "string" }],
      "items": { "type": "string" }
    }),
    "t",
  );
  assert_eq!(typed.args_type, "type S_TArgs = [string, ...string[]];");

  let draft = render_named(
    &json!({
      "type": "array",
      "items": [{ "type": "string" }, { "type": "number" }],
      "additionalItems": false
    }),
    "t",
  );
  assert_eq!(draft.args_type, "type S_TArgs = [string, number];");

  let draft_open = render_named(
    &json!({
      "type": "array",
      "items": [{ "type": "string" }, { "type": "number" }]
    }),
    "t",
  );
  assert_eq!(
    draft_open.args_type,
    "type S_TArgs = [string, number, ...unknown[]];"
  );

  let draft_typed = render_named(
    &json!({
      "type": "array",
      "items": [{ "type": "string" }],
      "additionalItems": { "type": "boolean" }
    }),
    "t",
  );
  assert_eq!(
    draft_typed.args_type,
    "type S_TArgs = [string, ...boolean[]];"
  );
}

#[test]
fn additional_properties_forms_are_valid_typescript() {
  let closed = render_named(
    &json!({
      "type": "object",
      "properties": { "a": { "type": "string" } },
      "additionalProperties": false
    }),
    "t",
  );
  assert!(!closed.args_type.contains("[key: string]:"));

  let closed_empty = render_named(
    &json!({ "type": "object", "additionalProperties": false }),
    "t",
  );
  assert_eq!(closed_empty.args_type, "type S_TArgs = {};");

  let open_empty = render_named(
    &json!({ "type": "object", "additionalProperties": true }),
    "t",
  );
  assert_eq!(
    open_empty.args_type,
    r#"type S_TArgs = {
  [key: string]: unknown;
};"#
  );

  let open = render_named(
    &json!({
      "type": "object",
      "properties": { "a": { "type": "string" } },
      "additionalProperties": true
    }),
    "t",
  );
  assert!(open.args_type.contains("[key: string]: unknown;"));

  let untyped = render_named(
    &json!({ "type": "object", "additionalProperties": { "type": "string" } }),
    "t",
  );
  assert_eq!(
    untyped.args_type,
    r#"type S_TArgs = {
  [key: string]: string;
};"#
  );

  let conflict = render_named(
    &json!({
      "type": "object",
      "properties": { "a": { "type": "string" } },
      "additionalProperties": { "type": "number" }
    }),
    "t",
  );
  assert!(!conflict.args_type.contains("[key: string]:"));
  assert!(conflict.args_type.contains("a?: string;"));
  assert!(
    conflict
      .degraded
      .iter()
      .any(|reason| reason == "additional_properties_with_fields")
  );
}

#[test]
fn union_and_intersection_precedence_is_parenthesized() {
  let intersection = render_named(
    &json!({
      "allOf": [
        { "anyOf": [{ "type": "string" }, { "type": "number" }] },
        { "type": "boolean" }
      ]
    }),
    "t",
  );
  assert_eq!(
    intersection.args_type,
    "type S_TArgs = (string | number) & boolean;"
  );

  let union = render_named(
    &json!({
      "anyOf": [
        { "allOf": [{ "type": "string" }, { "type": "number" }] },
        { "type": "boolean" }
      ]
    }),
    "t",
  );
  assert_eq!(
    union.args_type,
    "type S_TArgs = (string & number) | boolean;"
  );

  let array = render_named(
    &json!({
      "type": "array",
      "items": { "anyOf": [{ "type": "string" }, { "type": "number" }] }
    }),
    "t",
  );
  assert_eq!(array.args_type, "type S_TArgs = (string | number)[];");
}

#[test]
fn recursive_refs_and_unsupported_keywords_degrade() {
  let recursive = render_named(
    &json!({
      "$ref": "#/$defs/Node",
      "$defs": {
        "Node": {
          "type": "object",
          "properties": {
            "value": { "type": "string" },
            "next": { "$ref": "#/$defs/Node" }
          },
          "additionalProperties": false
        }
      }
    }),
    "t",
  );
  assert!(recursive.args_type.contains("next?: unknown;"));
  assert!(
    recursive
      .degraded
      .iter()
      .any(|reason| reason == "recursive_ref")
  );

  let pattern = render_named(
    &json!({ "type": "object", "patternProperties": { "^x": { "type": "string" } } }),
    "t",
  );
  assert_eq!(pattern.args_type, "type S_TArgs = unknown;");
  assert!(
    pattern
      .degraded
      .iter()
      .any(|reason| reason == "unsupported_keyword")
  );

  let conditional = render_named(
    &json!({ "if": { "type": "string" }, "then": { "type": "number" } }),
    "t",
  );
  assert_eq!(conditional.args_type, "type S_TArgs = unknown;");
  assert!(
    conditional
      .degraded
      .iter()
      .any(|reason| reason == "unsupported_keyword")
  );

  for schema in [
    json!({ "then": { "type": "number" } }),
    json!({ "if": { "type": "string" } }),
  ] {
    let rendered = render_named(&schema, "t");
    assert_eq!(rendered.args_type, "type S_TArgs = unknown;");
    assert!(
      rendered
        .degraded
        .iter()
        .any(|reason| reason == "unsupported_keyword")
    );
  }
}

#[test]
fn depth_limit_does_not_hang() {
  let mut schema = json!({ "type": "string" });
  for _ in 0..25 {
    schema = json!({
      "type": "object",
      "properties": { "next": schema },
      "additionalProperties": false
    });
  }
  let rendered = render_named(&schema, "t");
  assert!(
    rendered
      .degraded
      .iter()
      .any(|reason| reason == "depth_limit")
  );
  assert!(rendered.args_type.contains("next?: unknown;"));
}

#[test]
fn jsdoc_and_identifier_normalization_are_stable() {
  let rendered = render_named(
    &json!({
      "type": "object",
      "properties": { "x-y": { "type": "string", "description": "close */ here" } }
    }),
    "read-file",
  );
  assert_eq!(rendered.args_name, "S_ReadFileArgs");
  assert!(rendered.args_type.contains("/** close *\\/ here */"));
  assert!(rendered.args_type.contains("\"x-y\"?: string;"));

  let empty = render_named(&json!({ "type": "object" }), "");
  assert_eq!(empty.args_name, "S_TArgs");

  let digit = render_named(&json!({ "type": "object" }), "123");
  assert_eq!(digit.args_name, "S_T123Args");

  let non_ascii = render_named(&json!({ "type": "object" }), "日本");
  assert_eq!(non_ascii.args_name, "S_TArgs");
}

#[test]
fn sdk_renames_colliding_type_names_deterministically() {
  let schema = json!({ "type": "object" });
  let tools = [
    ToolSchema {
      server: "s",
      name: "a-b",
      description: None,
      input_schema: &schema,
      output_schema: None,
    },
    ToolSchema {
      server: "s",
      name: "a_b",
      description: None,
      input_schema: &schema,
      output_schema: None,
    },
  ];
  let sdk = render_code_mode_sdk(&tools);
  assert!(sdk.contains("type S_ABArgs = Record<string, unknown>;"));
  assert!(sdk.contains("type S_ABArgs_2 = Record<string, unknown>;"));
  assert!(sdk.contains("\"a-b\"(input: S_ABArgs): Promise<unknown>;"));
  assert!(sdk.contains("\"a_b\"(input: S_ABArgs_2): Promise<unknown>;"));
}

#[test]
fn output_and_raw_schema_are_sorted_and_deterministic() {
  let schema = json!({
    "type": "object",
    "properties": {
      "z": { "type": "string" },
      "a": { "type": "string" }
    },
    "additionalProperties": false
  });
  let first = render_named(&schema, "t");
  let second = render_named(&schema, "t");
  assert_eq!(first, second);
  assert!(
    first.args_type.find("a?: string;").unwrap() < first.args_type.find("z?: string;").unwrap()
  );
  assert!(first.raw_schema.find("\"a\"").unwrap() < first.raw_schema.find("\"z\"").unwrap());
}

#[test]
fn model_facing_types_never_use_any() {
  let schema = json!({
    "type": "object",
    "properties": {
      "value": { "type": "string", "enum": ["any"] }
    },
    "additionalProperties": false
  });
  let rendered = render_named(&schema, "t");
  assert!(rendered.args_type.contains("\"any\""));
  for forbidden in [": any", "<any", "any>", "any[]", "any |", "| any"] {
    assert!(
      !rendered.args_type.contains(forbidden),
      "model-facing type contains `{forbidden}`: {}",
      rendered.args_type
    );
  }
}

#[test]
fn raw_schema_fence_expands_when_content_contains_backticks() {
  let rendered = render_named(&json!({ "type": "object", "description": "```" }), "t");
  assert!(rendered.raw_schema.starts_with("````json\n"));
  assert!(rendered.raw_schema.ends_with("\n````"));
  assert!(rendered.raw_schema.contains("\"description\": \"```\""));
}

#[test]
fn describe_fences_expand_for_backticks_in_jsdoc() {
  let schema = json!({
    "type": "object",
    "properties": {
      "value": { "type": "string", "description": "```" }
    }
  });
  let document = render_mcp_describe(&tool(&schema));
  assert!(document.contains("````ts\n"));
}

/// A `$defs` ladder where every level holds `siblings` `$ref`s to the next one.
///
/// Rendering it visits `siblings.pow(levels)` nodes. Before the render budget
/// was enforced during normalization, this test could neither finish nor return:
/// the tree expanded until the process died.
fn shared_ref_ladder(levels: usize, siblings: usize) -> serde_json::Value {
  let mut definitions = serde_json::Map::new();
  for level in 0..levels {
    let next = format!("#/$defs/L{}", level + 1);
    let mut properties = serde_json::Map::new();
    for index in 0..siblings {
      properties.insert(format!("p{index}"), json!({ "$ref": next }));
    }
    definitions.insert(
      format!("L{level}"),
      json!({
        "type": "object",
        "properties": properties,
        "additionalProperties": false
      }),
    );
  }
  definitions.insert(format!("L{levels}"), json!({ "type": "string" }));
  json!({ "$defs": definitions, "$ref": "#/$defs/L0" })
}

#[test]
fn shared_ref_expansion_stops_at_the_render_budget() {
  let schema = shared_ref_ladder(9, 64);
  assert!(
    schema.to_string().len() < familiar_schema_ts::MAX_INPUT_BYTES,
    "the adversarial schema still fits the input budget"
  );

  // The borrowed API stays total: the tool degrades exactly like any other
  // construct this renderer cannot express.
  let rendered = render_named(&schema, "t");
  assert_eq!(rendered.args_type, "type S_TArgs = unknown;");
  assert_eq!(
    rendered.degraded,
    vec!["render_budget_exceeded".to_string()]
  );
  assert!(rendered.raw_schema.contains("$defs"));

  // Both document faces are bounded too, so a describe/SDK call cannot hang.
  let described = render_mcp_describe(&render_named_tool(&schema));
  assert!(
    described.contains("```ts\ntype S_TArgs = unknown;\n```"),
    "describe reports the bounded type"
  );
  let sdk = render_code_mode_sdk(&[render_named_tool(&schema)]);
  assert_eq!(
    sdk,
    r#"type S_TArgs = unknown;

type McpCatalogTarget = {
  mcp: {
    "s": {
      "t"(input: S_TArgs): Promise<unknown>;
    };
  };
};
"#
  );

  // Every envelope operation refuses it promptly with the stable output error.
  let requests = [
    json!({
      "version": 1,
      "op": "renderTool",
      "tool": { "server": "s", "name": "t", "inputSchema": schema }
    }),
    json!({
      "version": 1,
      "op": "renderMcpDescribe",
      "tool": { "server": "s", "name": "t", "inputSchema": schema }
    }),
    json!({
      "version": 1,
      "op": "renderCodeModeSdk",
      "tools": [{ "server": "s", "name": "t", "inputSchema": schema }]
    }),
  ];
  for request in requests {
    let input = request.to_string();
    let response: serde_json::Value =
      serde_json::from_str(&familiar_schema_ts::render_json(&input)).expect("an envelope");
    assert_eq!(response["ok"], serde_json::Value::Bool(false));
    assert_eq!(response["error"]["code"], "budget_exceeded");
    assert_eq!(response["error"]["field"], "output");
  }
}

fn render_named_tool(schema: &serde_json::Value) -> ToolSchema<'_> {
  ToolSchema {
    server: "s",
    name: "t",
    description: None,
    input_schema: schema,
    output_schema: None,
  }
}

#[test]
fn sdk_budget_is_shared_across_tools() {
  let properties = (0..40)
    .map(|index| {
      (
        format!("p{index}"),
        json!({ "type": "string", "description": "x".repeat(60) }),
      )
    })
    .collect::<serde_json::Map<_, _>>();
  let tool_of = |index: usize| {
    json!({
      "server": "s",
      "name": format!("big{index}"),
      "inputSchema": {
        "$defs": {
          "Big": { "type": "object", "properties": properties, "additionalProperties": false }
        },
        "anyOf": vec![json!({ "$ref": "#/$defs/Big" }); 500]
      }
    })
  };

  // Each tool alone fits the request budget, so no single render is refused.
  for index in 0..4 {
    let request = json!({ "version": 1, "op": "renderTool", "tool": tool_of(index) });
    let response: serde_json::Value =
      serde_json::from_str(&familiar_schema_ts::render_json(&request.to_string()))
        .expect("an envelope");
    assert_eq!(response["ok"], serde_json::Value::Bool(true));
    assert!(
      response["rendered"]["argsType"]
        .as_str()
        .expect("a type")
        .len()
        > 1_000_000,
      "the fixture is large enough to matter"
    );
  }

  // Four of them exceed it together, and the refusal names the output budget.
  let tools = (0..4).map(tool_of).collect::<Vec<_>>();
  let request = json!({ "version": 1, "op": "renderCodeModeSdk", "tools": tools });
  let response: serde_json::Value =
    serde_json::from_str(&familiar_schema_ts::render_json(&request.to_string()))
      .expect("an envelope");
  assert_eq!(response["ok"], serde_json::Value::Bool(false));
  assert_eq!(response["error"]["code"], "budget_exceeded");
  assert_eq!(response["error"]["field"], "output");
}
