//! The command-facing subset of MCP schemas and Arcanist LSP contracts.

mod js;
mod validation;

pub(crate) use js::{NumberText, object_entries};
use serde_json::{Map, Number, Value};
pub use validation::validate;

/// How a route fixes its business input schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
  /// Ordinary command: the schema is supplied unchanged.
  Open,
  /// LSP route: the target is fixed by the route.
  Lsp,
  /// Builtin family route: target and layer are fixed by the route.
  Builtin,
}

impl Mode {
  pub fn from_u32(value: u32) -> Result<Self, String> {
    match value {
      0 => Ok(Self::Open),
      1 => Ok(Self::Lsp),
      2 => Ok(Self::Builtin),
      _ => Err(format!("invalid parse mode: {value}")),
    }
  }

  pub fn fixed_target(self) -> bool {
    !matches!(self, Self::Open)
  }

  pub fn builtin(self) -> bool {
    matches!(self, Self::Builtin)
  }
}

#[cfg(test)]
mod tests;

/// Borrow the same type declaration for flag parsing, validation and help.
pub(super) fn types(schema: &Value) -> TypeInfo<'_> {
  schema.as_object().map_or(TypeInfo::LOOSE, type_info)
}

pub(super) struct TypeInfo<'a> {
  declared: &'a [Value],
  inferred: Option<&'a str>,
  nullable: bool,
  pub(super) loose: bool,
}

impl<'a> TypeInfo<'a> {
  const LOOSE: Self = Self {
    declared: &[],
    inferred: None,
    nullable: true,
    loose: true,
  };

  fn names(&self) -> impl Iterator<Item = &'a str> {
    self
      .declared
      .iter()
      .filter_map(Value::as_str)
      .filter(|&name| name != "null")
      .chain(self.inferred)
  }

  pub(super) fn contains(&self, name: &str) -> bool {
    self.names().any(|ty| ty == name)
  }

  fn has_names(&self) -> bool {
    !self.declared.is_empty() || self.inferred.is_some()
  }
}

fn type_info(schema: &Map<String, Value>) -> TypeInfo<'_> {
  let declaration: &[Value] = match schema.get("type") {
    Some(value @ Value::String(_)) => std::slice::from_ref(value),
    Some(Value::Array(values)) => values,
    _ => &[],
  };
  let mut nullable = schema.get("nullable").and_then(Value::as_bool) == Some(true);
  let mut named = false;
  for name in declaration.iter().filter_map(Value::as_str) {
    if name == "null" {
      nullable = true;
    } else {
      named = true;
    }
  }
  if named {
    return TypeInfo {
      declared: declaration,
      inferred: None,
      nullable,
      loose: false,
    };
  }

  let inferred = if ["properties", "additionalProperties", "required"]
    .iter()
    .any(|&key| schema.contains_key(key))
  {
    Some("object")
  } else if schema.contains_key("items") {
    Some("array")
  } else if let Some(value) = schema.get("const") {
    if value.is_null() {
      nullable = true;
      None
    } else {
      Some(actual_type(value))
    }
  } else if let Some(values) = schema.get("enum").and_then(Value::as_array) {
    let mut kind = None;
    let mut mixed = false;
    for value in values {
      if value.is_null() {
        nullable = true;
      } else {
        let next = actual_type(value);
        mixed |= *kind.get_or_insert(next) != next;
      }
    }
    if kind.is_none() {
      return TypeInfo::LOOSE;
    }
    kind.filter(|_| !mixed)
  } else {
    return TypeInfo::LOOSE;
  };

  TypeInfo {
    declared: &[],
    inferred,
    nullable,
    loose: false,
  }
}

fn actual_type(value: &Value) -> &'static str {
  match value {
    Value::Null => "null",
    Value::Bool(_) => "boolean",
    Value::Number(_) => "number",
    Value::String(_) => "string",
    Value::Array(_) => "array",
    Value::Object(_) => "object",
  }
}

fn joined<'a>(mut names: impl Iterator<Item = &'a str>, separator: &str) -> String {
  let mut text = names.next().unwrap_or_default().to_owned();
  for name in names {
    text.push_str(separator);
    text.push_str(name);
  }
  text
}

/// The human-readable label shared by help and flag errors.
pub fn label(schema: &Value) -> String {
  match schema.as_object() {
    Some(schema) => type_label(schema, &type_info(schema)),
    None => "value".to_owned(),
  }
}

fn type_label(schema: &Map<String, Value>, info: &TypeInfo<'_>) -> String {
  let mut text = if info.has_names() {
    joined(info.names(), " | ")
  } else if let Some((first, rest)) = schema
    .get("enum")
    .and_then(Value::as_array)
    .and_then(|values| values.split_first())
  {
    // The original heterogeneous-enum label uses JS typeof, not JSON types.
    let js_type = |value: &Value| match value {
      Value::Null | Value::Array(_) => "object",
      _ => actual_type(value),
    };
    let first = js_type(first);
    if rest.iter().all(|value| js_type(value) == first) {
      first.to_owned()
    } else {
      "value".to_owned()
    }
  } else {
    schema.get("const").map_or("value", actual_type).to_owned()
  };
  if info.nullable && !text.split(" | ").any(|name| name == "null") {
    text.push_str(" | null");
  }
  text
}

/// Fixed targets (and layers for builtins) are route state, not business input.
pub fn effective(schema: &mut Value, mode: Mode) {
  if !mode.fixed_target() {
    return;
  }
  let blocked = |name: &str| name == "target" || (mode.builtin() && name == "layer");
  if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
    properties.retain(|name, _| !blocked(name));
  }
  if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
    required.retain(|name| !name.as_str().is_some_and(blocked));
  }
}

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn safe_integer(number: f64) -> bool {
  number.abs() <= MAX_SAFE_INTEGER as f64 && number.fract() == 0.0
}

fn integer_token(raw: &str) -> Option<i64> {
  raw
    .parse::<i64>()
    .ok()
    .filter(|value| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(value))
}

fn literal_match(literals: &[Value], raw: &str, flag: &str) -> Result<Value, String> {
  if literals.iter().any(|literal| literal.as_str() == Some(raw)) {
    return Ok(Value::from(raw));
  }
  if let Ok(parsed) = serde_json::from_str(raw)
    && literals.iter().any(|literal| js::equal(literal, &parsed))
  {
    return Ok(parsed);
  }
  // Signed/zero-padded integer tokens need not themselves be valid JSON.
  if let Some(integer) = integer_token(raw)
    && literals
      .iter()
      .any(|literal| literal.as_f64() == Some(integer as f64))
  {
    return Ok(Value::from(integer));
  }
  Err(format!(
    "--{flag} must be one of {}, got {}",
    js::shown_vec(literals),
    js::shown_str(raw)
  ))
}

/// Coerce one named flag value. A missing schema is `Value::Null`.
pub fn scalar(schema: &Value, raw: &str, flag: &str) -> Result<Value, String> {
  let Some(schema) = schema.as_object() else {
    return Ok(Value::from(raw));
  };
  if let Some(value) = schema.get("const") {
    return literal_match(std::slice::from_ref(value), raw, flag);
  }
  if let Some(values) = schema.get("enum").and_then(Value::as_array) {
    return literal_match(values, raw, flag);
  }

  let info = type_info(schema);
  if info.loose {
    if raw.trim_start().starts_with(['{', '['])
      && let Ok(value) = serde_json::from_str(raw)
    {
      return Ok(value);
    }
    return Ok(Value::from(raw));
  }

  let mut parsed = None;
  for name in info.names() {
    match name {
      "boolean" => match raw {
        "true" => return Ok(Value::Bool(true)),
        "false" => return Ok(Value::Bool(false)),
        _ => {}
      },
      "integer" => {
        if let Some(value) = integer_token(raw) {
          return Ok(Value::from(value));
        }
      }
      "number" => {
        if let Some(value) = raw.parse::<f64>().ok().and_then(Number::from_f64) {
          return Ok(Value::Number(value));
        }
      }
      "object" | "array" => {
        let parsed = parsed.get_or_insert_with(|| serde_json::from_str(raw).ok());
        if parsed
          .as_ref()
          .is_some_and(|value| actual_type(value) == name)
        {
          return Ok(parsed.take().unwrap());
        }
      }
      _ => return Ok(Value::from(raw)),
    }
  }
  Err(format!(
    "--{flag} expects {}, got {}",
    type_label(schema, &info),
    js::shown_str(raw)
  ))
}
