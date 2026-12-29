//! Shell route grammar shared by the node-side input normalizer and the host.
//!
//! `Plan::offset` is the start of the selected command's business argv. Help and
//! topic routes point past the end because they never parse business arguments.

use serde::Serialize;

use crate::{BUILTIN_FAMILIES, TARGETCALL, TARGETCALL_ALIASES};

/// One argv token, classified without knowing the selected command's schema.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Token<'a> {
  Json,
  Help,
  Input,
  Stop,
  Flag {
    key: &'a str,
    inline: Option<&'a str>,
  },
  Other,
}

/// Classify a raw argv token. `Key=value` splitting happens at the first `=`.
pub fn token(raw: &str) -> Token<'_> {
  match raw {
    "--json" => Token::Json,
    "--help" | "-h" => Token::Help,
    "-j" => Token::Input,
    "--" => Token::Stop,
    _ if raw.starts_with("--") => {
      let body = &raw[2..];
      match body.split_once('=') {
        Some((key, inline)) => Token::Flag {
          key,
          inline: Some(inline),
        },
        None => Token::Flag {
          key: body,
          inline: None,
        },
      }
    }
    _ => Token::Other,
  }
}

/// The routed command selected from one executable invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Plan<'a> {
  Alias {
    name: &'a str,
    json: bool,
    help: bool,
    offset: usize,
  },
  Mcp {
    layer: &'a str,
    server: &'a str,
    tool: &'a str,
    json: bool,
    help: bool,
    offset: usize,
  },
  Lsp {
    method: &'a str,
    json: bool,
    help: bool,
    offset: usize,
  },
  Reload {
    layer: &'a str,
    json: bool,
    help: bool,
    offset: usize,
  },
  List {
    json: bool,
    help: bool,
    offset: usize,
  },
  Builtin {
    topic: &'a str,
    json: bool,
    help: bool,
    offset: usize,
  },
  Entry {
    family: &'a str,
    verb: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    layer: Option<&'a str>,
    json: bool,
    help: bool,
    offset: usize,
  },
}

fn program_name(program: &str) -> &str {
  let base = program.rsplit_once('/').map_or(program, |(_, base)| base);
  if base.is_empty() { TARGETCALL } else { base }
}

fn is_fixed_entry(name: &str) -> bool {
  name == TARGETCALL || TARGETCALL_ALIASES.contains(&name)
}

/// Remote multicall aliases are portable single-component command names.
pub fn is_unix_alias(name: &str) -> bool {
  let mut bytes = name.bytes();
  name.len() <= 255
    && !is_fixed_entry(name)
    && bytes
      .next()
      .is_some_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

/// Resolve the route of `program` with `args`, preserving host-owned alias,
/// layer, and tool lookup for the caller.
pub fn plan<'a>(program: &'a str, args: &'a [String]) -> Result<Plan<'a>, String> {
  let program = program_name(program);
  if !is_fixed_entry(program) {
    return Ok(Plan::Alias {
      name: program,
      json: false,
      help: false,
      offset: 0,
    });
  }

  let mut index = 0;
  let mut json = false;
  while index < args.len() && matches!(token(&args[index]), Token::Json) {
    json = true;
    index += 1;
  }

  let Some(first) = args.get(index).map(String::as_str) else {
    return Ok(Plan::Builtin {
      topic: "",
      json,
      help: true,
      offset: args.len(),
    });
  };

  if matches!(token(first), Token::Help) {
    let json = json || args[index + 1..].iter().any(|arg| arg == "--json");
    return Ok(Plan::Builtin {
      topic: "",
      json,
      help: true,
      offset: args.len(),
    });
  }

  match first {
    "ls" => plan_ls(args, index + 1, json),
    "help" => plan_help(args, index + 1, json),
    "reload" => plan_reload(args, index + 1, json),
    "mcp" | "lsp" => plan_explicit(first, args, index + 1, json),
    _ if BUILTIN_FAMILIES.contains(&first) => plan_family(first, args, index + 1, json),
    _ if is_unix_alias(first) => Ok(Plan::Alias {
      name: first,
      json,
      help: false,
      offset: index + 1,
    }),
    _ => Err(format!(
      "unknown command '{first}'; run '{TARGETCALL} help' for usage"
    )),
  }
}

fn plan_family<'a>(
  family: &'a str,
  args: &'a [String],
  start: usize,
  mut json: bool,
) -> Result<Plan<'a>, String> {
  let mut offset = start;
  let verb = loop {
    let Some(raw) = args.get(offset).map(String::as_str) else {
      // `targetcall host` discovers the current session's host tools.
      if family == "host" {
        return Ok(Plan::Entry {
          family,
          verb: "ls",
          layer: None,
          json,
          help: false,
          offset,
        });
      }
      return Err(format!("{family} expects <verb>"));
    };
    offset += 1;
    match token(raw) {
      Token::Json => json = true,
      Token::Help => {
        return Ok(Plan::Builtin {
          topic: family,
          json: json || args[offset..].iter().any(|arg| arg == "--json"),
          help: true,
          offset: args.len(),
        });
      }
      _ if family == "host" && matches!(token(raw), Token::Flag { key: "layer", .. }) => {
        return Err("--layer is not valid for host tools".to_string());
      }
      _ if raw.starts_with('-') => {
        return Err(format!(
          "{family} expects <verb> before options; got '{raw}'"
        ));
      }
      _ => break raw,
    }
  };
  let layer = match args.get(offset).map(|arg| (arg.as_str(), token(arg))) {
    Some((
      raw,
      Token::Flag {
        key: "layer",
        inline,
      },
    )) => {
      if family == "host" {
        return Err("--layer is not valid for host tools".to_string());
      }
      let value = if let Some(value) = inline {
        offset += 1;
        value
      } else {
        offset += 1;
        let value = args
          .get(offset)
          .ok_or("--layer expects a target: global, ws:<workspace>, or node:<node>")?
          .as_str();
        offset += 1;
        value
      };
      Some(validate_layer(value, raw)?)
    }
    _ => None,
  };
  Ok(Plan::Entry {
    family,
    verb,
    layer,
    json,
    help: false,
    offset,
  })
}

fn validate_layer<'a>(value: &'a str, raw: &str) -> Result<&'a str, String> {
  let valid = value == "global"
    || value
      .strip_prefix("ws:")
      .is_some_and(|name| !name.is_empty())
    || value
      .strip_prefix("node:")
      .is_some_and(|name| !name.is_empty());
  if valid {
    Ok(value)
  } else {
    Err(format!(
      "invalid --layer target '{value}' in '{raw}'; expected global, ws:<workspace>, or node:<node>"
    ))
  }
}

fn plan_ls<'a>(args: &'a [String], start: usize, leading_json: bool) -> Result<Plan<'a>, String> {
  let mut json = leading_json;
  let mut help = false;
  for arg in &args[start..] {
    match token(arg) {
      Token::Json => json = true,
      Token::Help => help = true,
      _ => {
        return Err(format!(
          "ls: unexpected argument '{arg}'; usage: {TARGETCALL} ls [--json]"
        ));
      }
    }
  }
  if help {
    Ok(Plan::Builtin {
      topic: "ls",
      json,
      help: true,
      offset: args.len(),
    })
  } else {
    Ok(Plan::List {
      json,
      help: false,
      offset: start,
    })
  }
}

fn plan_help<'a>(args: &'a [String], start: usize, leading_json: bool) -> Result<Plan<'a>, String> {
  let mut json = leading_json;
  let mut layer: Option<&'a str> = None;
  // Keep at most one excess operand for the diagnostic, even for very long argv.
  let mut operands = [""; 5];
  let mut count = 0;
  let mut index = start;
  while let Some(arg) = args.get(index) {
    match token(arg) {
      Token::Json => {
        json = true;
        index += 1;
      }
      Token::Help => index += 1,
      Token::Flag {
        key: "layer",
        inline,
      } => {
        let raw = arg.as_str();
        let value = if let Some(value) = inline {
          index += 1;
          value
        } else {
          index += 1;
          let value = args
            .get(index)
            .ok_or("--layer expects a target: global, ws:<workspace>, or node:<node>")?;
          index += 1;
          value.as_str()
        };
        if layer.is_some() {
          return Err("--layer may be given only once".to_string());
        }
        layer = Some(validate_layer(value, raw)?);
      }
      _ if count == operands.len() => break,
      _ => {
        operands[count] = arg;
        count += 1;
        index += 1;
      }
    }
  }
  let Some((topic, rest)) = operands[..count].split_first() else {
    if layer.is_some() {
      return Err("--layer is only valid for a builtin family".to_string());
    }
    return Ok(Plan::Builtin {
      topic: "",
      json,
      help: true,
      offset: args.len(),
    });
  };
  let topic = *topic;

  if topic == "reload" {
    if layer.is_some() {
      return Err("--layer is not valid for 'help reload'".to_string());
    }
    if let Some(extra) = rest.first() {
      return Err(format!(
        "unexpected argument '{extra}' for '{TARGETCALL} help reload'"
      ));
    }
    return Ok(Plan::Builtin {
      topic,
      json,
      help: true,
      offset: args.len(),
    });
  }
  if BUILTIN_FAMILIES.contains(&topic) {
    return match rest {
      [] => {
        if topic == "host" && layer.is_some() {
          return Err("--layer is not valid for host tools".to_string());
        }
        if layer.is_some() {
          return Err("--layer requires a <family> <verb>".to_string());
        }
        Ok(Plan::Builtin {
          topic,
          json,
          help: true,
          offset: args.len(),
        })
      }
      [verb] => {
        if verb.starts_with('-') {
          return Err(format!(
            "{topic} expects <verb> before options; got '{verb}'"
          ));
        }
        if topic == "host" && layer.is_some() {
          return Err("--layer is not valid for host tools".to_string());
        }
        Ok(Plan::Entry {
          family: topic,
          verb,
          layer,
          json,
          help: true,
          offset: args.len(),
        })
      }
      _ => Err(format!("help {topic} expects <verb>")),
    };
  }
  if layer.is_some() {
    return Err(format!("--layer is not valid for 'help {topic}'"));
  }

  if topic == "mcp" && !rest.is_empty() {
    if rest.len() != 3 {
      return Err("help mcp expects <layer> <server> <tool>".to_string());
    }
    return Ok(Plan::Mcp {
      layer: rest[0],
      server: rest[1],
      tool: rest[2],
      json,
      help: true,
      offset: args.len(),
    });
  }
  if topic == "lsp" && !rest.is_empty() {
    if rest.len() != 1 {
      return Err("help lsp expects <method>".to_string());
    }
    return Ok(Plan::Lsp {
      method: rest[0],
      json,
      help: true,
      offset: args.len(),
    });
  }
  if matches!(topic, "ls" | "help" | "mcp" | "lsp") {
    if let Some(extra) = rest.first() {
      return Err(format!(
        "unexpected argument '{extra}' for '{TARGETCALL} help {topic}'"
      ));
    }
    return Ok(Plan::Builtin {
      topic,
      json,
      help: true,
      offset: args.len(),
    });
  }
  if let Some(extra) = rest.first() {
    return Err(format!("unexpected argument '{extra}' after '{topic}'"));
  }
  Ok(Plan::Alias {
    name: topic,
    json,
    help: true,
    offset: args.len(),
  })
}

fn plan_reload<'a>(args: &'a [String], start: usize, mut json: bool) -> Result<Plan<'a>, String> {
  let expected = "reload expects <layer>: ws, node, or global";
  let mut offset = start;
  let layer = loop {
    let raw = args.get(offset).ok_or(expected)?.as_str();
    offset += 1;
    match token(raw) {
      Token::Json => json = true,
      Token::Help => {
        return Ok(Plan::Builtin {
          topic: "reload",
          json: json || args[offset..].iter().any(|arg| arg == "--json"),
          help: true,
          offset: args.len(),
        });
      }
      _ if raw.starts_with('-') => {
        return Err(format!(
          "reload expects <layer> before options; got '{raw}'"
        ));
      }
      _ => break raw,
    }
  };
  Ok(Plan::Reload {
    layer,
    json,
    help: false,
    offset,
  })
}

fn plan_explicit<'a>(
  topic: &'a str,
  args: &'a [String],
  start: usize,
  mut json: bool,
) -> Result<Plan<'a>, String> {
  let (count, expected) = if topic == "mcp" {
    (3, "mcp expects <layer> <server> <tool>")
  } else {
    (1, "lsp expects <method>")
  };
  let mut fields = [""; 3];
  let mut offset = start;
  for field in &mut fields[..count] {
    loop {
      let raw = args.get(offset).ok_or(expected)?.as_str();
      offset += 1;
      match token(raw) {
        Token::Json => json = true,
        Token::Help => {
          return Ok(Plan::Builtin {
            topic,
            json: json || args[offset..].iter().any(|arg| arg == "--json"),
            help: true,
            offset: args.len(),
          });
        }
        _ if raw.starts_with('-') => return Err(format!("{expected} before options; got '{raw}'")),
        _ => {
          *field = raw;
          break;
        }
      }
    }
  }
  Ok(if topic == "mcp" {
    let [layer, server, tool] = fields;
    Plan::Mcp {
      layer,
      server,
      tool,
      json,
      help: false,
      offset,
    }
  } else {
    Plan::Lsp {
      method: fields[0],
      json,
      help: false,
      offset,
    }
  })
}

/// Only a complete business object can be supplied externally. After the first
/// named option, even a standalone `-` or `@path` may be a literal flag value.
#[cfg(all(any(unix, windows), not(target_arch = "wasm32")))]
pub struct InputMarker<'a> {
  pub index: usize,
  pub path: Option<&'a str>,
  pub explicit: bool,
}

#[cfg(all(any(unix, windows), not(target_arch = "wasm32")))]
pub fn input_marker<'a>(program: &str, args: &'a [String]) -> Option<InputMarker<'a>> {
  let mut index = match plan(program, args).ok()? {
    Plan::Alias {
      offset,
      help: false,
      ..
    }
    | Plan::Mcp {
      offset,
      help: false,
      ..
    }
    | Plan::Lsp {
      offset,
      help: false,
      ..
    }
    | Plan::Reload {
      offset,
      help: false,
      ..
    }
    | Plan::Entry {
      offset,
      help: false,
      ..
    } => offset,
    _ => return None,
  };
  while matches!(token(args.get(index)?), Token::Json) {
    index += 1;
  }
  let explicit = matches!(token(&args[index]), Token::Input);
  index += usize::from(explicit);
  let marker = args.get(index)?;
  let path = if marker == "-" {
    None
  } else {
    Some(marker.strip_prefix('@')?)
  };
  Some(InputMarker {
    index,
    path,
    explicit,
  })
}

#[cfg(test)]
mod tests;
