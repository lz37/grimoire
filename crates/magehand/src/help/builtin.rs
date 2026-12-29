use std::fmt::Write as _;

use serde::Serialize;

use super::json_document;
use crate::{TARGETCALL, TARGETCALL_ALIASES};

const MCP_USAGE: &str = "mcp <layer> <server> <tool> [options]";
const LSP_USAGE: &str = "lsp <method> [options]";
const RELOAD_USAGE: &str = "reload <layer> [options]";
const LS_USAGE: &str = "ls [--json]";
const FAMILY_USAGE: &str = "<family> <verb> [--layer <target>] [options]";
const MCP_HELP: &str = "help mcp <layer> <server> <tool>";
const LSP_HELP: &str = "help lsp <method>";
const ALIASES: [&str; 2] = TARGETCALL_ALIASES;
const INPUT_DESCRIPTION: &str = "Pass all arguments as one JSON object";
const JSON_DESCRIPTION: &str = "Print structured results as JSON";
const HELP_DESCRIPTION: &str = "Show this help";

#[derive(Serialize)]
struct ListedCommand {
  name: &'static str,
  description: &'static str,
}

const COMMANDS: [ListedCommand; 6] = [
  ListedCommand {
    name: "ls",
    description: "List available commands and their aliases",
  },
  ListedCommand {
    name: "help",
    description: "Show help for a command or topic",
  },
  ListedCommand {
    name: "mcp",
    description: "Call an MCP tool by layer, original server name and original tool name",
  },
  ListedCommand {
    name: "lsp",
    description: "Call an LSP tool by method name",
  },
  ListedCommand {
    name: "reload",
    description: "Reload services or your shell on one visible layer: ws, node, or global",
  },
  ListedCommand {
    name: "<family> <verb>",
    description: "Call a built-in family: result, memory, skill, command, host, job, node, or ws",
  },
];

const FAMILIES: [ListedCommand; 8] = [
  ListedCommand {
    name: "result",
    description: "List, read, and page results visible to the current Agent",
  },
  ListedCommand {
    name: "memory",
    description: "Recall memories, read receipts, and perform permitted maintenance",
  },
  ListedCommand {
    name: "skill",
    description: "Discover, read, and maintain Skill definitions",
  },
  ListedCommand {
    name: "command",
    description: "Discover, read, and maintain Command definitions",
  },
  ListedCommand {
    name: "host",
    description: "List and call session host tools available to this script",
  },
  ListedCommand {
    name: "job",
    description: "List, inspect, wait for, and stop jobs on authorized targets",
  },
  ListedCommand {
    name: "node",
    description: "List and inspect visible nodes",
  },
  ListedCommand {
    name: "ws",
    description: "List and inspect visible workspaces",
  },
];

#[derive(Serialize)]
struct GlobalOption {
  flag: &'static str,
  #[serde(skip_serializing_if = "Option::is_none")]
  value: Option<&'static str>,
  description: &'static str,
}

const OPTIONS: [GlobalOption; 3] = [
  GlobalOption {
    flag: "-j",
    value: Some("<json>"),
    description: INPUT_DESCRIPTION,
  },
  GlobalOption {
    flag: "--json",
    value: None,
    description: JSON_DESCRIPTION,
  },
  GlobalOption {
    flag: "-h, --help",
    value: None,
    description: HELP_DESCRIPTION,
  },
];

#[derive(Serialize)]
struct BuiltinHelp<'a> {
  name: &'a str,
  description: &'a str,
  usage: &'a [String],
  #[serde(skip_serializing_if = "Option::is_none")]
  commands: Option<&'static [ListedCommand]>,
  #[serde(skip_serializing_if = "Option::is_none")]
  options: Option<&'static [GlobalOption]>,
  #[serde(skip_serializing_if = "Option::is_none")]
  layers: Option<[&'static str; 3]>,
  #[serde(skip_serializing_if = "Option::is_none")]
  aliases: Option<[&'static str; 2]>,
}

fn usage_forms(forms: &[&str]) -> Vec<String> {
  forms
    .iter()
    .map(|form| format!("{TARGETCALL} {form}"))
    .collect()
}

fn usage_text(usage: &[String]) -> String {
  let mut output = format!("Usage: {}\n", usage[0]);
  for form in &usage[1..] {
    writeln!(output, "       {form}").unwrap();
  }
  output
}

fn main_help(json: bool) -> String {
  let description = format!(
    "Run {TARGETCALL} MCP, LSP, and built-in tools from a shell using the capability granted to this shell."
  );
  let mut usage = usage_forms(&[
    "<command> [options]",
    MCP_USAGE,
    LSP_USAGE,
    RELOAD_USAGE,
    FAMILY_USAGE,
  ]);
  if json {
    usage.push(format!("{TARGETCALL} {LS_USAGE}"));
    usage.push(format!("{TARGETCALL} help [command]"));
    return json_document(&BuiltinHelp {
      name: TARGETCALL,
      description: &description,
      usage: &usage,
      commands: Some(&COMMANDS),
      options: Some(&OPTIONS),
      layers: None,
      aliases: Some(ALIASES),
    });
  }

  let mut output = usage_text(&usage);
  writeln!(output, "\n{description}\n\nCommands:").unwrap();
  for command in COMMANDS {
    writeln!(output, "  {}  {}", command.name, command.description).unwrap();
  }
  writeln!(output, "  <alias>  Call a listed command alias\n").unwrap();
  writeln!(output, "Run '{TARGETCALL} ls' to list available aliases.").unwrap();
  writeln!(
    output,
    "Run '{TARGETCALL} help <command>' or '<command> --help' for a command's arguments."
  )
  .unwrap();
  writeln!(
    output,
    "Aliases: {} and {} (same entry); \"$TARGETCALL_BIN\" selects this injected applet.\n",
    ALIASES[0], ALIASES[1]
  )
  .unwrap();
  writeln!(output, "Options:").unwrap();
  writeln!(output, "  -j <json>   {INPUT_DESCRIPTION}").unwrap();
  writeln!(
    output,
    "  --json      {JSON_DESCRIPTION} (also for ls/help)"
  )
  .unwrap();
  writeln!(output, "  -h, --help  {HELP_DESCRIPTION}\n").unwrap();
  writeln!(output, "Built-in families:").unwrap();
  for family in FAMILIES {
    writeln!(output, "  {}  {}", family.name, family.description).unwrap();
  }
  output.push('\n');
  writeln!(
    output,
    "MCP aliases use 'mcp__<server>_<tool>' or 'mcp__<layer>__<server>_<tool>';"
  )
  .unwrap();
  writeln!(
    output,
    "short aliases resolve ws -> node -> global. Use '{TARGETCALL} mcp' for original names."
  )
  .unwrap();
  writeln!(
    output,
    "Built-in calls use '{TARGETCALL} <family> <verb> [--layer <target>] [options]'."
  )
  .unwrap();
  writeln!(
    output,
    "Reload chooses one layer explicitly: '{TARGETCALL} reload <layer> ...' (ws, node, or global)."
  )
  .unwrap();
  output
}

fn family_help(family: &ListedCommand, json: bool) -> String {
  let host = family.name == "host";
  let form = if host {
    "host [<verb>] [options]".to_string()
  } else {
    format!("{} <verb> [--layer <target>] [options]", family.name)
  };
  let usage = vec![format!("{TARGETCALL} {form}")];
  if json {
    return json_document(&BuiltinHelp {
      name: family.name,
      description: family.description,
      usage: &usage,
      commands: None,
      options: None,
      layers: None,
      aliases: None,
    });
  }
  let mut output = usage_text(&usage);
  output.push('\n');
  writeln!(output, "{}", family.description).unwrap();
  if host {
    output.push_str(concat!(
      "Host tools belong to the current session, not a target layer; omit --layer.\n",
      "Run 'targetcall host' or 'targetcall host ls' to list the available tools.\n",
    ));
  } else {
    output.push_str(concat!(
      "Pass --layer <target> immediately after <verb> to select an authorized layer\n",
      "(global, ws:<workspace>, or node:<node>). Omit it to use the nearest authorized entry.\n",
    ));
  }
  writeln!(
    output,
    "\nRun '{TARGETCALL} {} <verb> --help' for one verb's arguments.",
    family.name
  )
  .unwrap();
  output
}

/// Renders help for a resolved builtin topic. The empty topic selects main help.
pub fn builtin(topic: &str, json: bool) -> String {
  if topic.is_empty() {
    return main_help(json);
  }
  if let Some(family) = FAMILIES.iter().find(|family| family.name == topic) {
    return family_help(family, json);
  }
  let (description, forms): (&str, Vec<String>) = match topic {
    "ls" => (
      "List available command aliases with their descriptions.",
      vec![LS_USAGE.to_string()],
    ),
    "help" => (
      "Show help for a command or builtin topic.",
      vec![
        "help [topic]".to_string(),
        "help <alias>".to_string(),
        MCP_HELP.to_string(),
        LSP_HELP.to_string(),
        "help <family> <verb> [--layer <target>]".to_string(),
      ],
    ),
    "mcp" => (
      "Call an MCP tool by fixed layer and original server/tool names.",
      vec![MCP_USAGE.to_string()],
    ),
    "lsp" => (
      "Call an LSP tool by method name.",
      vec![LSP_USAGE.to_string()],
    ),
    "reload" => (
      "Reload services or your shell on one explicitly chosen visible layer.",
      vec![RELOAD_USAGE.to_string()],
    ),
    _ => unreachable!("unknown builtin help topic: {topic}"),
  };
  let refs = forms.iter().map(String::as_str).collect::<Vec<_>>();
  let mut usage = usage_forms(&refs);
  if topic == "help" {
    usage.push("<alias> --help [--json]".into());
  }
  if json {
    return json_document(&BuiltinHelp {
      name: topic,
      description,
      usage: &usage,
      commands: None,
      options: None,
      layers: (topic == "mcp" || topic == "reload").then_some(["ws", "node", "global"]),
      aliases: None,
    });
  }

  let mut output = usage_text(&usage);
  output.push('\n');
  match topic {
    "ls" => {
      writeln!(output, "{description}").unwrap();
      output.push_str("The short listing is one alias per line: <name>  <description>.\n");
    }
    "help" => output.push_str(concat!(
      "Show main help, builtin topic help (ls, help, mcp, lsp, reload, or a family), or one\n",
      "command's schema-derived help. Add --json for a structured document.\n",
    )),
    "reload" => {
      output.push_str(concat!(
        "Choose one layer explicitly: ws, node, or global. There is no default layer.\n",
        "ws selects this shell's workspace, node selects its node, and global selects the host.\n",
        "Pass --component, --server, --reason, and --timeout_ms as named arguments.\n",
      ));
      writeln!(
        output,
        "\nRun '{TARGETCALL} reload <layer> --help' for one layer's arguments."
      )
      .unwrap();
    }
    "mcp" | "lsp" => {
      let (text, lookup) = if topic == "mcp" {
        (
          "Call one MCP tool by its original server and tool names at a fixed layer.\nLayers: ws, node, global.\n",
          MCP_HELP,
        )
      } else {
        (
          "Call one LSP tool by method name (for example hover, diagnostics, or lsp_hover).\n",
          LSP_HELP,
        )
      };
      output.push_str(text);
      writeln!(output, "\nRun '{TARGETCALL} ls' to discover aliases; run").unwrap();
      writeln!(output, "'{TARGETCALL} {lookup}' for one tool's arguments.").unwrap();
    }
    _ => unreachable!(),
  }
  output
}
