//! Owned DTOs and the single versioned JSON operation envelope.
//!
//! A boundary that cannot hold a Rust borrow (a CLI process, a WASM instance, a
//! test harness) speaks this module: one request object in, one response object
//! out, both UTF-8 JSON. The envelope carries no rendering rule — every field it
//! answers already exists in [`crate::render_tool`], [`crate::render_mcp_describe`]
//! or [`crate::render_code_mode_sdk`].
//!
//! # Request
//!
//! ```json
//! { "version": 1, "op": "renderTool", "tool": { "server": "e2e", "name": "read_file" } }
//! ```
//!
//! `op` is one of `renderTool`, `renderMcpDescribe` or `renderCodeModeSdk`.
//! `renderTool`/`renderMcpDescribe` take `tool`; `renderCodeModeSdk` takes `tools`
//! from one target and emits its MCP receiver type.
//! A tool's `inputSchema` may be absent or `null`, which means `{}`; `outputSchema`
//! is accepted and does not change rendering.
//!
//! # Response
//!
//! ```json
//! { "version": 1, "ok": true, "rendered": { "argsName": "...", "rawSchema": "..." } }
//! { "version": 1, "ok": true, "text": "## read_file\n..." }
//! { "version": 1, "ok": false, "error": { "code": "missing_tool", "message": "..." } }
//! ```
//!
//! An unsupported *schema construct* is not a transport error: the response stays
//! `ok: true` and the rendered type degrades to `unknown`. `renderTool` includes
//! degradation reasons and the raw schema, and `renderMcpDescribe` displays the
//! raw schema. Only envelope-level failures set `ok: false`.
//!
//! # Stable codes
//!
//! `invalid_json`, `invalid_request`, `unsupported_version`, `unknown_operation`,
//! `missing_tool`, `missing_tools`, `budget_exceeded`, `internal_error`.
//!
//! # Budgets
//!
//! [`MAX_INPUT_BYTES`] and [`MAX_OUTPUT_BYTES`] bound the JSON envelope itself;
//! [`crate::MAX_DEPTH`] is a separate structural bound. A render that exceeds the
//! output budget is refused rather than truncated, so a caller never reads a
//! partial type. The output budget is also enforced *inside* normalization: a
//! schema whose shared `$ref`s would expand exponentially stops when the rendered
//! type reaches [`MAX_OUTPUT_BYTES`] and answers `budget_exceeded`/`output`
//! instead of building the tree first.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{RenderedTool, ToolSchema, render, render_tool};

/// Envelope version a request must name and every response repeats.
pub const ENVELOPE_VERSION: u32 = 1;

/// Largest request accepted, in bytes of UTF-8 JSON.
pub const MAX_INPUT_BYTES: usize = 1 << 20;

/// Largest response produced, in bytes of UTF-8 JSON.
pub const MAX_OUTPUT_BYTES: usize = 4 << 20;

const RENDER_TOOL: &str = "renderTool";
const RENDER_MCP_DESCRIBE: &str = "renderMcpDescribe";
const RENDER_CODE_MODE_SDK: &str = "renderCodeModeSdk";

const ENCODING_FALLBACK: &str = concat!(
  "{\"version\":1,\"ok\":false,\"error\":{\"code\":\"internal_error\",",
  "\"message\":\"response could not be encoded\"}}"
);

fn empty_schema() -> Value {
  Value::Object(Map::new())
}

fn schema_or_empty<'de, D>(deserializer: D) -> Result<Value, D::Error>
where
  D: serde::Deserializer<'de>,
{
  Ok(Option::<Value>::deserialize(deserializer)?.unwrap_or_else(empty_schema))
}

/// One MCP tool, owned: the wire face of [`ToolSchema`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSchemaDto {
  /// MCP server name, used to qualify the generated type.
  pub server: String,
  /// Tool name as the server spells it.
  pub name: String,
  /// Tool description, when the server supplied one.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub description: Option<String>,
  /// The tool's `inputSchema`; absent or `null` means `{}`.
  #[serde(default = "empty_schema", deserialize_with = "schema_or_empty")]
  pub input_schema: Value,
  /// The tool's `outputSchema`, when present. Accepted and not rendered.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub output_schema: Option<Value>,
}

impl ToolSchemaDto {
  /// Build one owned tool that renders an empty schema.
  #[must_use]
  pub fn new(server: impl Into<String>, name: impl Into<String>) -> Self {
    Self {
      server: server.into(),
      name: name.into(),
      description: None,
      input_schema: empty_schema(),
      output_schema: None,
    }
  }

  /// Borrow this tool for the native renderer.
  #[must_use]
  pub fn as_borrowed(&self) -> ToolSchema<'_> {
    ToolSchema {
      server: &self.server,
      name: &self.name,
      description: self.description.as_deref(),
      input_schema: &self.input_schema,
      output_schema: self.output_schema.as_ref(),
    }
  }

  /// Render this tool the way [`render_tool`] would.
  #[must_use]
  pub fn render(&self) -> RenderedToolDto {
    RenderedToolDto::from(render_tool(&self.as_borrowed()))
  }
}

/// One rendered tool, owned and JSON-spelled.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderedToolDto {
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

impl From<RenderedTool> for RenderedToolDto {
  fn from(rendered: RenderedTool) -> Self {
    Self {
      args_name: rendered.args_name,
      args_type: rendered.args_type,
      mcp_call: rendered.mcp_call,
      code_mode_member: rendered.code_mode_member,
      degraded: rendered.degraded,
      raw_schema: rendered.raw_schema,
    }
  }
}

/// One operation request.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderRequest {
  /// Envelope version; must equal [`ENVELOPE_VERSION`].
  #[serde(default)]
  pub version: Option<u32>,
  /// `renderTool`, `renderMcpDescribe` or `renderCodeModeSdk`.
  #[serde(default)]
  pub op: Option<String>,
  /// The tool a single-tool operation renders.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub tool: Option<ToolSchemaDto>,
  /// One target's catalog for the SDK operation, in the caller's order.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub tools: Option<Vec<ToolSchemaDto>>,
}

/// One stable envelope failure.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderError {
  /// Stable code; see the module docs.
  pub code: String,
  /// Human-readable, deterministic description.
  pub message: String,
  /// Which budget was exceeded, when the code is `budget_exceeded`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub field: Option<String>,
}

impl RenderError {
  fn new(code: &str, message: impl Into<String>) -> Self {
    Self {
      code: code.to_string(),
      message: message.into(),
      field: None,
    }
  }

  fn budget(message: impl Into<String>, field: BudgetField) -> Self {
    Self {
      code: "budget_exceeded".to_string(),
      message: message.into(),
      field: Some(field.name().to_string()),
    }
  }
}

/// Which envelope budget refused a request or a response.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum BudgetField {
  Input,
  Output,
}

impl BudgetField {
  const fn name(self) -> &'static str {
    match self {
      Self::Input => "input",
      Self::Output => "output",
    }
  }
}

/// One operation response.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderResponse {
  /// The envelope version this responder speaks.
  pub version: u32,
  /// `true` when the operation produced a result.
  pub ok: bool,
  /// `renderTool`'s owned result.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub rendered: Option<RenderedToolDto>,
  /// `renderMcpDescribe`/`renderCodeModeSdk`'s document.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub text: Option<String>,
  /// Why the operation produced no result.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub error: Option<RenderError>,
}

impl RenderResponse {
  fn rendered(rendered: RenderedToolDto) -> Self {
    Self {
      version: ENVELOPE_VERSION,
      ok: true,
      rendered: Some(rendered),
      text: None,
      error: None,
    }
  }

  fn text(text: String) -> Self {
    Self {
      version: ENVELOPE_VERSION,
      ok: true,
      rendered: None,
      text: Some(text),
      error: None,
    }
  }

  fn failure(error: RenderError) -> Self {
    Self {
      version: ENVELOPE_VERSION,
      ok: false,
      rendered: None,
      text: None,
      error: Some(error),
    }
  }
}

/// Run one parsed request.
///
/// Validation is ordered and deterministic: version, then operation, then the
/// operation's payload. Nothing about a schema is validated here; an unsupported
/// construct stays a successful render that degrades.
#[must_use]
pub fn render_request(request: &RenderRequest) -> RenderResponse {
  let Some(version) = request.version else {
    return RenderResponse::failure(RenderError::new(
      "invalid_request",
      "request.version is required",
    ));
  };
  if version != ENVELOPE_VERSION {
    return RenderResponse::failure(RenderError::new(
      "unsupported_version",
      format!(
        "unsupported envelope version {version}; this build speaks version {ENVELOPE_VERSION}"
      ),
    ));
  }

  let Some(op) = request.op.as_deref() else {
    return RenderResponse::failure(RenderError::new(
      "invalid_request",
      "request.op is required",
    ));
  };

  match op {
    RENDER_TOOL => match request.tool.as_ref() {
      Some(tool) => match crate::try_render_tool(&tool.as_borrowed()) {
        Ok(rendered) => RenderResponse::rendered(RenderedToolDto::from(rendered)),
        Err(_) => RenderResponse::failure(render_budget_error()),
      },
      None => RenderResponse::failure(RenderError::new(
        "missing_tool",
        "renderTool requires a tool object",
      )),
    },
    RENDER_MCP_DESCRIBE => match request.tool.as_ref() {
      Some(tool) => {
        let borrowed = tool.as_borrowed();
        match crate::try_render_tool(&borrowed) {
          Ok(rendered) => RenderResponse::text(render::mcp_describe(&borrowed, &rendered)),
          Err(_) => RenderResponse::failure(render_budget_error()),
        }
      }
      None => RenderResponse::failure(RenderError::new(
        "missing_tool",
        "renderMcpDescribe requires a tool object",
      )),
    },
    RENDER_CODE_MODE_SDK => match request.tools.as_ref() {
      Some(tools) => {
        let borrowed = tools
          .iter()
          .map(ToolSchemaDto::as_borrowed)
          .collect::<Vec<_>>();
        match render::try_code_mode_sdk(&borrowed) {
          Ok(text) => RenderResponse::text(text),
          Err(_) => RenderResponse::failure(render_budget_error()),
        }
      }
      None => RenderResponse::failure(RenderError::new(
        "missing_tools",
        "renderCodeModeSdk requires a tools array",
      )),
    },
    other => RenderResponse::failure(RenderError::new(
      "unknown_operation",
      format!(
        "unknown operation {other:?}; expected {RENDER_TOOL}, {RENDER_MCP_DESCRIBE} or {RENDER_CODE_MODE_SDK}"
      ),
    )),
  }
}

/// Decode and run one UTF-8 request envelope.
#[must_use]
pub fn render_json(input: &str) -> String {
  render_json_bytes(input.as_bytes())
}

/// Decode and run one request envelope from bytes.
///
/// The input budget is checked before parsing, so an oversized request is never
/// parsed; a non-UTF-8 body is `invalid_json`, the same code malformed JSON gets.
#[must_use]
pub fn render_json_bytes(input: &[u8]) -> String {
  if input.len() > MAX_INPUT_BYTES {
    return encode(&RenderResponse::failure(budget_error(
      input.len(),
      MAX_INPUT_BYTES,
      BudgetField::Input,
    )));
  }

  let Ok(text) = std::str::from_utf8(input) else {
    return encode(&RenderResponse::failure(RenderError::new(
      "invalid_json",
      "request is not valid UTF-8",
    )));
  };

  let value: Value = match serde_json::from_str(text) {
    Ok(value) => value,
    Err(_) => {
      return encode(&RenderResponse::failure(RenderError::new(
        "invalid_json",
        "request is not valid JSON",
      )));
    }
  };

  let request: RenderRequest = match serde_json::from_value(value) {
    Ok(request) => request,
    Err(error) => {
      return encode(&RenderResponse::failure(RenderError::new(
        "invalid_request",
        format!("request does not match the operation envelope: {error}"),
      )));
    }
  };

  let response = encode(&render_request(&request));
  if response.len() > MAX_OUTPUT_BYTES {
    return encode(&RenderResponse::failure(budget_error(
      response.len(),
      MAX_OUTPUT_BYTES,
      BudgetField::Output,
    )));
  }
  response
}

fn budget_error(size: usize, budget: usize, field: BudgetField) -> RenderError {
  RenderError::budget(
    format!(
      "{} is {size} bytes; the {} budget is {budget} bytes",
      match field {
        BudgetField::Input => "request",
        BudgetField::Output => "response",
      },
      field.name(),
    ),
    field,
  )
}

/// One render that produced more type text than the output budget allows.
///
/// Normalization stops at the budget, so this answer arrives before shared
/// `$ref`s could expand the whole tree; the response is refused rather than
/// truncated, exactly like an oversized serialized response.
fn render_budget_error() -> RenderError {
  RenderError::budget(
    format!("rendered type exceeds the output budget of {MAX_OUTPUT_BYTES} bytes"),
    BudgetField::Output,
  )
}

fn encode(response: &RenderResponse) -> String {
  serde_json::to_string(response).unwrap_or_else(|_| ENCODING_FALLBACK.to_string())
}

#[cfg(test)]
mod tests {
  use serde_json::{Map, Value, json};

  use super::{
    ENVELOPE_VERSION, MAX_INPUT_BYTES, RenderRequest, RenderResponse, render_json,
    render_json_bytes, render_request,
  };

  fn response_of(request: Value) -> RenderResponse {
    serde_json::from_str(&render_json(&request.to_string())).expect("a response envelope")
  }

  #[test]
  fn missing_input_schema_renders_unknown() {
    let response = response_of(json!({
      "version": 1,
      "op": "renderTool",
      "tool": { "server": "e2e", "name": "echo" }
    }));
    assert!(response.ok);
    let rendered = response.rendered.expect("a rendered tool");
    assert_eq!(rendered.args_name, "E2e_EchoArgs");
    assert_eq!(rendered.args_type, "type E2e_EchoArgs = unknown;");
    assert!(rendered.degraded.is_empty());
    assert!(rendered.raw_schema.starts_with("```json\n"));
  }

  #[test]
  fn null_input_schema_is_the_empty_schema() {
    let absent = response_of(json!({
      "version": 1, "op": "renderTool", "tool": { "server": "s", "name": "t" }
    }));
    let null = response_of(json!({
      "version": 1, "op": "renderTool", "tool": { "server": "s", "name": "t", "inputSchema": null }
    }));
    assert_eq!(absent.rendered, null.rendered);
  }

  #[test]
  fn output_schema_does_not_change_rendering() {
    let without = response_of(json!({
      "version": 1,
      "op": "renderTool",
      "tool": { "server": "s", "name": "t", "inputSchema": { "type": "string" } }
    }));
    let with = response_of(json!({
      "version": 1,
      "op": "renderTool",
      "tool": {
        "server": "s",
        "name": "t",
        "inputSchema": { "type": "string" },
        "outputSchema": { "type": "object", "patternProperties": { "^x": {} } }
      }
    }));
    assert_eq!(without, with);
  }

  #[test]
  fn unsupported_constructs_stay_successful_and_degrade() {
    let response = response_of(json!({
      "version": 1,
      "op": "renderTool",
      "tool": {
        "server": "s",
        "name": "t",
        "inputSchema": { "type": "object", "patternProperties": { "^x": { "type": "string" } } }
      }
    }));
    assert!(response.ok);
    let rendered = response.rendered.expect("a rendered tool");
    assert_eq!(rendered.args_type, "type S_TArgs = unknown;");
    assert!(
      rendered
        .degraded
        .iter()
        .any(|reason| reason == "unsupported_keyword")
    );
    assert!(rendered.raw_schema.contains("patternProperties"));
  }

  #[test]
  fn sdk_keeps_caller_order_and_stable_names() {
    let response = response_of(json!({
      "version": 1,
      "op": "renderCodeModeSdk",
      "tools": [
        { "server": "s", "name": "a_b", "inputSchema": { "type": "object" } },
        { "server": "s", "name": "a-b", "inputSchema": { "type": "object" } },
        { "server": "s", "name": "123" },
        { "server": "s", "name": "日本" }
      ]
    }));
    assert!(response.ok);
    let text = response.text.expect("a document");
    assert!(text.contains("type S_ABArgs = Record<string, unknown>;"));
    assert!(text.contains("type S_ABArgs_2 = Record<string, unknown>;"));
    assert!(text.contains("type S_T123Args = unknown;"));
    assert!(text.contains("type S_TArgs = unknown;"));
    assert!(text.contains("\"a-b\"(input: S_ABArgs): Promise<unknown>;"));
    assert!(text.contains("\"a_b\"(input: S_ABArgs_2): Promise<unknown>;"));
    let a_b = text.find("      \"a_b\"(").expect("first member");
    let a_dash = text.find("      \"a-b\"(").expect("second member");
    assert!(a_b < a_dash, "member order follows the caller's array");
  }

  #[test]
  fn empty_sdk_is_still_a_document() {
    let response = response_of(json!({
      "version": 1, "op": "renderCodeModeSdk", "tools": []
    }));
    assert_eq!(
      response.text.as_deref(),
      Some("type McpCatalogTarget = { mcp: {} };\n")
    );
  }

  #[test]
  fn envelope_errors_use_stable_codes() {
    let cases = [
      (json!({}), "invalid_request"),
      (
        json!({ "version": 2, "op": "renderTool" }),
        "unsupported_version",
      ),
      (json!({ "version": 1 }), "invalid_request"),
      (
        json!({ "version": 1, "op": "renderNothing" }),
        "unknown_operation",
      ),
      (json!({ "version": 1, "op": "renderTool" }), "missing_tool"),
      (
        json!({ "version": 1, "op": "renderMcpDescribe" }),
        "missing_tool",
      ),
      (
        json!({ "version": 1, "op": "renderCodeModeSdk" }),
        "missing_tools",
      ),
      (
        json!({ "version": 1, "op": "renderTool", "tool": { "server": 42, "name": "t" } }),
        "invalid_request",
      ),
    ];
    for (request, expected) in cases {
      let response = response_of(request);
      assert!(!response.ok, "expected a failure for {expected}");
      assert!(response.rendered.is_none());
      assert!(response.text.is_none());
      let error = response.error.expect("an error");
      assert_eq!(error.code, expected);
      assert!(!error.message.is_empty());
    }
  }

  #[test]
  fn malformed_and_non_utf8_input_are_invalid_json() {
    for input in [&b"not json"[..], &[0xff, 0xfe][..]] {
      let response: RenderResponse =
        serde_json::from_str(&render_json_bytes(input)).expect("a response envelope");
      assert!(!response.ok);
      assert_eq!(response.error.expect("an error").code, "invalid_json");
    }
  }

  #[test]
  fn input_budget_is_checked_before_parsing() {
    let mut input = vec![b' '; MAX_INPUT_BYTES + 1];
    input[0] = b'{';
    let response: RenderResponse =
      serde_json::from_str(&render_json_bytes(&input)).expect("a response envelope");
    let error = response.error.expect("an error");
    assert_eq!(error.code, "budget_exceeded");
    assert_eq!(error.field.as_deref(), Some("input"));
  }

  #[test]
  fn responses_always_name_the_envelope_version() {
    let response = response_of(json!({ "version": 9, "op": "renderTool" }));
    assert_eq!(response.version, ENVELOPE_VERSION);
  }

  #[test]
  fn rendering_is_byte_identical_across_calls() {
    let request = json!({
      "version": 1,
      "op": "renderMcpDescribe",
      "tool": {
        "server": "e2e",
        "name": "read_file",
        "description": "Read a file.",
        "inputSchema": {
          "type": "object",
          "properties": { "z": { "type": "string" }, "a": { "type": "string" } },
          "additionalProperties": false
        }
      }
    });
    let first = render_json(&request.to_string());
    let second = render_json(&request.to_string());
    assert_eq!(first, second);
  }

  #[test]
  fn the_typed_path_and_the_json_path_agree() {
    let request = json!({
      "version": 1,
      "op": "renderTool",
      "tool": { "server": "s", "name": "t", "inputSchema": { "type": "array", "items": { "type": "string" } } }
    });
    let typed: RenderRequest = serde_json::from_value(request.clone()).expect("a request");
    let expected = serde_json::to_string(&render_request(&typed)).expect("a response");
    assert_eq!(render_json(&request.to_string()), expected);
  }

  #[test]
  fn output_budget_is_refused_instead_of_truncated() {
    let properties = (0..40)
      .map(|index| {
        (
          format!("p{index}"),
          json!({ "type": "string", "description": "x".repeat(60) }),
        )
      })
      .collect::<Map<String, Value>>();
    let references = (0..3000)
      .map(|_| json!({ "$ref": "#/$defs/Big" }))
      .collect::<Vec<_>>();
    let schema = json!({
      "$defs": {
        "Big": { "type": "object", "properties": properties, "additionalProperties": false }
      },
      "anyOf": references
    });
    let request = json!({
      "version": 1,
      "op": "renderTool",
      "tool": { "server": "s", "name": "t", "inputSchema": schema }
    });
    let input = request.to_string();
    assert!(
      input.len() < MAX_INPUT_BYTES,
      "the request stays within the input budget"
    );

    let response: RenderResponse = serde_json::from_str(&render_json(&input)).expect("an envelope");
    assert!(response.rendered.is_none());
    let error = response.error.expect("an error");
    assert_eq!(error.code, "budget_exceeded");
    assert_eq!(error.field.as_deref(), Some("output"));
  }
}
