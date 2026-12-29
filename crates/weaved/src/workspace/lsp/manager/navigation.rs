//! Diagnostics and navigation request handling and projection.
//!
//! This is the conversion side of the LSP manager: decoding one read request,
//! handing it to the runtime, converting server coordinates into the document's
//! characters, and rendering one bounded page plus optional unpaged program
//! data. The runtime leases, server pool and document versions live in the
//! parent module and are only reached through its methods.
//!
//! `lsp.diagnostics` and the navigation methods live on the streaming side
//! because they need the request's relative `deadline_ms` and the `stop` latch:
//! a withdrawn request stops waiting at once, and the deadline answers
//! `timeout` rather than letting a longer `wait_ms` hold the call.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::ser::{Serialize, SerializeSeq, SerializeStruct, Serializer};
use serde_json::Value;
use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::lsp::{
  LspDiagnosticFacts, LspDiagnosticsParams, LspDiagnosticsResult, LspHoverResult, LspLocation,
  LspLocationsResult, LspPositionParams, LspRange, LspServerHover, LspServerLocations,
};
use vfs_core::{
  LSP_DEFINITION, LSP_DIAGNOSTICS, LSP_HOVER, LSP_IMPLEMENTATION, LSP_REFERENCES,
  LSP_TYPE_DEFINITION,
};
use vfs_render::lsp::{ServerHover, ServerLocations, read_hover, read_locations};

use super::{LspRuntime, ServerAnswer, configured, encode_navigation, file_path, page, target};
use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::fs::path;
use crate::workspace::Registry;
use crate::workspace::lsp::server::Navigation;
use crate::workspace::lsp::{file_uri, position};

/// One `lsp.diagnostics` request, answered without events.
///
/// It lives on the streaming side because it needs the two controls only a stream
/// receives: the request's relative `deadline_ms`, which bounds the whole call — the
/// cold start, the version queue and every server's wait — and the `stop` latch,
/// which ends the call when the sigil withdraws it. `wait_ms` only bounds one
/// server's wait *inside* that budget, so a caller that asked for a long wait under
/// a short deadline is answered `timeout` at the deadline rather than held until the
/// wait expires.
pub fn diagnostics(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(async move { answer(task, &registry, &services).await })
}

async fn answer(task: StreamTask, registry: &Registry, services: &LspRuntime) -> Terminal {
  let StreamTask {
    request,
    out: _out,
    stop,
    ..
  } = task;
  let params: LspDiagnosticsParams = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  // A request withdrawn before this task started must not start a server or
  // queue a document version: the loop that withdrew it already answered
  // `cancelled`, and a version queued for nobody would only age a receipt.
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }
  let deadline = Duration::from_millis(request.deadline_ms);
  tokio::select! {
      biased;
      // The loop already answered `cancelled`; this task only drops its waiters.
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      // The answer is decided at the deadline: the waits that were still pending
      // are dropped with the future, so no receiver outlives this call.
      () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
      outcome = query(&params, registry, services) => match outcome {
          Ok(result) => encode(Ok::<_, ProtocolError>(result)),
          Err(error) => Terminal::Err(error),
      },
  }
}

async fn query(
  params: &LspDiagnosticsParams,
  registry: &Registry,
  services: &LspRuntime,
) -> Result<LspDiagnosticsResult, ProtocolError> {
  let wait = Duration::from_millis(
    params
      .wait_ms
      .unwrap_or(super::DEFAULT_WAIT_MS)
      .min(super::MAX_WAIT_MS),
  );
  let (workspace, path) = target(params.workspace.as_deref(), &params.path, registry)?;
  let _implicit_activity = if params.workspace.is_none() {
    let activity = registry.begin_work_for(&workspace, None)?;
    if let Some(call) = crate::workspace::usage::Call::get() {
      call.pin_workspace(&workspace)?;
    }
    activity
  } else {
    None
  };
  let root = registry.root(&workspace)?;
  let servers = configured(registry, &workspace, &path, params.server.as_deref())?;
  let environment = registry.environment(&workspace)?;
  let pinned = params.version.is_some();
  let want_facts = params.facts.unwrap_or(false) && !pinned;
  let mut answer = services
    .diagnostics(
      &workspace,
      &root,
      &servers,
      &environment,
      &path,
      params.version,
      wait,
    )
    .await?;
  // The complete unpaged rows, before any selector, folding or public
  // projection. Program data keeps each server's original diagnostics — the
  // UTF-16 start/end range and every non-rendered field — while the page below
  // rewrites the shared values into the bounded character columns it displays.
  // A failed server keeps its place with its error; a fitting answer with one
  // failure is partial, and an over-budget one is limit without a truncated
  // value.
  let program = super::program::produce_measured(
    params.program_bytes,
    answer.servers.iter().any(|server| server.error.is_some()),
    &ProgramDiagnostics {
      version: answer.version,
      servers: &answer.servers,
    },
    || {
      serde_json::to_value(ProgramDiagnostics {
        version: answer.version,
        servers: &answer.servers,
      })
      .expect("diagnostics program data serializes")
    },
  );
  // A version-pinned answer is a mutation's own raw advisory and keeps its exact
  // payload. A public read projects each diagnostic to the bounded fields its
  // page displays, converting start positions from UTF-16 units to 1-based
  // character columns against the exact snapshot queued for this version. The
  // renderer adds one to the zero-based values it reads, so the projected range
  // stores the converted zero-based character offset.
  if !pinned {
    let mut starts = Vec::new();
    for (server, section) in answer.servers.iter_mut().enumerate() {
      for (diagnostic, value) in section.diagnostics.iter_mut().enumerate() {
        if let Some((line, character)) = diagnostic_start(value) {
          starts.push(DiagnosticStart {
            server,
            diagnostic,
            line,
            character,
            column: character.saturating_add(1),
          });
        } else {
          *value = project_diagnostic(value, None);
        }
      }
    }
    convert_starts(answer.snapshot.take().as_deref(), &mut starts);
    for start in starts {
      let value = &answer.servers[start.server].diagnostics[start.diagnostic];
      let projected = project_diagnostic(value, Some((start.line, start.column)));
      answer.servers[start.server].diagnostics[start.diagnostic] = projected;
    }
  }
  let selector = params.selector.as_deref().unwrap_or_default();
  // Pinned diagnostic facts identify the document; public reads name the copyable path.
  let display = if pinned {
    path::display(&path)
  } else {
    path::model(&path, params.workspace.as_deref().map(|_| root.as_path()))
  };
  // Every server keeps a section, and one that failed states its own error
  // there: the document is the answer, so no server's answer is dropped and
  // none is paged a second time.
  let rows: Vec<vfs_render::lsp::ServerDiagnostics<'_>> = answer
    .servers
    .iter()
    .map(|server| vfs_render::lsp::ServerDiagnostics {
      server: &server.server,
      error: server.error.as_ref(),
      diagnostics: &server.diagnostics,
    })
    .collect();
  let capability = LSP_DIAGNOSTICS;
  let selected = vfs_render::lsp::read_diagnostics(&rows, selector, capability.clone(), want_facts)
    .map_err(|error| error.protocol(&capability.action))?;
  let selected_servers = if want_facts {
    answer
      .servers
      .iter()
      .zip(&selected.sections)
      .filter_map(|(server, section)| {
        let diagnostics = section
          .rows
          .iter()
          .filter_map(|&row| server.diagnostics.get(row).map(diagnostic_fact))
          .collect::<Vec<_>>();
        let error = if section.error {
          server.error.clone()
        } else {
          None
        };
        if diagnostics.is_empty() && error.is_none() {
          return None;
        }
        Some(LspDiagnosticFacts {
          server: server.server.clone(),
          diagnostics,
          error,
        })
      })
      .collect()
  } else {
    Vec::new()
  };
  let page = page::read(Ok(selected.page), capability.action.as_ref())?;
  // A caller that pinned a version asked about one write's bytes — a mutation's
  // own receipts — so it also gets every server's raw answer as facts. Otherwise
  // `facts: true` carries only the converted bounded rows and failure lines this
  // page completely served; the public read without either carries the page
  // alone.
  let servers = if pinned {
    Some(
      answer
        .servers
        .into_iter()
        .map(|server| LspDiagnosticFacts {
          server: server.server,
          diagnostics: server.diagnostics,
          error: server.error,
        })
        .collect(),
    )
  } else if want_facts {
    Some(selected_servers)
  } else {
    None
  };
  Ok(LspDiagnosticsResult {
    workspace,
    path: display,
    version: answer.version,
    page,
    servers,
    program,
  })
}

/// One `lsp.definition` request.
pub fn definition(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::Definition))
}

/// One `lsp.references` request.
pub fn references(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::References))
}

/// One `lsp.implementation` request.
pub fn implementation(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(
    task,
    registry,
    services,
    Navigation::Implementation,
  ))
}

/// One `lsp.type_definition` request.
pub fn type_definition(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(
    task,
    registry,
    services,
    Navigation::TypeDefinition,
  ))
}

/// One `lsp.hover` request.
pub fn hover(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(navigation(task, registry, services, Navigation::Hover))
}

/// One navigation request: decode, bound it by the caller's deadline, answer.
///
/// It lives on the streaming side for the same reason `lsp.diagnostics` does — the
/// relative deadline and the stop latch — and answers without events.
pub async fn navigation(
  task: StreamTask,
  registry: Arc<Registry>,
  services: Arc<LspRuntime>,
  which: Navigation,
) -> Terminal {
  let StreamTask {
    request,
    out: _out,
    stop,
    ..
  } = task;
  let params: LspPositionParams = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }
  let budget = Duration::from_millis(request.deadline_ms.max(1));
  tokio::select! {
      biased;
      // The loop already answered `cancelled`; this task only stops.
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      () = tokio::time::sleep(budget) => Terminal::Err(deadline_error(budget)),
      outcome = asked(&params, &registry, &services, which, budget) => match outcome {
          Ok(result) => encode(Ok::<_, ProtocolError>(result)),
          Err(error) => Terminal::Err(error),
      },
  }
}

/// Resolve the document, convert the position, and project every answer.
async fn asked(
  params: &LspPositionParams,
  registry: &Registry,
  services: &LspRuntime,
  which: Navigation,
  budget: Duration,
) -> Result<serde_json::Value, ProtocolError> {
  let (workspace, path) = target(Some(&params.workspace), &params.path, registry)?;
  let root = registry.root(&workspace)?;
  let environment = registry.environment(&workspace)?;
  // No server configured for the file is the same `lsp_unavailable` a query
  // answers; servers that are merely not running are a silent empty answer.
  let servers = configured(registry, &workspace, &path, params.server.as_deref())?;
  let uri = file_uri(&path)?;
  // The caller counts characters and may name the token by symbol; the server
  // counts UTF-16 code units at a position. The document is the only thing that
  // knows how both differ.
  let column =
    position::resolve_column(&path, params.line, params.column, params.symbol.as_deref())?;
  let position = position::to_utf16(&path, params.line, column)?;
  let extra = match which {
    Navigation::References => serde_json::json!({
        "context": { "includeDeclaration": params.include_declaration.unwrap_or(true) },
    }),
    Navigation::Definition
    | Navigation::Hover
    | Navigation::Implementation
    | Navigation::TypeDefinition => serde_json::json!({}),
  };
  let answers = services
    .navigation(
      &workspace,
      &root,
      &servers,
      &environment,
      &uri,
      position,
      which,
      extra,
      budget,
    )
    .await?;
  // Every navigation call names a workspace, so the document and every location
  // it points at are spelled relative to that root; a path beside the root keeps
  // its absolute spelling. The canonical paths are what positions are converted
  // against and what the server was asked about.
  let model = path::model(&path, Some(&root));
  let mut files = position::Files::new();
  let selector = params.selector.as_deref().unwrap_or_default();
  let failed = answers.iter().any(|answer| answer.error.is_some());
  let value = match which {
    Navigation::Definition
    | Navigation::References
    | Navigation::Implementation
    | Navigation::TypeDefinition => {
      let capability = match which {
        Navigation::Definition => LSP_DEFINITION,
        Navigation::References => LSP_REFERENCES,
        Navigation::Implementation => LSP_IMPLEMENTATION,
        Navigation::TypeDefinition => LSP_TYPE_DEFINITION,
        Navigation::Hover => unreachable!("hover is not a location answer"),
      };
      // Each server's locations are projected once and lent to the document, so
      // the renderer reads the same facts the answer holds.
      let projected: Vec<Vec<LspLocation>> = answers
        .iter()
        .map(|answer| {
          answer
            .value
            .as_ref()
            .map(|value| locations(&mut files, &root, value))
            .unwrap_or_default()
        })
        .collect();
      let program = super::program::produce(params.program_bytes, failed, || {
        serde_json::json!({
            "servers": answers
                .iter()
                .zip(&projected)
                .map(|(answer, locations)| {
                  let mut entry = serde_json::json!({
                      "server": &answer.server,
                      "locations": locations,
                  });
                  if let Some(error) = &answer.error {
                    entry["error"] = serde_json::json!(error);
                  }
                  entry
                })
                .collect::<Vec<_>>(),
        })
      });
      let rows: Vec<ServerLocations<'_>> = answers
        .iter()
        .zip(&projected)
        .map(|(answer, locations)| ServerLocations {
          server: &answer.server,
          error: answer.error.as_ref(),
          locations,
        })
        .collect();
      let selected = read_locations(
        &rows,
        selector,
        capability.clone(),
        params.facts.unwrap_or(false),
      )
      .map_err(|error| error.protocol(&capability.action))?;
      let servers = params.facts.unwrap_or(false).then(|| {
        answers
          .iter()
          .zip(&projected)
          .zip(&selected.sections)
          .filter_map(|((answer, locations), section)| {
            let locations = section
              .rows
              .iter()
              .filter_map(|&row| locations.get(row).cloned())
              .collect::<Vec<_>>();
            let error = if section.error {
              answer.error.clone()
            } else {
              None
            };
            if locations.is_empty() && error.is_none() {
              return None;
            }
            Some(LspServerLocations {
              server: answer.server.clone(),
              locations,
              error,
            })
          })
          .collect()
      });
      encode_navigation(LspLocationsResult {
        workspace,
        path: model,
        page: page::read(Ok(selected.page), capability.action.as_ref())?,
        servers,
        program,
      })?
    }
    Navigation::Hover => {
      // Hover text is the server's own prose or Markdown: it is supplied line
      // for line, with the span the server attributed it to.
      let projected: Vec<(String, Option<LspRange>)> = answers
        .iter()
        .map(|answer| match &answer.value {
          Some(value) => hovered(&mut files, &path, value),
          None => (String::new(), None),
        })
        .collect();
      let program = super::program::produce(params.program_bytes, failed, || {
        serde_json::json!({
            "servers": answers
                .iter()
                .zip(&projected)
                .map(|(answer, (contents, range))| {
                  let mut entry = serde_json::json!({
                      "server": &answer.server,
                      "contents": contents,
                  });
                  if let Some(range) = range {
                    entry["range"] = serde_json::json!(range);
                  }
                  if let Some(error) = &answer.error {
                    entry["error"] = serde_json::json!(error);
                  }
                  entry
                })
                .collect::<Vec<_>>(),
        })
      });
      let rows: Vec<ServerHover<'_>> = answers
        .iter()
        .zip(&projected)
        .map(|(answer, (contents, range))| ServerHover {
          server: &answer.server,
          error: answer.error.as_ref(),
          contents,
          range: *range,
        })
        .collect();
      let capability = LSP_HOVER;
      let selected = read_hover(
        &rows,
        &model,
        selector,
        capability.clone(),
        params.facts.unwrap_or(false),
      )
      .map_err(|error| error.protocol(&capability.action))?;
      let servers = params.facts.unwrap_or(false).then(|| {
        answers
          .iter()
          .zip(&projected)
          .zip(&selected.sections)
          .filter_map(|((answer, (contents, range)), section)| {
            let error = if section.error {
              answer.error.clone()
            } else {
              None
            };
            if !section.whole && error.is_none() {
              return None;
            }
            Some(LspServerHover {
              server: answer.server.clone(),
              contents: if section.whole {
                contents.clone()
              } else {
                String::new()
              },
              range: if section.whole { *range } else { None },
              error,
            })
          })
          .collect()
      });
      encode_navigation(LspHoverResult {
        workspace,
        path: model,
        page: page::read(Ok(selected.page), capability.action.as_ref())?,
        servers,
        program,
      })?
    }
  };
  Ok(value)
}

/// One server's definition or references answer, projected into field triples.
///
/// A server may answer `null`, one `Location`, one `LocationLink`, or an array of
/// either. A location that is not a `file:` URI has no path to report and is
/// dropped: this protocol reports files, not opaque addresses. Each path is
/// projected against the workspace root the call was made through, so a hit
/// inside the workspace is the spelling that same target's `read` takes; a target
/// beside the root keeps its absolute spelling. Positions are converted against
/// the canonical path, never against the spelling the answer shows.
fn locations(files: &mut position::Files, root: &Path, value: &Value) -> Vec<LspLocation> {
  let entries: Vec<&Value> = match value {
    Value::Null => Vec::new(),
    Value::Array(items) => items.iter().collect(),
    other => vec![other],
  };
  let mut out = Vec::with_capacity(entries.len());
  for entry in entries {
    // `Location` names `uri`; `LocationLink` names `targetUri` and gives the
    // selection inside the target, which is the position a caller jumps to.
    let (uri, range) = if let Some(uri) = entry.get("uri") {
      (uri, entry.get("range"))
    } else if let Some(uri) = entry.get("targetUri") {
      (
        uri,
        entry
          .get("targetSelectionRange")
          .or_else(|| entry.get("targetRange")),
      )
    } else {
      continue;
    };
    let Some(uri) = uri.as_str() else { continue };
    let Some(target) = file_path(uri) else {
      continue;
    };
    let Some(start) = range.and_then(|range| range.get("start")) else {
      continue;
    };
    let (Some(line), Some(character)) = (
      start.get("line").and_then(Value::as_u64),
      start.get("character").and_then(Value::as_u64),
    ) else {
      continue;
    };
    let point = files.point(&target, line as u32 + 1, character as u32);
    out.push(LspLocation {
      path: path::model(&target, Some(root)),
      line: point.line,
      column: point.column,
    });
  }
  out
}

/// Borrowed program-data view of every server's raw diagnostics.
struct ProgramDiagnostics<'a> {
  version: u64,
  servers: &'a [ServerAnswer],
}

impl Serialize for ProgramDiagnostics<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut root = serializer.serialize_struct("ProgramDiagnostics", 2)?;
    root.serialize_field("version", &self.version)?;
    root.serialize_field("servers", &ProgramDiagnosticServers(self.servers))?;
    root.end()
  }
}

struct ProgramDiagnosticServers<'a>(&'a [ServerAnswer]);

impl Serialize for ProgramDiagnosticServers<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
    for server in self.0 {
      seq.serialize_element(&ProgramDiagnosticServer(server))?;
    }
    seq.end()
  }
}

struct ProgramDiagnosticServer<'a>(&'a ServerAnswer);

impl Serialize for ProgramDiagnosticServer<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let server = self.0;
    let mut fields = serializer.serialize_struct(
      "ProgramDiagnosticServer",
      2 + usize::from(server.error.is_some()),
    )?;
    fields.serialize_field("server", &server.server)?;
    fields.serialize_field("diagnostics", &server.diagnostics)?;
    if let Some(error) = &server.error {
      fields.serialize_field("error", error)?;
    }
    fields.end()
  }
}

/// The diagnostic start offset one unpinned diagnostic names, clamped to `u32`.
fn diagnostic_start(diagnostic: &Value) -> Option<(u32, u32)> {
  let start = diagnostic.get("range")?.get("start")?;
  let line = u32::try_from(start.get("line")?.as_u64()?).unwrap_or(u32::MAX);
  let character = u32::try_from(start.get("character")?.as_u64()?).unwrap_or(u32::MAX);
  Some((line, character))
}

/// One unpinned diagnostic's requested start offset, indexed back into its answer.
struct DiagnosticStart {
  server: usize,
  diagnostic: usize,
  line: u32,
  character: u32,
  /// The converted 1-based character column, or the server offset fallback.
  column: u32,
}

/// The zero-based snapshot line a diagnostic line addresses.
fn snapshot_line(line: u32) -> usize {
  usize::try_from(line.saturating_add(1).saturating_sub(1)).unwrap_or(usize::MAX)
}

/// Convert every requested start against one exact snapshot in sorted order.
///
/// Starts are grouped by line and walked once per line, so a long line is not
/// rescanned for each diagnostic and no line vector is allocated for the whole
/// snapshot. A line the snapshot lacks keeps the server's own offset as its
/// column, matching the old bounded-reader fallback.
fn convert_starts(snapshot: Option<&str>, starts: &mut [DiagnosticStart]) {
  let Some(snapshot) = snapshot else {
    return;
  };
  if starts.is_empty() {
    return;
  }
  starts.sort_unstable_by_key(|start| (snapshot_line(start.line), start.character));
  let mut lines = snapshot.split('\n').enumerate();
  let mut line = lines.next();
  let mut cursor = 0;
  while cursor < starts.len() {
    let index = snapshot_line(starts[cursor].line);
    while let Some((number, _)) = line {
      if number >= index {
        break;
      }
      line = lines.next();
    }
    let Some((number, text)) = line else {
      break;
    };
    if number != index {
      cursor += 1;
      continue;
    }
    let end = starts[cursor..]
      .iter()
      .position(|start| snapshot_line(start.line) != index)
      .map_or(starts.len(), |offset| cursor + offset);
    let trimmed = text.trim_end_matches(['\n', '\r']);
    let mut chars = trimmed.chars();
    let mut next = chars.next();
    let mut units = 0u32;
    let mut characters = 0u32;
    for start in &mut starts[cursor..end] {
      while let Some(one) = next {
        if units >= start.character {
          break;
        }
        units += one.len_utf16() as u32;
        characters += 1;
        next = chars.next();
      }
      start.column = characters + 1;
    }
    cursor = end;
  }
}

/// One unpinned diagnostic projected to the fields the page displays.
///
/// The converted start position is stored in the zero-based shape the renderer
/// adds one to (line unchanged, character the converted zero-based column).
/// Opaque payloads such as `data` and `relatedInformation` are not retained;
/// the pinned mutation path keeps its raw server objects separately.
fn project_diagnostic(diagnostic: &Value, start: Option<(u32, u32)>) -> Value {
  let mut out = serde_json::Map::new();
  if let Some((line, column)) = start {
    out.insert(
      "range".to_string(),
      serde_json::json!({
          "start": {
              "line": line,
              "character": column.saturating_sub(1),
          },
      }),
    );
  }
  if let Some(severity) = diagnostic.get("severity").filter(|value| value.is_number()) {
    out.insert("severity".to_string(), severity.clone());
  }
  if let Some(source) = diagnostic.get("source").and_then(Value::as_str) {
    out.insert("source".to_string(), Value::String(source.to_string()));
  }
  if let Some(code) = diagnostic.get("code").filter(|value| !value.is_null()) {
    let code = match code {
      Value::String(text) => Value::String(text.clone()),
      Value::Number(number) => Value::Number(number.clone()),
      other => Value::String(other.to_string()),
    };
    out.insert("code".to_string(), code);
  }
  if let Some(message) = diagnostic.get("message").and_then(Value::as_str) {
    out.insert("message".to_string(), Value::String(message.to_string()));
  }
  Value::Object(out)
}

/// One selected unpinned diagnostic as a one-based character fact.
fn diagnostic_fact(diagnostic: &Value) -> Value {
  let mut out = serde_json::Map::new();
  let (line, column) = diagnostic
    .get("range")
    .and_then(|range| range.get("start"))
    .and_then(|start| {
      Some((
        start.get("line")?.as_u64()?.saturating_add(1),
        start.get("character")?.as_u64()?.saturating_add(1),
      ))
    })
    .unwrap_or((0, 0));
  out.insert("line".to_string(), serde_json::json!(line));
  out.insert("column".to_string(), serde_json::json!(column));
  for key in ["severity", "source", "code", "message"] {
    if let Some(value) = diagnostic.get(key) {
      out.insert(key.to_string(), value.clone());
    }
  }
  Value::Object(out)
}

/// One server's hover answer: its text, flattened, and the range it names.
///
/// `contents` may be a string, a `MarkupContent`/`MarkedString` object (both carry
/// `value`), or an array of those; the parts are joined with a blank line. An empty
/// result means the server found nothing at the position.
fn hovered(files: &mut position::Files, path: &Path, value: &Value) -> (String, Option<LspRange>) {
  let contents = value.get("contents").and_then(text_of).unwrap_or_default();
  let range = value.get("range").and_then(|range| {
    let start = range.get("start")?;
    let end = range.get("end")?;
    Some(LspRange {
      start: files.point(
        path,
        start.get("line")?.as_u64()? as u32 + 1,
        start.get("character")?.as_u64()? as u32,
      ),
      end: files.point(
        path,
        end.get("line")?.as_u64()? as u32 + 1,
        end.get("character")?.as_u64()? as u32,
      ),
    })
  });
  (contents, range)
}

/// The plain text of one `MarkedString`/`MarkupContent`/string hover part.
fn text_of(value: &Value) -> Option<String> {
  match value {
    Value::String(text) => Some(text.clone()),
    Value::Array(items) => {
      let parts: Vec<String> = items.iter().filter_map(text_of).collect();
      (!parts.is_empty()).then(|| parts.join("\n\n"))
    }
    Value::Object(map) => map.get("value")?.as_str().map(str::to_string),
    _ => None,
  }
}
