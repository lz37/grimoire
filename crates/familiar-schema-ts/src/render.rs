use std::collections::BTreeMap;
use std::fmt::Write;

use crate::{MAX_RENDER_BYTES, RenderBudgetExceeded, RenderedTool, ToolSchema, normalize};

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
    quoted_string(value)
  }
}

fn quoted_string(value: &str) -> String {
  serde_json::to_string(value).expect("strings always serialize to JSON")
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
    "mcp_tool_call({{\n  server: {},\n  tool: {},\n  arguments: {args_name},\n  timeout_ms: 30000,\n}});",
    quoted_string(tool.server),
    quoted_string(tool.name),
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
  assemble_sdk(tools, false).expect("borrowed SDK rendering degrades over-budget input types")
}

/// Render one target's SDK receiver under a shared budget, refusing oversized output.
pub(crate) fn try_code_mode_sdk(tools: &[ToolSchema<'_>]) -> Result<String, RenderBudgetExceeded> {
  assemble_sdk(tools, true)
}

fn assemble_sdk(tools: &[ToolSchema<'_>], strict: bool) -> Result<String, RenderBudgetExceeded> {
  if tools.is_empty() {
    return Ok("type McpCatalogTarget = { mcp: {} };\n".to_string());
  }

  let names = assigned_names(tools);
  let mut output = String::new();
  let mut server_indexes = BTreeMap::new();
  let mut groups = Vec::new();
  for (index, (tool, name)) in tools.iter().zip(&names).enumerate() {
    let remaining = MAX_RENDER_BYTES.saturating_sub(output.len());
    let rendered = normalize::Context::with_budget(tool.input_schema, remaining).render();
    let body = match &rendered {
      Ok(body) => body.as_str(),
      Err(_) if !strict => "unknown",
      Err(error) => return Err(*error),
    };
    let _ = writeln!(output, "type {name} = {body};");
    if strict && output.len() > MAX_RENDER_BYTES {
      return Err(RenderBudgetExceeded);
    }

    let group = *server_indexes.entry(tool.server).or_insert_with(|| {
      let index = groups.len();
      groups.push((tool.server, Vec::new()));
      index
    });
    groups[group].1.push(index);
  }

  output.push_str("\ntype McpCatalogTarget = {\n  mcp: {\n");
  for (server, members) in groups {
    let _ = writeln!(output, "    {}: {{", quoted_string(server));
    for index in members {
      let tool = &tools[index];
      if let Some(description) = tool.description
        && !description.is_empty()
      {
        let _ = writeln!(output, "      /** {} */", escape_doc(description));
      }
      let _ = writeln!(
        output,
        "      {}(input: {}): Promise<unknown>;",
        quoted_string(tool.name),
        names[index]
      );
      if strict && output.len() > MAX_RENDER_BYTES {
        return Err(RenderBudgetExceeded);
      }
    }
    output.push_str("    };\n");
  }
  output.push_str("  };\n};\n");
  if strict && output.len() > MAX_RENDER_BYTES {
    return Err(RenderBudgetExceeded);
  }
  Ok(output)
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
