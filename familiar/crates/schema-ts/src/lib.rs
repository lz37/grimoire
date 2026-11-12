//! Deterministic JSON Schema to TypeScript rendering for one MCP tool.
//!
//! The renderer owns names, types, JSDoc and the raw-schema fallback. The host
//! only reads the text; no runtime or wasm layer is involved.

mod normalize;
mod render;

use serde_json::Value;

/// One MCP tool as the catalog described it.
#[derive(Clone, Copy, Debug)]
pub struct ToolSchema<'a> {
  /// MCP server name, used to qualify the generated type.
  pub server: &'a str,
  /// Tool name as the server spells it.
  pub name: &'a str,
  /// Tool description, when the server supplied one.
  pub description: Option<&'a str>,
  /// The tool's `inputSchema`.
  pub input_schema: &'a Value,
  /// The tool's `outputSchema`, when present. Reserved for the SDK projection.
  pub output_schema: Option<&'a Value>,
}

/// One rendered tool.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenderedTool {
  /// Qualified TypeScript type name, for example `E2e_ReadFileArgs`.
  pub args_name: String,
  /// Complete `type ... = ...;` declaration.
  pub args_type: String,
  /// `mcp({ action: "call", ... })` fragment.
  pub mcp_call: String,
  /// Property spelling used inside the future `tools` object.
  pub code_mode_member: String,
  /// Deterministic reasons a construct degraded to `unknown`.
  pub degraded: Vec<String>,
  /// Fenced raw `inputSchema` JSON, always present.
  pub raw_schema: String,
}

/// Render one tool independently.
#[must_use]
pub fn render_tool(tool: &ToolSchema<'_>) -> RenderedTool {
  render_tool_named(tool, render::base_type_name(tool.server, tool.name))
}

/// Render the model-facing `mcp describe` document.
#[must_use]
pub fn render_mcp_describe(tool: &ToolSchema<'_>) -> String {
  render::mcp_describe(tool, &render_tool(tool))
}

/// Render the future code-mode SDK declaration for a stable tool order.
#[must_use]
pub fn render_code_mode_sdk(tools: &[ToolSchema<'_>]) -> String {
  render::code_mode_sdk(tools)
}

fn render_tool_named(tool: &ToolSchema<'_>, args_name: String) -> RenderedTool {
  let mut context = normalize::Context::new(tool.input_schema);
  let body = normalize::type_of(tool.input_schema, &mut context, 0, &mut Default::default());
  let args_type = format!("type {args_name} = {body};");
  let code_mode_member = render::quote_property(tool.name);
  let mcp_call = render::mcp_call(tool, &args_name);
  let raw_schema = render::raw_schema(tool.input_schema);
  RenderedTool {
    args_name,
    args_type,
    mcp_call,
    code_mode_member,
    degraded: context.degraded(),
    raw_schema,
  }
}
