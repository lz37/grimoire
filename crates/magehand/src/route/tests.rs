use serde_json::json;

use super::{Plan, Token, plan, token};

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
    token("--path"),
    Token::Flag {
      key: "path",
      inline: None,
    }
  );
  assert_eq!(
    token("--path=@file"),
    Token::Flag {
      key: "path",
      inline: Some("@file"),
    }
  );
  assert_eq!(
    token("--config.mode=a=b"),
    Token::Flag {
      key: "config.mode",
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
    token("---"),
    Token::Flag {
      key: "-",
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
      "toolcall",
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
      "toolcall",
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
    plan("toolcall", &args(&["lsp", "request", "--path", "@literal"])).unwrap(),
    Plan::Lsp {
      method: "request",
      json: false,
      help: false,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "toolcall",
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
fn routes_ls_and_help_topics_with_json() {
  assert_eq!(
    plan("toolcall", &args(&["--json", "ls", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "ls",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("toolcall", &args(&["ls", "--json"])).unwrap(),
    Plan::List {
      json: true,
      help: false,
      offset: 1,
    }
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "--json", "--help"])).unwrap(),
    Plan::Builtin {
      topic: "",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "mcp", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "mcp",
      json: true,
      help: true,
      offset: 3,
    }
  );
  assert_eq!(
    plan("toolcall", &args(&["--help", "--json"])).unwrap(),
    Plan::Builtin {
      topic: "",
      json: true,
      help: true,
      offset: 2,
    }
  );
  assert_eq!(
    plan(
      "toolcall",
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
    plan("toolcall", &args(&["help", "mcp__x", "--json"])).unwrap(),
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
    plan("toolcall", &args(&["ls", "foo"])).unwrap_err(),
    "ls: unexpected argument 'foo'; usage: toolcall ls [--json]"
  );
  assert_eq!(
    plan("toolcall", &args(&["mcp", "global", "--file"])).unwrap_err(),
    "mcp expects <layer> <server> <tool> before options; got '--file'"
  );
  assert_eq!(
    plan("toolcall", &args(&["mcp", "global", "server"])).unwrap_err(),
    "mcp expects <layer> <server> <tool>"
  );
  assert_eq!(
    plan("toolcall", &args(&["lsp", "-"])).unwrap_err(),
    "lsp expects <method> before options; got '-'"
  );
  assert_eq!(
    plan("toolcall", &args(&["lsp"])).unwrap_err(),
    "lsp expects <method>"
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "mcp", "ws", "s"])).unwrap_err(),
    "help mcp expects <layer> <server> <tool>"
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "lsp", "a", "b"])).unwrap_err(),
    "help lsp expects <method>"
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "ls", "extra"])).unwrap_err(),
    "unexpected argument 'extra' for 'toolcall help ls'"
  );
  assert_eq!(
    plan("toolcall", &args(&["help", "alias", "extra"])).unwrap_err(),
    "unexpected argument 'extra' after 'alias'"
  );
  assert_eq!(
    plan("toolcall", &args(&["--bogus"])).unwrap_err(),
    "unknown command '--bogus'; run 'toolcall help' for usage"
  );
  assert_eq!(
    plan("toolcall", &args(&["toolcall"])).unwrap_err(),
    "unknown command 'toolcall'; run 'toolcall help' for usage"
  );
}

#[test]
fn serializes_planned_shapes() {
  let argv = args(&["--json", "lsp_hover"]);
  let alias = plan("toolcall", &argv).unwrap();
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
  let mcp = plan("toolcall", &argv).unwrap();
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
}
