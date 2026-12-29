use serde_json::json;

use super::{Plan, Token, is_unix_alias, plan, token};

fn args(items: &[&str]) -> Vec<String> {
  items.iter().map(|item| (*item).to_string()).collect()
}

#[test]
fn classifies_option_tokens() {
  assert_eq!(token("--json"), Token::Json);
  assert_eq!(token("--help"), Token::Help);
  assert_eq!(token("-h"), Token::Help);
  assert_eq!(token("-j"), Token::Input);
  assert_eq!(token("--"), Token::Stop);
  assert_eq!(
    token("--file"),
    Token::Flag {
      key: "file",
      inline: None,
    }
  );
  assert_eq!(
    token("--file=x"),
    Token::Flag {
      key: "file",
      inline: Some("x"),
    }
  );
  assert_eq!(
    token("--file=a=b"),
    Token::Flag {
      key: "file",
      inline: Some("a=b"),
    }
  );
  assert_eq!(
    token("--=x"),
    Token::Flag {
      key: "",
      inline: Some("x"),
    }
  );
  assert_eq!(
    token("--a-b"),
    Token::Flag {
      key: "a-b",
      inline: None,
    }
  );
  for raw in ["-", "-x", "-j=x", "@file", "value", ""] {
    assert_eq!(token(raw), Token::Other, "{raw:?}");
  }
}

#[test]
fn routes_aliases_and_mcp_lsp_operands() {
  assert_eq!(
    plan("/tmp/bin/mcp__ws__s_t", &args(&["--path", "@x"])).unwrap(),
    Plan::Alias {
      name: "mcp__ws__s_t",
      json: false,
      help: false,
      offset: 0,
    }
  );
  assert_eq!(
    plan("/tmp/bin/", &args(&["ls", "--json"])).unwrap(),
    Plan::List {
      json: true,
      help: false,
      offset: 1,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["--json", "mcp__github_search", "--query", "x"])
    )
    .unwrap(),
    Plan::Alias {
      name: "mcp__github_search",
      json: true,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["mcp", "global", "server", "@tool", "extra"])
    )
    .unwrap(),
    Plan::Mcp {
      layer: "global",
      server: "server",
      tool: "@tool",
      json: false,
      help: false,
      offset: 4,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["lsp", "request", "--path", "@literal"])
    )
    .unwrap(),
    Plan::Lsp {
      method: "request",
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["mcp", "--json", "ws", "s", "t", "--help"])
    )
    .unwrap(),
    Plan::Mcp {
      layer: "ws",
      server: "s",
      tool: "t",
      json: true,
      help: false,
      offset: 5,
    }
  );
}

#[test]
fn routes_fixed_aliases_identically_as_targetcall() {
  for program in ["targetcall", "__targetcall", "tgtcl"] {
    assert_eq!(
      plan(program, &args(&["ls", "--json"])).unwrap(),
      Plan::List {
        json: true,
        help: false,
        offset: 1,
      }
    );
    assert_eq!(
      plan(program, &args(&["--json", "lsp", "request"])).unwrap(),
      Plan::Lsp {
        method: "request",
        json: true,
        help: false,
        offset: 3,
      }
    );
    assert_eq!(
      plan(program, &args(&["memory", "recall", "--layer", "global"])).unwrap(),
      Plan::Entry {
        family: "memory",
        verb: "recall",
        layer: Some("global"),
        json: false,
        help: false,
        offset: 4,
      }
    );
  }
  assert_eq!(
    plan("/tmp/bin/tgtcl", &args(&["ls"])).unwrap(),
    Plan::List {
      json: false,
      help: false,
      offset: 1,
    }
  );
  for name in ["targetcall", "__targetcall", "tgtcl"] {
    assert!(!is_unix_alias(name), "{name} is a fixed entry");
    assert_eq!(
      plan("targetcall", &args(&[name])).unwrap_err(),
      format!("unknown command '{name}'; run 'targetcall help' for usage")
    );
  }
  assert!(is_unix_alias("mcp__tg_t"));
}

#[test]
fn routes_builtin_family_verbs_and_layer_selector() {
  assert_eq!(
    plan("targetcall", &args(&["memory", "recall", "--path", "x"])).unwrap(),
    Plan::Entry {
      family: "memory",
      verb: "recall",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["--json", "ws", "info", "--layer", "ws:proj", "--query", "x"])
    )
    .unwrap(),
    Plan::Entry {
      family: "ws",
      verb: "info",
      layer: Some("ws:proj"),
      json: true,
      help: false,
      offset: 5,
    }
  );
  assert_eq!(
    plan(
      "__targetcall",
      &args(&["node", "info", "--layer=node:dev", "--path", "@x"])
    )
    .unwrap(),
    Plan::Entry {
      family: "node",
      verb: "info",
      layer: Some("node:dev"),
      json: false,
      help: false,
      offset: 3,
    }
  );
  assert_eq!(
    plan("tgtcl", &args(&["result", "read", "@file"])).unwrap(),
    Plan::Entry {
      family: "result",
      verb: "read",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  // The reserved selector only counts immediately after the verb; a later
  // `--layer` is ordinary business argv for the schema parser to reject.
  assert_eq!(
    plan(
      "targetcall",
      &args(&["memory", "recall", "--json", "--layer", "global"])
    )
    .unwrap(),
    Plan::Entry {
      family: "memory",
      verb: "recall",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["memory", "recall", "--help"])).unwrap(),
    Plan::Entry {
      family: "memory",
      verb: "recall",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["memory", "--help", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "memory",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["help", "memory", "recall", "--layer", "ws:a", "--json"])
    )
    .unwrap(),
    Plan::Entry {
      family: "memory",
      verb: "recall",
      layer: Some("ws:a"),
      json: true,
      help: true,
      offset: 6,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "memory"])).unwrap(),
    Plan::Builtin {
      topic: "memory",
      json: false,
      help: true,
      offset: 2,
    }
  );
  for family in [
    "result", "memory", "skill", "command", "host", "job", "node", "ws",
  ] {
    assert_eq!(
      plan("targetcall", &args(&[family, "list"])).unwrap(),
      Plan::Entry {
        family,
        verb: "list",
        layer: None,
        json: false,
        help: false,
        offset: 2,
      }
    );
  }
}

#[test]
fn routes_host_discovery_help_and_calls_without_a_layer() {
  assert_eq!(
    plan("targetcall", &args(&["host"])).unwrap(),
    Plan::Entry {
      family: "host",
      verb: "ls",
      layer: None,
      json: false,
      help: false,
      offset: 1,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["--json", "host"])).unwrap(),
    Plan::Entry {
      family: "host",
      verb: "ls",
      layer: None,
      json: true,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["host", "--json"])).unwrap(),
    Plan::Entry {
      family: "host",
      verb: "ls",
      layer: None,
      json: true,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["host", "ls"])).unwrap(),
    Plan::Entry {
      family: "host",
      verb: "ls",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["host", "todo_write", "-j", "@todos.json"])
    )
    .unwrap(),
    Plan::Entry {
      family: "host",
      verb: "todo_write",
      layer: None,
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["host", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "host",
      json: false,
      help: true,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["help", "host", "todo_write", "--json"])
    )
    .unwrap(),
    Plan::Entry {
      family: "host",
      verb: "todo_write",
      layer: None,
      json: true,
      help: true,
      offset: 4,
    }
  );
  for items in [
    &["host", "ls", "--layer", "ws:proj"][..],
    &["host", "todo_write", "--layer=node:dev"][..],
    &["host", "--layer", "global", "ls"][..],
    &["help", "host", "--layer", "ws:proj"][..],
    &["help", "host", "todo_write", "--layer", "global"][..],
  ] {
    assert_eq!(
      plan("targetcall", &args(items)).unwrap_err(),
      "--layer is not valid for host tools",
      "unexpected error for {items:?}"
    );
  }
}

#[test]
fn routes_reload_layer_operand_and_help() {
  assert_eq!(
    plan(
      "targetcall",
      &args(&[
        "--json",
        "reload",
        "ws",
        "--component",
        "lsp",
        "--server",
        "ts"
      ])
    )
    .unwrap(),
    Plan::Reload {
      layer: "ws",
      json: true,
      help: false,
      offset: 3,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["reload", "--json", "global", "--component", "mcp"])
    )
    .unwrap(),
    Plan::Reload {
      layer: "global",
      json: true,
      help: false,
      offset: 3,
    }
  );
  for program in ["targetcall", "__targetcall", "tgtcl"] {
    assert_eq!(
      plan(program, &args(&["reload", "node", "--help"])).unwrap(),
      Plan::Reload {
        layer: "node",
        json: false,
        help: false,
        offset: 2,
      }
    );
  }
  assert_eq!(
    plan("targetcall", &args(&["reload", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "reload",
      json: false,
      help: true,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["reload", "--json", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "reload",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "reload"])).unwrap(),
    Plan::Builtin {
      topic: "reload",
      json: false,
      help: true,
      offset: 2,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "reload", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "reload",
      json: true,
      help: true,
      offset: 3,
    }
  );
}

#[cfg(any(unix, windows))]
#[test]
fn host_calls_expose_an_explicit_input_marker_only_for_business_input() {
  use super::input_marker;
  let input = args(&["host", "todo_write", "-j", "@todos.json"]);
  let marker = input_marker("targetcall", &input).unwrap();
  assert_eq!(marker.index, 3);
  assert_eq!(marker.path, Some("todos.json"));
  assert!(marker.explicit);
  assert!(input_marker("targetcall", &args(&["host"])).is_none());
  assert!(
    input_marker(
      "targetcall",
      &args(&["host", "todo_write", "--help", "@missing"])
    )
    .is_none()
  );
  assert!(input_marker("targetcall", &args(&["host", "@missing"])).is_none());
  assert!(
    input_marker(
      "targetcall",
      &args(&["host", "ls", "--layer", "ws:x", "@missing"])
    )
    .is_none()
  );
  let reload = args(&["reload", "ws", "-j", "@reload.json"]);
  let marker = input_marker("targetcall", &reload).unwrap();
  assert_eq!(marker.index, 3);
  assert_eq!(marker.path, Some("reload.json"));
  assert!(marker.explicit);
  assert!(input_marker("targetcall", &args(&["reload", "ws", "--help", "@missing"])).is_none());
}

#[test]
fn routes_ls_and_help_topics_with_json() {
  assert_eq!(
    plan("targetcall", &args(&["--json", "ls", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "ls",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["ls", "--json"])).unwrap(),
    Plan::List {
      json: true,
      help: false,
      offset: 1,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "--json", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "mcp", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "mcp",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["--help", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "",
      json: true,
      help: true,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["help", "mcp", "ws", "s", "t", "--help", "--json"])
    )
    .unwrap(),
    Plan::Mcp {
      layer: "ws",
      server: "s",
      tool: "t",
      json: true,
      help: true,
      offset: 7,
    }
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "mcp__x", "--json"])).unwrap(),
    Plan::Alias {
      name: "mcp__x",
      json: true,
      help: true,
      offset: 3,
    }
  );
}

#[test]
fn reports_route_level_usage_errors() {
  assert_eq!(
    plan("targetcall", &args(&["ls", "foo"])).unwrap_err(),
    "ls: unexpected argument 'foo'; usage: targetcall ls [--json]"
  );
  assert_eq!(
    plan("targetcall", &args(&["mcp", "global", "--file"])).unwrap_err(),
    "mcp expects <layer> <server> <tool> before options; got '--file'"
  );
  assert_eq!(
    plan("targetcall", &args(&["mcp", "global", "server"])).unwrap_err(),
    "mcp expects <layer> <server> <tool>"
  );
  assert_eq!(
    plan("targetcall", &args(&["lsp", "-"])).unwrap_err(),
    "lsp expects <method> before options; got '-'"
  );
  assert_eq!(
    plan("targetcall", &args(&["lsp"])).unwrap_err(),
    "lsp expects <method>"
  );
  assert_eq!(
    plan("targetcall", &args(&["reload"])).unwrap_err(),
    "reload expects <layer>: ws, node, or global"
  );
  assert_eq!(
    plan("targetcall", &args(&["reload", "--component", "lsp"])).unwrap_err(),
    "reload expects <layer> before options; got '--component'"
  );
  assert_eq!(
    plan("targetcall", &args(&["reload", "-"])).unwrap_err(),
    "reload expects <layer> before options; got '-'"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "reload", "ws"])).unwrap_err(),
    "unexpected argument 'ws' for 'targetcall help reload'"
  );
  assert_eq!(
    plan(
      "targetcall",
      &args(&["help", "reload", "--layer", "global"])
    )
    .unwrap_err(),
    "--layer is not valid for 'help reload'"
  );
  assert_eq!(
    plan("targetcall", &args(&["memory"])).unwrap_err(),
    "memory expects <verb>"
  );
  assert_eq!(
    plan("targetcall", &args(&["memory", "--bogus"])).unwrap_err(),
    "memory expects <verb> before options; got '--bogus'"
  );
  assert_eq!(
    plan("targetcall", &args(&["memory", "recall", "--layer", "bad"])).unwrap_err(),
    "invalid --layer target 'bad' in '--layer'; expected global, ws:<workspace>, or node:<node>"
  );
  assert_eq!(
    plan("targetcall", &args(&["memory", "recall", "--layer"])).unwrap_err(),
    "--layer expects a target: global, ws:<workspace>, or node:<node>"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "memory", "recall", "extra"])).unwrap_err(),
    "help memory expects <verb>"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "ls", "--layer", "global"])).unwrap_err(),
    "--layer is not valid for 'help ls'"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "mcp", "ws", "s"])).unwrap_err(),
    "help mcp expects <layer> <server> <tool>"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "lsp", "a", "b"])).unwrap_err(),
    "help lsp expects <method>"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "ls", "extra"])).unwrap_err(),
    "unexpected argument 'extra' for 'targetcall help ls'"
  );
  assert_eq!(
    plan("targetcall", &args(&["help", "alias", "extra"])).unwrap_err(),
    "unexpected argument 'extra' after 'alias'"
  );
  assert_eq!(
    plan("targetcall", &args(&["--bogus"])).unwrap_err(),
    "unknown command '--bogus'; run 'targetcall help' for usage"
  );
  assert_eq!(
    plan("targetcall", &args(&["targetcall"])).unwrap_err(),
    "unknown command 'targetcall'; run 'targetcall help' for usage"
  );
}

#[test]
fn serializes_planned_shapes() {
  let argv = args(&["--json", "lsp_hover"]);
  let alias = plan("targetcall", &argv).unwrap();
  assert_eq!(
    serde_json::to_value(alias).unwrap(),
    json!({
      "kind": "alias",
      "name": "lsp_hover",
      "json": true,
      "help": false,
      "offset": 2
    })
  );
  let argv = args(&["mcp", "ws", "s", "t"]);
  let mcp = plan("targetcall", &argv).unwrap();
  assert_eq!(
    serde_json::to_value(mcp).unwrap(),
    json!({
      "kind": "mcp",
      "layer": "ws",
      "server": "s",
      "tool": "t",
      "json": false,
      "help": false,
      "offset": 4
    })
  );
  let argv = args(&["memory", "recall", "--layer", "ws:proj", "-j", "{}"]);
  let entry = plan("tgtcl", &argv).unwrap();
  assert_eq!(
    serde_json::to_value(entry).unwrap(),
    json!({
      "kind": "entry",
      "family": "memory",
      "verb": "recall",
      "layer": "ws:proj",
      "json": false,
      "help": false,
      "offset": 4
    })
  );
  let argv = args(&["reload", "ws", "--component", "lsp"]);
  let reload = plan("targetcall", &argv).unwrap();
  assert_eq!(
    serde_json::to_value(reload).unwrap(),
    json!({
      "kind": "reload",
      "layer": "ws",
      "json": false,
      "help": false,
      "offset": 2
    })
  );
  let argv = args(&["result", "read"]);
  let entry = plan("__targetcall", &argv).unwrap();
  assert_eq!(
    serde_json::to_value(entry).unwrap(),
    json!({
      "kind": "entry",
      "family": "result",
      "verb": "read",
      "json": false,
      "help": false,
      "offset": 2
    })
  );
}
