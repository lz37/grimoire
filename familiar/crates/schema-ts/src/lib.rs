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
/// building the whole tree first. A SDK render spends it across the tools in
/// order, exactly like the response the declarations end up in.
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
  /// `mcp_tool_call({ ... })` fragment.
  pub mcp_call: String,
  /// Property spelling used inside the future `tools` object.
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
  render_tool_named(tool, render::base_type_name(tool.server, tool.name))
}

/// Render one tool, refusing a schema that exhausts the render budget.
pub(crate) fn try_render_tool(tool: &ToolSchema<'_>) -> Result<RenderedTool, RenderBudgetExceeded> {
  try_render_tool_named(tool, render::base_type_name(tool.server, tool.name))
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
  render_tool_named_within(tool, args_name, MAX_RENDER_BYTES)
}

/// Total render under an explicit budget: a schema that spends it degrades.
pub(crate) fn render_tool_named_within(
  tool: &ToolSchema<'_>,
  args_name: String,
  budget: usize,
) -> RenderedTool {
  match try_render_tool_named_within(tool, args_name.clone(), budget) {
    Ok(rendered) => rendered,
    Err(RenderBudgetExceeded) => degraded_tool(tool, args_name),
  }
}

fn try_render_tool_named(
  tool: &ToolSchema<'_>,
  args_name: String,
) -> Result<RenderedTool, RenderBudgetExceeded> {
  try_render_tool_named_within(tool, args_name, MAX_RENDER_BYTES)
}

/// Render one tool under an explicit budget, refusing a schema that spends it.
pub(crate) fn try_render_tool_named_within(
  tool: &ToolSchema<'_>,
  args_name: String,
  budget: usize,
) -> Result<RenderedTool, RenderBudgetExceeded> {
  let mut context = normalize::Context::with_budget(tool.input_schema, budget);
  let body = normalize::type_of(tool.input_schema, &mut context, 0, &mut Default::default());
  if context.exhausted() {
    return Err(RenderBudgetExceeded);
  }
  Ok(rendered_tool(tool, args_name, body, context.degraded()))
}

/// The bounded stand-in for a render that ran past the budget: the construct is
/// unsupported *for this renderer*, exactly like any other degradation.
fn degraded_tool(tool: &ToolSchema<'_>, args_name: String) -> RenderedTool {
  rendered_tool(
    tool,
    args_name,
    "unknown".to_string(),
    vec!["render_budget_exceeded".to_string()],
  )
}

fn rendered_tool(
  tool: &ToolSchema<'_>,
  args_name: String,
  body: String,
  degraded: Vec<String>,
) -> RenderedTool {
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
