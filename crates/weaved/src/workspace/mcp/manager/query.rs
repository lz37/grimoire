//! The read and call operations, and the catalog walks they answer from.
//!
//! None of these starts a server: each takes one claim on a running instance and
//! answers from it, so a name that is not running is an error and never a process.

use std::collections::HashSet;
use std::sync::Arc;

use familiar_schema_ts::{ToolSchema, render_mcp_describe};
use rmcp::model::{
  CallToolRequest, CallToolRequestParams, CancelledNotificationParam, ClientRequest, Cursor,
  PaginatedRequestParams, ReadResourceRequest, ReadResourceRequestParams, RequestId, ServerResult,
};
use rmcp::service::{Peer, PeerRequestOptions, RequestHandle, RoleClient, ServiceError};
use serde_json::{Map, Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::{
  McpDescribeResult, McpResourceResult, McpServerResources, McpServerTools, McpToolSummary,
};
use sigil_protocol::rpc::reload::ReloadComponent;
use sigil_protocol::rpc::shared::ReadPage;
use vfs_core::{MCP_LIST, MCP_RESOURCE_TEXT, MCP_RESOURCES, MCP_TOOL_DESCRIBE, read_text_page};
use vfs_render::mcp::{
  AddressRow, CatalogServer, ListingServer, ResourceBody, ResourcePart, ToolRow, read_catalog,
  read_listing, read_resource,
};

use super::content::{PartBody, call_blocks, content_of, encoded};
use super::process::{Active, Instance, Slot};
use super::{Absent, McpRuntime};
use crate::workspace::mcp::catalog::{ResourceSnapshot, ToolSnapshot};
use crate::workspace::mcp::config::McpServer;
use crate::workspace::mcp::tap::Tap;
use crate::workspace::mcp::{
  CallAnswer, McpWorkspace, REASON_MCP_CALL_FAILED, REASON_MCP_CATALOG_CHANGED,
  REASON_MCP_FRAME_UNAVAILABLE, REASON_MCP_IDLE_STOPPED, REASON_MCP_LIST_FAILED,
  REASON_MCP_RESOURCE_FAILED, REASON_MCP_RESOURCES_FAILED, REASON_MCP_START_FAILED,
  REASON_MCP_STOPPED, REASON_MCP_UNKNOWN_TOOL, REASON_MCP_UNSUPPORTED, ResourceAnswer,
  ResourcePage, client,
};
use crate::workspace::usage::{Call, Kind, Resource};

/// Fail rather than return an unpublished catalog if every walk is invalidated.
const LIST_ATTEMPTS: u32 = 3;

impl McpRuntime {
  /// List every selected server's catalog, requiring all of them to be running,
  /// and page the one document their rows spell.
  ///
  /// One walk per server at a time: a catalog is one server's answer, and a second
  /// concurrent walk would only interleave two enumerations of the same list. A
  /// selector reuses the catalog this scope last published, so a second page reads
  /// the same rows the first one did. Nothing in the selector grammar tells a
  /// continuation from a first read, so a selector with no catalog to read
  /// enumerates exactly like an unselected list.
  pub async fn list(
    &self,
    workspace: &McpWorkspace,
    selected: &[&McpServer],
    selector: Option<&[String]>,
  ) -> Result<(Vec<McpServerTools>, ReadPage), ProtocolError> {
    // Every selected server is claimed before the first walk starts, so a
    // server whose answer will be part of this result cannot be reclaimed
    // halfway through producing it.
    let mut claims = Vec::with_capacity(selected.len());
    for config in selected {
      claims.push((*config, self.enter(workspace, config)?));
    }
    let mut catalogs = Vec::with_capacity(claims.len());
    for (config, active) in claims {
      let tools = tool_catalog(active.instance(), config, selector.is_none()).await?;
      catalogs.push((config, tools));
    }
    let mut required: Vec<Vec<_>> = catalogs
      .iter()
      .map(|(_, tools)| tools.iter().map(required_arguments).collect())
      .collect();
    let rows: Vec<Vec<ToolRow<'_>>> = catalogs
      .iter()
      .zip(&required)
      .map(|((_, tools), required)| {
        tools
          .iter()
          .zip(required)
          .map(|(tool, required)| tool_row(tool, required.as_deref().unwrap_or_default()))
          .collect()
      })
      .collect();
    let servers: Vec<CatalogServer<'_>> = catalogs
      .iter()
      .zip(&rows)
      .map(|((config, _), tools)| CatalogServer {
        server: &config.name,
        tools,
      })
      .collect();
    let page = read_catalog(servers, selector.unwrap_or_default(), MCP_LIST)
      .map_err(|error| error.protocol(&MCP_LIST.action))?;
    let tools = catalogs
      .iter()
      .zip(&page.rows)
      .zip(&mut required)
      .map(|(((config, tools), covered), required)| McpServerTools {
        server: config.name.clone(),
        tools: covered
          .iter()
          .map(|index| tool_summary(&tools[*index], required[*index].take()))
          .collect(),
        total: tools.len() as u32,
      })
      .collect();
    Ok((tools, ReadPage::from(page.page)))
  }

  /// Describe one tool without waiting on a refresh of a still-current catalog.
  pub async fn describe(
    &self,
    workspace: &McpWorkspace,
    config: &McpServer,
    name: &str,
    selector: Option<&[String]>,
  ) -> Result<McpDescribeResult, ProtocolError> {
    let active = self.enter(workspace, config)?;
    let instance = active.instance();
    let tools = match instance.catalog.snapshot() {
      Some(tools) => tools,
      None => tool_catalog(instance, config, false).await?,
    };
    let Some(tool) = tools
      .iter()
      .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
    else {
      return Err(unknown_tool(workspace, config, name, &tools));
    };
    // The document is schema-ts's own text; this only reads one page of it, so
    // the node and the host page the same bytes with the same driver.
    let sdk = describe_sdk(&config.name, name, tool);
    let page = read_text_page(&sdk, selector.unwrap_or_default(), MCP_TOOL_DESCRIBE)
      .map_err(|error| error.protocol(&MCP_TOOL_DESCRIBE.action))?;
    Ok(McpDescribeResult {
      tool: tool.clone(),
      page: ReadPage::from(page),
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
      .map_err(|error| {
        client::service_failure(
          REASON_MCP_CALL_FAILED,
          &config.name,
          instance.transport,
          &error,
        )
      })?;
    if instance.stateful
      && let Some(caller) = Call::get()
    {
      instance.dependents.retain(caller.agent.as_ref());
    }
    // The SDK's own request id is this call's identity: the recorded answer is
    // looked up by it, never by the tool name or the arguments.
    let id = handle.id.clone();
    let reply = answer(&instance.peer, handle).await.map_err(|error| {
      client::service_failure(
        REASON_MCP_CALL_FAILED,
        &config.name,
        instance.transport,
        &error,
      )
    })?;
    let typed = match reply {
      ServerResult::CallToolResult(result) => Some(result),
      // Match rmcp's metadata-only fallback while keeping the request id
      // needed to retrieve the original frame.
      ServerResult::CustomResult(custom)
        if custom.0.as_object().is_some_and(|fields| {
          fields.len() == 1 && fields.get("_meta").is_some_and(Value::is_object)
        }) =>
      {
        None
      }
      ServerResult::InputRequiredResult(_) => {
        return Err(unsupported(workspace, config, name, "input_required"));
      }
      ServerResult::CreateTaskResult(_) => {
        return Err(unsupported(workspace, config, name, "task"));
      }
      _ => return Err(unsupported(workspace, config, name, "unrecognized")),
    };
    let result = recorded_result(&instance.tap, &id, &config.name, "tools/call")?;
    Ok(CallAnswer {
      result,
      blocks: typed.as_ref().map_or_else(Vec::new, call_blocks),
    })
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
    if let Some(call) = Call::get() {
      call.claim(
        (!workspace.is_node()).then_some(workspace.name.as_str()),
        Resource::new(ReloadComponent::Mcp, Some(&config.name)),
        Kind::Active,
      )?;
    }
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

/// Follow opaque cursors under the caller's deadline instead of the SDK's
/// default page cap. A repeated cursor makes the upstream walk invalid.
async fn walk_pages<T, P, Fut>(
  list_page: impl Fn(Option<PaginatedRequestParams>) -> Fut,
  split: impl Fn(P) -> (Vec<T>, Option<Cursor>),
) -> Result<Vec<T>, ServiceError>
where
  Fut: Future<Output = Result<P, ServiceError>>,
{
  let (mut items, mut cursor) = split(list_page(Some(PaginatedRequestParams::default())).await?);
  let mut seen = HashSet::new();
  while let Some(next) = cursor {
    if !seen.insert(next.clone()) {
      return Err(ServiceError::UnexpectedResponse);
    }
    let params = PaginatedRequestParams::default().with_cursor(Some(next));
    let (page, next_cursor) = split(list_page(Some(params)).await?);
    items.extend(page);
    cursor = next_cursor;
  }
  Ok(items)
}

/// Only an explicit list without a selector forces a fresh walk.
///
/// The SDK decodes each page and is the authority on which tools exist. The
/// recorded frames decide how each tool is spelled, so unknown fields survive.
/// Missing frames cause an explicit failure, not a fallback to normalized models.
async fn tool_catalog(
  instance: &Instance,
  config: &McpServer,
  refresh: bool,
) -> Result<ToolSnapshot, ProtocolError> {
  let _walk = instance.walk.lock().await;
  // A concurrent list or cold describe may have published while we waited.
  if !refresh && let Some(tools) = instance.catalog.snapshot() {
    return Ok(tools);
  }
  let mut attempt = 1;
  loop {
    let generation = instance.catalog.generation();
    let mark = instance.tap.mark();
    let listed = walk_pages(
      |params| instance.peer.list_tools(params),
      |page| (page.tools, page.next_cursor),
    )
    .await
    .map_err(|error| {
      client::service_failure(
        REASON_MCP_LIST_FAILED,
        &config.name,
        instance.transport,
        &error,
      )
    })?;
    let pages = instance.tap.take_tool_pages_since(mark);
    let tools = native(pages, &listed, &config.name);
    if let Some(snapshot) = instance.catalog.publish(generation, tools?) {
      return Ok(snapshot);
    }
    if attempt == LIST_ATTEMPTS {
      return Err(catalog_changed(&config.name));
    }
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
  pages: Vec<Value>,
  typed: &[rmcp::model::Tool],
  server: &str,
) -> Result<Vec<Value>, ProtocolError> {
  let mut raw = Vec::with_capacity(typed.len());
  for page in pages {
    let Value::Array(tools) = page else {
      return Err(frame_unavailable(
        server,
        "a tools/list page the server sent carries no tools array",
      ));
    };
    raw.extend(tools);
  }
  let agrees = raw.len() == typed.len()
    && raw.iter().zip(typed).all(|(raw, typed)| {
      let name = raw.get("name").and_then(Value::as_str);
      name.is_some() && name == Some(typed.name.as_ref())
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

/// The server's own result object for one request, by the id the SDK sent it with.
fn recorded_result(
  tap: &Tap,
  id: &RequestId,
  server: &str,
  method: &str,
) -> Result<Value, ProtocolError> {
  let key = serde_json::to_value(id).map_err(|error| {
    frame_unavailable(
      server,
      &format!("its request id cannot be encoded: {error}"),
    )
  })?;
  tap.call_result(&key).ok_or_else(|| {
    frame_unavailable(
      server,
      &format!("the {method} result is no longer retained"),
    )
  })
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
/// Node entries have no workspace status surface. For remote entries retain
/// sanitized negotiation and authentication failures in either scope.
fn refusal(
  workspace: &McpWorkspace,
  config: &McpServer,
  absent: Absent,
  failure: Option<ProtocolError>,
) -> ProtocolError {
  let explain =
    workspace.is_node() || matches!(config.transport, crate::workspace::McpTransport::Network(_));
  match (explain, failure) {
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
                "MCP server {} is not running in {}; use reload with component mcp and this server name to start it",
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
                "MCP server {} in {} was stopped after being idle for longer than the node's [mcp] idle_ms; use reload with component mcp and this server name to start it again",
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

fn catalog_changed(server: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::McpUnavailable,
    format!("MCP server {server} kept changing its tool catalog; retry when it is stable"),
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
  /// One page of every selected server's resources and templates.
  ///
  /// The node owns the complete upstream enumeration; a selector addresses that
  /// snapshot and never an upstream pagination token. Nothing in the grammar
  /// tells a continuation from a first read, so a selector with no snapshot to
  /// read — a first listing, or one after `list_changed` — enumerates the same
  /// way an unselected listing does. Every server's rows are ordered by server
  /// and address before the window is taken, so one document covers all of them.
  /// A server that is stopped, or that never declared the `resources`
  /// capability, is listed after the table with its error: the other servers
  /// still answer. `mcp_unsupported` is the capability answer, never an empty
  /// list.
  pub async fn resources(
    &self,
    workspace: &McpWorkspace,
    selected: &[&McpServer],
    selector: Option<&[String]>,
  ) -> Result<(Vec<McpServerResources>, ReadPage), ProtocolError> {
    let mut facts: Vec<(&McpServer, Result<Arc<ResourceSnapshot>, ProtocolError>)> =
      Vec::with_capacity(selected.len());
    for config in selected {
      let listing = match self.enter(workspace, config) {
        Ok(active) => resource_items(&active, workspace, config).await,
        Err(error) => Err(error),
      };
      facts.push((config, listing));
    }
    let rows: Vec<(Vec<AddressRow<'_>>, Vec<AddressRow<'_>>)> = facts
      .iter()
      .map(|(_, listing)| match listing {
        Ok(listing) => (
          listing
            .resources
            .iter()
            .map(|row| address_row(row, false))
            .collect(),
          listing
            .templates
            .iter()
            .map(|row| address_row(row, true))
            .collect(),
        ),
        Err(_) => (Vec::new(), Vec::new()),
      })
      .collect();
    let servers: Vec<ListingServer<'_>> = facts
      .iter()
      .zip(&rows)
      .map(
        |((config, listing), (resources, templates))| ListingServer {
          server: &config.name,
          resources,
          templates,
          error: listing.as_ref().err().map(|error| error.message.as_str()),
        },
      )
      .collect();
    let page = read_listing(servers, selector.unwrap_or_default(), MCP_RESOURCES)
      .map_err(|error| error.protocol(&MCP_RESOURCES.action))?;
    let pages = facts
      .iter()
      .zip(&page.resources)
      .zip(&page.templates)
      .map(|(((config, listing), resources), templates)| {
        let (snapshot, error) = match listing {
          Ok(snapshot) => (Some(snapshot), None),
          Err(error) => (None, Some(error.clone())),
        };
        McpServerResources {
          server: config.name.clone(),
          resources: snapshot.map_or_else(Vec::new, |snapshot| {
            resources
              .iter()
              .map(|index| snapshot.resources[*index].clone())
              .collect()
          }),
          templates: snapshot.map_or_else(Vec::new, |snapshot| {
            templates
              .iter()
              .map(|index| snapshot.templates[*index].clone())
              .collect()
          }),
          total: snapshot.map_or(0, |snapshot| snapshot.resources.len() as u32),
          error,
        }
      })
      .collect();
    Ok((pages, ReadPage::from(page.page)))
  }

  /// Read one resource of one running server.
  ///
  /// The answer is one document built from the parts in response order — a text
  /// part's own bytes, and one placeholder line for a payload this protocol does
  /// not carry — read as a page of the shared line driver. A multipart answer is
  /// therefore one page that can cross a part boundary, and every part keeps its
  /// identity in `contents` whatever the page covered.
  pub async fn resource(
    &self,
    workspace: &McpWorkspace,
    config: &McpServer,
    uri: &str,
    selector: Option<&[String]>,
    program: bool,
  ) -> Result<ResourceAnswer, ProtocolError> {
    let active = self.enter(workspace, config)?;
    let instance = active.instance();
    if instance.resources.capability().is_none() {
      return Err(capability_unsupported(workspace, config));
    }
    let request = ClientRequest::ReadResourceRequest(ReadResourceRequest::new(
      ReadResourceRequestParams::new(uri.to_string()),
    ));
    let handle = instance
      .peer
      .send_cancellable_request(request, PeerRequestOptions::no_options())
      .await
      .map_err(|error| {
        client::service_failure(
          REASON_MCP_RESOURCE_FAILED,
          &config.name,
          instance.transport,
          &error,
        )
      })?;
    // The SDK's own request id is this read's identity: the recorded frame is
    // looked up by it, so the raw result and its contents stay the server's own.
    let id = handle.id.clone();
    let reply = answer(&instance.peer, handle).await.map_err(|error| {
      client::service_failure(
        REASON_MCP_RESOURCE_FAILED,
        &config.name,
        instance.transport,
        &error,
      )
    })?;
    let read = match reply {
      ServerResult::ReadResourceResult(result) => result,
      ServerResult::InputRequiredResult(_) => {
        return Err(unsupported(workspace, config, uri, "input_required"));
      }
      ServerResult::CreateTaskResult(_) => return Err(unsupported(workspace, config, uri, "task")),
      _ => return Err(unsupported(workspace, config, uri, "unrecognized")),
    };
    let raw = if program {
      Some(recorded_result(
        &instance.tap,
        &id,
        &config.name,
        "resources/read",
      )?)
    } else {
      None
    };
    let mut contents = Vec::new();
    let mut blocks = Vec::new();
    let mut bodies = Vec::new();
    for content in read.contents {
      if let Some((projected, block, body)) = content_of(content) {
        contents.push(projected);
        blocks.push(block);
        bodies.push(body);
      }
    }
    // The facts count the text the server sent, never the placeholder lines the
    // page had to invent for a payload it cannot carry.
    let bytes_seen = bodies
      .iter()
      .map(|body| match body {
        PartBody::Text(text) => text.len() as u64,
        PartBody::Binary { .. } => 0,
      })
      .sum();
    let page = {
      let parts = bodies
        .iter()
        .zip(&contents)
        .map(|(body, contents)| ResourcePart {
          mime: contents.mime_type.as_deref(),
          body: match body {
            PartBody::Text(text) => ResourceBody::Text(text),
            PartBody::Binary { base64_chars } => ResourceBody::Binary {
              base64_chars: *base64_chars,
            },
          },
        });
      read_resource(parts, selector.unwrap_or_default(), MCP_RESOURCE_TEXT)
        .map_err(|error| error.protocol(&MCP_RESOURCE_TEXT.action))?
    };
    let facts = ResourcePage {
      bytes_seen,
      bytes_kept: page.text.len() as u64,
      total_lines: page.total_lines,
      complete: !page.truncated,
    };
    Ok(ResourceAnswer {
      result: McpResourceResult {
        server: config.name.clone(),
        contents,
        page: ReadPage::from(page),
      },
      blocks,
      page: facts,
      raw,
    })
  }
}

/// One server's cached enumeration, or a fresh walk when it has none to give.
async fn resource_items(
  active: &Active,
  workspace: &McpWorkspace,
  config: &McpServer,
) -> Result<Arc<ResourceSnapshot>, ProtocolError> {
  let instance = active.instance();
  if instance.resources.capability().is_none() {
    return Err(capability_unsupported(workspace, config));
  }
  match instance.resources.snapshot() {
    Some(snapshot) => Ok(snapshot),
    // An invalidated snapshot is gone, so this is a listing that has to walk —
    // exactly what an unselected call does.
    None => enumerate_resources(instance, config).await,
  }
}

/// Walk every upstream page once, publishing the complete snapshot.
async fn enumerate_resources(
  instance: &Instance,
  config: &McpServer,
) -> Result<Arc<ResourceSnapshot>, ProtocolError> {
  let failure = |error| {
    client::service_failure(
      REASON_MCP_RESOURCES_FAILED,
      &config.name,
      instance.transport,
      &error,
    )
  };
  let mut attempt = 1;
  loop {
    let generation = instance.resources.generation();
    let resources = walk_pages(
      |params| instance.peer.list_resources(params),
      |page| (page.resources, page.next_cursor),
    )
    .await
    .map_err(failure)?;
    let templates = walk_pages(
      |params| instance.peer.list_resource_templates(params),
      |page| (page.resource_templates, page.next_cursor),
    )
    .await
    .map_err(failure)?;
    let snapshot = Arc::new(ResourceSnapshot {
      resources: encoded(&config.name, resources)?,
      templates: encoded(&config.name, templates)?,
    });
    let published = instance
      .resources
      .publish(generation, Arc::clone(&snapshot))
      .is_some();
    if published || attempt == LIST_ATTEMPTS {
      return Ok(snapshot);
    }
    attempt += 1;
  }
}

/// The discovery projection of one upstream tool object.
fn tool_summary(tool: &Value, required: Option<Vec<String>>) -> McpToolSummary {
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
    required,
  }
}

fn required_arguments(tool: &Value) -> Option<Vec<String>> {
  let schema = tool.get("inputSchema")?.as_object()?;
  if [
    "$ref",
    "$dynamicRef",
    "$recursiveRef",
    "allOf",
    "anyOf",
    "oneOf",
    "if",
    "not",
  ]
  .iter()
  .any(|key| schema.contains_key(*key))
  {
    return None;
  }
  let properties = schema.get("properties")?.as_object()?;
  let required = schema.get("required")?.as_array()?;
  if required.is_empty() {
    return None;
  }
  let mut names = Vec::with_capacity(required.len());
  for name in required {
    let name = name.as_str()?;
    if name.is_empty() || !properties.contains_key(name) {
      return None;
    }
    if !names.iter().any(|held| held == name) {
      names.push(name.to_owned());
    }
  }
  Some(names)
}

/// The layout projection of one upstream tool object.
fn tool_row<'a>(tool: &'a Value, required: &'a [String]) -> ToolRow<'a> {
  ToolRow {
    name: tool.get("name").and_then(Value::as_str).unwrap_or_default(),
    description: tool.get("description").and_then(Value::as_str),
    required,
  }
}

/// The layout projection of one upstream resource or template object.
///
/// The address is `uri` for a resource and `uriTemplate` for a template, which
/// is the field the caller copies into `mcp_res`. A row that names neither keeps
/// the empty address rather than a description of the object: this table exists
/// to be read, and the object itself is what `servers` carries.
fn address_row(row: &Value, template: bool) -> AddressRow<'_> {
  let field = if template { "uriTemplate" } else { "uri" };
  AddressRow {
    address: row.get(field).and_then(Value::as_str).unwrap_or_default(),
    name: row.get("name").and_then(Value::as_str),
    mime: row.get("mimeType").and_then(Value::as_str),
    description: row.get("description").and_then(Value::as_str),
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
      transport: crate::workspace::McpTransport::Stdio,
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
