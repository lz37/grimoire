use serde_json::{Value, json};

use super::*;

fn status(backend: &NodeBackend, name: &str) -> Value {
  let terminal = backend.execute(
    &request(
      "status",
      METHOD_WORKSPACE_STATUS,
      json!({"name": name}),
      5_000,
    ),
    &crate::observe::Watch::default(),
  );
  let Terminal::Ok(value) = terminal else {
    panic!("status: {terminal:?}")
  };
  value
}

#[tokio::test]
async fn status_repairs_each_family_without_starting_servers_or_exposing_config_values() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let root = temp_dir("rpc-watch-empty");
  let name = opened(&backend, &root).name;
  let marker = root.join("started");
  std::fs::write(
    root.join(".mcp.json"),
    json!({"mcpServers": {
      "a": {"command":"touch", "args":[marker], "env":{"KEY":"never-published"}},
      "b": {"command":"b"}
    }})
    .to_string(),
  )
  .unwrap();
  std::fs::write(root.join(".lsp.json"), "not-json").unwrap();
  let ws = status(&backend, &name);
  let changes = json!([
    {"family":"mcp", "kind":"added", "server":"a"},
    {"family":"mcp", "kind":"added", "server":"b"},
    {"family":"lsp", "kind":"invalid"}
  ]);
  assert_eq!(ws["pending_config"], changes);
  let target = json!({"workspace":name});
  let Terminal::Ok(mcp) = streamed(
    &backend,
    request("mcp", METHOD_MCP_LIST, target.clone(), 5_000),
  )
  .await
  else {
    panic!("list of empty applied scope")
  };
  assert_eq!(mcp["pending_config"], json!([changes[0], changes[1]]));
  assert_eq!(mcp["servers"], json!([]));
  let Terminal::Err(error) = streamed(
    &backend,
    request(
      "named",
      METHOD_MCP_LIST,
      json!({"workspace":name,"servers":["a"]}),
      5_000,
    ),
  )
  .await
  else {
    panic!("an unconfigured server is still unknown")
  };
  assert_eq!(error.data.unwrap()["pending_config"], json!([changes[0]]));
  let Terminal::Ok(lsp) =
    streamed(&backend, request("lsp", METHOD_LSP_STATUS, target, 5_000)).await
  else {
    panic!("status of empty applied scope")
  };
  assert_eq!(lsp["pending_config"], json!([changes[2]]));
  assert_eq!(lsp["servers"], json!([]));
  assert!(!marker.exists());
  std::fs::remove_file(root.join(".lsp.json")).unwrap();
  std::fs::remove_file(root.join(".mcp.json")).unwrap();
  assert!(status(&backend, &name).get("pending_config").is_none());
}

#[tokio::test]
async fn named_lsp_reload_applies_an_unstarted_disablement_but_leaves_its_sibling_pending() {
  let backend = NodeBackend::new(Arc::new(Shells::detect()));
  let root = lsp_project("rpc-watch-lsp", json!({"a":{}, "b":{}}));
  let name = opened(&backend, &root).name;
  let path = root.join(".lsp.json");
  std::fs::write(
    &path,
    r#"{"servers":{"a":{"disabled":true},"b":{"command":"other"}}}"#,
  )
  .unwrap();
  assert_eq!(
    status(&backend, &name)["pending_config"][0]["kind"],
    "disabled"
  );
  let target = json!({"workspace":name,"server":"a"});
  let result = streamed(
    &backend,
    request("reload", METHOD_LSP_RELOAD, target, 5_000),
  )
  .await;
  assert!(matches!(result, Terminal::Ok(_)), "{result:?}");
  assert_eq!(
    status(&backend, &name)["pending_config"],
    json!([{"family":"lsp", "kind":"modified", "server":"b"}])
  );
  std::fs::write(&path, r#"{"servers":{"b":{}}}"#).unwrap();
  assert!(status(&backend, &name).get("pending_config").is_none());
}
