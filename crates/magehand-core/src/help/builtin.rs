use std::fmt::Write as _;

use serde::Serialize;

use super::json_document;
use crate::TOOLCALL;

const MCP_USAGE: &str = "mcp <layer> <server> <tool> [options]";
const LSP_USAGE: &str = "lsp <method> [options]";
const LS_USAGE: &str = "ls [--json]";
const MCP_HELP: &str = "help mcp <layer> <server> <tool>";
const LSP_HELP: &str = "help lsp <method>";
const INPUT_DESCRIPTION: &str = "Pass all arguments as one JSON object";
const JSON_DESCRIPTION: &str = "Print structured results as JSON";
const HELP_DESCRIPTION: &str = "Show this help";

#[derive(Serialize)]
struct ListedCommand {
  name: &'static str,
  description: &'static str,
}

const COMMANDS: [ListedCommand; 4] = [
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
}

fn usage_forms(forms: &[&str]) -> Vec<String> {
  forms
    .iter()
    .map(|form| format!("{TOOLCALL} {form}"))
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
    "Run {TOOLCALL} MCP and LSP tools from a shell using the capability granted to this shell."
  );
  let mut usage = usage_forms(&["<command> [options]", MCP_USAGE, LSP_USAGE]);
  if json {
    usage.push(format!("{TOOLCALL} {LS_USAGE}"));
    usage.push(format!("{TOOLCALL} help [command]"));
    return json_document(&BuiltinHelp {
      name: TOOLCALL,
      description: &description,
      usage: &usage,
      commands: Some(&COMMANDS),
      options: Some(&OPTIONS),
      layers: None,
    });
  }

  let mut output = usage_text(&usage);
  writeln!(output, "\n{description}\n\nCommands:").unwrap();
  for command in COMMANDS {
    writeln!(output, "  {}  {}", command.name, command.description).unwrap();
  }
  writeln!(output, "  <alias>  Call a listed command alias\n").unwrap();
  writeln!(output, "Run '{TOOLCALL} ls' to list available aliases.").unwrap();
  writeln!(
    output,
    "Run '{TOOLCALL} help <command>' or '<command> --help' for a command's arguments.\n"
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
  writeln!(
    output,
    "MCP aliases use 'mcp__<server>_<tool>' or 'mcp__<layer>__<server>_<tool>';"
  )
  .unwrap();
  writeln!(
    output,
    "short aliases resolve ws -> node -> global. Use '{TOOLCALL} mcp' for original names."
  )
  .unwrap();
  output
}

/// Renders help for a resolved builtin topic. The empty topic selects main help.
pub fn builtin(topic: &str, json: bool) -> String {
  let (description, forms): (&str, &[&str]) = match topic {
    "" => return main_help(json),
    "ls" => (
      "List available command aliases with their descriptions.",
      &[LS_USAGE],
    ),
    "help" => (
      "Show help for a command or builtin topic.",
      &["help [topic]", "help <alias>", MCP_HELP, LSP_HELP],
    ),
    "mcp" => (
      "Call an MCP tool by fixed layer and original server/tool names.",
      &[MCP_USAGE],
    ),
    "lsp" => ("Call an LSP tool by method name.", &[LSP_USAGE]),
    _ => unreachable!("unknown builtin help topic: {topic}"),
  };
  let mut usage = usage_forms(forms);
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
      layers: (topic == "mcp").then_some(["ws", "node", "global"]),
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
      "Show main help, builtin topic help (ls, help, mcp, lsp), or one command's\n",
      "schema-derived help. Add --json for a structured document.\n",
    )),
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
      writeln!(output, "\nRun '{TOOLCALL} ls' to discover aliases; run").unwrap();
      writeln!(output, "'{TOOLCALL} {lookup}' for one tool's arguments.").unwrap();
    }
    _ => unreachable!(),
  }
  output
}
