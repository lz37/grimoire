//! Deterministic JSON Schema to TypeScript rendering for MCP tools.
//!
//! The renderer owns names, types, JSDoc and the raw-schema fallback. Two faces
//! expose it and neither decides anything about TypeScript itself:
//!
//! * the borrowed API ([`ToolSchema`], [`render_tool`], [`render_mcp_describe`],
//!   [`render_code_mode_sdk`]) — what the node calls directly;
//! * the owned JSON envelope ([`render_json`], [`render_request`]) — what the
//!   WASM adapter and other envelope consumers forward, byte for byte.
//!
//! Nothing here reads the filesystem, starts a runtime or knows about a host.

mod json;
mod normalize;
mod render;
#[cfg(any(test, target_arch = "wasm32"))]
mod wasm;

use serde_json::Value;

pub use crate::json::{
  ENVELOPE_VERSION, MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, RenderError, RenderRequest, RenderResponse,
  RenderedToolDto, ToolSchemaDto, render_json, render_json_bytes, render_request,
};

/// Deepest schema nesting the renderer follows; deeper input degrades to `unknown`.
///
/// This is a structural bound, not a size bound: [`MAX_INPUT_BYTES`] and
/// [`MAX_OUTPUT_BYTES`] are the byte budgets.
pub const MAX_DEPTH: usize = 20;

/// Largest type text one request may produce, in bytes.
///
/// Equal to [`MAX_OUTPUT_BYTES`]: a body that large cannot fit the response
/// anyway, so no render that used to succeed is affected. Unlike the envelope
/// check this bound is enforced *while* the schema is normalized, so sibling
/// `$ref`s that would expand exponentially stop at the budget instead of
/// building the whole tree first. An SDK render shares it across the catalog.
pub(crate) const MAX_RENDER_BYTES: usize = MAX_OUTPUT_BYTES;

/// A render that spent [`MAX_RENDER_BYTES`] before it could finish.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RenderBudgetExceeded;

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
  /// The tool's `outputSchema`, when present. Accepted and not rendered.
  pub output_schema: Option<&'a Value>,
}

/// One rendered tool.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenderedTool {
  /// Qualified TypeScript type name, for example `E2e_ReadFileArgs`.
  pub args_name: String,
  /// Complete `type ... = ...;` declaration.
  pub args_type: String,
  /// `mcp_tool_call({ ... })` fragment.
  pub mcp_call: String,
  /// TypeScript member spelling of the original tool name.
  pub code_mode_member: String,
  /// Deterministic reasons a construct degraded to `unknown`.
  pub degraded: Vec<String>,
  /// Fenced raw `inputSchema` JSON, always present.
  pub raw_schema: String,
}

/// Render one tool independently.
///
/// A schema that needs more type text than the [`MAX_OUTPUT_BYTES`] budget
/// allows does not hang: the type degrades to `unknown` with
/// `render_budget_exceeded` beside the raw schema. The envelope reports that
/// case as `budget_exceeded` instead.
#[must_use]
pub fn render_tool(tool: &ToolSchema<'_>) -> RenderedTool {
  try_render_tool(tool)
    .unwrap_or_else(|_| rendered_tool(tool, "unknown", vec!["render_budget_exceeded".to_string()]))
}

/// Render one tool, refusing a schema that exhausts the render budget.
pub(crate) fn try_render_tool(tool: &ToolSchema<'_>) -> Result<RenderedTool, RenderBudgetExceeded> {
  let mut context = normalize::Context::with_budget(tool.input_schema, MAX_RENDER_BYTES);
  let body = context.render()?;
  Ok(rendered_tool(tool, &body, context.degraded()))
}

/// Render the model-facing `mcp describe` document.
#[must_use]
pub fn render_mcp_describe(tool: &ToolSchema<'_>) -> String {
  render::mcp_describe(tool, &render_tool(tool))
}

/// Render `McpCatalogTarget`, the MCP receiver type for one target's catalog.
///
/// Server groups follow their first occurrence; methods within a group follow
/// the catalog order. This is a type only: no runtime binding is declared.
#[must_use]
pub fn render_code_mode_sdk(tools: &[ToolSchema<'_>]) -> String {
  render::code_mode_sdk(tools)
}

fn rendered_tool(tool: &ToolSchema<'_>, body: &str, degraded: Vec<String>) -> RenderedTool {
  let args_name = render::base_type_name(tool.server, tool.name);
  let args_type = format!("type {args_name} = {body};");
  let code_mode_member = render::quote_property(tool.name);
  let mcp_call = render::mcp_call(tool, &args_name);
  let raw_schema = render::raw_schema(tool.input_schema);
  RenderedTool {
    args_name,
    args_type,
    mcp_call,
    code_mode_member,
    degraded,
    raw_schema,
  }
}
