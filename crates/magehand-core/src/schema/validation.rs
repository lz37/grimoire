use std::fmt::{Display, Write as _};

use serde_json::{Map, Value};

use super::{actual_type, joined, js, object_entries, safe_integer, type_info};

/// Validate the supplied business input, without applying contract defaults.
pub fn validate(schema: &Value, input: &Value, lsp: bool) -> Result<(), String> {
  let mut path = Path::default();
  if lsp && schema.get("type").and_then(Value::as_str) == Some("object") && is_contract(schema) {
    contract(schema, input, &mut path)
  } else {
    raw(schema, input, &mut path, 0)
  }
}

#[derive(Default)]
struct Path(String);

type Check = Result<(), String>;

impl Path {
  fn at(
    &mut self,
    suffix: impl FnOnce(&mut String),
    check: impl FnOnce(&mut Self) -> Check,
  ) -> Check {
    let length = self.0.len();
    suffix(&mut self.0);
    let result = check(self);
    self.0.truncate(length);
    result
  }

  fn field(&mut self, name: &str, check: impl FnOnce(&mut Self) -> Check) -> Check {
    self.at(
      |s| {
        if !s.is_empty() {
          s.push('.');
        }
        s.push_str(name);
      },
      check,
    )
  }

  fn item(&mut self, index: usize, check: impl FnOnce(&mut Self) -> Check) -> Check {
    self.at(|s| write!(s, "[{index}]").unwrap(), check)
  }

  fn fail(&self, problem: impl Display) -> Check {
    Err(if self.0.is_empty() {
      format!("arguments {problem}")
    } else {
      format!("argument '{}' {problem}", self.0)
    })
  }

  fn type_error(&self, expected: impl Display, input: &Value) -> Check {
    self.fail(format_args!(
      "must be of type {expected}, got {}",
      actual_type(input)
    ))
  }
}

fn matches_type(name: &str, value: &Value) -> bool {
  match name {
    "null" => value.is_null(),
    "string" => value.is_string(),
    "number" => value.is_number(),
    "integer" => value.as_f64().is_some_and(safe_integer),
    "boolean" => value.is_boolean(),
    "array" => value.is_array(),
    "object" => value.is_object(),
    _ => true,
  }
}

fn numeric_key(schema: &Map<String, Value>, name: &str) -> Option<f64> {
  schema.get(name).and_then(Value::as_f64)
}

fn numeric_bounds(schema: &Map<String, Value>, value: f64, path: &Path) -> Check {
  if let Some(min) = numeric_key(schema, "minimum")
    && value < min
  {
    return path.fail(format_args!(
      "must be at least {}, got {}",
      js::NumberText(min),
      js::NumberText(value)
    ));
  }
  if let Some(max) = numeric_key(schema, "maximum")
    && value > max
  {
    return path.fail(format_args!(
      "must be at most {}, got {}",
      js::NumberText(max),
      js::NumberText(value)
    ));
  }
  Ok(())
}

fn size_bounds(size: usize, min: Option<f64>, max: Option<f64>, unit: &str, path: &Path) -> Check {
  if let Some(min) = min
    && (size as f64) < min
  {
    return path.fail(format_args!(
      "must have at least {} {unit}",
      js::NumberText(min)
    ));
  }
  if let Some(max) = max
    && (size as f64) > max
  {
    return path.fail(format_args!(
      "must have at most {} {unit}",
      js::NumberText(max)
    ));
  }
  Ok(())
}

fn properties(schema: &Map<String, Value>) -> Option<&Map<String, Value>> {
  schema.get("properties").and_then(Value::as_object)
}

fn required(schema: &Map<String, Value>) -> &[Value] {
  schema
    .get("required")
    .and_then(Value::as_array)
    .map_or(&[], Vec::as_slice)
}

fn extras(
  schema: &Map<String, Value>,
  known: Option<&Map<String, Value>>,
  input: &Map<String, Value>,
  path: &mut Path,
  depth: usize,
) -> Check {
  let additional = schema.get("additionalProperties");
  if let Some(Value::Bool(false)) = additional {
    if let Some((key, _)) = object_entries(input)
      .find(|(name, _)| !known.is_some_and(|properties| properties.contains_key(name.as_str())))
    {
      return path.field(key, |path| {
        if let Some(known) = known.filter(|known| !known.is_empty()) {
          let allowed = joined(object_entries(known).map(|(name, _)| name.as_str()), ", ");
          path.fail(format_args!("is not allowed (allowed: {allowed})"))
        } else {
          path.fail("is not allowed")
        }
      });
    }
  } else if let Some(child @ Value::Object(_)) = additional {
    for (name, value) in object_entries(input) {
      if !known.is_some_and(|properties| properties.contains_key(name)) {
        path.field(name, |path| raw(child, value, path, depth + 1))?;
      }
    }
  }
  Ok(())
}

fn raw(schema: &Value, input: &Value, path: &mut Path, depth: usize) -> Check {
  if depth > 32 {
    return path.fail("is nested too deeply");
  }
  let Some(schema) = schema.as_object() else {
    return Ok(());
  };
  let info = type_info(schema);
  if input.is_null() && info.nullable {
    return Ok(());
  }
  if let Some(value) = schema.get("const")
    && !js::equal(input, value)
  {
    return path.fail(format_args!(
      "must equal {}, got {}",
      js::shown(value),
      js::shown(input)
    ));
  }
  if let Some(values) = schema.get("enum").and_then(Value::as_array)
    && !values.iter().any(|value| js::equal(input, value))
  {
    return path.fail(format_args!(
      "must be one of {}, got {}",
      js::shown_vec(values),
      js::shown(input)
    ));
  }
  if info.has_names() && !info.names().any(|name| matches_type(name, input)) {
    return path.type_error(joined(info.names(), " | "), input);
  }

  match input {
    Value::Number(value) => numeric_bounds(schema, value.as_f64().unwrap(), path)?,
    Value::String(value) => {
      let min = numeric_key(schema, "minLength");
      let max = numeric_key(schema, "maxLength");
      if min.is_some() || max.is_some() {
        size_bounds(value.chars().count(), min, max, "characters", path)?;
      }
    }
    Value::Array(values) => {
      size_bounds(
        values.len(),
        numeric_key(schema, "minItems"),
        numeric_key(schema, "maxItems"),
        "items",
        path,
      )?;
      if let Some(child) = schema.get("items").filter(|items| !items.is_array()) {
        for (index, value) in values.iter().enumerate() {
          path.item(index, |path| raw(child, value, path, depth + 1))?;
        }
      }
    }
    Value::Object(input) => {
      let known = properties(schema);
      for name in required(schema).iter().filter_map(Value::as_str) {
        if !input.contains_key(name) {
          return path.field(name, |path| path.fail("is required"));
        }
      }
      if let Some(known) = known {
        for (name, child) in object_entries(known) {
          if let Some(value) = input.get(name) {
            path.field(name, |path| raw(child, value, path, depth + 1))?;
          }
        }
      }
      extras(schema, known, input, path, depth)?;
    }
    _ => {}
  }
  Ok(())
}

// CommandScope supplies normalized contracts. Other LSP schemas use the raw subset.
fn is_contract(schema: &Value) -> bool {
  match schema.get("type").and_then(Value::as_str) {
    Some("string" | "integer" | "boolean") => true,
    Some("array") => schema.get("items").is_some_and(is_contract),
    Some("object") => {
      schema.get("required").is_some_and(Value::is_array)
        && schema
          .get("additionalProperties")
          .is_some_and(Value::is_boolean)
        && schema
          .get("properties")
          .and_then(Value::as_object)
          .is_some_and(|properties| properties.values().all(is_contract))
    }
    _ => false,
  }
}

fn contract(schema: &Value, input: &Value, path: &mut Path) -> Check {
  let schema = schema.as_object().unwrap();
  let name = schema.get("type").and_then(Value::as_str).unwrap();
  if name == "integer" {
    let Some(value) = input.as_f64() else {
      return path.type_error(name, input);
    };
    if !safe_integer(value) {
      return path.fail("must be a safe integer, got number");
    }
    return numeric_bounds(schema, value, path);
  }
  if !matches_type(name, input) {
    return path.type_error(name, input);
  }
  match input {
    Value::String(text) => {
      if let Some(allowed) = schema.get("enum").and_then(Value::as_array)
        && !allowed
          .iter()
          .any(|item| item.as_str() == Some(text.as_str()))
      {
        return path.fail(format_args!(
          "must be one of {}, got {}",
          js::stringify_vec(allowed),
          js::stringify(input)
        ));
      }
    }
    Value::Array(values) => {
      let child = &schema["items"];
      for (index, value) in values.iter().enumerate() {
        path.item(index, |path| contract(child, value, path))?;
      }
    }
    Value::Object(input) => {
      let known = properties(schema).unwrap();
      let required = required(schema);
      // Arcanist checks known fields in schema order, interleaving required and type errors.
      for (name, child) in object_entries(known) {
        if let Some(value) = input.get(name) {
          path.field(name, |path| contract(child, value, path))?;
        } else if required
          .iter()
          .any(|key| key.as_str() == Some(name.as_str()))
        {
          return path.field(name, |path| path.fail("is required"));
        }
      }
      // Open properties are already JSON by construction.
      extras(schema, Some(known), input, path, 0)?;
    }
    _ => {}
  }
  Ok(())
}
