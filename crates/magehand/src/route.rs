//! Shell route grammar shared by the node-side input normalizer and the host.
//!
//! `Plan::offset` is the start of the selected command's business argv. Help and
//! topic routes point past the end because they never parse business arguments.

use serde::Serialize;

use crate::TOOLCALL;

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
}

fn program_name(program: &str) -> &str {
  let base = program.rsplit_once('/').map_or(program, |(_, base)| base);
  if base.is_empty() { TOOLCALL } else { base }
}

/// Remote multicall aliases are portable single-component command names.
pub fn is_unix_alias(name: &str) -> bool {
  let mut bytes = name.bytes();
  name.len() <= 255
    && name != TOOLCALL
    && bytes
      .next()
      .is_some_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

/// Resolve the route of `program` with `args`, preserving host-owned alias,
/// layer, and tool lookup for the caller.
pub fn plan<'a>(program: &'a str, args: &'a [String]) -> Result<Plan<'a>, String> {
  let program = program_name(program);
  if program != TOOLCALL {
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
    "mcp" | "lsp" => plan_explicit(first, args, index + 1, json),
    _ if is_unix_alias(first) => Ok(Plan::Alias {
      name: first,
      json,
      help: false,
      offset: index + 1,
    }),
    _ => Err(format!(
      "unknown command '{first}'; run 'toolcall help' for usage"
    )),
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
          "ls: unexpected argument '{arg}'; usage: toolcall ls [--json]"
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
  // Keep at most one excess operand for the diagnostic, even for very long argv.
  let mut operands = [""; 5];
  let mut count = 0;
  for arg in &args[start..] {
    match token(arg) {
      Token::Json => json = true,
      Token::Help => {}
      _ if count == operands.len() => break,
      _ => {
        operands[count] = arg;
        count += 1;
      }
    }
  }
  let Some((topic, rest)) = operands[..count].split_first() else {
    return Ok(Plan::Builtin {
      topic: "",
      json,
      help: true,
      offset: args.len(),
    });
  };
  let topic = *topic;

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
        "unexpected argument '{extra}' for 'toolcall help {topic}'"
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
#[cfg(all(unix, not(target_arch = "wasm32")))]
pub struct InputMarker<'a> {
  pub index: usize,
  pub path: Option<&'a str>,
  pub explicit: bool,
}

#[cfg(all(unix, not(target_arch = "wasm32")))]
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
