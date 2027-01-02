# Grimoire

Grimoire runs shell, search, language servers and background jobs on nodes. Node and workspace MCP connections also belong to the node. The dsh host handles the separate `global` target: global files, network MCP connections, and the host execution provider. Stored execution results are read-only resources accessed through `read` with `target: "result"`, not execution targets. There is no local fallback: a call whose target is unreachable fails instead of switching targets.

The tool surface is installed by the `grimoire` agent preset; the `standard` preset is unchanged. See [Grimoire mode](modes.md) for the host/mode split and the profile sample.

In Grimoire's Web composer, use `/skill:review` to bring in instructions or `/cmd:review` to expand a task template. Select the source when a name appears more than once. The selection tells the Agent where the text came from, not where to run the task. [Grimoire mode](modes.md) covers private directories, references and workspace registration.

Every call that runs work addresses its target with one `target` string; `job_ls` takes a list of targets, `subagent` takes the child's own `default_target`, and `read` alone also accepts the read-only resource target `result`. Nothing is assembled, parsed, or percent-decoded on the way: the model copies values out of one result into the next call.

## Targets

| `target`         | Meaning                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `global`         | The host virtual layer: global files, host MCP servers, and the host execution provider.                                      |
| `node:<node>`    | One node's node-global layer, addressed by registry alias.                                                                    |
| `ws:<workspace>` | One opened workspace. The alias alone decides the node; the host catalog keeps it unique.                                     |
| `result`         | Read-only resource target for `read` only: this Agent's visible stored results. Never an execution target or a saved default. |

- `global` is a reserved name. A real node can never claim that alias; neither can a real node use `.` or `..`. The trusted list and registry reject those node aliases.
- A workspace alias is a real absolute path on exactly one node. It is a convenience and a service home (`.lsp.json`, `.mcp.json`), not a boundary: with `node:<node>`, an absolute `path` reaches the same bytes.
- Neither a node alias nor a workspace alias is a path, and neither ever appears inside `target` with a path appended.
- `result` is not an execution location and cannot be saved as a default. Only `read` accepts it; `set_default_target` refuses it, and `shell`, the MCP and LSP tools, `write`/`edit`/`delete`, `glob`/`grep`, workspace tools, and job control refuse it before dispatch. Explicit `target: "result"` neither reads nor changes this Agent's default target and does not require `global` permission.
- A job control reference (`target` plus job `id`) and a stored result address (`target: "result"` plus an opaque `path`) are distinct. Neither substitutes for the other, and neither grants access to the other.
- `node_ls` and `ws_ls` are how the model discovers targets; `node_ls` gives `node:<node>` in its `Target` column, `ws_ls` gives `ws:<workspace>` on every row, and `ws_open` returns `target=ws:<workspace>`. Copy those strings verbatim into the next call; do not assemble `node:` or `ws:` yourself. Owning nodes shown in workspace rows are plain facts, not callable targets.

## The default target

`get_default_target` reads this Agent's default and `set_default_target` sets it, so most calls can omit `target`:

```json
{}
```

The getter answers `{ "target": "ws:proj" }` with the visible text `default target: ws:proj`, or `{ "target": null }` with `default target not set`. It takes no arguments and does not resolve the saved target: a closed workspace or offline node still shows the address that was saved, and later calls still authorize it. `result` is never returned as a default.

`set_default_target` replaces it:

```json
{ "target": "node:dev" }
```

- **Replacement, never a merge.** An explicit `target` on a call entirely replaces the default. `node:dev` never inherits a workspace from the default, and `ws:proj` never inherits a node.
- Omitting `target` in `set_default_target` clears the default and answers `{ "target": null }`.
- The default is per Agent. A subagent starts with no default and does not inherit its parent's; it may set its own only inside the permissions fixed at creation.
- `ws_ls` with no target lists every permitted workspace rather than falling back to the default node, and `set_default_target` with no target clears rather than resolving the old default.
- The default is ergonomics, not a permission or a limit: authorization still runs on every call.

## Resolving a call

```text
explicit target  >  this Agent's default target  >  target_invalid (reason target_missing)
```

- The string is parsed before anything leaves the host. For execution targets only `global`, `node:<name>`, and `ws:<name>` exist; an empty name, a dot segment, or a character outside the registry alphabet is `target_invalid` with reason `malformed_target`. `read` separately accepts the resource target `result`.
- Each tool declaration allows a fixed set of target kinds. A well-formed target of the wrong kind is `target_invalid` with reason `kind_not_allowed`; for example the fourteen `lsp_*` tools accept only `ws:`, and only `read` accepts `result`.
- A `ws:<name>` is resolved through the host catalog. One node holding it is used; none is `target_invalid` with reason `workspace_unknown`, several are `target_invalid` with reason `workspace_ambiguous` and the candidate nodes in `error.data`.
- Authorization runs before existence is reported. A denied target is `target_denied` whether or not it exists, so an unauthorized caller cannot tell a hidden workspace from a missing one. A successful `ws_open` whose bound alias is denied keeps its metadata and lease but reports `target: null` / `target=none` rather than a callable alias.
- `path` and `workdir` are relative for `ws:` targets and absolute for `node:` targets. A `global` target uses paths in the global virtual layer, which are relative (`.` is its root; `commands`, `skills`, and skill attachment directories are virtual directories). For `target: "result"`, `path` is not a filesystem path: exact `.` lists stored results, and any other legal value is a system-issued opaque logical result address.

## Tool surface

Run `pnpm --filter arcanist inspect:tools` to inspect compiled routing, execution,
timeout units and pagination by operation. These are contract properties, not a
list of tools, targets or live services available to a particular Agent.

| Tool                     | Parameters                                                                                                                        | Does                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `node_ls`                | `selector?`                                                                                                                       | List nodes.                                                           |
| `node_info`              | `target?`, `selector?`                                                                                                            | Describe `global` or one node; page the document.                     |
| `ws_open`                | `target?` (`node:` only), `path`, `name?`                                                                                         | Bind an absolute path to a workspace alias; acquire a lease.          |
| `ws_close`               | `target?` (`ws:`), `timeout_ms?`                                                                                                  | Close the workspace after other leases release it.                    |
| `ws_ls`                  | `target?` (`node:` filter), `selector?`                                                                                           | List permitted workspace aliases.                                     |
| `ws_stat`                | `target?` (`ws:`), `selector?`                                                                                                    | Report live status; page the merged LSP/MCP services.                 |
| `get_default_target`     | none                                                                                                                              | Read this Agent's saved default target.                               |
| `set_default_target`     | `target?`                                                                                                                         | Set or clear this Agent's default target.                             |
| `read`                   | `target?` (`global`/node/ws/`result`), `path`, `selector?`                                                                        | File page, directory entries, image, or stored result list/page.      |
| `write`                  | `target?`, `path`, `content`                                                                                                      | Create or replace one file.                                           |
| `edit`                   | `target?`, `path`, `old_string`, `new_string`, `replace_all?`                                                                     | Literal replacement in one file.                                      |
| `apply_patch`            | `target?` (node/ws), `input`                                                                                                      | Apply a multi-file UTF-8 patch on one target.                         |
| `delete`                 | `target?`, `path`, `recursive?`                                                                                                   | Remove one entry or a tree.                                           |
| `glob`                   | `target?` (node/ws), `path?`, `pattern`, `selector?`                                                                              | List matching paths under one directory.                              |
| `grep`                   | `target?` (node/ws), `path?`, `pattern`, `include?`, `mode?`, `selector?`                                                         | Search file contents under one directory, optionally one file glob.   |
| `shell`                  | `target?` (node/ws), `workdir?`, `command`, `description?`, `shell?`, `fresh?`, `run_in_background?`, `wait_ms?`, `timeout_ms?`   | Run a foreground command or an independent job.                       |
| `transfer`               | `from`, `to`, `include?`, `exclude?`, `gitignore?`, `overwrite?`, `description?`, `timeout_ms?`, `wait_ms?`, `run_in_background?` | Copy a file or tree between two explicit node/workspace targets.      |
| `code_mode`              | `code`, `description?`, `timeout_ms?`, `wait_ms?`, `run_in_background?`, `reset?`                                                 | Run one async TypeScript body in an isolated Agent Kernel.            |
| `job_ls`                 | `targets?`, `selector?`                                                                                                           | List jobs across targets, or filter named ones.                       |
| `job_kill`               | `target?` (node/ws), `id`, `reason?`                                                                                              | Stop one background job.                                              |
| `mcp_ls`                 | `target?`, `server?`, `selector?`                                                                                                 | List compact MCP tool summaries (names, descriptions, required).      |
| `mcp_tool_describe`      | `target?`, `server`, `tool`, `selector?`                                                                                          | Describe one MCP tool, including its input schema.                    |
| `mcp_tool_call`          | `target?`, `server`, `tool`, `arguments?`, `timeout_ms?`                                                                          | Call one MCP tool.                                                    |
| `mcp_res_ls`             | `target?`, `server`, `selector?`                                                                                                  | List one server's MCP resources.                                      |
| `mcp_res`                | `target?`, `server`, `uri`, `selector?`                                                                                           | Read one MCP resource by URI.                                         |
| `reload`                 | `target?`, `component?`, `server?`, `reason?`, `timeout_ms?`                                                                      | Reconcile services or reset a shell on one selected target.           |
| `reload_reply`           | `request`, `decision`, `reason?`, `retry_after_ms?`                                                                               | Answer a reload request addressed to this Agent (direct only).        |
| `lsp_ls` … `lsp_request` | `target?` (`ws:`), operation arguments, `timeout_ms?`                                                                             | Fourteen workspace-only language-server tools; see `docs/lsp.md`.     |
| `recall`                 | `targets?`, `match?`, `query?`, `limit?`, `receipt?`, `selector?`                                                                 | Search any/all selected spaces, list recent items or check a receipt. |
| `retain`                 | `targets`, `text`                                                                                                                 | Save once for all selected targets (root only).                       |
| `memory_edit`            | `targets`, `id`, `revision`, `text`                                                                                               | Correct one editable record (root only).                              |
| `forget`                 | `targets`, `id`, `revision`                                                                                                       | Suppress a record without promising erasure (root only).              |
| `memory_delete`          | `targets`, `id`, `revision`; `scope` only with source deletion                                                                    | Delete a record or, when supported, its source (root only).           |
| `subagent`               | `description`, `prompt`, `permissions`, `default_target?`, `name?`, `provider?`, `model?`, `reasoning_effort?`                    | Start a managed child with fixed target permissions.                  |
| `subagent_fork`          | `description`, `prompt`, `permissions`, `default_target?`, `name?`, `provider?`, `model?`, `reasoning_effort?`                    | Start a same-authority child sharing completed history.               |
| `present`                | `target?` (node/ws), `files`                                                                                                      | Declare 1–4 existing files as final deliverables in Web.              |
| `wait`                   | `jobs?`, `subagents?`, `mode?`, `timeout_ms?`                                                                                     | Wait for jobs and subagents until one settles or a message arrives.   |

The fourteen LSP tools are `lsp_ls`, `lsp_stat`, `lsp_capabilities`,
`lsp_diagnostics`, `lsp_definition`, `lsp_implementation`,
`lsp_type_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`,
`lsp_code_actions`, `lsp_rename`, `lsp_rename_file`, and `lsp_request`. Every one is
workspace-only and accepts an optional `timeout_ms` in milliseconds, between 5000
and 300000 when supplied; `docs/lsp.md` has the argument table and defaults.
Language-server configuration is reloaded with `reload` (`component: "lsp"`),
not an `lsp_*` tool.

The surface does not grow with the number of nodes, workspaces, servers, or jobs: those are values inside results, and the listing tools report them. A row returns the alias or name the next target is built from, and a job row returns its own `target` spelling.

The catalog includes five [memory](memory.md) tools and the optional `code_mode` executor. Each Agent sees only the tools available to its role and deployment. If the [host isolation check](code-mode.md#host-configuration-and-requirements) fails in the default `auto` mode, `code_mode` is omitted. Static views and catalogs page their own documents and never create a stored result; five operations can hand back a stored result (`code_mode`, `shell`, `transfer`, `mcp_tool_call`, `lsp_request`), and `wait` is the one interruptible call. `read` lists or pages stored results only when its target is `result`.

Every reading tool shares one `selector` grammar and one line profile. Directory, search, status, and catalog selectors count lines of the rendered document, including headings and table headers.

| Mode    | Accepts                                                               | Omitted selector |
| ------- | --------------------------------------------------------------------- | ---------------- |
| text    | logical ranges, folded ranges, `raw`                                  | `folded:1-2000`  |
| `image` | the text grammar, or exactly one image token (`read` only, exclusive) | `folded:1-2000`  |

Directory, search, status, and catalog views (such as `mcp_ls`, and `read` with `target: "result"` and `path: "."`) generate Markdown. `read` keeps actual files and existing global text as written; with `target: "result"` it lists results or serves the captured body, and `mcp_res` serves the resource's text. All use the same line core. A folded line is at most 240 graphemes, `↳` marks a continuation, and a page may begin or end in the middle of one logical line. Result reads use the text selector grammar only; `img` is not accepted on the `result` target.

`raw` means only "drop the `N:` prefix", never a second format. `raw` and `folded:` are mutually exclusive, and one call uses one coordinate.

A page that stops early carries `next_selector`; pass it back unchanged. An explicit range is served whole, a range past the end of the document is an empty page with `total_lines`, and no page carries a byte budget. `docs/files.md` defines the tokens once; `docs/search.md`, `docs/jobs.md`, `docs/lsp.md`, and `docs/workspaces.md` describe their own documents.

## Timeouts and budgets

Defaults fill only an omitted field. Explicit `null`, zero, negative, fractional, or overflowing timeout values are rejected rather than replaced, guessed, or converted to another unit; the error names the field and the smallest legal example. Every Grimoire-owned timeout field is in **milliseconds**. Deadline fields are named `timeout_ms`, including all fourteen LSP tools (`5000`–`300000`, defaults shown below) and `reload` (`1`–`2147478647`, default `60000`); `reload_reply`'s optional `retry_after_ms` (`1`–`2147478647`) is a suggested wait and never extends a deadline. `wait_ms` is a separate foreground handoff clock, not an execution deadline.

| Operation              | Field and unit               | Default when omitted                                               | Expiry and waiting                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Foreground `shell`     | `timeout_ms` (ms), `wait_ms` | `timeout_ms` `120000`; `wait_ms` `30000`                           | `timeout_ms` is the hard command budget, including queued and preparation time. `wait_ms` hands a running command off as a job without replay, keeping its shell slot and remaining hard deadline. An expired queued call never starts. A command stopped by `timeout_ms` returns `timeout` with `data.reason: "command_timeout"` and captured output. |
| Background `shell`     | `timeout_ms` (ignored)       | none                                                               | An explicit `run_in_background: true` start has no command budget and ignores both `wait_ms` and `timeout_ms`; the job runs until it ends or is killed.                                                                                                                                                                                                |
| `code_mode`            | `timeout_ms` (ms), `wait_ms` | deployment `codeMode.timeoutMs` (`120000` by default) and host cap | `timeout_ms` is the hard budget including queue time, preparation, awaited calls and user interaction. `wait_ms` hands the same round off as a controller job; the hard deadline continues. A smaller explicit value wins; a larger value is capped. Expiry cancels outstanding requests without rollback. The schema declares no fixed default.       |
| `transfer`             | `timeout_ms` (ms), `wait_ms` | `timeout_ms` `600000`, maximum `86400000`; `wait_ms` `30000`       | `timeout_ms` is the total setup and transfer limit. `wait_ms` hands the copy off as a controller job without replay; its total deadline continues.                                                                                                                                                                                                     |
| `mcp_tool_call`        | `timeout_ms` (ms)            | `120000`                                                           | The node cancels the MCP call at the budget.                                                                                                                                                                                                                                                                                                           |
| Ordinary `lsp_*` calls | `timeout_ms` (ms)            | `30000`                                                            | Bounds the query; supplied values must be `5000`–`300000`.                                                                                                                                                                                                                                                                                             |
| `lsp_diagnostics`      | `timeout_ms` (ms)            | `60000`                                                            | Bounds the diagnostics query; supplied values must be `5000`–`300000`.                                                                                                                                                                                                                                                                                 |
| `reload`               | `timeout_ms` (ms)            | `60000`, range `1`–`2147478647`                                    | Bounds only the caller's wait for preview, approval handoff, and commit. Accepted work continues; expiry answers `timeout` with `data.reason: "reload_in_progress"` (global MCP may use `mcp_reload_in_progress`). A pending approval request expires after `300000` ms.                                                                               |
| `reload_reply`         | `retry_after_ms` (ms)        | none; only with `defer`                                            | A suggested wait only; it does not extend the request expiry. Range `1`–`2147478647`.                                                                                                                                                                                                                                                                  |
| `ws_close`             | `timeout_ms` (ms)            | `10000`                                                            | Graceful-close wait budget. Expiry answers timeout with `ws_close_in_progress` while accepted cleanup continues.                                                                                                                                                                                                                                       |
| `wait`                 | `timeout_ms` (ms)            | `30000`, capped at `600000`                                        | Waiting ends; it does not cancel jobs or subagents. Existing semantics are unchanged.                                                                                                                                                                                                                                                                  |

Command execution deadlines, foreground handoff clocks, caller wait budgets, RPC transport deadlines, and cancellation are separate. A foreground shell or MCP call timeout terminates or cancels the upstream work; stopping a reload or workspace close wait, or letting a `wait` expire, does not cancel work already accepted. File and search calls have internal request budgets but no public timeout field. A user question pauses only foreground `wait_ms`, never `timeout_ms`; see [Code mode](code-mode.md#questions-and-interactions).

## Reloading targets

`reload` reconciles services or resets persistent shells on the resolved target. `component` defaults to `all`. `server` is an exact configured server name and is accepted only with `component: "mcp"` or `"lsp"`; omit it to act on every server of that component. Blank names and `"*"` are rejected. `reason` is trimmed and at most 512 characters. `target` accepts `global`, `node:<node>`, or `ws:<workspace>` and falls back to the Agent's default target.

| Target           | `all` (default)                                                            | `mcp`                 | `lsp`                 | `shell`                    |
| ---------------- | -------------------------------------------------------------------------- | --------------------- | --------------------- | -------------------------- |
| `global`         | all global MCP servers                                                     | global MCP servers    | rejected: no LSP      | rejected: no shell         |
| `node:<node>`    | node MCP servers and your persistent shell                                 | node MCP servers      | rejected: no LSP      | your persistent shell only |
| `ws:<workspace>` | project environment, MCP, LSP, and every persistent shell of the workspace | workspace MCP servers | workspace LSP servers | your persistent shell only |

- On a `ws:` target, `component: "all"` re-resolves the project environment, rotates the workspace registration, and resets the workspace's persistent shells; later calls use the new environment and baseline. `component: "shell"` resets only the caller's persistent shell and is private.
- On a `node:` target, `component: "all"` re-reads node MCP servers and resets only the caller's persistent shell. Other settings in `weaved.toml` are not hot-reloaded by this mechanism.
- On `global`, only MCP servers exist: `all` and `mcp` both reconcile the trusted plugin map's servers, and `server` requires `component: "mcp"`.
- Configuration changes stay pending until `reload` applies them: `[mcp.servers]` in a node's `weaved.toml`, `.mcp.json` and `.lsp.json` in a workspace, and an updated trusted host `mcp` map. A malformed file leaves the applied configuration and processes in place. Other holders of a workspace share pending configuration, and a newer change made during a reload can remain pending afterwards. Reloading only `mcp` or `lsp` never resolves a workspace environment.
- Overlapping reloads do not run together: a selected resource that is switching, still serving requests, or draining answers `precondition_failed` with `reload_busy`. A configuration change made during a reload can remain pending after it finishes, and a later reload reads the current configuration afresh. Configuration, service instance, or authority changes after preview answer `precondition_failed` with `reload_stale` or `reload_revision_changed`. A node without the scoped-reload capability answers `precondition_failed` with `reload_unsupported`. A `bad_frame` / `invalid_arguments` refusal names an unknown component, a component the target lacks, or an invalid `server`/`reason`/`decision`.

### Shared impact and approval

When the selection's MCP or LSP resources are in use by other Agents (an active request or retained service use; workspace `all` is handled below), `reload` requires a short `reason`. Without it the call fails with `precondition_failed`, `data.reason: "reload_reason_required"`, and `affected_agents` / `affected_resources`. With a reason, it returns `{ "status": "pending", "request": "<id>", "expires_in_ms": ... }` and each affected Agent receives a `[reload request]` notice carrying `request`, `target`, `impact`, `from`, `reason`, and `expires_in_ms`.

- The addressed Agent answers with the **direct** `reload_reply` tool: `{ "request": "<id>", "decision": "approve" | "reject" | "defer", "reason"?, "retry_after_ms"? }`. `request` and `decision` are required; `reject` and `defer` require a `reason`; only `defer` may include `retry_after_ms` (`1`–`2147478647`, a suggestion that never extends expiry). The reply returns `{ "request", "status": "approved" | "deferred" | "rejected" }`. An identical repeat is idempotent; after a final decision a different reply fails with `precondition_failed` / `reload_reply_conflict`. `defer` is not consent: the Agent may answer again.
- All affected Agents must approve before the accepted work runs. A `reject` finishes the request as rejected. A changed impact issues a new request id and closes the old one (`impact changed; pending <new id>`); lost authority fails with `reload_stale`; an unanswered request expires after `300000` ms (`reload_expired`); a reply with no current request for this Agent fails with `reload_reply_invalid`. If the direct caller cancels while waiting, the request is cancelled. The owner receives `[reload <request>]` notices for final status, stale/cancel/expiry events, or `completion unknown; do not repeat`.
- A workspace `all` takes no votes from other lease holders; holders are notified afterwards with `[workspace reloaded] <target>: <status>` (plus any recorded lost resources).
- `pending` is not completion and does not mean the service reloaded. `timeout_ms` bounds only the caller's wait; accepted work continues. After a timeout, check `mcp_ls`, `lsp_stat`, `ws_stat`, or `node_info` rather than submitting the reload again.

### Reload result

A completed or partial `reload` returns `{ "target", "status": "completed" | "partial", "outcomes": [...] }`. A pending shared-impact approval returns `{ "status": "pending", "request": "<id>", "expires_in_ms": ... }` with no `target` or outcomes. Each outcome carries `component` (`mcp`, `lsp`, `shell`, or `env`), `status` (`restarted`, `stopped`, `reset`, `unchanged`, or `failed`), optional `server` and `action` (`started`, `restarted`, or `removed`, reported by the global MCP plane), and `error` when failed. `partial` means at least one outcome failed; other outcomes remain applied and a failed start does not roll back other services or an installed environment. Inspect individual outcomes on a `partial` result. The text form of a completed or partial result is `reload <target>: <status>` followed by one line per outcome.

The command bridge exposes the same contract as `targetcall reload <layer> [--component all|mcp|lsp|shell] [--server NAME] [--reason TEXT] [--timeout_ms MS] [--json]`; see [Shell](shell.md#command-bridge). The layer is required and must be a visible layer of that shell; the route has no target override. A shell cannot reset the shell running it: `component: "shell"` or `"all"` on the shell's own layer fails with `precondition_failed` (`reload_self_wait`) before preview. The old `mcp_reload` and `lsp_reload` tools are retired with no aliases. `reload_reply` is a direct tool only; none of the three is a bridge command or alias.

## How calls flow

Use a direct tool for a small result or when the next step needs judgment. For repeated lookups, cross-target comparisons or large inputs, read and filter inside `code_mode` before returning a summary. For pipelines or scripts that another Agent can run on the same workspace, use `shell` with `targetcall` (also `__targetcall` and `tgtcl`) or its MCP/LSP aliases. Each invocation uses the caller's permissions.

1. `node_ls` shows each node's `Target` (`node:dev`); `ws_ls` lists open workspaces as `ws:<name>`; `ws_open { target: "node:dev", path }` binds one and returns `target=ws:<name>`, the actual bound alias, its path, and the observed state.
2. `get_default_target {}` reads this Agent's saved default (`{ "target": null }` when unset); `set_default_target { target: "ws:proj" }` replaces it, and an explicit `target` on any later call still wins.
3. With a `ws:` target, `path` and explicit `workdir` are relative to the workspace root; with a `node:` target they are absolute. Omitting `shell.workdir` keeps the current foreground directory on supporting Bash and PowerShell nodes; a first call, `fresh` run, or job uses the target baseline. If state is lost, choose an explicit `workdir`. Omitting `glob.path` or `grep.path` always uses the target's safe default, not the shell's directory. See [Shell](shell.md#foreground-state). A `global` path names a file in the virtual layer; a `result` path is not a filesystem path.
4. `mcp_ls` returns compact MCP tool summaries (tool name, description, and any declared unconditional top-level required argument names), not whole input schemas; `mcp_tool_describe` returns the TypeScript type, call fragment, and raw `inputSchema`, then `mcp_tool_call` runs the tool. A known server and tool can go straight to `mcp_tool_describe` without a prior `mcp_ls`. `lsp_ls` shows servers before a semantic `lsp_*` call.
5. Results are fields. Copy target spellings, `path`, `server`, `tool`, `selector`, trusted read-receipt arguments, and job ids (for job control only) from results into the next call instead of guessing them.
6. Errors name the fix: `target_invalid` (reason `target_missing`) means pass `target` or call `set_default_target`; reason `workspace_unknown` means `ws_ls` or `ws_open`; `target_denied` means the target is outside this Agent's permissions.
7. `code_mode { code, description?, timeout_ms?, wait_ms?, run_in_background?, reset? }` runs one async TypeScript body in this Agent's persistent sandbox Kernel. Bind targets with `target("global"|"node:<node>"|"ws:<workspace>")`, read files with `receiver.fs`, call other tools by name with one business-argument object, and inspect members with `receiver.tools()` and `receiver.describe({name})`. `target("result").read({path, selector?})` reads stored results; use `host.tools()`, `host.describe({name})` and `await host.todo_write({todos})` for permitted session tools, and `transfer({from,to})` between explicit targets; see [Code mode](code-mode.md).
8. On a supporting node, `targetcall` and its shortcuts are available for the current foreground call or registered job, not for an entire persistent shell session. Existing PATH entries take precedence; use `"$TARGETCALL_BIN"` to address the injected executable explicitly, never to retry a failed operation. Run `targetcall ls` for shortcuts, `targetcall help` for command families, or `targetcall host ls` for session methods the active script may call. See [Shell](shell.md#command-bridge) for aliases, routing, options, and exit codes.
9. `wait_ms` hands a running foreground `shell`, `code_mode` or `transfer` off as a job without replaying it; `timeout_ms` remains the hard deadline. Copy the returned job reference exactly: `{target, id}` for a node job (shell) or `{id}` for a controller job (code_mode, transfer). Use `job_ls`/`wait`/`job_kill` for control and the separate `read` result receipt for output. An explicit `run_in_background: true` starts independently; only jobs that finish after handoff or explicit background send one `job_finished` notice. See [Background jobs](jobs.md).
10. `apply_patch` changes several files on one target after validating paths, observations and hunks; a commit-time failure stops without rolling back earlier files. `present` declares one to four existing files on one node/workspace target as deliverables in a host with a presentation channel (Grimoire Web). See [Files](files.md).
11. `subagent` starts a managed child with fixed permissions; `name` must be unique among siblings (or omitted for `agent-1`, `agent-2`, …), the returned `name` addresses messages and `activation_id` waits. `subagent_fork` shares completed history only when effective target permissions equal the parent's and the history is provably shareable; otherwise use `subagent`. Completion sends one `subagent_finished` advisory. See [Background jobs](jobs.md#subagent).

## The global layer

`target: "global"` addresses the one dsh-side layer. It is backed by dsh's storage domain and holds the user-global rules, commands, and skills:

| Path                     | What it is                                           |
| ------------------------ | ---------------------------------------------------- |
| `AGENTS.md`              | The global rules file.                               |
| `commands/<name>.md`     | One user command template.                           |
| `skills/<name>/SKILL.md` | One global skill's manifest and discovery entry.     |
| `skills/<name>/...`      | That skill's attachments, references, and templates. |

- `read`, `write`, `edit`, and `delete` with `target: "global"` operate on that virtual filesystem. `read { "target": "global", "path": "." }` lists the root; `commands`, `skills`, `skills/<name>`, and nested attachment directories list the stored files below them with their full virtual paths, paged by selector. A file path is not a directory, and an empty virtual directory renders `No entries.`.
- A single file body over 64 KiB is refused with `path_invalid` and `data.reason: "body_too_large"`. A stored body above that cap stays readable. A skill directory holds at most 32 files, including its manifest and attachments, so every normally created skill remains removable.
- `delete { "target": "global", "path": "skills/<name>" }` removes the whole skill directory (manifest and attachments) atomically; more than 32 stored members is refused with `path_invalid`, `data.reason: "too_many_entries"`, and nothing is removed. Deleting `skills/<name>/SKILL.md` directly is refused: the whole skill is removed through its directory. Deleting a command or one skill attachment removes only that file. In Code Mode, deleting a file requires its complete observation, and deleting a skill requires observations of its manifest and every current attachment; changed, added, or unobserved members refuse the whole removal with nothing deleted.
- The layer is text. It holds rules and guidance; it does not hold executables. A skill that needs a script keeps it where the script can run: on a node, under `.agents/skills`, the agents root, or the workspace, maintained with `read`/`write`/`edit` and run with `shell`.
- `shell`, `glob`, `grep`, the `lsp_*` tools, and jobs do not accept the global target. Stored results are not global files: read them through `target: "result"`; that read does not require `global` permission, and it checks original ownership rather than current source-target permission. Image reads are not served there either.
- Written global paths use lowercase letters, digits, `.`, `_`, and `-` per segment, excluding `.` and `..`; absolute paths, traversal, backslashes, invalid names, and unknown shapes are refused. Skill and command names use the same alphabet.
- When the deployment has no open `grimoire_files` domain, every global file call answers `storage_unavailable` and writes fail closed. There is no in-memory or local fallback.
- The domain is append-audited: each change records the domain, the operation, a hash of the key, and the outcome — never the body. Secrets do not belong in this layer.
- Rules, commands, and skills are ordinary files in all three tiers (global, node, workspace). `read`, `write`, `edit`, and `delete` are the verbs; there is no skill-specific tool and no global shell.

## Results

A foreground `shell` past its inline budget, a `shell` job, an oversized `code_mode` output or `transfer` report from a foreground call or controller job, an oversized `mcp_tool_call` answer, or an oversized `lsp_request` reply is a **stored result**. Small outputs stay inline unless an interrupted foreground call needs to preserve what it captured. The captured body belongs to the original execution provider, and `read` serves it as a read-only resource through `target: "result"`:

```text
read({ target: "result", path: "." }) // list this Agent's visible stored results
read({ target: "result", path: "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c" }) // read a page
read({ target: "result", path: "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", selector: ["-100"] })
```

- `path` is required. Only exact `.` lists results. Any other legal `path` is a system-issued opaque 32-character lowercase hexadecimal logical result ID, not a provider-local id. Missing, `null`, empty or whitespace paths, `./`, multi-segment paths, traversal forms, and URIs are rejected without path normalization. A normal file target with a same-named file still reads that file; no read call guesses `result` from the path.
- Listing and content use their normal logical-line, folded-line, `raw`, and `next_selector` rules, but never accept `img`. Continuation keeps `target` and `path` and changes only `selector`. Open streams, missing heads, truncation, and incomplete facts stay visible; reading a continuation never reruns the producer.
- A trusted receipt supplies arguments that can be passed straight to `read`: `{ "target": "result", "path": "...", "selector": [...] }`. For programmatic callers this is `execution.stored` with no `.id`. Model hints use the same logical address: `read with read { target: "result", path: "...", selector: ["-200"] }` for shell and MCP, `stored: read ...` or `next: read ...` for LSP, `; read: read ...` on a job notice, and `next: read ...` on a page. A business payload field with a similar name does not constitute a trusted reference.
- Once registered, results are visible only to the stable Agent that created them; visibility does not recheck current permission on the source target. Changing model or default target, or losing source-target permission, does not affect existing results. Other Agents, including parents, children, and job controllers, cannot read them; the source provider still checks original ownership and physical availability. Permission to read a file does not grant access to an arbitrary result, and possessing an ID does not grant access. Unknown, unauthorized, and expired results are indistinguishable as `gone` with `data.reason: "result_unavailable"`; only the original owner may be told that the provider is temporarily offline. Reading a result never proves a file version or grants work on its source target.
- Storage keeps the original Agent, workspace alias, and canonical project root binding. Reopening the same alias on another directory does not transfer access, and neither a sibling workspace nor an enclosing `node:` target can read them. Restoring the original identity and binding permits continuation of unexpired results. Normal expiry still applies; old results without verifiable historical ownership are not reassigned.
- An interrupted foreground Shell result can be registered after the same Agent inspects the still-authorized original target with `node_info` or `ws_stat`; see `docs/shell.md`. The listing itself never recovers results or retries the command.
- Listing returns only records currently visible to this Agent with stable pagination, using the logical `path` in the ID column. It neither broadcasts to other Agents, fetches bodies, nor renews a result's lease. A read fetches only the requested page from the original provider, not the whole body.
- A logical ID is published only after persistent registration and is unique and non-reusable within the deployment. Background admission, repeat delivery, restart recovery, and the completion notice use the same logical reference. If registration fails, the execution fact remains without a dead link and the work is not replayed. A late notification after reclamation cannot revive an expired result.
- A result address is not a physical locator: it is not a provider-local id, job id, node or workspace alias, filesystem path, storage path, or URI, and it does not reveal where a provider keeps the bytes. A job ID and a result path are not interchangeable.
- Reading a result never observes a file and never establishes an observation for a same-named file. `read` with an ordinary file target is unchanged and records file observations as documented in `docs/files.md`.
- `lsp_request` runs its method once. A reply within the inline budget stays in the body; a larger reply is sealed on the node and its trusted receipt names the same logical result for later pages. The reply is never regenerated for a later page.
- Line numbers are one monotonic sequence over the merged stream: any channel's newline ends a real line, and `↳` marks the continuation of a folded long line. There is no channel parameter and no page token.
- `facts` reports `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and, for a command, `exit_code`, `signal`, `duration_ms`.
- Reading a static document — a file, a directory, a catalog, an LSP status page — never creates a stored result, however many pages it takes.

## Big MCP responses

For programmatic callers, `execution` records the actual execution target
separately from the service's own value. When output is stored,
`execution.stored` is `{ "target": "result", "path": "...", "selector": [...] }`
with no `.id`. Only that trusted, deployment-issued reference authorizes a
continuation attempt; a field named `result_id`, `result`, `path`, or `selector`
in a tool's business data does not. Reading still checks original ownership by
stable Agent identity, without rechecking current permissions on the source target.

The host and node providers share one result contract, so logical references, ownership, pages, retention, and continuation behave the same:

- `mcp_tool_call` is dynamic execution. A response within the 50 KiB inline budget keeps the tool's structured value untouched. A larger one becomes a stored result on the selected provider: a node for `node:`/`ws:` targets, or the host for `global`. The answer carries the tail, a trusted read receipt (`execution.stored` for programmatic callers), `facts.parts` (one entry per content block: index, kind, mime, bytes, stored) and a summary value `{ result, bytes, complete, parts, isError? }`; pass the receipt's arguments to `read` to read the body. Do not treat the summary field named `result` as the trusted receipt.
- Blocks that are not text (image, audio, a binary resource) never enter the stored body; they are listed in `facts.parts` and projected separately from the text body.
- `mcp_res` is a static, re-readable resource on every target. Its text is paged directly with `selector` and `next_selector`; it never creates a stored result, even when large.

## Errors

`error.code` is a stable identifier and is never reused. `error.message` may change and is not meant to be parsed; structured detail lives in `error.data`.

| Code                                              | Meaning                                                                                                                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`                                  | Malformed target, wrong target kind, no target and no default, or an unknown/ambiguous workspace alias. `data.reason` distinguishes them.                                                             |
| `target_denied`                                   | The target is outside this Agent's permissions. Decided before existence.                                                                                                                             |
| `target_required`                                 | An operation that needs a workspace (LSP, workspace services) resolved none.                                                                                                                          |
| `gone`                                            | Stored result unavailable: unknown, unauthorized, expired, or its provider is unreachable (`data.reason: "result_unavailable"`). What the caller is allowed to distinguish is limited by that reason. |
| `path_invalid`                                    | Path shape, traversal, a missing target, a non-empty directory, or too many entries.                                                                                                                  |
| `bad_frame`                                       | A malformed result path, a bad selector profile, an empty `targets` list, or an uncompilable pattern.                                                                                                 |
| `timeout` / `cancelled`                           | The deadline elapsed, a cancellation was observed, or an accepted reload still continues.                                                                                                             |
| `interaction_unavailable` / `interaction_timeout` | A user question is unavailable in this call (child, background, no interactive channel, or exhausted budget), or it expired unanswered.                                                               |
| `precondition_failed`                             | A lease or staleness precondition refused the change (`ws_in_use`, `stale_version`, `already_exists`), or a host/command registration changed (`stale_registration`).                                 |
| `version_mismatch`                                | The node speaks an incompatible protocol version.                                                                                                                                                     |
| `overloaded`                                      | Too many requests in flight, or too many retained jobs.                                                                                                                                               |
| `upstream_error`                                  | The node refused or failed; `data.reason` carries the structured detail.                                                                                                                              |

Field-validation failures are schema errors raised before the call, not `path_invalid`. Target and permission codes are decided before any request leaves; path and capability codes are decided by the node.

## Pages

- [Installation](deployment.md) — a NixOS node and the controller image, pairing, state and recovery.
- [Nightly and local verification](development/ci.md) — automatic publication on `main` pushes and contributor checks.
- `docs/nodes.md` — `node_ls`, `node_info`, node metadata and descriptions, configuration, identity, deployment.
- `docs/workspaces.md` — `ws_open`/`ws_close`/`ws_ls`/`ws_stat`, leases, services, the `open` context push, MCP.
- `docs/files.md` — `read` (files and stored results), `write`, `edit`, `delete`, `apply_patch`, `present`, `transfer`, images, path shapes.
- `docs/code-mode.md` — `code_mode`, receivers, Kernel lifetime, budgets, host configuration, results.
- [Memory](memory.md) — project discovery, multi-target recall, correction, durable delivery and privacy.
- [History compaction](../packages/dsh-modify-memory/README.md) — local maintenance, Snap, summaries and native replay.
- [OMP extension](../packages/omp-legendlore/README.md) — explicit shared memory without a shared workspace or queue.
- `docs/shell.md` — the `shell` tool, families, workdirs, environment, results, command bridge.
- `docs/jobs.md` — `job_ls`, `job_kill`, `wait`, `subagent`/`subagent_fork`, background jobs and notifications.
- `docs/search.md` — `glob` and `grep`, including `grep.include`.
- `docs/lsp.md` — the fourteen `lsp_*` tools, `.lsp.json`, diagnostics, navigation, format-on-write.

These pages document the tool contract for humans. Grimoire registers no documentation tool: the model discovers capabilities by listing them (`node_ls`, `ws_ls`, `mcp_ls`, `lsp_ls`), and errors name the next step.

Stored results are addressed only through `read` with `target: "result"` (or `code_mode`'s `target("result").read`); `result_read` and `result_ls` are retired with no aliases, old parameters, or URI entry points.
