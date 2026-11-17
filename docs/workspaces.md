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
| `ws_close` | `ws:<workspace>` (or default) | `timeout`       | Close when no other Agent holds it.                      |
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
      "node": "dev",
      "name": "proj",
      "path": "/home/dev/proj",
      "status": "running",
      "lifecycle": "open",
      "holder_count": 1,
      "mcp": ["files"],
      "lsp": ["pyright"]
    }
  ]
}
```

Omitting `target` lists every permitted workspace on every connected node; it does not fall back to the default node. A `node:<node>` target filters one node. Listing reports the bindings this session holds; `ws_stat` is the call that asks the node for its live state. `ws_ls` accepts an item `selector`, default 300; a page with more carries `next_selector`.

### ws_open

```json
{ "target": "node:dev", "path": "/home/dev/proj" }
```

```json
{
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

- `target` names a node; `global` and `ws:` are not valid here.
- `path` must be an absolute path the node can resolve. A root that does not exist fails the call atomically: nothing is registered.
- `name` is optional. Without it the node derives one from the directory's basename. A basename that is not a valid name is refused (with `data.derived: true` and suggestions) rather than mangled into one.
- Reusing a name for a different path on that node is `ws_name_taken` (with suggested alternatives in `error.data`); registering a path already open under another name is `ws_path_taken`. The host-wide workspace catalog keeps one alias per workspace; repeating the same open for one Agent is idempotent and keeps one lease. Another Agent may share that workspace by opening the same node/path.
- Names use lowercase letters, digits, `.`, `_`, `-`.
- Opening reads the workspace's `.lsp.json` and `.mcp.json`, starts every configured MCP server, and waits for every start attempt. With at least one configured server, the result always includes one synchronous `mcp_startup` advisory carrying each server's running/error outcome; a startup failure, including a start request that fails or hits its deadline, does not roll back the open. Language servers still start lazily.
- A node with direnv enabled resolves the workspace environment during `ws_open` and gives the exported variables to later shell, LSP, and MCP children. A failed resolution fails the open and registers nothing.
- File access never registers a workspace implicitly. `read`, `write`, `edit`, `delete`, `glob`, and `grep` work on absolute paths without one.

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
  "environment": { "direnv": true, "status": "resolved" },
  "services": [{ "kind": "lsp", "server": "pyright", "status": "running" }],
  "total": 1,
  "truncated": false
}
```

`ws_stat` is the node's live answer, not the catalog the plugin holds. Use it after `ws_open` or a reload when the exact lifecycle matters. The workspace `status` is `stopped`, `running`, or `degraded`; `lifecycle` is `open` or `closing`; `holder_count` is the number of Agents holding a lease. The `services` page merges LSP and MCP rows, sorted by kind and server, each carrying `kind`, `server`, and live `status`. Identity, path, overall status, environment, and lease state stay complete; unread services carry `next_selector`.

### ws_close

```json
{ "target": "ws:proj", "timeout": 30000 }
```

`timeout` is the required graceful-shutdown budget in milliseconds.

- Opening acquires a lease for the calling Agent, and Agent disposal releases it. The host keeps a disposal release pending across a temporary disconnect or request failure and retries it when the node reconnects; recreating the same Agent ID waits for the previous incarnation's release, so a delayed disposal cannot remove the replacement's leases.
- Close first checks other Agents' leases: if any remain it returns `precondition_failed` with `data.reason: "ws_in_use"` and `holder_count`, without changing the binding, lifecycle, or processes. There is no force argument.
- With no other holder it enters `closing`, rejects new work, drains in-flight operations, stops language servers and MCP servers, and removes the binding only after cleanup succeeds. `ws_stat` remains readable during cleanup and reports `closing`.
- A timeout returns `timeout` with `data.reason: "ws_close_in_progress"` while accepted cleanup continues; it never reports the workspace closed. Observe with `ws_stat`; once the binding is removed the alias answers `workspace_unknown`.
- Files are untouched. Opening the same root after cleanup recreates the workspace.

## Services

A workspace owns two configuration files, each read only at `ws_open` and by its own reload tool:

| File        | Declares                          | Started by                                                                   |
| ----------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `.lsp.json` | Language servers (`servers` map). | A matching `write`/`edit`, or `lsp_diagnostics`; reloaded with `lsp_reload`. |
| `.mcp.json` | MCP servers (`mcpServers` map).   | `ws_open`; after idle reclaim or failure, `mcp_reload`.                      |

Both are documented where their tools are: `docs/lsp.md` and the MCP section below. Neither file has a fallback name, a second search location, or a built-in entry list. There is no workspace reload tool: configuration reload is `lsp_reload` for language servers and `mcp_reload` for MCP servers, each with its own target and timeout.

## The open context push

A successful `ws_open` may append one prose block: the rules and skill index that apply to the workspace, read at open time. It is part of the result, not a separate message and not a system message.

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

The six MCP tools are `mcp_ls`, `mcp_tool_describe`, `mcp_tool_call`, `mcp_res_ls`, `mcp_res`, and `mcp_reload`. All six accept `global`, `node:<node>`, or `ws:<workspace>`; a `global` call runs on the host plane, node and workspace calls run on weaved.

A workspace's `.mcp.json` declares a `mcpServers` map. Each entry is:

```json
{
  "mcpServers": {
    "files": { "command": "mcp-files", "args": ["--root", "."], "env": { "MODE": "ro" } }
  }
}
```

- `command` is required and must be non-empty. `args` is an array of strings. `env` is a string-valued object.
- `${VAR}` in an env value is expanded from the node's environment; a missing variable fails that server's start. Command and args are never expanded.
- Servers are started directly, never through a shell. The child's working directory is the workspace root unless the entry names `cwd`: a relative `cwd` resolves under the workspace root, an absolute one is used as given, and an empty `cwd` is refused.
- Server names use the same alphabet as node names.

Node-resident servers are declared in `weaved.toml` and start with the node; host servers are declared in the trusted `dsh-grimoire` plugin map and start with the plugin. Neither is read from a workspace file, and neither has an idle TTL.

### Listing and calling

```json
{ "target": "ws:proj", "server": "files" }
```

```json
{
  "servers": [
    {
      "server": "files",
      "tools": [{ "name": "read_file", "description": "Read one file" }],
      "total": 40,
      "truncated": true,
      "next_selector": ["33-64"]
    }
  ]
}
```

- `mcp_ls` returns tool summaries only, at most 32 per server, with `truncated`, `total`, and `next_selector` when tools remain. The selector is an item range over tools, rejects `raw`, and needs exactly one `server`; a selector without `server` is `bad_frame`.
- Omitting `server` lists every server on the target; the default list never expands resources. Use `mcp_res_ls` with one `server` for the resource catalog; its selector is the same item range (default 32, `raw` rejected) and a page that leaves resources unread carries `next_selector`. A server that did not declare the resources capability reports `mcp_unsupported` instead of an empty list. The resource catalog is a provider-side snapshot: the node or host pages through the upstream list once, and a later `list_changed` clears it.

```json
{ "target": "ws:proj", "server": "files", "tool": "read_file" }
```

`mcp_tool_describe` returns the tool's model-facing SDK text: a generated TypeScript type, an `mcp_tool_call({ ... })` fragment with its required millisecond `timeout`, and the raw `inputSchema` in a JSON fence. Its selector is a logical page over that text: omitting it asks for `folded:1-2000`, and a partial page carries `next_selector`. The wire envelope also carries the original tool object, but the model only receives the SDK text. Large schemas are never inlined into a listing. Global descriptions are rendered by the same schema code compiled to WASM, so the same catalog produces the same text on either plane.

```json
{
  "target": "ws:proj",
  "server": "files",
  "tool": "read_file",
  "arguments": { "path": "README.md" },
  "timeout": 30000
}
```

`arguments` is the tool's own argument object; omitting it means `{}`. `timeout` is required and is the request budget in milliseconds; the node cancels the MCP call at it. The result is the server's native `CallToolResult`, including `content`, optional `structuredContent`, `isError`, and `_meta`. `isError: true` is the upstream tool's answer, not a transport failure.

```json
{ "target": "ws:proj", "server": "files", "uri": "file:///notes.md" }
```

`mcp_res` answers `{ "server": ..., "contents": [{ "uri", "mimeType?", "text?" }] }`, plus `first_line`, `last_line`, `total_lines`, `truncated`, and `next_selector` for text. The text selector is a real-line range and accepts `raw`; omit it for the first 300 lines. All text parts form one document in response order. The first text part carries the current page with its own URI/MIME; a later text part with empty `text` contributed no lines to that page, not an invented blank line. A binary part is never returned as base64: its placeholder is `[Binary content: <mime>, <n> base64 chars]`. Templates are listed, never expanded.

Unread text carries `next_selector`, and the continuation reuses the original request URI. Resource reads never create a stored result or return an `id`; only a dynamic `mcp_tool_call` answer can cross the 50 KiB budget and become a stored result on the selected provider.

`ws_open` performs the initial start for configured workspace servers. Ordinary MCP calls never implicitly restart a stopped or idle-reclaimed server; they answer `mcp_unavailable`, and `mcp_reload` is the recovery entrypoint. Prompts, MCP tasks, remote transport, and sampling are not exposed.

### mcp_reload

```json
{ "target": "ws:proj", "server": "files", "timeout": 30000 }
{ "target": "node:dev", "timeout": 30000 }
```

`mcp_reload` re-reads the target's MCP configuration and reconciles changed, added, removed, and disabled entries: a stopped server starts, a running server restarts. `server` is optional; omitting it acts on every configured server of that target. The required `timeout` is the caller's wait budget in milliseconds, not a cancellation token: an accepted reload continues after expiry, which answers `timeout` with `data.reason: "mcp_reload_in_progress"`.

Reload is single-flight per target and server. A concurrent call that reads the same configuration waits for the accepted attempt instead of starting a second restart. A differing newer configuration read while an attempt is in flight is accepted as a follow-up; it is never recorded as applied while only the older attempt runs. After a timeout, observe with `mcp_ls` or `ws_stat` rather than sending another reload.

### Idle reclaim

`[mcp] idle_ms` defaults to `900000` (15 minutes); `0` disables reclaim. A node stops workspace servers nobody used for that long. Listing, describing, calling, reading resources, and reloading all count as use; a server with a call in flight is never reclaimed, and its idle window restarts when that call answers. Node/global MCP servers have no idle TTL.

After a reclaim, listing or calling that server answers `mcp_unavailable` with `data.reason: "idle_stopped"` until `mcp_reload` starts it again. The node also sends one unsolicited notification, `mcp_idle_stopped`, carrying `{ workspace, server, idle_ms }`. The plugin delivers it once as a labelled message to every live Agent; it never restarts the server on the model's behalf.

## Ordering

Calls that change one node's workspace catalog (`ws_open`, `ws_close`) are serialized per node, so two of them never race. `ws_ls` and `ws_stat` are ordinary reads. MCP and LSP reloads are single-flight per target and server.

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
- `ws_close` names exactly one workspace and requires its millisecond `timeout`.
- A workspace-relative path never escapes its root: a parent segment or an absolute path is refused with `path_invalid`.
- There is no `ws_reload`; `lsp_reload` and `mcp_reload` are the two configuration reloads.
