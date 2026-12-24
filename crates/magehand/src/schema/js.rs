use std::fmt;
use std::io::Write as _;

use serde_json::{Map, Value};

fn array_index(key: &str) -> Option<u32> {
  let first = *key.as_bytes().first()?;
  if !first.is_ascii_digit() || (first == b'0' && key.len() > 1) {
    return None;
  }
  key.parse().ok().filter(|&index| index != u32::MAX)
}

/// JS enumerates array-index keys first; all other keys keep insertion order.
pub(crate) fn object_entries(map: &Map<String, Value>) -> impl Iterator<Item = (&String, &Value)> {
  let mut previous = None;
  let mut named = false;
  let ordered = map.keys().all(|key| match array_index(key) {
    Some(index) => !named && previous.replace(index).is_none_or(|last| last < index),
    None => {
      named = true;
      true
    }
  });
  let mut indices = Vec::new();
  if !ordered {
    indices.extend(
      map
        .iter()
        .filter_map(|(key, value)| array_index(key).map(|index| (index, key, value))),
    );
    indices.sort_unstable_by_key(|entry| entry.0);
  }
  indices
    .into_iter()
    .map(|(_, key, value)| (key, value))
    .chain(
      map
        .iter()
        .filter(move |(key, _)| ordered || array_index(key).is_none()),
    )
}

/// Match JSON.stringify equality without allocating a serialization of each candidate.
pub(super) fn equal(a: &Value, b: &Value) -> bool {
  match (a, b) {
    (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
    (Value::Array(a), Value::Array(b)) => {
      a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
    }
    (Value::Object(a), Value::Object(b)) => {
      a.len() == b.len()
        && object_entries(a)
          .zip(object_entries(b))
          .all(|((ka, a), (kb, b))| ka == kb && equal(a, b))
    }
    _ => a == b,
  }
}

pub(crate) struct NumberText(pub f64);

impl fmt::Display for NumberText {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    let value = self.0;
    if value == 0.0 {
      return f.write_str("0");
    }
    if (1e-6..1e21).contains(&value.abs()) {
      return fmt::Display::fmt(&value, f);
    }
    let scientific = format!("{value:e}");
    if let Some((mantissa, exponent)) = scientific.split_once('e')
      && !exponent.starts_with('-')
    {
      return write!(f, "{mantissa}e+{exponent}");
    }
    f.write_str(&scientific)
  }
}

fn sequence<T>(
  out: &mut Vec<u8>,
  open: u8,
  close: u8,
  items: impl Iterator<Item = T>,
  mut write_item: impl FnMut(&mut Vec<u8>, T),
) {
  out.push(open);
  for (index, item) in items.enumerate() {
    if index != 0 {
      out.push(b',');
    }
    write_item(out, item);
  }
  out.push(close);
}

fn write_value(out: &mut Vec<u8>, value: &Value) {
  match value {
    Value::Object(map) => sequence(out, b'{', b'}', object_entries(map), |out, (key, value)| {
      serde_json::to_writer(&mut *out, key).expect("writing JSON into memory");
      out.push(b':');
      write_value(out, value);
    }),
    Value::Array(items) => sequence(out, b'[', b']', items.iter(), write_value),
    Value::Number(value) => {
      write!(out, "{}", NumberText(value.as_f64().unwrap())).expect("writing JSON into memory")
    }
    _ => serde_json::to_writer(out, value).expect("writing JSON into memory"),
  }
}

pub(super) fn stringify(value: &Value) -> String {
  let mut out = Vec::new();
  write_value(&mut out, value);
  String::from_utf8(out).expect("serialized JSON is UTF-8")
}

fn abbreviate(mut text: String) -> String {
  let mut length = 0;
  let mut cut = None;
  for (offset, point) in text.char_indices() {
    let next = length + point.len_utf16();
    if length <= 77 && next > 77 {
      cut = Some((offset, length < 77));
    }
    length = next;
    if length > 80 {
      break;
    }
  }
  if length > 80 {
    let (offset, split_pair) = cut.unwrap();
    text.truncate(offset);
    if split_pair {
      text.push('\u{fffd}');
    }
    text.push_str("...");
  }
  text
}

pub(super) fn shown(value: &Value) -> String {
  abbreviate(stringify(value))
}

pub(super) fn shown_str(raw: &str) -> String {
  abbreviate(serde_json::to_string(raw).expect("writing JSON into memory"))
}

pub(super) fn stringify_vec(values: &[Value]) -> String {
  let mut out = Vec::new();
  sequence(&mut out, b'[', b']', values.iter(), write_value);
  String::from_utf8(out).expect("serialized JSON is UTF-8")
}

pub(super) fn shown_vec(values: &[Value]) -> String {
  abbreviate(stringify_vec(values))
}
