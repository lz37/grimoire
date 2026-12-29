use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::workspace::EnvironmentSource;

use super::{invalid, source_name};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Parsed {
  pub env: BTreeMap<String, String>,
  pub unset: BTreeSet<String>,
}

/// Parse one manager's JSON export.
///
/// Both `direnv export json` and `mise env --json` emit a JSON object. A null
/// value means the variable was removed from the inherited environment. On
/// Windows, where variable names are case-insensitive, names differing only in
/// ASCII case are one variable; the lexically last spelling wins so every
/// platform produces a deterministic map.
pub(super) fn parse(
  bytes: &[u8],
  source: EnvironmentSource,
  case_insensitive: bool,
) -> Result<Parsed, ProtocolError> {
  if bytes.iter().all(u8::is_ascii_whitespace) {
    return Ok(Parsed {
      env: BTreeMap::new(),
      unset: BTreeSet::new(),
    });
  }
  let value: Value = serde_json::from_slice(bytes).map_err(|error| {
    invalid(
      Some(source),
      format!("{} output is not valid JSON: {error}", source_name(source)),
    )
  })?;
  let Some(object) = value.as_object() else {
    return Err(invalid(
      Some(source),
      format!("{} output must be a JSON object", source_name(source)),
    ));
  };

  let mut entries: Vec<(&String, &Value)> = object.iter().collect();
  entries.sort_by(|(left, _), (right, _)| left.as_bytes().cmp(right.as_bytes()));

  let mut env: BTreeMap<String, String> = BTreeMap::new();
  let mut unset: BTreeSet<String> = BTreeSet::new();
  for (key, value) in entries {
    if key.is_empty() || key.contains('\0') || key.contains('=') {
      return Err(invalid(
        Some(source),
        format!(
          "{} exported an invalid variable name {key:?}",
          source_name(source)
        ),
      ));
    }
    let value = if value.is_null() {
      None
    } else {
      let Some(text) = value.as_str() else {
        return Err(invalid(
          Some(source),
          format!(
            "{} exported a non-string value for {key}",
            source_name(source)
          ),
        ));
      };
      Some(text.to_string())
    };

    if case_insensitive {
      let old_env = env
        .keys()
        .find(|existing| existing.eq_ignore_ascii_case(key))
        .cloned();
      if let Some(existing) = old_env {
        env.remove(&existing);
      }
      let old_unset = unset
        .iter()
        .find(|existing| existing.eq_ignore_ascii_case(key))
        .cloned();
      if let Some(existing) = old_unset {
        unset.remove(&existing);
      }
    }

    match value {
      Some(text) => {
        unset.remove(key);
        env.insert(key.clone(), text);
      }
      None => {
        env.remove(key);
        unset.insert(key.clone());
      }
    }
  }
  Ok(Parsed { env, unset })
}
