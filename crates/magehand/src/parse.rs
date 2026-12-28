//! Parse only the business arguments of a command selected by the host.

use serde_json::{Map, Value};

use crate::route::{Token, token};
use crate::schema::{Mode, object_entries, scalar, types, validate};

#[derive(Debug, serde::Serialize)]
pub struct Parsed {
  pub help: bool,
  pub json: bool,
  pub input: Value,
}

struct Flag<'a> {
  parent: Option<&'a str>,
  name: &'a str,
  schema: &'a Value,
  boolean: bool,
  array: bool,
}

impl<'a> Flag<'a> {
  fn resolve(schema: &'a Value, key: &'a str) -> Option<Self> {
    // A literal property named `a.b` takes precedence over a nested path.
    let (parent, name, schema) = if let Some(property) = schema.get("properties")?.get(key) {
      (None, key, property)
    } else {
      let (parent, name) = key.rsplit_once('.')?;
      let mut current = schema;
      for part in key.split('.') {
        if part.is_empty() {
          return None;
        }
        current = current.get("properties")?.get(part)?;
      }
      (Some(parent), name, current)
    };
    let info = types(schema);
    Some(Self {
      parent,
      name,
      schema,
      boolean: info.contains("boolean"),
      array: info.contains("array"),
    })
  }

  fn assign(
    &self,
    mut object: &mut Map<String, Value>,
    key: &str,
    value: Value,
  ) -> Result<(), String> {
    if let Some(parent) = self.parent {
      let mut end = 0;
      for part in parent.split('.') {
        end += part.len();
        object = object
          .entry(part)
          .or_insert_with(|| Value::Object(Map::new()))
          .as_object_mut()
          .ok_or_else(|| {
            format!(
              "argument '{}' is not an object; cannot set '{key}'",
              &parent[..end]
            )
          })?;
        end += 1;
      }
    }
    if self.array
      && let Value::Array(items) = value
    {
      match object.entry(self.name) {
        serde_json::map::Entry::Vacant(slot) => {
          slot.insert(Value::Array(items));
        }
        serde_json::map::Entry::Occupied(mut slot) => {
          let previous = slot
            .get_mut()
            .as_array_mut()
            .ok_or_else(|| format!("argument '{key}' cannot combine array and scalar values"))?;
          previous.extend(items);
        }
      }
    } else {
      object.insert(self.name.to_owned(), value);
    }
    Ok(())
  }
}

const FIXED_TARGET: &str = "argument 'target' is fixed by the command route";
const RESERVED_LAYER: &str = "argument 'layer' is reserved by the command route";

fn resolve<'a>(schema: &'a Value, key: &'a str, mode: Mode) -> Result<(Flag<'a>, bool), String> {
  let lookup = |name: &'a str| {
    if mode.fixed_target() && (name == "target" || name.starts_with("target.")) {
      return Err(FIXED_TARGET.to_owned());
    }
    if mode.builtin() && (name == "layer" || name.starts_with("layer.")) {
      return Err(RESERVED_LAYER.to_owned());
    }
    Ok(Flag::resolve(schema, name))
  };
  if let Some(flag) = lookup(key)? {
    return Ok((flag, false));
  }
  if let Some(name) = key.strip_prefix("no-")
    && let Some(flag) = lookup(name)?
    && flag.boolean
  {
    return Ok((flag, true));
  }
  let allowed = schema
    .get("properties")
    .and_then(Value::as_object)
    .filter(|fields| !fields.is_empty())
    .map(|fields| {
      object_entries(fields)
        .map(|(name, _)| format!("--{name}"))
        .collect::<Vec<_>>()
        .join(", ")
    })
    .unwrap_or_else(|| "(none)".to_owned());
  Err(format!(
    "unknown argument '--{key}'; allowed arguments: {allowed}"
  ))
}

fn array_value(schema: &Value, raw: &str, key: &str) -> Result<Value, String> {
  if raw.trim_start().starts_with('[')
    && let Ok(array @ Value::Array(_)) = serde_json::from_str(raw)
  {
    return Ok(array);
  }
  let item = match schema.get("items") {
    Some(Value::Array(items)) => items.first(),
    other => other,
  };
  Ok(Value::Array(vec![scalar(
    item.unwrap_or(&Value::Null),
    raw,
    key,
  )?]))
}

fn json_object(raw: &str) -> Result<Value, String> {
  match serde_json::from_str(raw) {
    Ok(value @ Value::Object(_)) => Ok(value),
    Ok(_) => Err("-j expects a JSON object".to_owned()),
    Err(error) => Err(format!("-j expects a JSON object: {error}")),
  }
}

pub fn parse(args: &[String], schema: &Value, mode: Mode) -> Result<Parsed, String> {
  let mut json = false;
  let mut input = None;
  let mut named = Map::new();
  let mut args = args.iter().map(String::as_str).peekable();
  while let Some(arg) = args.next() {
    match token(arg) {
      Token::Json => json = true,
      Token::Help => {
        return Ok(Parsed {
          help: true,
          json: json || args.any(|arg| arg == "--json"),
          input: Value::Object(Map::new()),
        });
      }
      Token::Input if input.is_some() => return Err("-j may be given only once".to_owned()),
      Token::Input if !named.is_empty() => {
        return Err("-j cannot be combined with named arguments".to_owned());
      }
      Token::Input => {
        input = Some(json_object(
          args.next().ok_or("-j expects a JSON object string")?,
        )?);
      }
      Token::Stop => {
        return Err("unexpected positional argument after --; use named arguments".to_owned());
      }
      Token::Flag { key, inline } => {
        if input.is_some() {
          return Err("-j cannot be combined with named arguments".to_owned());
        }
        if key.is_empty() {
          return Err("invalid empty option name".to_owned());
        }
        let (flag, negated) = resolve(schema, key, mode)?;
        let value = if negated {
          if flag.array {
            return Err(format!("--{key} is not valid for an array"));
          }
          if inline.is_some() {
            return Err(format!("--{key} does not take a value"));
          }
          Value::Bool(false)
        } else if flag.boolean && !flag.array && inline.is_none() {
          Value::Bool(args.next_if(|s| matches!(*s, "true" | "false")) != Some("false"))
        } else {
          let raw = inline
            .or_else(|| args.next())
            .ok_or_else(|| format!("--{key} expects a value"))?;
          if flag.array {
            array_value(flag.schema, raw, key)?
          } else {
            scalar(flag.schema, raw, key)?
          }
        };
        flag.assign(&mut named, key, value)?;
      }
      Token::Other if arg.starts_with('-') && arg != "-" => {
        return Err(format!("unknown option '{arg}'"));
      }
      Token::Other => {
        return Err(format!(
          "unexpected argument '{arg}'; arguments are named (--name value) or -j <json>"
        ));
      }
    }
  }
  let input = input.unwrap_or(Value::Object(named));
  if mode.fixed_target() && input.get("target").is_some() {
    return Err(FIXED_TARGET.to_owned());
  }
  if mode.builtin() && input.get("layer").is_some() {
    return Err(RESERVED_LAYER.to_owned());
  }
  validate(schema, &input, mode.fixed_target())?;
  Ok(Parsed {
    help: false,
    json,
    input,
  })
}

#[cfg(test)]
mod tests;
