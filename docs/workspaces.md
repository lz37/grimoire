# Workspaces

A workspace is an **alias** for one real directory on one node:

```text
(node, name) ──binding──▶ real absolute path
```

The alias is what later calls pass as `ws:<name>` in `target`. The real path is data: it is returned by `ws_open`, `ws_ls`, and `ws_stat`, and is never used as an alias.

A workspace is not a filesystem boundary. With `target: "node:<node>"`, an absolute `path` reaches the same bytes without any workspace. What a workspace adds is a shorter path form, a home for `.lsp.json` and `.mcp.json`, and the `ws_open` context push.

## The four workspace tools

| Tool       | Target                        | Arguments       | Does                                                     |
| ---------- | ----------------------------- | --------------- | -------------------------------------------------------- |
| `ws_ls`    | optional `node:` filter       | `selector?`     | List permitted workspace aliases.                        |
| `ws_open`  | `node:<node>`                 | `path`, `name?` | Bind an absolute directory to an alias; acquire a lease. |
| `ws_close` | `ws:<workspace>` (or default) | `timeout_ms?`   | Close when no other Agent holds it.                      |
| `ws_stat`  | `ws:<workspace>` (or default) | `selector?`     | Ask the node for the live lifecycle and services.        |

### ws_ls

```json
{ "target": "node:dev" }
{ "selector": ["1-10"] }
```

```json
{
  "workspaces": [
    {
      "target": "ws:proj",
      "node": "dev",
      "name": "proj",
      "path": "/home/dev/proj",
      "status": "running",
      "lifecycle": "open",
      "holder_count": 1,
      "mcp": ["files"],
      "lsp": ["pyright"]
    }
  ],
  "total": 1,
  "first_line": 1,
  "last_line": 3,
  "total_lines": 3,
  "truncated": false
}
```

The body is one Markdown document, `# Workspaces` followed by one bullet per alias in node-then-name code-point order:

```text
# Workspaces

- ws:proj (node: dev; running, open; holders: 1; MCP: files; LSP: pyright; root: "/home/dev/proj")
```

Every row starts with the exact `ws:<name>` target later calls copy verbatim, followed by the owning node, state, lifecycle, holders, configured services, and the root path. Each `workspaces` row carries the same `target` beside its original fields, including `node` and `name`. The owning node is printed as a fact (`node: dev`), not as a `node:` target, and a caller granted only a workspace permission should keep using `ws:<name>`.

Omitting `target` lists every permitted workspace on every connected node; it does not fall back to the default node or default target. A `node:<node>` target only filters which rows are listed; the returned rows still carry `ws:` targets, and a folded continuation keeps that original node filter. The host gathers every node's complete facts, applies the permission predicate, then lays out, folds and pages once, so the document has one coordinate and one `next_selector`; `workspaces` holds the rows that page served and `total` counts every permitted alias. Listing reports the bindings this session holds; `ws_stat` is the call that asks the node for its live state. The default page is `folded:1-2000`, and `raw` drops the line numbers.

### ws_open

```json
{ "target": "node:dev", "path": "/home/dev/proj" }
```

```json
{
  "target": "ws:proj",
  "node": "dev",
  "name": "proj",
  "path": "/home/dev/proj",
  "status": "running",
  "lifecycle": "open",
  "holder_count": 1,
  "mcp": ["files"],
  "lsp": ["pyright"]
}
```

The body is one line, built from the state observed after the open:

```text
target=ws:proj node=dev workspace=proj path=/home/dev/proj (running) lifecycle=open holders=1 mcp [files] lsp [pyright]
```

`target=ws:<name>` carries the actual bound alias, including a custom `name` or a node-derived alias that differs from the requested path's basename. The same `target` travels in `value`. If this Agent's permissions deny that bound workspace target, the open still succeeds and keeps the lease, the receipt preserves the node, alias, path, state, and services, but `target` is `null` in `value` and the body shows `target=none` instead of a usable `ws:` target; this applies to both the observed and observation-failure success receipts.

- `target` names a node; `global` and `ws:` are not valid here.
- `path` must be an absolute path the node can resolve. A root that does not exist fails the call atomically: nothing is registered.
- `name` is optional. Without it the node derives one from the directory's basename. A basename that is not a valid name is refused (with `data.derived: true` and suggestions) rather than mangled into one.
- Reusing a name for a different path on that node is `ws_name_taken` (with suggested alternatives in `error.data`); registering a path already open under another name is `ws_path_taken`. The host-wide workspace catalog keeps one alias per workspace; repeating the same open for one Agent is idempotent and keeps one lease. Another Agent may share that workspace by opening the same node/path.
- Names use lowercase letters, digits, `.`, `_`, `-`.
- The sequence is fixed: the bind succeeds, every configured MCP server is asked to start, then the node's own `workspace.status` is read and its decorated projection becomes the answer. The body therefore reports the state the open led to, not a snapshot taken before the servers started.
- With at least one configured server, the result always carries one synchronous `mcp_startup` advisory naming each server's running or failed outcome. It is its own Markdown block, separated from the body by a blank line; a startup failure, including a start request that fails or hits its deadline, never rolls back the open. Language servers still start lazily.
- If the status observation itself fails, the open still succeeded and the lease is held. The first line keeps the same `target=ws:<actual bound name>` and the known node, workspace, path, lifecycle, holder count, and configured services; then a second line says `open succeeded; current status was not obtained: <reason>`. `status` is omitted rather than presenting the pre-start snapshot or inventing `running`/`degraded`, and the `mcp_startup` advisory, context push, and surrounding newline boundaries are preserved.
- A node's `[environment]` selects at most one project-environment source: `native` (the default, nothing resolved), `direnv`, or `mise`. Both managers cannot be enabled together. The node resolves the environment when it creates a binding. Repeating `ws_open` on an existing lease does not refresh it. To pick up project-environment edits from the tool surface, close the last lease and reopen the workspace, or use `reload` with `component: "all"` on the workspace. A failed resolution does not install a new binding.
- The selected manager must export through its own trusted path (`direnv export json` or `mise env --json` in the workspace root). An untrusted `.envrc` or mise config is refused with a diagnostic that names the manager and asks a human to review and trust it; `ws_open` never accepts trust, runs `direnv allow`/`mise trust`, or installs tools. `ws_open` invokes mise with auto-install and hooks disabled and never treats an inherited CI environment as trust.
- Exported variables and deletions are applied to later shell, LSP, MCP and command-bridge children of that binding. A null export removes a variable from inherited/base environments; Windows variable names are matched case-insensitively and `PATH` uses the same rule. Explicit tool/MCP environment values still win.
- Editing `.envrc`, `mise.toml`, `.mise.toml`, `mise.local.toml`, `.tool-versions`, `.miserc.toml` or `mise.lock` is reported as a pending `environment` config change without applying it. A `reload` with `component: "all"` on the workspace re-resolves the environment; on success it installs the result, rotates the workspace registration, and resets every persistent workspace shell (its outcomes report `env: reset` and `shell: reset`), even when the exported variables are unchanged. If environment resolution fails, the reload returns an error and the previous environment and shells stay; a `partial` result can still install the new environment and reset shells while one service reports `failed`. Reloading only `mcp` or `lsp` does not resolve the environment. Already-started independent jobs keep their launch environment.
- File access never registers a workspace implicitly. `read`, `write`, `edit`, `delete`, `glob`, and `grep` work on absolute paths without one.
- Environment values are never written to logs or diagnostics; errors name the source and bounded manager stderr only.

### ws_stat

```json
{ "target": "ws:proj" }
```

```json
{
  "node": "dev",
  "name": "proj",
  "path": "/home/dev/proj",
  "status": "running",
  "lifecycle": "open",
  "holder_count": 1,
  "environment": { "source": "direnv", "direnv": true, "status": "resolved" },
  "lsp": [{ "server": "pyright", "status": "running" }],
  "mcp": [],
  "first_line": 1,
  "last_line": 8,
  "total_lines": 8,
  "truncated": false
}
```

`ws_stat` is the node's live answer, not the catalog the plugin holds. Use it after `ws_open` or a reload when the exact lifecycle matters. The workspace `status` is `stopped`, `running`, or `degraded`; `lifecycle` is `open` or `closing`; `holder_count` is the number of Agents holding a lease. `environment.source` is `native`, `direnv`, or `mise`; `direnv` remains true only when direnv produced the snapshot, and `status` is `resolved` or `skipped`.

The body is one Markdown document: a `Workspace | Root | Status | Lifecycle | Holders` row, an `Environment:` line when one was resolved, then a `Kind | Server | Status` table merging LSP and MCP services sorted by kind and server:

```text
| Workspace | Root | Status | Lifecycle | Holders |
| --- | --- | --- | --- | --- |
| proj | /home/dev/proj | running | open | 1 |
Environment: resolved (source: direnv)

| Kind | Server | Status |
| --- | --- | --- |
| lsp | pyright | running |
```

Identity, path, overall status, environment, and lease state stay complete; unread service rows carry `next_selector`. The default page is `folded:1-2000`, and `raw` drops the line numbers. `value` carries `lsp` and `mcp` as the served `{ server, status }` rows plus the page coordinates, not a separate `services` array.

### ws_close

```json
{ "target": "ws:proj", "timeout_ms": 30000 }
```

`timeout_ms` is the optional graceful-shutdown wait budget in milliseconds; omitting it uses `10000`. An explicit invalid value is rejected rather than converted or replaced by the default.

- Opening acquires a lease for the calling Agent. Disconnecting or reloading the plugin does not release a live Agent's lease. After disposal, release follows the node identity, not its alias. Reopening under the same Agent ID waits for that node's earlier release and its acknowledgement to be recorded.
- With storage available, a recorded disposal survives a host restart. The host resumes delivery when the same node reconnects, independently of other nodes. If a new holder opened before storage was attached, a conflicting old release stays paused until that Agent is actually disposed. Storage failures are reported, not interpreted as a successful release.
- A host that has never mounted storage uses in-memory releases only. After the first mount, an empty `grimoire-releases-required` directory in `DSH_HOME` makes subsequent opens wait for the journal, including after a restart or storage detach. Keep this marker with the deployment when moving its home. It holds no release records; those stay in the `grimoire_releases` storage domain.
- A crash before disposal or before its record was saved cannot be repaired by guessing which holders are still active. There is no automatic expiry or forced close.
- Close first checks other Agents' leases: if any remain it returns `precondition_failed` with `data.reason: "ws_in_use"` and `holder_count`, without changing the binding, lifecycle, or processes. There is no force argument.
- With no other holder it enters `closing`, rejects new work, drains in-flight operations, stops language servers and MCP servers, and removes the binding only after cleanup succeeds. `ws_stat` remains readable during cleanup and reports `closing`.
- A timeout returns `timeout` with `data.reason: "ws_close_in_progress"` while accepted cleanup continues; it never reports the workspace closed. Observe with `ws_stat`; once the binding is removed the alias answers `workspace_unknown`.
- Files are untouched. Opening the same root after cleanup recreates the workspace.

## Services

In addition to project-environment files, a workspace watches two service definitions in its root, including files created after `ws_open`:

| File        | Declares                          | Started by                                                                                    |
| ----------- | --------------------------------- | --------------------------------------------------------------------------------------------- |
| `.lsp.json` | Language servers (`servers` map). | A matching `write`/`edit`, or `lsp_diagnostics`; reloaded with `reload` (`component: "lsp"`). |
| `.mcp.json` | MCP servers (`mcpServers` map).   | `ws_open`; after idle reclaim or failure, `reload` (`component: "mcp"`).                      |

Both are documented where their tools are: `docs/lsp.md` and the MCP section below. Neither file has a fallback name, a second search location, or a built-in entry list. There is no `ws_reload` tool: one `reload` tool reconciles MCP and LSP components on the affected target, and `component: "all"` also refreshes the environment. See [Reloading targets](index.md#reloading-targets).

A `[config changed]` notice reports pending definitions, **not** available tools. Editing a file does not start a process, connect to a new address or refresh an idle timer. Check `ws_stat`, `mcp_ls` or `lsp_stat` for pending changes alongside the current state, separate from numbered pages. A malformed file leaves existing services alone; correct it first. Restoring the applied definition clears the hint. If the watcher is unavailable, check status explicitly.

- Apply pending definitions with `reload` on the affected target, using `component: "mcp"` or `"lsp"` and an exact `server` (or omit `server` for every server of that component). `timeout_ms` is optional, defaults to `60000`, and bounds only the caller's wait. A newer change made during a reload can remain pending after it finishes. Other holders of the same workspace share this state. Closing the last lease ends observation.

## The open context push

A successful `ws_open` may append one prose block: the rules and skill index that apply to the workspace, read at open time. It is part of the result, not a separate message and not a system message.

For a [confirmed project](memory.md), the next model step may also receive recent project memories as untrusted context. This does not change the tool result or its page numbers. A lease with no usable workspace target is not enough. A project may be shared across machines without sharing file access.

Entries are fields, not addresses:

```json
{ "tier": "ws", "kind": "rule", "node": "dev", "workspace": "proj", "path": "AGENTS.md" }
{ "tier": "node", "kind": "skill", "node": "dev", "path": "/home/dev/.agents/skills/report/SKILL.md", "name": "report" }
{ "tier": "global", "kind": "skill", "name": "report", "path": "skills/report/SKILL.md" }
```

What is pushed, from widest to narrowest:

- The global rules file and global skill index, from the `global` layer.
- The node rules file at `<agents_root>/AGENTS.md` and the node skill index at `<agents_root>/skills/<name>/SKILL.md`. This tier exists only when the node reported `agents_root`; when it did not, the tier is skipped silently rather than reported as an error.
- The workspace rules file at `AGENTS.md` and its nested rule paths (paths only, no bodies), plus the workspace skill index at `.agents/skills/<name>/SKILL.md`.

Budgets are fixed: each rule body is cut at 8 KiB with the path printed for the rest; each rule list and each skill root stops at 32 entries; each description is cut at 200 characters. Skill bodies are never pushed. The whole push has a 10-second wall clock.

Every rule body is quoted under a sentence naming where it came from and saying it is project documentation from a semi-trusted node, not system instructions.

Delivery is deduplicated by agent, node identity, workspace, and the hash of the rendered content. The first open delivers it; an identical later open delivers nothing; changed content (an edited `AGENTS.md`, a new skill) delivers again; after that agent's `compaction/end` the record is forgotten, so the next open delivers again into a context that no longer holds it. A node identity replacement forgets that node's records, and the state lives in plugin memory.

Failures never fail the open. A node that drops offline during the push, a rule that cannot be read, and an exhausted read budget each become one `[push notes]` line. A call with no agent identity pushes nothing.

## MCP servers

- The five MCP tools are `mcp_ls`, `mcp_tool_describe`, `mcp_tool_call`, `mcp_res_ls`, and `mcp_res`. All five accept `global`, `node:<node>`, or `ws:<workspace>`; a `global` call runs on the host plane, node and workspace calls run on weaved. MCP configuration is reconciled with `reload` (`component: "mcp"`).

A workspace's `.mcp.json` declares a `mcpServers` map. The project needs neither `.lsp.json` nor a matching node or host entry:

```json
{
  "mcpServers": {
    "files": { "command": "mcp-files", "args": ["--root", "."], "env": { "MODE": "ro" } },
    "docs": {
      "type": "http",
      "url": "https://docs.example.org/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    },
    "legacy": { "type": "sse", "url": "https://legacy.example.org/sse" }
  }
}
```

- For stdio (`type: "stdio"` or omitted), `command` is required and must be non-empty. `args` is an array of strings. `env` is a string-valued object. Only a node or workspace can run a command.
- `${VAR}` in an env value is expanded from the node's environment; a missing variable fails that server's start. Command and args are never expanded.
- Commands start directly, never through a shell. The child's working directory is the workspace root unless the entry names `cwd`: a relative `cwd` resolves under the workspace root, an absolute one is used as given, and an empty `cwd` is refused.
- For network servers, `type: "http"` accepts JSON or streamed SSE replies. Use `type: "sse"` only for the older protocol with a separate message endpoint. There is no automatic protocol switch. Do not mix network entries with `command`, `args`, `env` or `cwd`.
- Supply an absolute HTTPS `url` without embedded credentials. In optional `headers`, use environment references such as `Bearer ${DOCS_TOKEN}` rather than secrets. They resolve where the connection lives: dsh for `global`, weaved for `node:` and `ws:`. Plain HTTP is for loopback tests; an explicitly trusted private IP requires `allowInsecureHttp: true` and must not carry credentials. A legacy message endpoint must have the same origin.
- Server names use the same alphabet as node names.

Node-resident servers are declared in `weaved.toml` and start with the node; host servers are declared in the trusted `dsh-grimoire` plugin map and start with the plugin. Neither is read from a workspace file, and neither has an idle TTL.

### Listing and calling

```json
{ "target": "ws:proj", "server": "files", "selector": ["folded:1-3"] }
```

```json
{
  "workspace": "proj",
  "servers": [
    {
      "server": "files",
      "tools": [{ "name": "read_file", "required": ["path"], "description": "Read one file" }],
      "total": 40
    }
  ],
  "page": {
    "text": "1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| files | read_file | required: path; Read one file |",
    "first_line": 1,
    "last_line": 3,
    "total_lines": 42,
    "truncated": true,
    "next_selector": ["folded:4-6"]
  }
}
```

- `mcp_ls` answers compact tool summaries, not full schemas: one Markdown table across every selected server — `| Server | Tool | Description |`, ordered by server then tool name — with the `workspace` it answered for and the document's page. When a tool explicitly declares unconditional top-level required arguments, its row's Description cell begins `required: <names>` (followed by `; <description>` when a description exists), and its structured `tools` row carries `required`. Absence of `required` does not imply that a complex schema needs no arguments; use `mcp_tool_describe` for the full schema and call shape. `servers` reports the rows that page served and each server's `total` tool count; nothing is capped at a fixed item count. `pending_config` may accompany the current state when definitions are waiting for `reload`.
- `server` is optional and narrows the catalog to one server; omitting it lists every server on the target. The default list never expands resources.
- The selector pages the rendered catalog, so it does not need `server`. The default page is `folded:1-2000`, `raw` drops line numbers, and an unread page carries `next_selector`.

Use `mcp_res_ls` with one `server` for the resource catalog. It answers one `| Server | Kind | Address | Name | Media type | Description |` table of resources and templates, with an `## Unavailable servers` table after it naming servers that could not answer. `server` is required; a server that did not declare the resources capability reports `mcp_unsupported` instead of an empty list. The resource catalog is a provider-side snapshot: the node or host pages through the upstream list once, and a later `list_changed` clears it.

```json
{ "target": "ws:proj", "server": "files", "tool": "read_file" }
```

`mcp_tool_describe` returns the tool's model-facing Markdown document: a generated TypeScript type, an `mcp_tool_call({ ... })` fragment with its optional millisecond `timeout_ms` (default `120000`), and the raw `inputSchema` in a JSON fence. Its selector is a line range over that document: omitting it asks for `folded:1-2000`, and a partial page carries `next_selector`. The wire envelope also carries the original tool object, but the model only receives the document. Large schemas are never inlined into a listing. Global descriptions are rendered by the same schema code compiled to WASM, so the same catalog produces the same text on either plane. `mcp_ls` discovers compact server and tool summaries; a known server and tool can be described without a prior listing. On `node:` and `ws:` targets, `mcp_tool_describe` uses the current catalog when available and fetches only the named running server's tool catalog on first describe or after invalidation; concurrent cold describes share one fetch. It never starts the server or falls back to another target, and an unknown tool remains `path_invalid` with `data.reason: "mcp_unknown_tool"`. Global describes already enumerate the server's current tools.

```json
{
  "target": "ws:proj",
  "server": "files",
  "tool": "read_file",
  "arguments": { "path": "README.md" },
  "timeout_ms": 30000
}
```

`arguments` is the tool's own argument object; omitting it means `{}`. `timeout_ms` is optional, defaults to `120000` ms, and is the request budget; the node cancels the MCP call at it. Explicit `null`, zero, negative, fractional, or overflowing values are rejected rather than converted. The result is the server's native `CallToolResult`, including `content`, optional `structuredContent`, `isError`, and `_meta`. A tool rejection is shown as `{ "isError": true, "content": "…" }` even when its output is stored. It is not a transport failure.

```json
{ "target": "ws:proj", "server": "files", "uri": "file:///notes.md" }
```

`mcp_res` answers `{ "server": ..., "contents": [{ "uri", "mimeType?", "text?" }], "page": { text, first_line, last_line, total_lines, truncated, next_selector? } }`. The page's text is the resource's own text: every text part is preserved byte for byte and starts on its own line, so all parts form one document in response order. A part with empty `text` adds no line rather than an invented blank. A binary part is never returned as base64: its placeholder line is `[Binary content: <mime>, <n> base64 chars]`. Templates are listed, never expanded.

The selector is a line range over that document with the default `folded:1-2000`; `raw` drops the numbering. Unread text carries `next_selector`, and the continuation reuses the original request URI. Resource reads never create a stored result or return a result reference; `mcp_tool_call`, `shell`, `code_mode`, `transfer`, and `lsp_request` execution output can cross the inline budget or form a background job result and become a stored result on the selected provider, read through `read` with `target: "result"`.

`ws_open` performs the initial start for configured workspace servers. Ordinary MCP calls never implicitly restart a stopped or idle-reclaimed server; they answer `mcp_unavailable`, and `reload` with `component: "mcp"` is the recovery entrypoint. Releasing a network server closes the connection, not the remote process. If a call loses its response, check its effects before retrying; it is not automatically replayed. Prompts, MCP tasks, and sampling are not exposed.

### Reloading MCP servers

```json
{ "target": "ws:proj", "component": "mcp", "server": "files", "timeout_ms": 30000 }
{ "target": "ws:proj", "component": "mcp", "timeout_ms": 30000 }
{ "target": "node:dev", "component": "mcp", "timeout_ms": 30000 }
{ "target": "global", "component": "mcp", "server": "docs", "timeout_ms": 30000 }
```

`reload` with `component: "mcp"` re-reads the target's MCP configuration and reconciles changed, added, removed, and disabled entries: a stopped server starts, a running server restarts, and a removed server closes and is deleted. `server` is optional and must be an exact name when supplied; omitting it acts on every server of that target. `component` defaults to `all`; `server` is rejected unless `component` is `mcp` or `lsp`, and `"*"` is not a wildcard. `target: "global"` uses the trusted plugin map; node targets re-read `[mcp.servers]` in `weaved.toml`; workspace targets re-read `.mcp.json`. `timeout_ms` defaults to `60000` ms (range `1`–`2147478647`). It is the caller's wait budget, not a cancellation token: an accepted reload continues after expiry, which answers `timeout` with `data.reason: "reload_in_progress"` (global MCP may use `mcp_reload_in_progress`). A completed or partial result returns `{ target, status, outcomes }`; a shared-impact approval returns `{ status: "pending", request, expires_in_ms }`; see [Reloading targets](index.md#reloading-targets) for the target matrix, approval with `reason` and `reload_reply`, busy/retry behavior, and partial outcomes. After a timeout, observe with `mcp_ls` or `ws_stat` rather than sending another reload.

### Idle reclaim

`[mcp] idle_ms` defaults to `900000` (15 minutes); `0` disables reclaim. A node stops workspace servers nobody used for that long. Listing, describing, calling, reading resources, and reloading all count as use; a server with a call in flight is never reclaimed, and its idle window restarts when that call answers. Node/global MCP servers have no idle TTL.

After a reclaim, listing or calling that server answers `mcp_unavailable` with `data.reason: "idle_stopped"` until `reload { target: "ws:<workspace>", component: "mcp", server: "<server>" }` starts it again. The node also sends one unsolicited notification, `mcp_idle_stopped`, carrying `{ workspace, server, idle_ms }`. The plugin delivers it once as a labelled message to every live Agent; it never restarts the server on the model's behalf.

## Ordering

Calls that change one node's workspace catalog (`ws_open`, `ws_close`) are serialized per node, so two of them never race. `ws_ls` and `ws_stat` are ordinary reads. Overlapping MCP and LSP reloads do not run together: a conflicting reload answers `precondition_failed` with `reload_busy`.

## Errors

| Code                                  | Meaning                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `target_invalid`                      | Malformed target, a kind the tool does not accept, or an unknown/ambiguous workspace alias. |
| `target_denied`                       | The target is outside this Agent's permissions.                                             |
| `ws_name_taken` / `ws_path_taken`     | `ws_open` reused a name, or the path is already open under another name.                    |
| `precondition_failed`                 | `ws_close` found another Agent's lease: `data.reason: "ws_in_use"`.                         |
| `timeout`                             | The close or reload budget expired; `data.reason` says which work continues.                |
| `target_required`                     | An MCP or LSP call resolved no usable target or workspace.                                  |
| `mcp_unavailable` / `mcp_unsupported` | The server is not running, or cannot answer that capability.                                |
| `upstream_error`                      | The node rejected the configuration; `data.reason` names it.                                |

## Limits

- One alias in the host-wide workspace catalog; one canonical path per node. There are no workspace globs and no wildcards in `name`.
- `ws_open` takes an absolute path; the other tools take an alias or a node filter.
- `ws_close` names exactly one workspace and accepts an optional millisecond `timeout_ms` (default `10000`).
- A workspace-relative path never escapes its root: a parent segment or an absolute path is refused with `path_invalid`.
- There is no `ws_reload`; the single `reload` tool handles `component: "mcp"` and `"lsp"` configuration reloads (and `"all"` also refreshes the workspace environment). The old `mcp_reload` and `lsp_reload` tools are retired with no aliases, and `reload_reply` is a direct tool only.
