//! The flat LSP operations: status, capabilities, symbols, code actions, rename,
//! file rename and the raw request.
//!
//! They live here rather than in the dispatcher because all of them need the same
//! three things the manager owns: the configured entries, the live sessions
//! started from them, and the document versions those sessions were handed. What
//! differs is the question and the shape of the answer.
//!
//! Four rules hold across all of them:
//!
//! * **One document, one version.** A call about a file the node has not queued
//!   opens it the way a query does — startable servers, one version for the bytes
//!   on disk — so a symbol list and a rename describe the file the model can read,
//!   not a stale shadow of it. That version is kept and checked again inside the
//!   mutation slot: an answer computed for bytes a later write replaced is refused
//!   instead of being applied to text it never saw — except for the one version this
//!   same edit's own write superseded, which a server may legitimately name again in
//!   a later entry for the same document.
//! * **One server writes.** Symbols, code actions, renames and raw requests are
//!   answered by *one* chosen entry, because two servers rewriting one file would
//!   produce two edits of the same text. Navigation stays per-server: a definition
//!   from one server never invalidates another's.
//! * **A move asks every server.** `lsp.rename_file` is the one exception: an
//!   importer rewrite is knowledge only the answering server has, so every entry
//!   that serves the file is asked and their edits are merged per file. A server
//!   with nothing to say must not suppress another server's rewrite.
//! * **An edit is carried out in order, as one slot.** The steps are decided and
//!   carried out one at a time inside a single mutation slot, so a later step sees
//!   what an earlier one put on disk — an ordered create then edit of the created
//!   file works — and its confinement is checked against that same state, so a move
//!   that puts a link over a later target is not followed by an edit through it.
//!   A step that fails undoes the ones that landed, and any change a rollback could
//!   not reverse is reported instead of hidden behind `applied: false`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError, REASON_ALREADY_EXISTS};
use sigil_protocol::rpc::lsp::{
  LspAppliedAction, LspCapabilitiesResult, LspCodeAction, LspCodeActionsParams,
  LspCodeActionsResult, LspRenameFileParams, LspRenameFileResult, LspRenameParams, LspRenameResult,
  LspRequestParams, LspServerCapabilities, LspServerStatus, LspServerSymbols, LspStatusResult,
  LspSymbolsParams, LspSymbolsResult,
};
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use vfs_core::{LSP_CAPABILITIES, LSP_CODE_ACTIONS, LSP_STATUS, LSP_SYMBOLS, Selector};
use vfs_render::lsp::{ServerActions, ServerSymbols, SymbolRow, read_actions, read_symbols};

use super::{
  LspRuntime, REASON_LSP_FILE_TYPE, REASON_LSP_UNCONFIGURED, task_failed, unavailable_for,
};
use crate::fs::mutate::{self, Exclusive};
use crate::fs::path;
use crate::observe::Watch;
use crate::workspace::Environment;
use crate::workspace::lsp::docs::{Docs, VersionState, stale};
use crate::workspace::lsp::server::{Direct, REASON_LSP_REQUEST_TIMEOUT, Server};
use crate::workspace::lsp::workspace_edit::{self, Confine, Step};
use crate::workspace::lsp::{LspServer, file_uri, format, position};

/// `data.reason` for a workspace whose entries can answer nothing for a path.
pub(crate) const REASON_LSP_NO_SERVER: &str = "lsp_no_server";
/// `data.reason` for a code-action query that matched no action.
pub(crate) const REASON_CODE_ACTION_NOT_FOUND: &str = "code_action_not_found";
/// `data.reason` for a code-action apply an action's own server marked disabled.
pub(crate) const REASON_CODE_ACTION_DISABLED: &str = "code_action_disabled";
/// `data.reason` for servers that disagree about the version one file is at.
pub(crate) const REASON_LSP_EDIT_VERSION_CONFLICT: &str = "lsp_edit_version_conflict";
/// `data.reason` for a raw request whose method name is not an LSP method.
pub(crate) const REASON_LSP_REQUEST_INVALID: &str = "lsp_request_invalid";
/// `data.reason` for an auto-built request that needs a path it was not given.
pub(crate) const REASON_LSP_REQUEST_NO_PATH: &str = "lsp_request_no_path";
/// `data.reason` for an auto-built request that needs a position it was not given.
pub(crate) const REASON_LSP_REQUEST_NO_POSITION: &str = "lsp_request_no_position";

impl LspRuntime {
  /// Every configured server's lifecycle and progress windows.
  ///
  /// # Errors
  /// Returns the selector error when `selector` is not valid for the status
  /// document.
  pub(crate) fn status(
    &self,
    workspace: &str,
    servers: &[LspServer],
    selector: &[String],
    pending_config: Option<Vec<sigil_protocol::rpc::workspace::ConfigChange>>,
  ) -> Result<LspStatusResult, ProtocolError> {
    let rows = match self.live(workspace) {
      Some(service) => service.states(servers),
      None => servers
        .iter()
        .map(|config| LspServerStatus {
          server: config.name.clone(),
          status: WorkspaceStatus::Stopped,
          initialized: false,
          indexing: Vec::new(),
        })
        .collect(),
    };
    let page = super::page::read(
      vfs_render::lsp::read_status(&rows, selector, LSP_STATUS),
      LSP_STATUS.action.as_ref(),
    )?;
    Ok(LspStatusResult {
      pending_config,
      workspace: workspace.to_string(),
      servers: rows,
      page,
    })
  }

  /// Start every selected server and report the capabilities each answered with.
  ///
  /// A server that cannot start is `initialized: false` with `null` capabilities
  /// rather than a failed call: the answer is about what the workspace's servers
  /// can do, and one broken entry does not make another one's capabilities unknown.
  ///
  /// # Errors
  /// Returns the selector error when `selector` is not valid for the capabilities
  /// document.
  pub(crate) fn capabilities(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    selector: &[String],
    deadline: Instant,
  ) -> Result<LspCapabilitiesResult, ProtocolError> {
    let service = self.workspace(workspace, root, access);
    let rows: Vec<LspServerCapabilities> = service
      .capabilities(servers, deadline)
      .into_iter()
      .map(|(server, capabilities)| LspServerCapabilities {
        server,
        initialized: capabilities.is_some(),
        capabilities: capabilities.unwrap_or(Value::Null),
      })
      .collect();
    let page = super::page::read(
      vfs_render::lsp::read_capabilities(&rows, selector, LSP_CAPABILITIES),
      LSP_CAPABILITIES.action.as_ref(),
    )?;
    Ok(LspCapabilitiesResult {
      workspace: workspace.to_string(),
      servers: rows,
      page,
    })
  }

  /// Every server this workspace has started, in name order.
  pub(crate) fn running(&self, workspace: &str) -> Vec<String> {
    self
      .live(workspace)
      .map(|service| service.running())
      .unwrap_or_default()
  }

  /// One document's symbols, or a workspace symbol search.
  ///
  /// `document` is the resolved file and `"*"` is the workspace form; a named
  /// server narrows the answer to that entry, and an unnamed call asks every entry
  /// that can serve the file (or every startable entry, for a workspace search).
  #[allow(clippy::too_many_arguments)]
  pub(crate) async fn symbols(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    params: &LspSymbolsParams,
    document: Option<&Path>,
    budget: Duration,
  ) -> Result<LspSymbolsResult, ProtocolError> {
    let deadline = Instant::now() + budget;
    let service = self.workspace(workspace, root, access);
    let configs: Vec<LspServer> = match params.server.as_deref() {
      Some(name) => vec![choose(servers, Some(name), document)?],
      None => {
        let chosen: Vec<LspServer> = servers
          .iter()
          .filter(|config| {
            config.is_startable() && document.is_none_or(|path| config.handles(path))
          })
          .cloned()
          .collect();
        if chosen.is_empty() {
          return Err(unavailable_for(
            workspace,
            servers,
            document.unwrap_or(Path::new(&params.path)),
            None,
          ));
        }
        chosen
      }
    };
    let mut answers = Vec::with_capacity(configs.len());
    for config in configs {
      let (outcome, at) = match document {
        Some(path) => {
          let display = path::display(path);
          let uri = file_uri(path)?;
          match service.open(&config, path, &display, &uri)? {
            Some((server, _version)) => {
              let params = json!({ "textDocument": { "uri": uri } });
              (
                ask(server, Direct::DocumentSymbol, Some(uri), params, deadline).await,
                Some(path.to_path_buf()),
              )
            }
            None => (
              Err(not_tracking(&config.name, &display)),
              Some(path.to_path_buf()),
            ),
          }
        }
        None => {
          let server = match service.ensure(&config) {
            Ok(server) => server,
            Err(error) => {
              answers.push(failed_symbols(&config.name, error));
              continue;
            }
          };
          let params = json!({ "query": params.query.as_deref().unwrap_or("") });
          (
            ask(server, Direct::WorkspaceSymbol, None, params, deadline).await,
            None,
          )
        }
      };
      let value = match outcome {
        Ok(value) => value,
        Err(error) => {
          answers.push(failed_symbols(&config.name, error));
          continue;
        }
      };
      let mut files = position::Files::new();
      let mut all = Vec::new();
      match &at {
        Some(path) => symbols_of(
          &mut files,
          root,
          Some(path.as_path()),
          &value,
          None,
          &mut all,
        ),
        None => symbols_of(&mut files, root, None, &value, None, &mut all),
      }
      answers.push(SymbolsAnswer {
        server: config.name,
        symbols: all,
        error: None,
      });
    }
    // One document: every server's symbols in declared order, with a failure
    // section for a server that could not answer.
    let rows: Vec<ServerSymbols<'_>> = answers
      .iter()
      .map(|answer| ServerSymbols {
        server: &answer.server,
        error: answer.error.as_ref(),
        symbols: &answer.symbols,
      })
      .collect();
    let capability = LSP_SYMBOLS;
    let selected = read_symbols(
      &rows,
      params.selector.as_deref().unwrap_or_default(),
      capability.clone(),
      params.facts.unwrap_or(false),
    )
    .map_err(|error| error.protocol(&capability.action))?;
    let servers = params.facts.unwrap_or(false).then(|| {
      answers
        .iter()
        .zip(&selected.sections)
        .filter_map(|(answer, section)| {
          let symbols = section
            .rows
            .iter()
            .filter_map(|&row| answer.symbols.get(row).map(SymbolRow::to_lsp_symbol))
            .collect::<Vec<_>>();
          let error = section.failure.clone();
          if symbols.is_empty() && error.is_none() {
            return None;
          }
          Some(LspServerSymbols {
            server: answer.server.clone(),
            symbols,
            error,
          })
        })
        .collect()
    });
    Ok(LspSymbolsResult {
      workspace: workspace.to_string(),
      path: params.path.clone(),
      page: super::page::read(Ok(selected.page), capability.action.as_ref())?,
      servers,
    })
  }

  /// The code actions at one position, and — when `apply` names one — what
  /// applying it did.
  #[allow(clippy::too_many_arguments)]
  pub(crate) async fn code_actions(
    self: &Arc<Self>,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    params: &LspCodeActionsParams,
    document: &Path,
    watch: Arc<Watch>,
    budget: Duration,
  ) -> Result<LspCodeActionsResult, ProtocolError> {
    let selector = params.selector.as_deref().unwrap_or_default();
    let capability = LSP_CODE_ACTIONS;
    // The selector is checked before anything is asked or applied: a bad range
    // must not spend a round trip, and must never be discovered after an apply.
    Selector::parse(selector.iter().map(String::as_str), capability.clone())
      .map_err(|error| error.protocol(&capability.action))?;
    let deadline = Instant::now() + budget;
    let display = path::display(document);
    let config = choose(servers, None, Some(document))?;
    let service = self.workspace(workspace, root, access);
    let uri = file_uri(document)?;
    let column = position::resolve_column(
      document,
      params.line,
      params.column,
      params.symbol.as_deref(),
    )?;
    let word = position::word_length(document, params.line, column)?;
    let request = json!({
        "textDocument": { "uri": uri },
        "range": {
            "start": position::to_utf16(document, params.line, column)?,
            "end": position::to_utf16(document, params.line, column + word)?,
        },
        "context": { "diagnostics": [] },
    });
    let Some((server, version)) = service.open(&config, document, &display, &uri)? else {
      return Err(not_tracking(&config.name, &display));
    };
    let name = config.name.clone();
    let value = ask(
      Arc::clone(&server),
      Direct::CodeAction,
      Some(uri.clone()),
      request,
      deadline,
    )
    .await?;
    let actions: Vec<Value> = match value {
      Value::Null => Vec::new(),
      Value::Array(actions) => actions,
      other => vec![other],
    };
    let listed: Vec<LspCodeAction> = actions.iter().map(listed_action).collect();
    let applied = if params.apply.unwrap_or(false) {
      let query = params.query.as_deref().ok_or_else(|| {
        ProtocolError::new(
          ErrorCode::BadFrame,
          "applying a code action needs the action's title or index as `query`",
        )
        .with_data(json!({
            "reason": REASON_CODE_ACTION_NOT_FOUND,
            "field": "query",
            "path": display,
            "available": listed_titles(&actions),
        }))
      })?;
      let action = pick_action(&actions, query, &display)?;
      // A server that marked the action disabled said, in the protocol, that it
      // must not be carried out. Refusing the selection here is what keeps its
      // edit and its command from being the one case a disabled action still runs.
      if let Some(reason) = action
        .get("disabled")
        .and_then(|disabled| disabled.get("reason"))
        .and_then(Value::as_str)
      {
        return Err(disabled_action(action, reason, query, &display, &actions));
      }
      let title = text_field(action, "title");
      let command = action.get("command").and_then(command_name);
      let arguments = action
        .get("command")
        .and_then(|command| command.get("arguments"))
        .or_else(|| action.get("arguments"))
        .cloned();
      let steps = match action.get("edit") {
        Some(edit) if !edit.is_null() => workspace_edit::parse(&name, root, edit)?,
        _ => Vec::new(),
      };
      let preview = workspace_edit::preview(&steps, root);
      let gate = Gate {
        uri: uri.clone(),
        version,
        display: display.clone(),
      };
      let (outcome, mut error) = apply_steps(
        self,
        workspace,
        root,
        &name,
        &steps,
        Some(gate),
        None,
        servers,
        access,
        &watch,
        deadline,
      )
      .await;
      // `applied` describes the workspace, not the call: a step that landed is
      // applied even when the command behind it then failed, and an edit rolled
      // back in full is not.
      let mut applied = outcome.applied(&steps);
      if error.is_none()
        && let Some(command) = &command
      {
        let params = match &arguments {
          Some(arguments) => json!({ "command": command, "arguments": arguments }),
          None => json!({ "command": command }),
        };
        let server = Arc::clone(&server);
        let budget = deadline.saturating_duration_since(Instant::now());
        match tokio::task::spawn_blocking(move || {
          server.direct(Direct::ExecuteCommand, None, params, budget)
        })
        .await
        .map_err(task_failed)
        .and_then(|answer| answer.map(|_| ()))
        {
          // A command that ran carried the action out even without an edit.
          Ok(()) => applied = true,
          Err(failed) => error = Some(failed),
        }
      }
      Some(LspAppliedAction {
        server: name.clone(),
        title,
        applied,
        edits: preview.edits,
        operations: preview.operations,
        command,
        error,
      })
    } else {
      None
    };
    // The document is rendered after `applied` is known so an apply and its
    // listing describe one answer; `listed` is what the document is made of.
    let rows = [ServerActions {
      server: &name,
      error: None,
      actions: &listed,
    }];
    let page = read_actions(&rows, selector, capability.clone())
      .map_err(|error| error.protocol(&capability.action))?;
    Ok(LspCodeActionsResult {
      workspace: workspace.to_string(),
      path: path::model(document, Some(root)),
      page: super::page::read(Ok(page.page), capability.action.as_ref())?,
      applied,
    })
  }

  /// Rename one symbol, or answer the edits a rename would make.
  #[allow(clippy::too_many_arguments)]
  pub(crate) async fn rename(
    self: &Arc<Self>,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    params: &LspRenameParams,
    document: &Path,
    watch: Arc<Watch>,
    budget: Duration,
  ) -> Result<LspRenameResult, ProtocolError> {
    let display = path::display(document);
    // The answer names the document the way the same workspace accepts it back;
    // the canonical path stays what the server was asked about.
    let model = path::model(document, Some(root));
    let apply = params.apply.unwrap_or(true);
    let config = choose(servers, None, Some(document))?;
    let service = self.workspace(workspace, root, access);
    let uri = file_uri(document)?;
    let column = position::resolve_column(
      document,
      params.line,
      params.column,
      params.symbol.as_deref(),
    )?;
    let request = json!({
        "textDocument": { "uri": uri },
        "position": position::to_utf16(document, params.line, column)?,
        "newName": params.new_name,
    });
    let Some((server, version)) = service.open(&config, document, &display, &uri)? else {
      return Err(not_tracking(&config.name, &display));
    };
    let name = config.name.clone();
    let deadline = Instant::now() + budget;
    let value = ask(
      Arc::clone(&server),
      Direct::Rename,
      Some(uri.clone()),
      request,
      deadline,
    )
    .await?;
    let steps = workspace_edit::parse(&name, root, &value)?;
    let preview = workspace_edit::preview(&steps, root);
    if !apply {
      return Ok(LspRenameResult {
        workspace: workspace.to_string(),
        path: model,
        new_name: params.new_name.clone(),
        apply: false,
        edits: preview.edits,
        operations: preview.operations,
        applied: false,
        error: None,
      });
    }
    // The rename was computed against the version this call queued; a write that
    // landed since then replaced those bytes, so the edit is refused instead of
    // applied to text it never saw. A server that answered `null` made no edit, and
    // reporting `applied: true` would tell the model a rename happened that did not.
    let gate = Gate {
      uri,
      version,
      display: display.clone(),
    };
    let (outcome, error) = apply_steps(
      self,
      workspace,
      root,
      &name,
      &steps,
      Some(gate),
      None,
      servers,
      access,
      &watch,
      deadline,
    )
    .await;
    Ok(LspRenameResult {
      workspace: workspace.to_string(),
      path: model,
      new_name: params.new_name.clone(),
      apply: true,
      edits: preview.edits,
      operations: preview.operations,
      applied: outcome.applied(&steps),
      error,
    })
  }

  /// Move one file and apply the import rewrites the servers answered with.
  #[allow(clippy::too_many_arguments)]
  pub(crate) async fn rename_file(
    self: &Arc<Self>,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    params: &LspRenameFileParams,
    from: &Path,
    to: &Path,
    watch: Arc<Watch>,
    budget: Duration,
  ) -> Result<LspRenameFileResult, ProtocolError> {
    // Both ends are named the way the same workspace accepts them back; the
    // canonical paths are what the servers are asked about.
    let from_model = path::model(from, Some(root));
    let to_model = path::model(to, Some(root));
    let apply = params.apply.unwrap_or(true);
    // Both ends are this node's own paths, and both are confined before the first
    // server is asked, so a directory link that reaches outside the workspace is
    // refused before any server work. The decisive check runs again inside the
    // edit's slot, immediately before the move.
    let confine = Confine::new(root);
    confine.own_entry(from)?;
    confine.own_entry(to)?;
    // Every entry that serves the file is asked, in declared order. An importer
    // rewrite is knowledge only the answering server has, so one server that
    // answers `null` must not hide another's edit. Steps from several servers are
    // attributed to the first one in a failure, because the edit is applied as one
    // merged description and no step remembers which server named it.
    let answering: Vec<LspServer> = servers
      .iter()
      .filter(|config| config.is_startable() && config.handles(from))
      .cloned()
      .collect();
    let Some(primary) = answering.first().map(|config| config.name.clone()) else {
      return Err(unavailable_for(workspace, servers, from, None));
    };
    let service = self.workspace(workspace, root, access);
    let request = json!({
        "files": [{
            "oldUri": file_uri(from)?,
            "newUri": file_uri(to)?,
        }],
    });
    let deadline = Instant::now() + budget;
    let mut parts = Vec::with_capacity(answering.len());
    for config in &answering {
      let server = service.ensure(config)?;
      let name = config.name.clone();
      let value = match ask(
        Arc::clone(&server),
        Direct::WillRenameFiles,
        None,
        request.clone(),
        deadline,
      )
      .await
      {
        Ok(value) => value,
        // A server that does not implement file operations refuses the method
        // itself. That is "nothing to say", not a reason to abandon the move.
        Err(error) if method_not_found(&error) => continue,
        Err(error) => return Err(error),
      };
      parts.push(workspace_edit::parse(&name, root, &value)?);
    }
    let steps = merge_steps(parts)?;
    let preview = workspace_edit::preview(&steps, root);
    if !apply {
      return Ok(LspRenameFileResult {
        workspace: workspace.to_string(),
        from: from_model,
        to: to_model,
        apply: false,
        edits: preview.edits,
        operations: preview.operations,
        moved: false,
        error: None,
      });
    }
    let (_, error) = apply_steps(
      self,
      workspace,
      root,
      &primary,
      &steps,
      None,
      Some((from.to_path_buf(), to.to_path_buf())),
      servers,
      access,
      &watch,
      deadline,
    )
    .await;
    Ok(LspRenameFileResult {
      workspace: workspace.to_string(),
      from: from_model,
      to: to_model,
      apply: true,
      edits: preview.edits,
      operations: preview.operations,
      // The move is this node's own last step inside the edit's slot: the file is
      // at `to` only when that step landed, and a server that moved it itself
      // leaves the same truth on disk.
      moved: !from.exists() && to.exists(),
      error,
    })
  }

  /// Send one method with the caller's own parameters, or with parameters this
  /// node builds from the document and position it was given.
  ///
  /// The answer is the reply itself: the page and any sealed result are the
  /// transport's, because only the transport holds the caller's result store.
  #[allow(clippy::too_many_arguments)]
  pub(crate) async fn request(
    &self,
    workspace: &str,
    root: &Path,
    servers: &[LspServer],
    access: &Environment,
    params: &LspRequestParams,
    document: Option<&Path>,
    position_parts: Option<(u32, Option<u32>, Option<String>)>,
    budget: Duration,
  ) -> Result<RawReply, ProtocolError> {
    if !params.method.contains('/') {
      return Err(
        ProtocolError::new(
          ErrorCode::BadFrame,
          format!("`{}` is not an LSP method name", params.method),
        )
        .with_data(json!({
            "reason": REASON_LSP_REQUEST_INVALID,
            "field": "query",
            "method": params.method,
        })),
      );
    }
    let config = choose(servers, params.server.as_deref(), document)?;
    let service = self.workspace(workspace, root, access);
    let uri = match document {
      Some(path) => Some(file_uri(path)?),
      None => None,
    };
    let (server, _version) = match (document, uri.as_deref()) {
      (Some(path), Some(uri)) => {
        let display = path::display(path);
        match service.open(&config, path, &display, uri)? {
          Some((server, version)) => (server, Some(version)),
          None => return Err(not_tracking(&config.name, &display)),
        }
      }
      _ => (service.ensure(&config)?, None),
    };
    let params_value = match &params.payload {
      Some(payload) => payload.clone(),
      None => build_params(
        &params.method,
        uri.as_deref(),
        document,
        position_parts.as_ref(),
        params.query.as_deref(),
      )?,
    };
    let deadline = Instant::now() + budget;
    let answer = ask_raw(
      Arc::clone(&server),
      &params.method,
      uri,
      params_value,
      deadline,
    )
    .await?;
    Ok(RawReply {
      workspace: workspace.to_string(),
      server: config.name,
      method: params.method.clone(),
      result: answer,
    })
  }
}

/// One raw reply before the protocol's page envelope exists.
///
/// The page and any sealed result belong to the transport, which holds the
/// caller's result store; the reply itself carries only what the server said, so
/// the same facts can be paged without the LSP runtime knowing about storage.
pub(crate) struct RawReply {
  pub(crate) workspace: String,
  pub(crate) server: String,
  pub(crate) method: String,
  pub(crate) result: Value,
}

/// The one configured entry a single-server call uses.
///
/// A named entry must exist and be startable for this path; an unnamed call takes
/// the first declared entry that can serve the path. Taking the first is what makes
/// the answer deterministic — the configuration's order is the workspace's own
/// preference.
fn choose(
  servers: &[LspServer],
  requested: Option<&str>,
  document: Option<&Path>,
) -> Result<LspServer, ProtocolError> {
  if let Some(name) = requested {
    let config = servers
      .iter()
      .find(|server| server.name == name)
      .ok_or_else(|| {
        ProtocolError::new(
          ErrorCode::LspUnavailable,
          format!("workspace configures no language server named {name}"),
        )
        .with_data(json!({
            "reason": REASON_LSP_UNCONFIGURED,
            "server": name,
            "configured": servers.iter().map(|server| server.name.as_str()).collect::<Vec<_>>(),
        }))
      })?;
    if !config.is_startable() {
      return Err(
        ProtocolError::new(
          ErrorCode::LspUnavailable,
          format!("language server {name} has no command this node can run"),
        )
        .with_data(json!({
            "reason": REASON_LSP_UNCONFIGURED,
            "server": name,
        })),
      );
    }
    if let Some(document) = document
      && !config.handles(document)
    {
      return Err(
        ProtocolError::new(
          ErrorCode::LspUnavailable,
          format!(
            "language server {name} does not handle {}",
            path::display(document)
          ),
        )
        .with_data(json!({
            "reason": REASON_LSP_FILE_TYPE,
            "server": name,
            "path": path::display(document),
        })),
      );
    }
    return Ok(config.clone());
  }
  servers
    .iter()
    .find(|server| {
      server.is_startable() && document.is_none_or(|document| server.handles(document))
    })
    .cloned()
    .ok_or_else(|| {
      ProtocolError::new(
        ErrorCode::LspUnavailable,
        match document {
          Some(document) => format!(
            "no configured language server on this node handles {}",
            path::display(document)
          ),
          None => "no configured language server on this node can run".to_string(),
        },
      )
      .with_data(json!({
          "reason": REASON_LSP_NO_SERVER,
          "path": document.map(path::display),
          "configured": servers.iter().map(|server| server.name.as_str()).collect::<Vec<_>>(),
      }))
    })
}

/// One blocking direct request, bounded by the call's deadline.
async fn ask(
  server: Arc<Server>,
  method: Direct,
  uri: Option<String>,
  params: Value,
  deadline: Instant,
) -> Result<Value, ProtocolError> {
  let budget = deadline.saturating_duration_since(Instant::now());
  tokio::task::spawn_blocking(move || server.direct(method, uri, params, budget))
    .await
    .map_err(task_failed)?
}

/// One blocking raw request, bounded by the call's deadline.
async fn ask_raw(
  server: Arc<Server>,
  method: &str,
  uri: Option<String>,
  params: Value,
  deadline: Instant,
) -> Result<Value, ProtocolError> {
  let budget = deadline.saturating_duration_since(Instant::now());
  let method = method.to_string();
  tokio::task::spawn_blocking(move || server.raw(&method, uri, params, budget))
    .await
    .map_err(task_failed)?
}

/// The parameters one auto-built request carries.
///
/// Only the methods whose parameters this node can build without guessing are
/// built. A method it does not know is sent with an empty object when the caller
/// gave no payload: a method this node has never heard of has parameters only its
/// own server can describe, and inventing a shape for it would be worse than
/// letting that server refuse the call.
fn build_params(
  method: &str,
  uri: Option<&str>,
  document: Option<&Path>,
  position: Option<&(u32, Option<u32>, Option<String>)>,
  query: Option<&str>,
) -> Result<Value, ProtocolError> {
  let takes_document = matches!(
    method,
    "textDocument/documentSymbol"
      | "textDocument/codeAction"
      | "textDocument/definition"
      | "textDocument/references"
      | "textDocument/hover"
      | "textDocument/implementation"
      | "textDocument/typeDefinition"
      | "textDocument/prepareRename"
      | "textDocument/rename"
      | "textDocument/documentHighlight"
      | "textDocument/signatureHelp"
      | "textDocument/completion"
      | "textDocument/foldingRange"
      | "textDocument/documentLink"
      | "textDocument/codeLens"
      | "textDocument/inlayHint"
      | "textDocument/semanticTokens/full"
  );
  let takes_position = matches!(
    method,
    "textDocument/codeAction"
      | "textDocument/definition"
      | "textDocument/references"
      | "textDocument/hover"
      | "textDocument/implementation"
      | "textDocument/typeDefinition"
      | "textDocument/prepareRename"
      | "textDocument/rename"
      | "textDocument/documentHighlight"
      | "textDocument/signatureHelp"
      | "textDocument/completion"
  );
  if method == "workspace/symbol" {
    return Ok(json!({ "query": query.unwrap_or("") }));
  }
  let mut params = serde_json::Map::new();
  if !takes_document {
    return Ok(Value::Object(params));
  }
  let uri = uri.ok_or_else(|| {
    ProtocolError::new(
      ErrorCode::BadFrame,
      format!("`{method}` needs a document path"),
    )
    .with_data(json!({
        "reason": REASON_LSP_REQUEST_NO_PATH,
        "field": "path",
        "method": method,
    }))
  })?;
  params.insert("textDocument".to_string(), json!({ "uri": uri }));
  if !takes_position {
    return Ok(Value::Object(params));
  }
  let (line, column, symbol) = position.ok_or_else(|| {
    ProtocolError::new(
      ErrorCode::BadFrame,
      format!("`{method}` needs a line with a column or symbol"),
    )
    .with_data(json!({
        "reason": REASON_LSP_REQUEST_NO_POSITION,
        "field": "line",
        "method": method,
    }))
  })?;
  let path = document.ok_or_else(|| {
    ProtocolError::new(
      ErrorCode::BadFrame,
      format!("`{method}` needs a document path"),
    )
    .with_data(json!({
        "reason": REASON_LSP_REQUEST_NO_PATH,
        "field": "path",
        "method": method,
    }))
  })?;
  let column = position::resolve_column(path, *line, *column, symbol.as_deref())?;
  if method == "textDocument/codeAction" {
    let word = position::word_length(path, *line, column)?;
    params.insert(
      "range".to_string(),
      json!({
          "start": position::to_utf16(path, *line, column)?,
          "end": position::to_utf16(path, *line, column + word)?,
      }),
    );
    params.insert("context".to_string(), json!({ "diagnostics": [] }));
  } else {
    params.insert(
      "position".to_string(),
      position::to_utf16(path, *line, column)?,
    );
  }
  Ok(Value::Object(params))
}

/// One action as a listing reports it.
fn listed_action(action: &Value) -> LspCodeAction {
  LspCodeAction {
    title: text_field(action, "title"),
    kind: action
      .get("kind")
      .and_then(Value::as_str)
      .map(str::to_string),
    has_edit: action.get("edit").is_some_and(|edit| !edit.is_null()),
    command: action.get("command").and_then(command_name),
    disabled: action
      .get("disabled")
      .and_then(|disabled| disabled.get("reason"))
      .and_then(Value::as_str)
      .map(str::to_string),
  }
}

/// One string field, or the empty string.
fn text_field(value: &Value, name: &str) -> String {
  value
    .get(name)
    .and_then(Value::as_str)
    .unwrap_or_default()
    .to_string()
}

/// The `executeCommand` name one action carries, in either spelling.
///
/// A server sends `command` as a `Command` object — `{title, command, arguments}` —
/// and a simpler one may send the method name as a string. The listing and the
/// apply both read it through here, so they can never name two different commands.
fn command_name(value: &Value) -> Option<String> {
  match value {
    Value::String(name) => Some(name.clone()),
    object => object.get("command")?.as_str().map(str::to_string),
  }
}

/// Every symbol one answer named, as field triples.
///
/// Two shapes reach this function: `SymbolInformation`, which already names a
/// location, and the hierarchical `DocumentSymbol`, which names ranges inside the
/// document that was asked about. A workspace answer may name a location with no
/// range, which has no position to report. Every path is projected against the
/// workspace root the call was made through, so an in-root symbol names the file
/// the way that same target's `read` takes it, while the position is converted
/// against the canonical path.
fn symbols_of(
  files: &mut position::Files,
  root: &Path,
  document: Option<&Path>,
  value: &Value,
  enclosing: Option<&Arc<str>>,
  out: &mut Vec<SymbolRow>,
) {
  let entries = match value {
    Value::Null => return,
    Value::Array(entries) => entries.as_slice(),
    other => std::slice::from_ref(other),
  };
  for entry in entries {
    let Some(name) = entry.get("name").and_then(Value::as_str) else {
      continue;
    };
    if name.is_empty() {
      continue;
    }
    let name: Arc<str> = Arc::from(name);
    let kind = entry
      .get("kind")
      .and_then(Value::as_u64)
      .and_then(|kind| u32::try_from(kind).ok())
      .unwrap_or(0);
    let container = entry
      .get("containerName")
      .and_then(Value::as_str)
      .map(Arc::<str>::from)
      .or_else(|| enclosing.cloned());
    if let Some(location) = entry.get("location") {
      let Some(uri) = location.get("uri").and_then(Value::as_str) else {
        continue;
      };
      let start = location.get("range").and_then(|range| range.get("start"));
      let (Some(target), Some(start)) = (file_path(uri), start) else {
        continue;
      };
      let (Some(line), Some(character)) = (
        start.get("line").and_then(Value::as_u64),
        start.get("character").and_then(Value::as_u64),
      ) else {
        continue;
      };
      let point = files.point(&target, line as u32 + 1, character as u32);
      out.push(SymbolRow {
        name,
        kind,
        container,
        path: path::model(&target, Some(root)),
        line: point.line,
        column: point.column,
      });
      continue;
    }
    let Some(document) = document else { continue };
    let Some(start) = entry
      .get("selectionRange")
      .or_else(|| entry.get("range"))
      .and_then(|range| range.get("start"))
    else {
      continue;
    };
    let (Some(line), Some(character)) = (
      start.get("line").and_then(Value::as_u64),
      start.get("character").and_then(Value::as_u64),
    ) else {
      continue;
    };
    let point = files.point(document, line as u32 + 1, character as u32);
    let children = entry.get("children");
    let child_enclosing = children.map(|_| Arc::clone(&name));
    out.push(SymbolRow {
      name,
      kind,
      container,
      path: path::model(document, Some(root)),
      line: point.line,
      column: point.column,
    });
    if let Some(children) = children {
      symbols_of(
        files,
        root,
        Some(document),
        children,
        child_enclosing.as_ref(),
        out,
      );
    }
  }
}

/// The target-native path a `file:` URI names.
fn file_path(uri: &str) -> Option<std::path::PathBuf> {
  url::Url::parse(uri).ok()?.to_file_path().ok()
}

/// The titles a listing offered, for a query that matched none.
fn listed_titles(actions: &[Value]) -> Vec<String> {
  actions
    .iter()
    .map(|action| text_field(action, "title"))
    .collect()
}

/// The one action a `query` names: a 1-based index when it is all digits, a title
/// substring otherwise.
fn pick_action<'a>(
  actions: &'a [Value],
  query: &str,
  display: &str,
) -> Result<&'a Value, ProtocolError> {
  if let Ok(index) = query.parse::<usize>()
    && index >= 1
    && let Some(action) = actions.get(index - 1)
  {
    return Ok(action);
  }
  actions
    .iter()
    .find(|action| {
      action
        .get("title")
        .and_then(Value::as_str)
        .is_some_and(|title| title.contains(query))
    })
    .ok_or_else(|| {
      ProtocolError::new(
        ErrorCode::BadFrame,
        format!("no code action matching {query:?} at {display}"),
      )
      .with_data(json!({
          "reason": REASON_CODE_ACTION_NOT_FOUND,
          "field": "query",
          "query": query,
          "path": display,
          "available": listed_titles(actions),
      }))
    })
}

/// What an applied workspace edit left behind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Outcome {
  /// Every step was carried out; a step that was already satisfied counts.
  complete: bool,
  /// At least one step changed the workspace and the change remains.
  landed: bool,
}

impl Outcome {
  /// Nothing was carried out and nothing remains.
  fn none() -> Self {
    Self {
      complete: false,
      landed: false,
    }
  }

  /// Whether the workspace carries this edit: every step carried out, or a partial
  /// landing a rollback could not remove.
  fn applied(self, steps: &[Step]) -> bool {
    self.landed || (self.complete && !steps.is_empty())
  }
}

/// The document version one call queued before it sent its request.
///
/// The answer describes those bytes. A write that lands afterwards bumps the
/// version, and applying the answer would then replace text the server never saw,
/// so the check runs inside the mutation slot before the first byte changes.
#[derive(Debug, Clone)]
struct Gate {
  uri: String,
  version: u64,
  display: String,
}

/// One step, decided but not carried out.
#[derive(Debug)]
enum Prepared {
  /// Replace one file's bytes, which the preflight already computed.
  Write {
    path: PathBuf,
    before: String,
    after: String,
  },
  Create {
    path: PathBuf,
  },
  Rename {
    from: PathBuf,
    to: PathBuf,
  },
  Delete {
    path: PathBuf,
    recursive: bool,
  },
  /// A step that is already satisfied and would change nothing.
  Nothing,
}

/// What one carried-out step left, and how to put it back.
#[derive(Debug)]
enum Undo {
  Write {
    path: PathBuf,
    before: String,
  },
  Created {
    path: PathBuf,
  },
  Renamed {
    from: PathBuf,
    to: PathBuf,
  },
  /// A removal this node cannot reverse; a rollback reports it as remaining.
  Deleted {
    path: PathBuf,
  },
}

/// Carry out one workspace edit, in the order the server asked for it.
///
/// The whole edit is one critical section of the mutation machinery: no write or
/// edit of this process can land between the version checks, the reads each step is
/// decided against and the writes that replace them. The steps are also decided and
/// carried out one at a time in that same slot, so a later step is read against what
/// an earlier one put on disk — an ordered `create` then edit of the created file,
/// or a move then an edit of the new name — and its confinement is checked against
/// that same state.
///
/// Each step that lands is remembered, so a failure later undoes it instead of
/// leaving an earlier change hidden behind `applied: false`. A change a rollback
/// cannot reverse — a removal, or a tree walk that stopped halfway — is reported
/// through the outcome and the error.
///
/// `own_move` is the node's own final move of a `lsp.rename_file` request. It runs as
/// the last step of the same slot, so no write can slip between the importer
/// rewrites and the move.
///
/// The work is blocking, so it runs on the blocking pool, and the caller's own
/// deadline bounds every step.
#[allow(clippy::too_many_arguments)]
async fn apply_steps(
  runtime: &Arc<LspRuntime>,
  workspace: &str,
  root: &Path,
  server: &str,
  steps: &[Step],
  gate: Option<Gate>,
  own_move: Option<(PathBuf, PathBuf)>,
  servers: &[LspServer],
  access: &Environment,
  watch: &Arc<Watch>,
  deadline: Instant,
) -> (Outcome, Option<ProtocolError>) {
  if steps.is_empty() && own_move.is_none() {
    return (
      Outcome {
        complete: true,
        landed: false,
      },
      None,
    );
  }
  let runtime = Arc::clone(runtime);
  let workspace = workspace.to_string();
  let root = root.to_path_buf();
  let server = server.to_string();
  let steps = steps.to_vec();
  let servers = servers.to_vec();
  let access = access.clone();
  let watch = Arc::clone(watch);
  match tokio::task::spawn_blocking(move || {
    apply_blocking(
      runtime, workspace, root, server, steps, gate, own_move, servers, access, watch, deadline,
    )
  })
  .await
  {
    Ok(answer) => answer,
    // A worker that failed before answering left the workspace as its steps left
    // it; the failure is this call's error and never an applied edit.
    Err(error) => (Outcome::none(), Some(task_failed(error))),
  }
}

#[allow(clippy::too_many_arguments)]
fn apply_blocking(
  runtime: Arc<LspRuntime>,
  workspace: String,
  root: PathBuf,
  server: String,
  steps: Vec<Step>,
  gate: Option<Gate>,
  own_move: Option<(PathBuf, PathBuf)>,
  servers: Vec<LspServer>,
  access: Environment,
  watch: Arc<Watch>,
  deadline: Instant,
) -> (Outcome, Option<ProtocolError>) {
  let ordered: Exclusive = mutate::exclusive();
  let service = runtime.workspace(&workspace, &root, &access);
  let confine = Confine::new(&root);
  if let Err(error) = check_gate(&service.docs, &server, gate.as_ref()) {
    return (Outcome::none(), Some(error));
  }
  let applying = Applying {
    runtime: &runtime,
    workspace: &workspace,
    root: &root,
    servers: &servers,
    access: &access,
    watch: &watch,
    ordered: &ordered,
  };

  let mut done: Vec<Undo> = Vec::new();
  // The pre-write version this edit last superseded for each file it actually wrote.
  // A server that emits several entries for one document against one version must
  // not be refused by the node's own write; nothing else is exempted, and a step
  // that changed nothing records nothing.
  let mut exempt: Vec<(PathBuf, u64)> = Vec::new();
  for step in steps {
    if Instant::now() >= deadline {
      return applying.stop(done, None, timed_out());
    }
    let declared = declared_edit(&step);
    let prepared = match prepare(&service.docs, &confine, &server, &exempt, step) {
      Ok(prepared) => prepared,
      Err(error) => return applying.stop(done, None, error),
    };
    match applying.commit(prepared) {
      Ok(undo) => {
        if let Some(Undo::Write { path, .. }) = &undo {
          remember_exempt(&mut exempt, path, declared.and_then(|(_, version)| version));
        }
        done.extend(undo);
      }
      Err(failed) => return applying.stop(done, failed.landed, failed.error),
    }
  }
  if let Some((from, to)) = own_move {
    if Instant::now() >= deadline {
      return applying.stop(done, None, timed_out());
    }
    let prepared = match prepare_own_move(&confine, from, to) {
      Ok(prepared) => prepared,
      Err(error) => return applying.stop(done, None, error),
    };
    match applying.commit(prepared) {
      Ok(undo) => done.extend(undo),
      Err(failed) => return applying.stop(done, failed.landed, failed.error),
    }
  }
  (
    Outcome {
      complete: true,
      landed: !done.is_empty(),
    },
    None,
  )
}

/// The file a step rewrites and the version its server said it computed against.
fn declared_edit(step: &Step) -> Option<(PathBuf, Option<u64>)> {
  match step {
    Step::Edit { path, version, .. } => Some((path.clone(), *version)),
    _ => None,
  }
}

/// The pre-write version this edit last superseded for one file, if it wrote it.
fn exempt_version(exempt: &[(PathBuf, u64)], path: &Path) -> Option<u64> {
  exempt
    .iter()
    .find(|(seen, _)| seen == path)
    .map(|(_, version)| *version)
}

/// Record the version one write superseded, replacing what this edit knew for the
/// file.
///
/// A write whose server named no version clears the exemption: nothing was accepted
/// for those bytes, so no later answer can claim this write replaced its version.
fn remember_exempt(exempt: &mut Vec<(PathBuf, u64)>, path: &Path, version: Option<u64>) {
  let index = exempt.iter().position(|(seen, _)| seen == path);
  match (index, version) {
    (Some(index), Some(version)) => exempt[index].1 = version,
    (Some(index), None) => {
      exempt.remove(index);
    }
    (None, Some(version)) => exempt.push((path.to_path_buf(), version)),
    (None, None) => {}
  }
}

/// The outcome a failure left: nothing landed unless a change could not be undone.
fn stopped(remaining: &[String]) -> Outcome {
  Outcome {
    complete: false,
    landed: !remaining.is_empty(),
  }
}

/// Refuse an edit whose request document has moved on since the call queued it.
fn check_gate(docs: &Docs, server: &str, gate: Option<&Gate>) -> Result<(), ProtocolError> {
  let Some(gate) = gate else {
    return Ok(());
  };
  match docs.state(&gate.uri, gate.version) {
    VersionState::Superseded { current } => {
      Err(stale(Some(server), &gate.display, gate.version, current))
    }
    // `Unknown` is a document this node never queued, which cannot have been
    // superseded by a newer one; nothing about it can be checked here.
    VersionState::Current | VersionState::Unknown => Ok(()),
  }
}

/// Decide one step without carrying it out.
fn prepare(
  docs: &Docs,
  confine: &Confine,
  server: &str,
  exempt: &[(PathBuf, u64)],
  step: Step,
) -> Result<Prepared, ProtocolError> {
  match step {
    Step::Edit {
      path: target,
      version,
      edits,
    } => {
      // The confinement is checked here, immediately before the step is carried
      // out, against the disk the earlier steps of this same edit produced: a move
      // that put a link over this file must not be followed by a write through it.
      confine.through(server, &target)?;
      // A server that names the version it computed against is held to it: an
      // answer about already-replaced bytes is refused, exactly as a stale
      // diagnostics wait is. A server that names none has said nothing about the
      // bytes, and only the request's own version remains as a check.
      //
      // One answer is not stale by any measure: a server may send several entries
      // for one document, all computed against the bytes this node replaced with its
      // own earlier write of this same edit. Only the exact version the last write
      // superseded is exempt; every other mismatch is still refused, so a write
      // cannot launder an unrelated stale answer.
      if let Some(declared) = version
        && exempt_version(exempt, &target) != Some(declared)
      {
        let uri = file_uri(&target)?;
        if let Some(current) = docs.current(&uri)
          && current != declared
        {
          return Err(stale(
            Some(server),
            &path::display(&target),
            declared,
            current,
          ));
        }
      }
      let display = path::display(&target);
      let bytes =
        std::fs::read(&target).map_err(|error| path::from_io(&display, "read", &error))?;
      let text = String::from_utf8(bytes).map_err(|error| {
        path::invalid(
          format!("{display} is not UTF-8 text"),
          json!({
              "reason": path::REASON_ILLEGAL_ON_TARGET,
              "path": display,
              "byte_offset": error.utf8_error().valid_up_to(),
          }),
        )
      })?;
      let after = format::apply_edits(server, &text, &edits)?;
      if after == text {
        return Ok(Prepared::Nothing);
      }
      Ok(Prepared::Write {
        path: target,
        before: text,
        after,
      })
    }
    Step::Create {
      path: target,
      ignore_if_exists,
    } => {
      confine.through(server, &target)?;
      if target.exists() {
        return if ignore_if_exists {
          Ok(Prepared::Nothing)
        } else {
          Err(already_exists(&target))
        };
      }
      // The write lands in the file's own directory, so a missing parent is refused
      // before this step's write rather than as a partial create.
      let Some(parent) = target.parent() else {
        return Err(path::invalid(
          format!("{} names no directory", path::display(&target)),
          json!({
              "reason": path::REASON_ILLEGAL_ON_TARGET,
              "path": path::display(&target),
          }),
        ));
      };
      let parent_display = path::display(parent);
      let metadata = std::fs::metadata(parent)
        .map_err(|error| path::from_io(&parent_display, "read", &error))?;
      if !metadata.is_dir() {
        return Err(path::invalid(
          format!("{parent_display} is not a directory"),
          json!({
              "reason": path::REASON_NOT_A_DIRECTORY,
              "path": parent_display,
          }),
        ));
      }
      Ok(Prepared::Create { path: target })
    }
    Step::Rename {
      from,
      to,
      overwrite,
      ignore_if_missing,
    } => {
      // A move takes the entry it names; a link at either end is that entry.
      confine.entry(server, &from)?;
      confine.entry(server, &to)?;
      prepared_move(from, to, overwrite, ignore_if_missing)
    }
    Step::Delete {
      path: target,
      recursive,
      ignore_if_missing,
    } => {
      // A removal unlinks the entry, so a link at it is never followed.
      confine.entry(server, &target)?;
      let display = path::display(&target);
      let metadata = match std::fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if ignore_if_missing && path::is_missing(&error) => {
          return Ok(Prepared::Nothing);
        }
        Err(error) => return Err(path::from_io(&display, "delete", &error)),
      };
      if metadata.is_dir() && !recursive {
        let mut entries =
          std::fs::read_dir(&target).map_err(|error| path::from_io(&display, "read", &error))?;
        if entries.next().is_some() {
          return Err(path::invalid(
            format!("{display} still holds entries and the delete is not recursive"),
            json!({
                "reason": crate::fs::delete::REASON_NOT_EMPTY,
                "path": display,
            }),
          ));
        }
      }
      Ok(Prepared::Delete {
        path: target,
        recursive,
      })
    }
  }
}

/// Decide one move, whose two ends are already confined.
fn prepared_move(
  from: PathBuf,
  to: PathBuf,
  overwrite: bool,
  ignore_if_missing: bool,
) -> Result<Prepared, ProtocolError> {
  if from == to {
    return Ok(Prepared::Nothing);
  }
  if let Err(error) = std::fs::symlink_metadata(&from) {
    if ignore_if_missing && path::is_missing(&error) {
      return Ok(Prepared::Nothing);
    }
    return Err(path::from_io(&path::display(&from), "rename", &error));
  }
  if to.exists() && !overwrite {
    return Err(already_exists(&to));
  }
  Ok(Prepared::Rename { from, to })
}

/// Decide the node's own final move of a `lsp.rename_file` request.
///
/// The destination replaces whatever it names, and a move the server's own file
/// operations already made is nothing left to do.
fn prepare_own_move(
  confine: &Confine,
  from: PathBuf,
  to: PathBuf,
) -> Result<Prepared, ProtocolError> {
  confine.own_entry(&from)?;
  confine.own_entry(&to)?;
  prepared_move(from, to, true, true)
}

/// A step that failed, and the change it left behind when it could not finish.
struct Failed {
  error: ProtocolError,
  /// Set when this very step left a change no `Undo` can describe.
  landed: Option<String>,
}

impl Failed {
  /// A failure that changed nothing.
  fn clean(error: ProtocolError) -> Self {
    Self {
      error,
      landed: None,
    }
  }
}

/// The one critical section a workspace edit runs in.
///
/// Holding the slot is what makes the bytes each step is decided against the bytes
/// its write replaces; carrying the rest here is what lets a failing step undo the
/// ones that landed without ten arguments per call. `commit` and `rollback` are the
/// only places a step changes a file.
struct Applying<'a> {
  runtime: &'a LspRuntime,
  workspace: &'a str,
  root: &'a Path,
  servers: &'a [LspServer],
  access: &'a Environment,
  watch: &'a Watch,
  ordered: &'a Exclusive,
}

impl Applying<'_> {
  /// Carry out one prepared step, returning how to undo it.
  fn commit(&self, step: Prepared) -> Result<Option<Undo>, Failed> {
    match step {
      Prepared::Nothing => Ok(None),
      Prepared::Write {
        path,
        before,
        after,
      } => {
        write(&path::display(&path), &after, self.watch, self.ordered).map_err(Failed::clean)?;
        // The document's servers see the bytes the edit produced, under the same
        // version accounting a write uses.
        self.runtime.synced(
          self.workspace,
          self.root,
          self.servers,
          self.access,
          &path,
          &after,
          self.ordered,
        );
        Ok(Some(Undo::Write { path, before }))
      }
      Prepared::Create { path } => {
        write(&path::display(&path), "", self.watch, self.ordered).map_err(Failed::clean)?;
        Ok(Some(Undo::Created { path }))
      }
      Prepared::Rename { from, to } => {
        std::fs::rename(&from, &to)
          .map_err(|error| Failed::clean(path::from_io(&path::display(&from), "rename", &error)))?;
        Ok(Some(Undo::Renamed { from, to }))
      }
      Prepared::Delete { path, recursive } => {
        let display = path::display(&path);
        let metadata = std::fs::symlink_metadata(&path)
          .map_err(|error| Failed::clean(path::from_io(&display, "delete", &error)))?;
        // Only a tree walk can stop halfway: an unlink either happened or it did not.
        let tree = metadata.is_dir() && recursive;
        let removed = if metadata.is_dir() {
          if recursive {
            std::fs::remove_dir_all(&path)
          } else {
            std::fs::remove_dir(&path)
          }
        } else {
          std::fs::remove_file(&path)
        };
        if let Err(error) = removed {
          let failed = path::from_io(&display, "delete", &error);
          // A tree that is still there may have lost part of itself, which is a
          // change this step cannot hand back as an `Undo`.
          return Err(if tree && std::fs::symlink_metadata(&path).is_ok() {
            Failed {
              error: failed,
              landed: Some(display),
            }
          } else {
            Failed::clean(failed)
          });
        }
        Ok(Some(Undo::Deleted { path }))
      }
    }
  }

  /// Undo the steps that landed, newest first.
  ///
  /// The returned names are the changes that could not be undone: an empty answer
  /// means the workspace is back exactly as the edit found it. A removal is the one
  /// step this node cannot reverse, so a delete that landed always remains.
  fn rollback(&self, done: Vec<Undo>) -> Vec<String> {
    let mut remaining = Vec::new();
    for undo in done.into_iter().rev() {
      match undo {
        Undo::Write { path, before } => {
          let display = path::display(&path);
          if write(&display, &before, self.watch, self.ordered).is_ok() {
            // The servers see the restored bytes, exactly as they saw the edit.
            self.runtime.synced(
              self.workspace,
              self.root,
              self.servers,
              self.access,
              &path,
              &before,
              self.ordered,
            );
          } else {
            remaining.push(display);
          }
        }
        Undo::Created { path } => {
          if std::fs::remove_file(&path).is_err() {
            remaining.push(path::display(&path));
          }
        }
        Undo::Renamed { from, to } => {
          if std::fs::rename(&to, &from).is_err() {
            remaining.push(path::display(&to));
          }
        }
        Undo::Deleted { path } => remaining.push(path::display(&path)),
      }
    }
    remaining
  }

  /// Undo what landed and describe the failure that stopped the edit.
  ///
  /// `current` is a change the failing step itself left behind: it never produced an
  /// `Undo`, so it is reported as remaining and folded into the outcome — which is
  /// why a step that stopped halfway leaves `applied: true` beside its error.
  fn stop(
    &self,
    done: Vec<Undo>,
    current: Option<String>,
    error: ProtocolError,
  ) -> (Outcome, Option<ProtocolError>) {
    let mut remaining = self.rollback(done);
    remaining.extend(current);
    let outcome = stopped(&remaining);
    (outcome, Some(partial(error, remaining)))
  }
}

/// One whole-file write through the mutation machinery, inside the caller's slot.
fn write(
  display: &str,
  content: &str,
  watch: &Watch,
  ordered: &Exclusive,
) -> Result<(), ProtocolError> {
  mutate::write_ordered(
    &sigil_protocol::rpc::fs::FsWriteParams {
      path: display.to_string(),
      content: content.to_string(),
      precondition: None,
      workspace: None,
      format: None,
    },
    watch,
    ordered,
  )
  .map(|_| ())
}

/// `timeout` for an edit that could not be carried out inside the call's budget.
fn timed_out() -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    "the workspace edit could not be applied inside the call's budget",
  )
  .with_data(json!({ "reason": REASON_LSP_REQUEST_TIMEOUT }))
}

/// Say what a failed rollback could not undo, on the error that stopped the edit.
///
/// A step this node could not reverse is the one case a call reports an error and
/// leaves the workspace changed; naming the change is what keeps that honest. A
/// step that already named its own partial change keeps that name.
fn partial(mut error: ProtocolError, remaining: Vec<String>) -> ProtocolError {
  if remaining.is_empty() {
    return error;
  }
  let mut data = match error.data.take() {
    Some(Value::Object(map)) => map,
    _ => serde_json::Map::new(),
  };
  let mut landed = match data.remove("landed") {
    Some(Value::Array(items)) => items,
    _ => Vec::new(),
  };
  landed.extend(remaining.into_iter().map(Value::from));
  data.insert("partial".to_string(), Value::Bool(true));
  data.insert("landed".to_string(), Value::Array(landed));
  error.data = Some(Value::Object(data));
  error
}

/// Merge several servers' steps into one deterministic list.
///
/// Text edits for one file are joined into one step, so every server's edits are
/// resolved against the same original bytes and applied once, together: applying
/// the second server's offsets to text the first one moved would rewrite the wrong
/// characters, while an overlap is refused by the applier instead. File operations
/// keep the order the servers were asked in, at the position the first server named
/// them.
fn merge_steps(parts: Vec<Vec<Step>>) -> Result<Vec<Step>, ProtocolError> {
  let mut merged: Vec<Step> = Vec::new();
  for part in parts {
    for step in part {
      let Step::Edit {
        path,
        version,
        edits,
      } = step
      else {
        merged.push(step);
        continue;
      };
      let index = merged
        .iter()
        .position(|step| matches!(step, Step::Edit { path: seen, .. } if *seen == path));
      let Some(index) = index else {
        merged.push(Step::Edit {
          path,
          version,
          edits,
        });
        continue;
      };
      let Step::Edit {
        version: seen_version,
        edits: seen_edits,
        ..
      } = &mut merged[index]
      else {
        unreachable!("the index came from an edit step");
      };
      // Two servers cannot both be right about the version one file is at, so a
      // disagreement is refused rather than resolved by trusting one of them.
      *seen_version = match (*seen_version, version) {
        (Some(left), Some(right)) if left != right => {
          return Err(
            ProtocolError::new(
              ErrorCode::UpstreamError,
              format!(
                "language servers disagree about the version of {}: {left} and {right}",
                path::display(&path)
              ),
            )
            .with_data(json!({
                "reason": REASON_LSP_EDIT_VERSION_CONFLICT,
                "path": path::display(&path),
                "versions": [left, right],
            })),
          );
        }
        (Some(left), _) => Some(left),
        (None, other) => other,
      };
      seen_edits.extend(edits);
    }
  }
  Ok(merged)
}

/// Whether a server refused a method it does not implement.
///
/// `-32601` is the protocol's `MethodNotFound`: the server says nothing about this
/// request rather than failing it, which is what a server with no file-operation
/// support answers `workspace/willRenameFiles` with.
fn method_not_found(error: &ProtocolError) -> bool {
  error
    .data
    .as_ref()
    .and_then(|data| data.get("code"))
    .and_then(Value::as_i64)
    == Some(-32601)
}

/// `precondition_failed` for an action whose own server marked it disabled.
///
/// The protocol's `disabled` object is the server saying "this cannot be applied
/// here"; running its edit or its command anyway is what the field exists to
/// prevent. The refusal names the selection, the server's reason and what else was
/// offered, so a caller can pick another action without a second query.
fn disabled_action(
  action: &Value,
  reason: &str,
  query: &str,
  display: &str,
  actions: &[Value],
) -> ProtocolError {
  let title = text_field(action, "title");
  ProtocolError::precondition(
    REASON_CODE_ACTION_DISABLED,
    format!("code action {title:?} at {display} is disabled: {reason}"),
  )
  .with_data(json!({
      "reason": REASON_CODE_ACTION_DISABLED,
      "field": "query",
      "query": query,
      "path": display,
      "title": title,
      "disabled": reason,
      "available": listed_titles(actions),
  }))
}

/// `precondition_failed`/`already_exists` for a step whose destination the
/// server asked to keep.
fn already_exists(target: &Path) -> ProtocolError {
  let display = path::display(target);
  ProtocolError::precondition(REASON_ALREADY_EXISTS, format!("{display} already exists"))
    .with_data(json!({ "reason": REASON_ALREADY_EXISTS, "path": display }))
}

/// `lsp_unavailable` for a server that does not hold the document.
fn not_tracking(server: &str, display: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::LspUnavailable,
    format!("language server {server} does not hold {display}"),
  )
  .with_data(json!({
      "reason": super::REASON_LSP_NOT_TRACKING,
      "server": server,
      "path": display,
  }))
}

/// One server's symbols, kept until the whole document is rendered.
///
/// A failed server keeps its place with an empty list and the error it reported,
/// so the document states what happened instead of dropping the entry.
struct SymbolsAnswer {
  server: String,
  symbols: Vec<SymbolRow>,
  error: Option<ProtocolError>,
}

/// One server's symbols answer that failed before anything was asked.
fn failed_symbols(server: &str, error: ProtocolError) -> SymbolsAnswer {
  SymbolsAnswer {
    server: server.to_string(),
    symbols: Vec::new(),
    error: Some(error),
  }
}

#[cfg(test)]
mod tests {
  use std::path::Path;
  use std::sync::Arc;

  use serde_json::json;

  use super::symbols_of;
  use crate::workspace::lsp::position;

  #[test]
  fn inherited_containers_share_one_enclosing_name() {
    let parent = "p".repeat(64 * 1024);
    let children = (0..8_192)
      .map(|index| {
        json!({
            "name": format!("child{index}"),
            "kind": 13,
            "selectionRange": {
                "start": { "line": 0, "character": 0 },
                "end": { "line": 0, "character": 1 },
            },
        })
      })
      .collect::<Vec<_>>();
    let value = json!([{
        "name": parent.clone(),
        "kind": 12,
        "selectionRange": {
            "start": { "line": 0, "character": 0 },
            "end": { "line": 0, "character": 1 },
        },
        "children": children,
    }]);
    let mut files = position::Files::new();
    let mut rows = Vec::new();
    symbols_of(
      &mut files,
      Path::new("/"),
      Some(Path::new("/missing.rs")),
      &value,
      None,
      &mut rows,
    );
    assert_eq!(rows.len(), 8_193);
    assert_eq!(&*rows[0].name, parent.as_str());
    let enclosing = &rows[0].name;
    for row in &rows[1..] {
      let container = row.container.as_ref().expect("inherited container");
      assert!(
        Arc::ptr_eq(container, enclosing),
        "every child shares the parent name"
      );
    }
  }
}
