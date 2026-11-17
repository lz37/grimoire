//! The read and call operations, and the catalog walks they answer from.
//!
//! None of these starts a server: each takes one claim on a running instance and
//! answers from it, so a name that is not running is an error and never a process.

use familiar_schema_ts::{ToolSchema, render_mcp_describe};
use rmcp::model::{
  CallToolRequest, CallToolRequestParams, CancelledNotificationParam, ClientRequest,
  ReadResourceRequestParams, RequestId, ServerResult,
};
use rmcp::service::{Peer, PeerRequestOptions, RequestHandle, RoleClient, ServiceError};
use serde_json::{Map, Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::{
  McpDescribeResult, McpResourceResult, McpServerResources, McpServerTools, McpToolSummary,
};
use vfs_core::{MCP_LIST, MCP_RESOURCES, Selector, select_items};

use super::content::{call_blocks, content_of, encode_failure, encoded, select_resource_text};
use super::process::{Active, Instance, Slot};
use super::{Absent, McpRuntime};
use crate::workspace::mcp::catalog::ResourceSnapshot;
use crate::workspace::mcp::config::McpServer;
use crate::workspace::mcp::tap::Tap;
use crate::workspace::mcp::{
  CallAnswer, McpWorkspace, REASON_MCP_CALL_FAILED, REASON_MCP_CATALOG_CHANGED,
  REASON_MCP_FRAME_UNAVAILABLE, REASON_MCP_IDLE_STOPPED, REASON_MCP_LIST_FAILED,
  REASON_MCP_NOT_LISTED, REASON_MCP_RESOURCE_FAILED, REASON_MCP_RESOURCES_FAILED,
  REASON_MCP_START_FAILED, REASON_MCP_STOPPED, REASON_MCP_UNKNOWN_TOOL, REASON_MCP_UNSUPPORTED,
  ResourceAnswer, client,
};

/// How many times one enumeration may restart because the upstream kept
/// invalidating its catalog. Beyond this the answer is returned without being
/// published, so a later describe cannot mistake it for current.
const LIST_ATTEMPTS: u32 = 3;

impl McpRuntime {
  /// Enumerate every selected server's catalog, requiring all of them to be
  /// running.
  ///
  /// One walk per server at a time: a catalog is one server's answer, and a second
  /// concurrent walk would only interleave two enumerations of the same list.
  pub async fn list(
    &self,
    workspace: &McpWorkspace,
    selected: &[&McpServer],
    selector: Option<&[String]>,
  ) -> Result<Vec<McpServerTools>, ProtocolError> {
    // Every selected server is claimed before the first walk starts, so a
    // server whose answer will be part of this result cannot be reclaimed
    // halfway through producing it.
    let mut claims = Vec::with_capacity(selected.len());
    for config in selected {
      claims.push((*config, self.enter(workspace, config)?));
    }
    let mut servers = Vec::with_capacity(claims.len());
    for (config, active) in claims {
      let _walk = active.instance().walk.lock().await;
      let tools = if selector.is_some() {
        active
          .instance()
          .catalog
          .snapshot()
          .ok_or_else(|| not_listed(workspace, config))?
      } else {
        enumerate(active.instance(), config).await?
      };
      let page = select_items(
        tools,
        selector.unwrap_or_default(),
        MCP_LIST,
        MCP_LIST.default_items as usize,
      )?;
      servers.push(McpServerTools {
        server: config.name.clone(),
        tools: page
          .items
          .into_iter()
          .map(|tool| tool_summary(&tool))
          .collect(),
        total: page.total,
        truncated: page.truncated,
        next_selector: page.next_selector,
      });
    }
    Ok(servers)
  }

  /// One tool's own JSON, from the catalog this server last enumerated.
  ///
  /// This does not enumerate: a server that was never listed, or whose
  /// `tools/list_changed` invalidated the catalog, answers `mcp_unavailable`
  /// rather than making this call a hidden `mcp.list`.
  pub async fn describe(
    &self,
    workspace: &McpWorkspace,
    config: &McpServer,
    name: &str,
  ) -> Result<McpDescribeResult, ProtocolError> {
    let active = self.enter(workspace, config)?;
    let instance = active.instance();
    let Some(tools) = instance.catalog.snapshot() else {
      return Err(not_listed(workspace, config));
    };
    let Some(tool) = tools
      .iter()
      .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
    else {
      return Err(unknown_tool(workspace, config, name, &tools));
    };
    let sdk = describe_sdk(&config.name, name, tool);
    Ok(McpDescribeResult {
      tool: tool.clone(),
      sdk,
    })
  }

  /// Run one tool and answer with the upstream's own result object.
  ///
  /// No catalog is consulted, so a tool the server added since the last list is
  /// callable. A tool-level `isError` result is a successful call: it is the
  /// upstream's answer, not a transport failure. Input-required and task results
  /// are not driven further; they are reported as unsupported upstream answers.
  ///
  /// The typed result decides that the call completed; the recorded frame decides
  /// what the caller sees, so a field this crate has never heard of — or an
  /// `content` member the server never wrote — reaches the caller exactly as the
  /// server sent it.
  pub async fn call(
    &self,
    workspace: &McpWorkspace,
    config: &McpServer,
    name: &str,
    arguments: Map<String, Value>,
  ) -> Result<CallAnswer, ProtocolError> {
    // The claim is held until the call settles, so a server with a call in
    // flight is never reclaimed and its caller always gets an answer.
    let active = self.enter(workspace, config)?;
    let instance = active.instance();
    let request = ClientRequest::CallToolRequest(CallToolRequest::new(
      CallToolRequestParams::new(name.to_string()).with_arguments(arguments),
    ));
    let handle = instance
      .peer
      .send_cancellable_request(request, PeerRequestOptions::no_options())
      .await
      .map_err(|error| client::service_failure(REASON_MCP_CALL_FAILED, &config.name, &error))?;
    // The SDK's own request id is this call's identity: the recorded answer is
    // looked up by it, never by the tool name or the arguments.
    let id = handle.id.clone();
    let reply = answer(&instance.peer, handle)
      .await
      .map_err(|error| client::service_failure(REASON_MCP_CALL_FAILED, &config.name, &error))?;
    match reply {
      ServerResult::CallToolResult(result) => {
        let result_frame = recorded_call(&instance.tap, &id, &config.name)?;
        Ok(CallAnswer {
          result: result_frame,
          blocks: call_blocks(&result),
        })
      }
      ServerResult::InputRequiredResult(_) => {
        Err(unsupported(workspace, config, name, "input_required"))
      }
      ServerResult::CreateTaskResult(_) => Err(unsupported(workspace, config, name, "task")),
      other => Err(unsupported(
        workspace,
        config,
        name,
        &format!("unrecognized answer {other:?}"),
      )),
    }
  }
}

fn describe_sdk(server: &str, name: &str, tool: &Value) -> String {
  let empty = json!({});
  let input_schema = tool.get("inputSchema").unwrap_or(&empty);
  render_mcp_describe(&ToolSchema {
    server,
    name,
    description: tool.get("description").and_then(Value::as_str),
    input_schema,
    output_schema: tool.get("outputSchema"),
  })
}

impl McpRuntime {
  /// One operation's claim on the running instance of one configured server, or
  /// why there is none.
  ///
  /// The claim is what keeps the idle ticker away: it increments the slot's
  /// in-flight count under the same lock the reclaimer decides with, and touches
  /// the idle clock both when it starts and when it ends.
  fn enter(&self, workspace: &McpWorkspace, config: &McpServer) -> Result<Active, ProtocolError> {
    match self.slot_for(workspace, &config.name)? {
      Some(slot) => {
        let absent = slot.absent();
        match Slot::enter(&slot) {
          Some(active) => Ok(active),
          None => Err(refusal(workspace, config, absent, slot.failure())),
        }
      }
      None => Err(stopped(workspace, config, Absent::Stopped)),
    }
  }
}

/// Walk every page of one server's catalog, publishing it only when the upstream
/// did not invalidate it while the walk was running.
///
/// The walk is the SDK's, and it is also the authority on which tools exist. The
/// recorded frames decide how each of those tools is spelled, so an unknown tool
/// field survives. A walk whose pages are not available is an explicit failure, not
/// a fall back to the SDK's normalized models.
async fn enumerate(instance: &Instance, config: &McpServer) -> Result<Vec<Value>, ProtocolError> {
  let mut attempt = 1;
  loop {
    let generation = instance.catalog.generation();
    let mark = instance.tap.mark();
    let listed = instance
      .peer
      .list_all_tools()
      .await
      .map_err(|error| client::service_failure(REASON_MCP_LIST_FAILED, &config.name, &error))?;
    let mut typed = Vec::with_capacity(listed.len());
    for tool in listed {
      typed.push(serde_json::to_value(tool).map_err(|error| encode_failure(&config.name, &error))?);
    }
    let tools = native(&instance.tap, mark, &typed, &config.name);
    // The pages were kept for this walk, so they are released whatever its
    // verdict: a walk that cannot build its answer retains nothing for a later
    // caller to mistake for its own.
    instance.tap.release_pages_since(mark);
    let tools = tools?;
    if instance.catalog.publish(generation, &tools) {
      return Ok(tools);
    }
    if attempt == LIST_ATTEMPTS {
      return Err(catalog_changed(&config.name));
    }
    // The catalog kept changing under the walk. Enumerating again is what makes
    // the answer describe the current generation; after the last attempt the
    // caller must ask for a fresh list rather than receive an unpublished one.
    attempt += 1;
  }
}

/// The server's own tool objects for one walk.
///
/// The walk decided which tools exist; the recorded pages decide how they are
/// spelled. When the two do not agree the frames this answer would be built from are
/// not available, and that is reported rather than quietly answered with the SDK's
/// normalized models.
fn native(
  tap: &Tap,
  mark: u64,
  typed: &[Value],
  server: &str,
) -> Result<Vec<Value>, ProtocolError> {
  let pages = tap.tool_pages_since(mark);
  let mut raw = Vec::with_capacity(typed.len());
  for page in pages {
    let Some(tools) = page.as_array() else {
      return Err(frame_unavailable(
        server,
        "a tools/list page the server sent carries no tools array",
      ));
    };
    raw.extend(tools.iter().cloned());
  }
  let agrees = raw.len() == typed.len()
    && raw.iter().zip(typed).all(|(raw, typed)| {
      let name = raw.get("name").and_then(Value::as_str);
      name.is_some() && name == typed.get("name").and_then(Value::as_str)
    });
  if agrees {
    Ok(raw)
  } else {
    Err(frame_unavailable(
      server,
      &format!(
        "the retained pages hold {} tools while the enumeration holds {}",
        raw.len(),
        typed.len()
      ),
    ))
  }
}

/// The server's own result object for one call, by the id the SDK sent it with.
fn recorded_call(tap: &Tap, id: &RequestId, server: &str) -> Result<Value, ProtocolError> {
  let key = serde_json::to_value(id).map_err(|error| {
    frame_unavailable(
      server,
      &format!("its request id cannot be encoded: {error}"),
    )
  })?;
  tap
    .call_result(&key)
    .ok_or_else(|| frame_unavailable(server, "the tools/call result is no longer retained"))
}

/// Await one request's answer, telling the upstream when the caller stops waiting.
async fn answer(
  peer: &Peer<RoleClient>,
  handle: RequestHandle<RoleClient>,
) -> Result<ServerResult, ServiceError> {
  let mut withdrawn = Withdrawn {
    peer: peer.clone(),
    id: Some(handle.id.clone()),
  };
  let reply = handle.await_response().await;
  withdrawn.disarm();
  reply
}

/// Tells the upstream that a request its caller stopped waiting for no longer
/// matters.
///
/// The SDK's request path arms the same notification for its own helpers; this makes
/// the promise hold for the id-carrying path as well, through the SDK's own
/// notification call rather than a hand-written frame.
struct Withdrawn {
  peer: Peer<RoleClient>,
  id: Option<RequestId>,
}

impl Withdrawn {
  fn disarm(&mut self) {
    self.id = None;
  }
}

impl Drop for Withdrawn {
  fn drop(&mut self) {
    let Some(id) = self.id.take() else {
      return;
    };
    let peer = self.peer.clone();
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
      runtime.spawn(async move {
        let _ = peer
          .notify_cancelled(CancelledNotificationParam::new(
            Some(id),
            Some("request abandoned by the caller".to_string()),
          ))
          .await;
      });
    }
  }
}

/// The refusal for one server that is not running.
///
/// A workspace scope has its own status surface — the workspace record reports
/// `degraded` — so its refusal stays exactly what it always was. The node scope
/// has no workspace to carry that, so the retained start failure travels with
/// the refusal and is what `mcp.list` reports for it.
fn refusal(
  workspace: &McpWorkspace,
  config: &McpServer,
  absent: Absent,
  failure: Option<ProtocolError>,
) -> ProtocolError {
  match (workspace.is_node(), failure) {
    (true, Some(failure)) => ProtocolError::new(
      ErrorCode::McpUnavailable,
      format!(
        "MCP server {} did not start: {}",
        config.name, failure.message
      ),
    )
    .with_data(workspace.error_data(&[
      ("reason", json!(REASON_MCP_START_FAILED)),
      ("server", json!(config.name)),
      (
        "error",
        serde_json::to_value(&failure).unwrap_or(Value::Null),
      ),
    ])),
    _ => stopped(workspace, config, absent),
  }
}

fn stopped(workspace: &McpWorkspace, config: &McpServer, absent: Absent) -> ProtocolError {
  match absent {
        Absent::Stopped => ProtocolError::new(
            ErrorCode::McpUnavailable,
            format!(
                "MCP server {} is not running in {}; mcp.list, mcp.describe and mcp.call never start one",
                config.name,
                workspace.described()
            ),
        )
        .with_data(workspace.error_data(&[
            ("reason", json!(REASON_MCP_STOPPED)),
            ("server", json!(config.name)),
        ])),
        // The server the caller addressed is the right one; it is only gone
        // because the node reclaimed it, and saying so is what tells the caller to
        // start it again instead of looking for a configuration mistake.
        Absent::IdleStopped => ProtocolError::new(
            ErrorCode::McpUnavailable,
            format!(
                "MCP server {} in {} was stopped after being idle for longer than the node's [mcp] idle_ms; run mcp.start to start it again",
                config.name,
                workspace.described()
            ),
        )
        .with_data(workspace.error_data(&[
            ("reason", json!(REASON_MCP_IDLE_STOPPED)),
            ("server", json!(config.name)),
        ])),
    }
}

fn not_listed(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnavailable,
    format!(
      "MCP server {} in {} has no current tool catalog; call mcp.list first",
      config.name,
      workspace.described()
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_MCP_NOT_LISTED)),
    ("server", json!(config.name)),
  ]))
}

fn resources_not_listed(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnavailable,
    format!(
      "MCP server {} in {} has no current resource catalog; call mcp.resources first",
      config.name,
      workspace.described()
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_MCP_NOT_LISTED)),
    ("server", json!(config.name)),
  ]))
}

fn catalog_changed(server: &str) -> ProtocolError {
  ProtocolError::new(
        ErrorCode::McpUnavailable,
        format!(
            "MCP server {server} kept changing its tool catalog while it was being listed; call mcp.list again"
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_CATALOG_CHANGED,
        "server": server,
    }))
}

fn unknown_tool(
  workspace: &McpWorkspace,
  config: &McpServer,
  name: &str,
  tools: &[Value],
) -> ProtocolError {
  let known: Vec<&str> = tools
    .iter()
    .filter_map(|tool| tool.get("name").and_then(Value::as_str))
    .collect();
  ProtocolError::new(
    ErrorCode::PathInvalid,
    format!(
      "MCP server {} in {} lists no tool named {name:?}",
      config.name,
      workspace.described()
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_MCP_UNKNOWN_TOOL)),
    ("server", json!(config.name)),
    ("tool", json!(name)),
    ("known", json!(known)),
  ]))
}

fn unsupported(
  workspace: &McpWorkspace,
  config: &McpServer,
  name: &str,
  kind: &str,
) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!(
      "MCP server {} in {} answered {name} with an unsupported {kind} result",
      config.name,
      workspace.described()
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_MCP_UNSUPPORTED)),
    ("server", json!(config.name)),
    ("tool", json!(name)),
    ("kind", json!(kind)),
  ]))
}

/// The server answered, but the frame the native shape would come from is gone.
///
/// This is the one honest answer when retention, not the server, is why the caller
/// cannot have the server's own JSON: an error that says so, never the SDK's
/// normalized model passed off as the server's.
fn frame_unavailable(server: &str, detail: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("MCP server {server} answered, but its own frame is not available: {detail}"),
  )
  .with_data(json!({
      "reason": REASON_MCP_FRAME_UNAVAILABLE,
      "server": server,
      "detail": detail,
  }))
}

impl McpRuntime {
  /// One selector page of every selected server's cached resources and templates.
  ///
  /// The node owns the complete upstream enumeration; a continuation selector
  /// addresses that snapshot and never an upstream pagination token. Templates
  /// appear only in the first batch. A server that is stopped, or that never
  /// declared the `resources` capability, is that entry's error: the other
  /// servers still answer. `mcp_unsupported` is the capability answer, never an
  /// empty list.
  pub async fn resources(
    &self,
    workspace: &McpWorkspace,
    selected: &[&McpServer],
    selector: Option<&[String]>,
  ) -> Result<Vec<McpServerResources>, ProtocolError> {
    let mut pages = Vec::with_capacity(selected.len());
    for config in selected {
      let page = match self.enter(workspace, config) {
        Ok(active) => resource_items(&active, workspace, config, selector).await,
        Err(error) => failed_page(config, error),
      };
      pages.push(page);
    }
    Ok(pages)
  }

  /// Read one resource of one running server.
  ///
  /// Text comes back as one page of what the server sent, paged by the caller's
  /// `max_bytes` budget with a `next_selector` for the rest. A multipart answer
  /// is paged as one document built from its text parts in response order, so a
  /// page can cross a part boundary. A binary part is projected as one
  /// placeholder line naming its type and size, never its base64 bytes: this
  /// protocol carries text, and a payload it cannot carry must not pretend to.
  pub async fn resource(
    &self,
    workspace: &McpWorkspace,
    config: &McpServer,
    uri: &str,
    selector: Option<&[String]>,
    max_bytes: usize,
  ) -> Result<ResourceAnswer, ProtocolError> {
    let active = self.enter(workspace, config)?;
    let instance = active.instance();
    if instance.resources.capability().is_none() {
      return Err(capability_unsupported(workspace, config));
    }
    let read = instance
      .peer
      .read_resource(ReadResourceRequestParams::new(uri.to_string()))
      .await
      .map_err(|error| client::service_failure(REASON_MCP_RESOURCE_FAILED, &config.name, &error))?;
    let mut contents = Vec::new();
    let mut blocks = Vec::new();
    for content in read.contents {
      if let Some((projected, block)) = content_of(content) {
        contents.push(projected);
        blocks.push(block);
      }
    }
    let mut result = McpResourceResult {
      server: config.name.clone(),
      contents,
      first_line: None,
      last_line: None,
      total_lines: None,
      truncated: false,
      next_selector: None,
    };
    let page = select_resource_text(&mut result, &blocks, selector, max_bytes)?;
    Ok(ResourceAnswer {
      result,
      blocks,
      page,
    })
  }
}

/// One server's selected resource items, or the reason it has none to give.
async fn resource_items(
  active: &Active,
  workspace: &McpWorkspace,
  config: &McpServer,
  selector: Option<&[String]>,
) -> McpServerResources {
  let instance = active.instance();
  if instance.resources.capability().is_none() {
    return failed_page(config, capability_unsupported(workspace, config));
  }
  let snapshot = match instance.resources.snapshot() {
    Some(snapshot) => snapshot,
    None if selector.is_some() => {
      return failed_page(config, resources_not_listed(workspace, config));
    }
    None => match enumerate_resources(instance, config).await {
      Ok(snapshot) => snapshot,
      Err(error) => return failed_page(config, error),
    },
  };
  let tokens = selector.unwrap_or_default();
  let page = match select_items(
    snapshot.resources,
    tokens,
    MCP_RESOURCES,
    MCP_RESOURCES.default_items as usize,
  ) {
    Ok(page) => page,
    Err(error) => return failed_page(config, error),
  };
  let first_batch = selector.is_none()
    || Selector::parse(tokens.iter().map(String::as_str), MCP_RESOURCES)
      .is_ok_and(|chosen| chosen.holds(1, page.total as u64));
  McpServerResources {
    server: config.name.clone(),
    resources: page.items,
    templates: if first_batch {
      snapshot.templates
    } else {
      Vec::new()
    },
    total: page.total,
    truncated: page.truncated,
    next_selector: page.next_selector,
    error: None,
  }
}

/// Walk every upstream page once, publishing the complete snapshot.
async fn enumerate_resources(
  instance: &Instance,
  config: &McpServer,
) -> Result<ResourceSnapshot, ProtocolError> {
  let mut attempt = 1;
  loop {
    let generation = instance.resources.generation();
    let resources = instance.peer.list_all_resources().await.map_err(|error| {
      client::service_failure(REASON_MCP_RESOURCES_FAILED, &config.name, &error)
    })?;
    let templates = instance
      .peer
      .list_all_resource_templates()
      .await
      .map_err(|error| {
        client::service_failure(REASON_MCP_RESOURCES_FAILED, &config.name, &error)
      })?;
    let snapshot = ResourceSnapshot {
      resources: encoded(&config.name, resources)?,
      templates: encoded(&config.name, templates)?,
    };
    if instance.resources.publish(generation, snapshot.clone()) || attempt == LIST_ATTEMPTS {
      return Ok(snapshot);
    }
    attempt += 1;
  }
}

/// One server's page with nothing in it but a reason.
fn failed_page(config: &McpServer, error: ProtocolError) -> McpServerResources {
  McpServerResources {
    server: config.name.clone(),
    resources: Vec::new(),
    templates: Vec::new(),
    total: 0,
    truncated: false,
    next_selector: None,
    error: Some(error),
  }
}

/// The discovery projection of one upstream tool object.
fn tool_summary(tool: &Value) -> McpToolSummary {
  McpToolSummary {
    name: tool
      .get("name")
      .and_then(Value::as_str)
      .unwrap_or_default()
      .to_string(),
    description: tool
      .get("description")
      .and_then(Value::as_str)
      .map(str::to_string),
  }
}

/// `mcp_unsupported` for a server that never declared the resources capability.
fn capability_unsupported(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnsupported,
    format!(
      "MCP server {} in {} does not declare the resources capability",
      config.name,
      workspace.described()
    ),
  )
  .with_data(workspace.error_data(&[
    ("reason", json!(REASON_MCP_UNSUPPORTED)),
    ("server", json!(config.name)),
    ("capability", json!("resources")),
  ]))
}

#[cfg(test)]
mod tests {
  use std::collections::BTreeMap;
  use std::path::PathBuf;

  use serde_json::json;

  use crate::workspace::Environment;
  use crate::workspace::mcp::{McpScope, McpServer, McpWorkspace};

  fn node_scope() -> McpWorkspace {
    McpWorkspace {
      scope: McpScope::Node,
      name: "node".to_string(),
      registration: 0,
      root: PathBuf::from("/"),
      servers: Vec::new(),
      environment: Environment::default(),
    }
  }

  fn server() -> McpServer {
    McpServer {
      name: "alpha".to_string(),
      enabled: true,
      command: "alpha".to_string(),
      args: Vec::new(),
      env: BTreeMap::new(),
      cwd: None,
    }
  }

  #[test]
  fn missing_input_schema_renders_unknown_without_mutating_the_tool() {
    let tool = json!({ "name": "echo", "description": "echoes its input" });
    let sdk = super::describe_sdk("alpha", "echo", &tool);
    assert!(sdk.contains("type Alpha_EchoArgs = unknown;"));
    assert!(sdk.contains("```json"));
    assert!(tool.get("inputSchema").is_none());
  }

  #[test]
  fn node_scope_catalog_errors_name_the_scope_and_never_a_workspace() {
    let workspace = node_scope();
    let server = server();
    for error in [
      super::unknown_tool(&workspace, &server, "missing", &[json!({ "name": "echo" })]),
      super::unsupported(&workspace, &server, "echo", "content"),
      super::capability_unsupported(&workspace, &server),
    ] {
      let data = error.data.expect("structured data");
      assert_eq!(data["scope"], "node", "{data}");
      assert!(
        data.get("workspace").is_none(),
        "a node failure names no workspace: {data}"
      );
      assert!(
        !error.message.contains("workspace \"node\""),
        "the message must not invent a workspace: {}",
        error.message
      );
    }
  }
}
