#[cfg(target_arch = "wasm32")]
mod builtin;

use std::borrow::Cow;
use std::collections::HashSet;
use std::io::{self, Write as _};

#[cfg(target_arch = "wasm32")]
pub use builtin::builtin;
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::TARGETCALL;
use crate::schema::{NumberText, label, object_entries, types};

/// Selected command metadata supplied by the host catalog.
#[derive(Deserialize)]
pub struct View {
  name: String,
  #[serde(default)]
  layer: Option<String>,
  #[serde(default)]
  target: Option<String>,
  tool: String,
  description: String,
  #[serde(flatten)]
  route: Route,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Route {
  Mcp {
    server: String,
    aliases: [String; 2],
  },
  Lsp {
    method: String,
    aliases: [String; 1],
  },
  Builtin {
    family: String,
  },
  Reload,
}

impl View {
  fn usages(&self) -> Vec<String> {
    let mut usages = match &self.route {
      Route::Mcp {
        server,
        aliases: [full, short],
      } => vec![
        format!("{short} [options]"),
        format!("{full} [options]"),
        format!("{TARGETCALL} {short} [options]"),
        format!(
          "{TARGETCALL} mcp {} {server} {} [options]",
          self.layer.as_deref().unwrap_or_default(),
          self.tool
        ),
      ],
      Route::Lsp {
        method,
        aliases: [alias],
      } => vec![
        format!("{alias} [options]"),
        format!("{TARGETCALL} {alias} [options]"),
        format!("{TARGETCALL} lsp {method} [options]"),
      ],
      Route::Builtin { family } => {
        let verb = &self.tool;
        let mut usages = vec![format!("{TARGETCALL} {family} {verb} [options]")];
        if let Some(target) = &self.target {
          usages.push(format!(
            "{TARGETCALL} {family} {verb} --layer {target} [options]"
          ));
        }
        usages.push(format!("{TARGETCALL} help {family} {verb} [--json]"));
        usages
      }
      Route::Reload => {
        let layer = self.layer.as_deref().unwrap_or("<layer>");
        let mut usages = vec![format!("{TARGETCALL} reload <layer> [options]")];
        if layer != "<layer>" {
          usages.push(format!("{TARGETCALL} reload {layer} [options]"));
        }
        usages.push(format!("{TARGETCALL} help reload [--json]"));
        usages
      }
    };
    for index in (1..usages.len()).rev() {
      if usages[..index].contains(&usages[index]) {
        usages.remove(index);
      }
    }
    usages
  }
}

fn js_whitespace(c: char) -> bool {
  (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn collapse(text: &str) -> Cow<'_, str> {
  let text = text.trim_matches(js_whitespace);
  if !text
    .match_indices(js_whitespace)
    .any(|(index, space)| space != " " || text[index + 1..].starts_with(js_whitespace))
  {
    return Cow::Borrowed(text);
  }
  let mut words = text.split(js_whitespace).filter(|word| !word.is_empty());
  let mut collapsed = String::from(words.next().unwrap_or_default());
  for word in words {
    collapsed.push(' ');
    collapsed.push_str(word);
  }
  Cow::Owned(collapsed)
}

struct HelpFormatter;

impl serde_json::ser::Formatter for HelpFormatter {
  fn write_f64<W: io::Write + ?Sized>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
    write!(writer, "{}", NumberText(value))
  }
}

fn write_json(output: &mut Vec<u8>, value: &impl Serialize) {
  let mut serializer = serde_json::Serializer::with_formatter(output, HelpFormatter);
  value
    .serialize(&mut serializer)
    .expect("help is JSON serializable");
}

fn json_document(value: &impl Serialize) -> String {
  let mut output = Vec::new();
  write_json(&mut output, value);
  output.push(b'\n');
  String::from_utf8(output).expect("JSON is UTF-8")
}

const BOUNDS: [&str; 6] = [
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
];

struct Argument<'a> {
  name: &'a str,
  property: &'a Value,
  label: String,
  required: bool,
  boolean: bool,
  array: bool,
  object_or_array: bool,
}

impl<'a> Argument<'a> {
  fn enum_values(&self) -> Option<&'a [Value]> {
    if let Some(value) = self.property.get("const") {
      Some(std::slice::from_ref(value))
    } else {
      self
        .property
        .get("enum")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    }
  }

  fn bounds(&self) -> impl Iterator<Item = (&'static str, &'a Value)> {
    let property = self.property;
    BOUNDS.into_iter().filter_map(move |key| {
      property
        .get(key)
        .filter(|value| value.is_number())
        .map(|value| (key, value))
    })
  }

  fn description(&self) -> Option<&'a str> {
    self.property.get("description").and_then(Value::as_str)
  }

  fn write_text(&self, output: &mut Vec<u8>) {
    write!(output, "  --{}", self.name).unwrap();
    if !self.boolean || self.label != "boolean" {
      let placeholder = if self.label == "array" {
        "json-or-value"
      } else {
        &self.label
      };
      write!(output, " <{placeholder}>").unwrap();
    }
    let required = if self.required {
      "required"
    } else {
      "optional"
    };
    write!(output, "  ({required}").unwrap();
    if self.boolean {
      output.extend_from_slice(b"; boolean");
    }
    if self.array {
      output.extend_from_slice(b"; repeatable");
    }
    if let Some(value) = self.property.get("default") {
      output.extend_from_slice(b"; default: ");
      write_json(output, value);
    }
    if let Some(values) = self.enum_values() {
      output.extend_from_slice(b"; enum: ");
      for (index, value) in values.iter().enumerate() {
        if index != 0 {
          output.extend_from_slice(b" | ");
        }
        write_json(output, value);
      }
    }
    for (key, value) in self.bounds() {
      write!(output, "; {key}: ").unwrap();
      write_json(output, value);
    }
    output.push(b')');
    if let Some(description) = self.description() {
      write!(output, "  {}", collapse(description)).unwrap();
    }
    output.push(b'\n');
  }
}

impl Serialize for Argument<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut map = serializer.serialize_map(None)?;
    map.serialize_entry("flag", &format_args!("--{}", self.name))?;
    map.serialize_entry("type", &self.label)?;
    map.serialize_entry("required", &self.required)?;
    if self.boolean {
      map.serialize_entry("boolean", &true)?;
    }
    if self.array {
      map.serialize_entry("array", &true)?;
    }
    if let Some(description) = self.description() {
      map.serialize_entry("description", &collapse(description))?;
    }
    if let Some(values) = self.enum_values() {
      map.serialize_entry("enum", values)?;
    }
    if let Some(value) = self.property.get("default") {
      map.serialize_entry("default", value)?;
    }
    for (key, value) in self.bounds() {
      map.serialize_entry(key, value)?;
    }
    map.end()
  }
}

struct Arguments<'a> {
  properties: Option<&'a Map<String, Value>>,
  required: HashSet<&'a str>,
}

impl<'a> Arguments<'a> {
  fn new(schema: &'a Value) -> Self {
    let properties = schema.get("properties").and_then(Value::as_object);
    let required = schema
      .get("required")
      .and_then(Value::as_array)
      .into_iter()
      .flatten()
      .filter_map(Value::as_str)
      .collect();
    Self {
      properties,
      required,
    }
  }

  fn iter(&self) -> impl Iterator<Item = Argument<'a>> + '_ {
    self
      .properties
      .into_iter()
      .flat_map(object_entries)
      .map(|(name, property)| {
        let info = types(property);
        let array = info.contains("array");
        Argument {
          name,
          property,
          label: label(property),
          required: self.required.contains(name.as_str()),
          boolean: info.contains("boolean"),
          array,
          object_or_array: array || info.contains("object") || info.loose,
        }
      })
  }
}

impl Serialize for Arguments<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut map = serializer.serialize_map(Some(self.properties.map_or(0, Map::len)))?;
    for argument in self.iter() {
      map.serialize_entry(argument.name, &argument)?;
    }
    map.end()
  }
}

struct CommandHelp<'a> {
  view: &'a View,
  schema: &'a Value,
  usages: Vec<String>,
  arguments: Arguments<'a>,
}

impl Serialize for CommandHelp<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let view = self.view;
    let mut map = serializer.serialize_map(Some(12))?;
    map.serialize_entry("name", &view.name)?;
    match &view.route {
      Route::Mcp { server, aliases } => {
        map.serialize_entry("kind", "mcp")?;
        map.serialize_entry("layer", view.layer.as_deref().unwrap_or_default())?;
        map.serialize_entry("target", view.target.as_deref().unwrap_or_default())?;
        map.serialize_entry("server", server)?;
        map.serialize_entry("tool", &view.tool)?;
        map.serialize_entry("aliases", aliases)?;
      }
      Route::Lsp { method, aliases } => {
        map.serialize_entry("kind", "lsp")?;
        map.serialize_entry("layer", view.layer.as_deref().unwrap_or_default())?;
        map.serialize_entry("target", view.target.as_deref().unwrap_or_default())?;
        map.serialize_entry("method", method)?;
        map.serialize_entry("tool", &view.tool)?;
        map.serialize_entry("aliases", aliases)?;
      }
      Route::Builtin { family } => {
        map.serialize_entry("kind", "builtin")?;
        if let Some(layer) = &view.layer {
          map.serialize_entry("layer", layer)?;
        }
        if let Some(target) = &view.target {
          map.serialize_entry("target", target)?;
        }
        map.serialize_entry("family", family)?;
        map.serialize_entry("tool", &view.tool)?;
        map.serialize_entry("aliases", &[] as &[String])?;
      }
      Route::Reload => {
        map.serialize_entry("kind", "reload")?;
        if let Some(layer) = &view.layer {
          map.serialize_entry("layer", layer)?;
        }
        if let Some(target) = &view.target {
          map.serialize_entry("target", target)?;
        }
        map.serialize_entry("tool", &view.tool)?;
        map.serialize_entry("aliases", &[] as &[String])?;
      }
    }
    map.serialize_entry("usage", &self.usages)?;
    map.serialize_entry("description", &view.description)?;
    map.serialize_entry("arguments", &self.arguments)?;
    map.serialize_entry("schema", self.schema)?;
    map.end()
  }
}

/// Renders selected-command help using the host's effective schema.
pub fn command(view: &View, schema: &Value, json: bool) -> String {
  let help = CommandHelp {
    view,
    schema,
    usages: view.usages(),
    arguments: Arguments::new(schema),
  };
  if json {
    return json_document(&help);
  }

  let mut output = b"Usage:\n".to_vec();
  for usage in &help.usages {
    writeln!(output, "  {usage}").unwrap();
  }
  writeln!(
    output,
    "\n{}\n\nArguments:",
    view.description.trim_matches(js_whitespace)
  )
  .unwrap();
  let mut has_boolean = false;
  let mut has_array = false;
  let mut has_object = false;
  let mut arguments = help.arguments.iter().peekable();
  if arguments.peek().is_none() {
    output.extend_from_slice(b"  (none)\n");
  }
  for argument in arguments {
    has_boolean |= argument.boolean;
    has_array |= argument.array;
    has_object |= argument.object_or_array;
    argument.write_text(&mut output);
  }
  output.push(b'\n');
  let builtin = matches!(view.route, Route::Builtin { .. });
  let reload = matches!(view.route, Route::Reload);
  let fixed_target =
    matches!(view.route, Route::Lsp { .. } | Route::Reload) || (builtin && view.target.is_some());
  let layer_selector = builtin && view.target.is_some();
  if has_boolean || has_array || has_object || fixed_target || layer_selector || reload {
    output.extend_from_slice(b"Notes:\n");
    for (enabled, note) in [
      (
        has_boolean,
        "Boolean flags accept --flag, --no-flag, or --flag true|false.",
      ),
      (
        has_array,
        "Array flags may repeat; a JSON array is also accepted.",
      ),
      (
        has_object,
        "Object values are JSON; nested fields may be passed as --name.field value.",
      ),
      (fixed_target, "The target is fixed by the command route."),
      (
        layer_selector,
        "Pass --layer <target> immediately after the verb to select an authorized layer; target and layer are not business arguments.",
      ),
      (
        reload,
        "Choose the layer explicitly as ws, node, or global; there is no default layer.",
      ),
    ] {
      if enabled {
        writeln!(output, "  {note}").unwrap();
      }
    }
    output.push(b'\n');
  }
  output.extend_from_slice(
    b"Options:\n  -j <json>   Pass all arguments as one JSON object\n  --json      Print the structured result as JSON\n  -h, --help  Show this help\n",
  );
  String::from_utf8(output).expect("help is UTF-8")
}

#[cfg(test)]
mod tests;
