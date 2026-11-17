use std::collections::BTreeMap;

use crate::{RenderedTool, ToolSchema};

pub(crate) fn base_type_name(server: &str, tool: &str) -> String {
  format!("{}_{}Args", pascal(server), pascal(tool))
}

fn pascal(value: &str) -> String {
  let mut result = String::new();
  let mut capitalize = true;
  for character in value.chars() {
    if character.is_ascii_alphanumeric() {
      if capitalize {
        result.push(character.to_ascii_uppercase());
        capitalize = false;
      } else {
        result.push(character);
      }
    } else {
      capitalize = true;
    }
  }
  if result.is_empty() {
    "T".to_string()
  } else if result.starts_with(|character: char| character.is_ascii_digit()) {
    format!("T{result}")
  } else {
    result
  }
}

pub(crate) fn quote_property(value: &str) -> String {
  if is_identifier(value) {
    value.to_string()
  } else {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
  }
}

fn is_identifier(value: &str) -> bool {
  let mut characters = value.chars();
  let Some(first) = characters.next() else {
    return false;
  };
  if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
    return false;
  }
  characters
    .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '$')
}

pub(crate) fn escape_doc(value: &str) -> String {
  value.replace("*/", "*\\/").replace(['\r', '\n'], " ")
}

pub(crate) fn mcp_call(tool: &ToolSchema<'_>, args_name: &str) -> String {
  format!(
    "mcp_tool_call({{\n  server: {},\n  tool: {},\n  arguments: {args_name},\n  timeout: 30000,\n}});",
    serde_json::to_string(tool.server).unwrap_or_else(|_| "\"\"".to_string()),
    serde_json::to_string(tool.name).unwrap_or_else(|_| "\"\"".to_string()),
  )
}

pub(crate) fn raw_schema(schema: &serde_json::Value) -> String {
  let text =
    serde_json::to_string_pretty(&canonicalize(schema)).unwrap_or_else(|_| "null".to_string());
  fenced("json", &text)
}

fn fenced(language: &str, body: &str) -> String {
  let fence = "`".repeat(3.max(longest_backtick_run(body) + 1));
  format!("{fence}{language}\n{body}\n{fence}")
}

fn canonicalize(value: &serde_json::Value) -> serde_json::Value {
  match value {
    serde_json::Value::Object(object) => {
      let mut entries = object.iter().collect::<Vec<_>>();
      entries.sort_by_key(|(left, _)| left.as_str());
      let mut sorted = serde_json::Map::new();
      for (key, value) in entries {
        sorted.insert(key.clone(), canonicalize(value));
      }
      serde_json::Value::Object(sorted)
    }
    serde_json::Value::Array(items) => {
      serde_json::Value::Array(items.iter().map(canonicalize).collect())
    }
    value => value.clone(),
  }
}

fn longest_backtick_run(value: &str) -> usize {
  let mut longest = 0;
  let mut current = 0;
  for character in value.chars() {
    if character == '`' {
      current += 1;
      longest = longest.max(current);
    } else {
      current = 0;
    }
  }
  longest
}

pub(crate) fn mcp_describe(tool: &ToolSchema<'_>, rendered: &RenderedTool) -> String {
  let mut output = format!("## {}\n\n", tool.name);
  if let Some(description) = tool.description
    && !description.is_empty()
  {
    output.push_str(description);
    output.push_str("\n\n");
  }
  output.push_str(&fenced("ts", &rendered.args_type));
  output.push_str("\n\n");
  output.push_str(&fenced("ts", &rendered.mcp_call));
  output.push_str("\n\n");
  output.push_str(&rendered.raw_schema);
  output.push('\n');
  output
}

pub(crate) fn code_mode_sdk(tools: &[ToolSchema<'_>]) -> String {
  let assigned = assigned_names(tools);
  let mut remaining = crate::MAX_RENDER_BYTES;
  let mut rendered = Vec::with_capacity(tools.len());
  for (tool, name) in tools.iter().zip(assigned) {
    let tool = crate::render_tool_named_within(tool, name, remaining);
    remaining = remaining.saturating_sub(tool.args_type.len());
    rendered.push(tool);
  }
  assemble_sdk(tools, &rendered)
}

/// Render the SDK declaration, refusing a tool whose type exhausts the budget.
///
/// The budget is the request's, not the tool's: each declaration spends what the
/// earlier ones left, and the first one that runs past it refuses the request.
pub(crate) fn try_code_mode_sdk(
  tools: &[ToolSchema<'_>],
) -> Result<String, crate::RenderBudgetExceeded> {
  let assigned = assigned_names(tools);
  let mut remaining = crate::MAX_RENDER_BYTES;
  let mut rendered = Vec::with_capacity(tools.len());
  for (tool, name) in tools.iter().zip(assigned) {
    let tool = crate::try_render_tool_named_within(tool, name, remaining)?;
    remaining = remaining.saturating_sub(tool.args_type.len());
    rendered.push(tool);
  }
  Ok(assemble_sdk(tools, &rendered))
}

fn assemble_sdk(tools: &[ToolSchema<'_>], rendered: &[RenderedTool]) -> String {
  let mut type_declarations = String::new();
  let mut members = String::new();

  for (tool, rendered) in tools.iter().zip(rendered) {
    type_declarations.push_str(&rendered.args_type);
    type_declarations.push('\n');
    if let Some(description) = tool.description
      && !description.is_empty()
    {
      members.push_str(&format!("  /** {} */\n", escape_doc(description)));
    }
    members.push_str(&format!(
      "  {}(input: {}): Promise<unknown>;\n",
      rendered.code_mode_member, rendered.args_name
    ));
  }

  if type_declarations.is_empty() {
    return "declare const tools: {};\n".to_string();
  }
  format!("{type_declarations}\ndeclare const tools: {{\n{members}}};\n")
}

fn assigned_names(tools: &[ToolSchema<'_>]) -> Vec<String> {
  let mut order = (0..tools.len()).collect::<Vec<_>>();
  order.sort_by(|left, right| {
    let left_tool = &tools[*left];
    let right_tool = &tools[*right];
    (left_tool.server, left_tool.name).cmp(&(right_tool.server, right_tool.name))
  });

  let mut groups: BTreeMap<String, Vec<usize>> = BTreeMap::new();
  for index in order {
    groups
      .entry(base_type_name(tools[index].server, tools[index].name))
      .or_default()
      .push(index);
  }

  let mut assigned = vec![String::new(); tools.len()];
  for (base, indexes) in groups {
    for (offset, index) in indexes.into_iter().enumerate() {
      assigned[index] = if offset == 0 {
        base.clone()
      } else {
        format!("{base}_{}", offset + 1)
      };
    }
  }
  assigned
}
