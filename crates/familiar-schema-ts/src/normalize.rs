use std::collections::BTreeSet;

use serde_json::Value;

use crate::render::{escape_doc, quote_property};
use crate::{MAX_DEPTH, RenderBudgetExceeded};

pub(crate) struct Context<'a> {
  root: &'a Value,
  degraded: BTreeSet<String>,
  budget: usize,
  spent: usize,
}

impl<'a> Context<'a> {
  /// One context with an explicit byte budget; a SDK render hands each tool
  /// whatever the earlier tools left of the request's budget.
  pub(crate) fn with_budget(root: &'a Value, budget: usize) -> Self {
    Self {
      root,
      degraded: BTreeSet::new(),
      budget,
      spent: 0,
    }
  }

  pub(crate) fn degraded(self) -> Vec<String> {
    self.degraded.into_iter().collect()
  }

  pub(crate) fn render(&mut self) -> Result<String, RenderBudgetExceeded> {
    let body = convert(self.root, self, 0, &mut BTreeSet::new(), "");
    if self.exhausted() {
      return Err(RenderBudgetExceeded);
    }
    Ok(body)
  }

  /// `true` once this render produced more type text than
  /// [`crate::MAX_RENDER_BYTES`] allows.
  ///
  /// Callers stop expanding at that point: an exhausted context answers every
  /// further conversion with `unknown`, so a tree of shared `$ref`s cannot spend
  /// exponential work before the envelope notices the size.
  fn exhausted(&self) -> bool {
    self.spent > self.budget
  }

  fn spent(&self) -> usize {
    self.spent
  }

  fn charge(&mut self, bytes: usize) {
    self.spent = self.spent.saturating_add(bytes);
  }

  fn degrade(&mut self, reason: &str) {
    self.degraded.insert(reason.to_string());
  }
}

fn convert(
  schema: &Value,
  context: &mut Context<'_>,
  depth: usize,
  seen: &mut BTreeSet<String>,
  indent: &str,
) -> String {
  if context.exhausted() {
    return OVER_BUDGET.to_string();
  }
  let before = context.spent();
  let rendered = convert_schema(schema, context, depth, seen, indent);
  let children = context.spent().saturating_sub(before);
  context.charge(rendered.len().saturating_sub(children));
  if context.exhausted() {
    return OVER_BUDGET.to_string();
  }
  rendered
}

/// What an exhausted render answers; the envelope refuses it with the output
/// budget error instead of surfacing the placeholder.
const OVER_BUDGET: &str = "unknown";

fn convert_schema(
  schema: &Value,
  context: &mut Context<'_>,
  depth: usize,
  seen: &mut BTreeSet<String>,
  indent: &str,
) -> String {
  if let Some(value) = schema.as_bool() {
    return if value { "unknown" } else { "never" }.to_string();
  }
  if depth >= MAX_DEPTH {
    context.degrade("depth_limit");
    return "unknown".to_string();
  }
  if schema.get("patternProperties").is_some()
    || schema.get("if").is_some()
    || schema.get("then").is_some()
    || schema.get("else").is_some()
  {
    context.degrade("unsupported_keyword");
    return "unknown".to_string();
  }

  if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
    if !seen.insert(reference.to_string()) {
      context.degrade("recursive_ref");
      return "unknown".to_string();
    }
    let rendered = resolve_ref(context.root, reference)
      .map(|value| convert(value, context, depth + 1, seen, indent))
      .unwrap_or_else(|| {
        context.degrade("unresolved_ref");
        "unknown".to_string()
      });
    seen.remove(reference);
    return nullable(rendered, schema);
  }

  for (keyword, separator) in [("anyOf", " | "), ("oneOf", " | "), ("allOf", " & ")] {
    if let Some(values) = schema.get(keyword).and_then(Value::as_array) {
      if values.is_empty() {
        return "never".to_string();
      }
      let rendered = values
        .iter()
        .map(|value| parenthesize(convert(value, context, depth + 1, seen, indent)))
        .collect::<Vec<_>>()
        .join(separator);
      return nullable(rendered, schema);
    }
  }

  if let Some(values) = schema.get("enum").and_then(Value::as_array) {
    if values.is_empty() {
      return "never".to_string();
    }
    let rendered = literal_union(values.as_slice(), context);
    return nullable(rendered, schema);
  }
  if let Some(value) = schema.get("const") {
    if let Some(rendered) = literal(value) {
      return nullable(rendered, schema);
    }
    context.degrade("non_primitive_literal");
    return "unknown".to_string();
  }

  if let Some(types) = schema.get("type").and_then(Value::as_array) {
    if types.is_empty() {
      return "never".to_string();
    }
    let mut rendered = Vec::with_capacity(types.len());
    for value in types {
      let Some(kind) = value.as_str() else {
        context.degrade("invalid_type_array");
        return "unknown".to_string();
      };
      let Some(primitive) = primitive_type(kind) else {
        context.degrade("unsupported_type_array_member");
        return "unknown".to_string();
      };
      rendered.push(primitive.to_string());
    }
    return nullable(rendered.join(" | "), schema);
  }

  let rendered = match schema.get("type").and_then(Value::as_str) {
    Some("array") => array_type(schema, context, depth, seen, indent),
    Some("object") => object_type(schema, context, depth, seen, indent),
    Some(kind) => {
      if let Some(primitive) = primitive_type(kind) {
        primitive.to_string()
      } else {
        context.degrade("unsupported_type");
        "unknown".to_string()
      }
    }
    None if schema.get("properties").is_some() => object_type(schema, context, depth, seen, indent),
    None => "unknown".to_string(),
  };
  nullable(rendered, schema)
}

fn literal_union(values: &[Value], context: &mut Context<'_>) -> String {
  let mut rendered = Vec::with_capacity(values.len());
  for value in values {
    let Some(literal) = literal(value) else {
      context.degrade("non_primitive_literal");
      return "unknown".to_string();
    };
    rendered.push(literal);
  }
  rendered.join(" | ")
}

fn literal(value: &Value) -> Option<String> {
  match value {
    Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
      serde_json::to_string(value).ok()
    }
    Value::Array(_) | Value::Object(_) => None,
  }
}

fn primitive_type(kind: &str) -> Option<&'static str> {
  match kind {
    "string" => Some("string"),
    "number" | "integer" => Some("number"),
    "boolean" => Some("boolean"),
    "null" => Some("null"),
    _ => None,
  }
}

fn array_type(
  schema: &Value,
  context: &mut Context<'_>,
  depth: usize,
  seen: &mut BTreeSet<String>,
  indent: &str,
) -> String {
  if let Some(prefix) = schema.get("prefixItems").and_then(Value::as_array) {
    let mut items = Vec::with_capacity(prefix.len());
    for value in prefix {
      items.push(convert(value, context, depth + 1, seen, indent));
    }
    let trailing = tuple_trailing(schema.get("items"), context, depth, seen, indent);
    return tuple(items, trailing);
  }

  if let Some(items) = schema.get("items").and_then(Value::as_array) {
    let mut rendered = Vec::with_capacity(items.len());
    for value in items {
      rendered.push(convert(value, context, depth + 1, seen, indent));
    }
    let trailing = tuple_trailing(schema.get("additionalItems"), context, depth, seen, indent);
    return tuple(rendered, trailing);
  }

  let item = match schema.get("items") {
    None | Some(Value::Bool(true)) => "unknown".to_string(),
    Some(Value::Bool(false)) => "never".to_string(),
    Some(value) => convert(value, context, depth + 1, seen, indent),
  };
  format!("{}[]", parenthesize(item))
}

fn tuple_trailing(
  trailing: Option<&Value>,
  context: &mut Context<'_>,
  depth: usize,
  seen: &mut BTreeSet<String>,
  indent: &str,
) -> Option<String> {
  match trailing {
    None => Some("...unknown[]".to_string()),
    Some(Value::Bool(false)) => None,
    Some(Value::Bool(true)) => Some("...unknown[]".to_string()),
    Some(value) => Some(format!(
      "...{}[]",
      parenthesize(convert(value, context, depth + 1, seen, indent))
    )),
  }
}

fn tuple(items: Vec<String>, trailing: Option<String>) -> String {
  match trailing {
    Some(trailing) if items.is_empty() => format!("[{trailing}]"),
    Some(trailing) => format!("[{}, {trailing}]", items.join(", ")),
    None => format!("[{}]", items.join(", ")),
  }
}

fn object_type(
  schema: &Value,
  context: &mut Context<'_>,
  depth: usize,
  seen: &mut BTreeSet<String>,
  indent: &str,
) -> String {
  let required = schema
    .get("required")
    .and_then(Value::as_array)
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .collect::<BTreeSet<_>>();
  let properties = schema
    .get("properties")
    .and_then(Value::as_object)
    .map(|properties| {
      let mut entries = properties.iter().collect::<Vec<_>>();
      entries.sort_by_key(|(left, _)| left.as_str());
      entries
    })
    .unwrap_or_default();
  let mut fields = Vec::new();

  for (name, value) in properties {
    let field_indent = format!("{indent}  ");
    if let Some(description) = value.get("description").and_then(Value::as_str)
      && !description.is_empty()
    {
      fields.push(format!("{field_indent}/** {} */", escape_doc(description)));
    }
    let optional = if required.contains(name.as_str()) {
      ""
    } else {
      "?"
    };
    let rendered = convert(value, context, depth + 1, seen, &field_indent);
    fields.push(format!(
      "{field_indent}{}{optional}: {rendered};",
      quote_property(name)
    ));
  }

  let has_fields = !fields.is_empty();
  match schema.get("additionalProperties") {
    Some(Value::Bool(false)) => {
      if !has_fields {
        return "{}".to_string();
      }
    }
    Some(Value::Bool(true)) => {
      fields.push(format!("{indent}  [key: string]: unknown;"));
    }
    Some(value) if value.is_object() => {
      if has_fields {
        context.degrade("additional_properties_with_fields");
      } else {
        let rendered = convert(value, context, depth + 1, seen, indent);
        fields.push(format!(
          "{indent}  [key: string]: {};",
          parenthesize(rendered)
        ));
      }
    }
    Some(_) => {
      context.degrade("invalid_additional_properties");
    }
    None if !has_fields => return "Record<string, unknown>".to_string(),
    None => {}
  }

  format!("{{\n{}\n{indent}}}", fields.join("\n"))
}

fn resolve_ref<'a>(root: &'a Value, reference: &str) -> Option<&'a Value> {
  if reference == "#" {
    return Some(root);
  }
  let pointer = reference.strip_prefix("#/")?;
  let mut current = root;
  for segment in pointer.split('/') {
    let segment = segment.replace("~1", "/").replace("~0", "~");
    current = current.get(segment)?;
  }
  Some(current)
}

fn nullable(rendered: String, schema: &Value) -> String {
  if schema.get("nullable").and_then(Value::as_bool) != Some(true)
    || matches!(rendered.as_str(), "unknown" | "never" | "null")
    || rendered.split(" | ").any(|part| part == "null")
  {
    return rendered;
  }
  format!("{rendered} | null")
}

fn parenthesize(rendered: String) -> String {
  if rendered.contains(" | ") || rendered.contains(" & ") {
    format!("({rendered})")
  } else {
    rendered
  }
}
