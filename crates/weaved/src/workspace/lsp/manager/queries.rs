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

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::ser::{Serialize, SerializeSeq, SerializeStruct, Serializer};
use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::{
  LspAppliedAction, LspCapabilitiesResult, LspCodeAction, LspCodeActionsParams,
  LspCodeActionsResult, LspRenameFileParams, LspRenameFileResult, LspRenameParams, LspRenameResult,
  LspRequestParams, LspServerCapabilities, LspServerStatus, LspServerSymbols, LspStatusResult,
  LspSymbolsParams, LspSymbolsResult,
};
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use vfs_core::{LSP_CAPABILITIES, LSP_CODE_ACTIONS, LSP_STATUS, LSP_SYMBOLS, Selector};
use vfs_render::lsp::{ServerActions, ServerSymbols, SymbolRow, read_actions, read_symbols};

use super::edit::{Gate, apply_steps, merge_steps};
use super::{
  LspRuntime, REASON_LSP_FILE_TYPE, REASON_LSP_UNCONFIGURED, file_path, task_failed,
  unavailable_for,
};
use crate::fs::path;
use crate::observe::Watch;
use crate::workspace::Environment;
use crate::workspace::lsp::server::{Direct, Server};
use crate::workspace::lsp::workspace_edit::{self, Confine};
use crate::workspace::lsp::{LspServer, file_uri, position};

/// `data.reason` for a workspace whose entries can answer nothing for a path.
pub(crate) const REASON_LSP_NO_SERVER: &str = "lsp_no_server";
/// `data.reason` for a code-action query that matched no action.
pub(crate) const REASON_CODE_ACTION_NOT_FOUND: &str = "code_action_not_found";
/// `data.reason` for a code-action apply an action's own server marked disabled.
pub(crate) const REASON_CODE_ACTION_DISABLED: &str = "code_action_disabled";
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
    // Complete unpaged symbol rows from these same answers, before the page
    // selection: no second server call and no dependence on the selector. The
    // borrowed view measures the shared rows without owning every inherited
    // parent name into a wire symbol first, so an over-budget request is
    // refused at `program_bytes: 1` without expanding the fan-out.
    let program = super::program::produce_measured(
      params.program_bytes,
      answers.iter().any(|answer| answer.error.is_some()),
      &ProgramSymbols { answers: &answers },
      || {
        serde_json::to_value(ProgramSymbols { answers: &answers })
          .expect("symbol program data serializes")
      },
    );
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
      program,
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
    let model = path::model(document, Some(root));
    // The complete listing, before any page selection: every action the server
    // offered is a selectable choice in its own order, so a program can choose
    // one and pass its title or 1-based position back as `query` on an apply.
    let program = super::program::produce(params.program_bytes, false, || {
      let mut data = json!({
          "workspace": workspace,
          "path": &model,
          "actions": &listed,
      });
      if let Some(applied) = &applied {
        data["applied"] = json!(applied);
      }
      data
    });
    Ok(LspCodeActionsResult {
      workspace: workspace.to_string(),
      path: model,
      page: super::page::read(Ok(page.page), capability.action.as_ref())?,
      applied,
      program,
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

/// Borrowed program-data view of every server's symbol rows.
struct ProgramSymbols<'a> {
  answers: &'a [SymbolsAnswer],
}

impl Serialize for ProgramSymbols<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut root = serializer.serialize_struct("ProgramSymbols", 1)?;
    root.serialize_field("servers", &ProgramSymbolServers(self.answers))?;
    root.end()
  }
}

struct ProgramSymbolServers<'a>(&'a [SymbolsAnswer]);

impl Serialize for ProgramSymbolServers<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
    for answer in self.0 {
      seq.serialize_element(&ProgramSymbolServer(answer))?;
    }
    seq.end()
  }
}

struct ProgramSymbolServer<'a>(&'a SymbolsAnswer);

impl Serialize for ProgramSymbolServer<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let answer = self.0;
    let mut fields = serializer.serialize_struct(
      "ProgramSymbolServer",
      2 + usize::from(answer.error.is_some()),
    )?;
    fields.serialize_field("server", &answer.server)?;
    fields.serialize_field("symbols", &ProgramSymbolList(&answer.symbols))?;
    if let Some(error) = &answer.error {
      fields.serialize_field("error", error)?;
    }
    fields.end()
  }
}

struct ProgramSymbolList<'a>(&'a [SymbolRow]);

impl Serialize for ProgramSymbolList<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
    for row in self.0 {
      seq.serialize_element(&ProgramSymbol(row))?;
    }
    seq.end()
  }
}

/// One symbol row serialized in the exact `LspSymbol` wire shape while borrowing
/// its shared name and container strings.
struct ProgramSymbol<'a>(&'a SymbolRow);

impl Serialize for ProgramSymbol<'_> {
  fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
    let symbol = self.0;
    let mut fields =
      serializer.serialize_struct("LspSymbol", 5 + usize::from(symbol.container.is_some()))?;
    fields.serialize_field("name", symbol.name.as_ref())?;
    fields.serialize_field("kind", &symbol.kind)?;
    if let Some(container) = symbol.container.as_deref() {
      fields.serialize_field("container", container)?;
    }
    fields.serialize_field("path", &symbol.path)?;
    fields.serialize_field("line", &symbol.line)?;
    fields.serialize_field("column", &symbol.column)?;
    fields.end()
  }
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
