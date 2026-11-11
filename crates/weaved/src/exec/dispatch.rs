use super::backend::*;
use super::methods::*;
use super::*;

impl Backend for NodeBackend {
    fn execute(&self, request: &Request, watch: &Watch) -> Terminal {
        let Some(method) = Method::parse(&request.method) else {
            return Terminal::Err(methods::unknown(&request.method));
        };
        let Class::Inline(method) = Class::of(method) else {
            return Terminal::Err(methods::unknown(&request.method));
        };
        match method {
            InlineMethod::NodePing => Terminal::Ok(serde_json::json!({})),
            // The one place the full description leaves this node. `name` is the
            // alias the caller resolved, and it need not equal the name this
            // config declares, so the field is decoded (a request without one is
            // a bad frame) and then answered with the truth: the result names the
            // node that actually answered, which is how a caller routed to the
            // wrong machine sees the difference.
            InlineMethod::NodeDescribe => {
                encode(
                    decode::<NodeDescribeParams>(request).map(|_| NodeDescribeResult {
                        name: self.name.clone(),
                        description: self.description.clone(),
                    }),
                )
            }
            InlineMethod::FsStat => {
                encode(decode::<FsStatParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    let mut result = fs::stat(&params)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    Ok(result)
                }))
            }
            InlineMethod::FsList => {
                encode(decode::<FsListParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    fs::list::list(&params)
                }))
            }
            InlineMethod::FsRead => {
                encode(decode::<FsReadParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    let mut result = fs::read(&params, watch)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    Ok(result)
                }))
            }
            // A write, its language-server sync and its formatter pass are one
            // critical section: the version queued for the server is the version
            // whose bytes this call put on disk, and no later write can slip between
            // them. Neither a receipt nor a formatting outcome can fail a mutation
            // that already landed.
            InlineMethod::FsWrite => {
                encode(decode::<FsWriteParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    let wants_format = params.format == Some(true);
                    let budget = Duration::from_millis(request.deadline_ms);
                    let ordered = fs::mutate::exclusive();
                    let mut result = fs::mutate::write_ordered(&params, watch, &ordered)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    let settled = self.settle(
                        result.workspace.as_deref(),
                        &result.path,
                        &result.after,
                        wants_format,
                        true,
                        budget,
                        watch,
                        &ordered,
                    );
                    if let Some(version) = settled.version {
                        result.version = version;
                    }
                    result.after = settled.text;
                    result.lsp = settled.receipts;
                    result.format = settled.format;
                    Ok(result)
                }))
            }
            InlineMethod::FsEdit => {
                encode(decode::<FsEditParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    let wants_format = params.format == Some(true);
                    let budget = Duration::from_millis(request.deadline_ms);
                    let ordered = fs::mutate::exclusive();
                    let mut result = fs::mutate::edit_ordered(&params, watch, &ordered)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    let settled = self.settle(
                        result.workspace.as_deref(),
                        &result.path,
                        &result.after,
                        wants_format,
                        true,
                        budget,
                        watch,
                        &ordered,
                    );
                    if let Some(version) = settled.version {
                        result.version = version;
                    }
                    result.after = settled.text;
                    result.lsp = settled.receipts;
                    result.format = settled.format;
                    Ok(result)
                }))
            }
            InlineMethod::FsDelete => {
                encode(decode::<FsDeleteParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    // The tree is enumerated, refused or removed under the same
                    // slot a write holds: no mutation of this process can see it
                    // half gone, and none can recreate an entry mid-walk.
                    let ordered = fs::mutate::exclusive();
                    let mut result = fs::delete::delete_ordered(&params, &ordered)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    Ok(result)
                }))
            }
            InlineMethod::WorkspaceOpen => encode(
                decode::<WorkspaceOpenParams>(request)
                    .and_then(|params| {
                        self.workspaces.open_with_deadline(
                            &params,
                            Some(Duration::from_millis(request.deadline_ms)),
                        )
                    })
                    .map(|info| self.decorate(info)),
            ),
            // A closed or reloaded workspace loses the servers the old
            // configuration started; the next matching operation starts one again.
            InlineMethod::WorkspaceClose => {
                encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
                    let closed = self.workspaces.close(&params)?;
                    self.lsp.stop_workspace(&params.name);
                    // Only the registration that was closed ends its MCP servers; a
                    // close that arrives after the name was reopened leaves the new
                    // one's processes alone.
                    self.mcp.closed(&params.name, closed.id);
                    Ok(closed.info)
                }))
            }
            InlineMethod::WorkspaceReload => {
                encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
                    let reloaded = self.workspaces.reload_with_deadline(
                        &params,
                        Some(Duration::from_millis(request.deadline_ms)),
                    )?;
                    self.lsp.stop_workspace(&params.name);
                    // A reload is a new generation: the processes started from the
                    // configuration it replaced belong to the previous one.
                    self.mcp.reloaded(&params.name, reloaded.id);
                    Ok(self.decorate(reloaded.info))
                }))
            }
            InlineMethod::WorkspaceStatus => encode(
                decode::<WorkspaceNameParams>(request)
                    .and_then(|params| self.workspaces.status(&params))
                    .map(|info| self.decorate(info)),
            ),
            InlineMethod::WorkspaceList => encode(
                decode::<WorkspaceListParams>(request)
                    .and_then(|params| self.decorated_list(&params)),
            ),
            InlineMethod::JobList => encode(decode::<JobListParams>(request).and_then(|params| {
                let page = select_items(
                    self.jobs.list(),
                    params.selector.as_deref().unwrap_or_default(),
                    JOB_LIST,
                    JOB_LIST.default_items as usize,
                )?;
                Ok(sigil_protocol::JobListResult {
                    jobs: page.items,
                    total: page.total,
                    truncated: page.truncated,
                    next_selector: page.next_selector,
                })
            })),
            InlineMethod::JobGet => encode(
                decode::<JobGetParams>(request)
                    .and_then(|params| self.jobs.get(&params.id))
                    .map(|job| job.snapshot()),
            ),
            InlineMethod::JobKill => {
                encode(decode::<JobKillParams>(request).and_then(|params| self.jobs.kill(&params)))
            }
            InlineMethod::ResultRead => self.result_read(request),
            InlineMethod::ResultList => self.result_list(request),
            InlineMethod::ResultRelease => self.result_release(request),
        }
    }

    fn stream(&self, task: StreamTask) -> Option<BoxFuture<'static, Terminal>> {
        let Some(method) = Method::parse(&task.request.method) else {
            let error = methods::unknown(&task.request.method);
            return Some(Box::pin(async move { Terminal::Err(error) }));
        };
        let Class::Stream(method) = Class::of(method) else {
            return None;
        };
        match method {
            StreamMethod::ShellRun => Some(shell::run(
                task,
                Arc::clone(&self.shells),
                Arc::clone(&self.workspaces),
                Arc::clone(&self.streams),
                self.global_shell,
            )),
            // A search streams no events but needs the stop latch and the relative
            // deadline: a tree walk cannot be interrupted from `execute`, which has
            // no way to ask whether the request still matters.
            StreamMethod::SearchGlob => Some(search::glob(task, Arc::clone(&self.workspaces))),
            StreamMethod::SearchGrep => Some(search::grep(task, Arc::clone(&self.workspaces))),
            // Diagnostics stream no events but need the stop latch and the relative
            // deadline: `wait_ms` bounds one server's wait inside a call whose
            // overall budget and cancellation are the request's own.
            StreamMethod::LspDiagnostics => Some(lsp::diagnostics(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            // Navigation asks only the servers that already hold the document; it
            // starts nothing, so it needs no registry write and no version queue.
            StreamMethod::LspDefinition => Some(lsp::definition(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            StreamMethod::LspReferences => Some(lsp::references(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            StreamMethod::LspHover => Some(lsp::hover(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            // A background job is spawned and registered inside this short future;
            // its output is not part of this request, so no events are sent.
            StreamMethod::ShellStart => Some(shell::start_job(
                task,
                Arc::clone(&self.shells),
                Arc::clone(&self.workspaces),
                Arc::clone(&self.jobs),
                Arc::clone(&self.streams),
                Arc::clone(&self.notices),
                self.global_shell,
            )),
            // The `mcp.*` family talks to a child process and can wait for a
            // handshake, a pagination walk or a tool: every one of them needs the
            // stop latch and the relative deadline, and a dropped call is what makes
            // the SDK send `notifications/cancelled` upstream.
            StreamMethod::McpStart => Some(mcp::start(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpStop => Some(mcp::stop(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpRestart => Some(mcp::restart(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpList => Some(mcp::list(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpDescribe => Some(mcp::describe(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpCall => Some(mcp::call(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
                Arc::clone(&self.streams),
            )),
            // Resource pages and reads are upstream calls like a tool call: bounded
            // by the request's deadline, and dropped when the caller withdraws.
            StreamMethod::McpResources => Some(mcp::resources(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            StreamMethod::McpResource => Some(mcp::resource(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
                Arc::clone(&self.streams),
            )),
            // The image bytes are the events, so this request owns its stream, its
            // stop latch and its deadline.
            StreamMethod::FsImage => Some(fs::image::image(task, Arc::clone(&self.workspaces))),
        }
    }

    fn surface(&self) -> Surface {
        Surface {
            shells: self.shells.info(),
            capabilities: CAPABILITIES
                .iter()
                .map(|capability| (*capability).to_string())
                .collect(),
        }
    }

    fn reclaim_idle(&self, idle: Duration) -> BoxFuture<'static, Vec<IdleStop>> {
        let mcp = Arc::clone(&self.mcp);
        Box::pin(async move { mcp.reclaim(idle).await })
    }

    fn drain_notices(&self) -> Vec<Ready> {
        self.notices.ready(std::time::Instant::now())
    }
}
