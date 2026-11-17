# Workspaces

A workspace is an **alias** for one real directory on one node:

```text
(node, name) ──binding──▶ real absolute path
```

The alias is what later calls pass as `workspace`. The real path is data: it is returned by `open`, `list`, and `status`, and is never used as an alias.

A workspace is not a filesystem boundary. With `node` alone, an absolute `path` reaches the same bytes without any workspace. What a workspace adds is a shorter path form, a home for `.lsp.json` and `.mcp.json`, and the `open` context push.

## The `workspace` tool

| `action` | Needs                      | Does                                                     |
| -------- | -------------------------- | -------------------------------------------------------- |
| `list`   | nothing (default)          | List workspaces, on one node or on every connected node. |
| `open`   | `node` (or anchor), `path` | Bind an absolute directory to an alias.                  |
| `close`  | `node` (or anchor), `name` | Unbind the alias and stop its services.                  |
| `reload` | `node` (or anchor), `name` | Re-read `.lsp.json` and `.mcp.json`.                     |
| `status` | `node` (or anchor), `name` | Ask the node for the live lifecycle state.               |

`path` is only read by `open`; the other actions never take a path.

### list

```json
{ "action": "list", "node": "dev" }
```

```json
{
  "workspaces": [
    {
      "node": "dev",
      "name": "proj",
      "path": "/home/dev/proj",
      "services": { "mcp": ["files"], "lsp": ["pyright"] }
    }
  ]
}
```

Omitting `node` lists every connected node's workspaces. Listing reports the bindings this session holds; `status` is the call that asks the node for its live state. `list` accepts an item `selector`, default 300; a page with more carries `next_selector`. Open, close, and reload reject a selector.

`status` also accepts an item selector over one combined `services` list, whose rows carry `kind` (`lsp` or `mcp`), `server`, and live `status`. Omitting the selector keeps the legacy whole list; passing `[]` selects the default 300-item page. Workspace identity, path, overall status, and environment remain complete; unread services carry `next_selector` and a fully populated `next: workspace { action: "status", ... }` call. The host applies the page after the existing `workspace.status` RPC, whose wire shape does not change.

### open

```json
{ "action": "open", "node": "dev", "path": "/home/dev/proj" }
```

```json
{
  "node": "dev",
  "name": "proj",
  "path": "/home/dev/proj",
  "services": { "mcp": ["files"], "lsp": ["pyright"] }
}
```

- `path` must be an absolute path the node can resolve. A root that does not exist fails the call atomically: nothing is registered.
- `name` is optional. Without it the node derives one from the directory's basename. A basename that is not a valid name is refused (with `data.derived: true` and suggestions) rather than mangled into one.
- Reusing a name for a different path on that node is `ws_name_taken` (with suggested alternatives in `error.data`); registering a path already open under another name is `ws_path_taken`. Repeating the same open for one Agent is idempotent and keeps one lease; another Agent may share that workspace by opening the same node/path. Flat `ws_open` also enforces the host-wide unique workspace catalog.
- Names use lowercase letters, digits, `.`, `_`, `-`.
- Opening reads the workspace's `.lsp.json` and `.mcp.json`, starts every configured MCP server, and waits for every start attempt. With at least one configured server, the result always includes one synchronous `mcp_startup` advisory carrying each server's running/error outcome; a startup failure, including a start request that fails or hits its deadline, does not roll back the open. Language servers still start lazily.
- A node with direnv enabled resolves the workspace environment during `open` and gives the exported variables to later shell, LSP, and MCP children. A failed resolution fails the open and registers nothing.
- File access never registers a workspace implicitly. `read`, `write`, `edit`, `delete`, `glob`, and `grep` work on absolute paths without one.

### status

```json
{ "action": "status", "node": "dev", "name": "proj" }
```

```json
{
  "node": "dev",
  "name": "proj",
  "path": "/home/dev/proj",
  "status": "running",
  "lsp": [{ "server": "pyright", "status": "running" }],
  "mcp": [{ "server": "files", "status": "running" }]
}
```

`status` is the node's live answer, not the catalog the plugin holds. Use it after `open` or `reload` when the exact lifecycle matters. The workspace `status` is `stopped`, `running`, or `degraded`; each service carries its own status so one failed server does not hide the others.

### reload

Re-reads exactly two files at the workspace root: `.lsp.json` and `.mcp.json`. The undotted `lsp.json` and `mcp.json` are never read, even when the dotted file is absent, so a workspace that only has the visible one behaves as if it had no configuration.

A grouped reload that parses stops the old language servers and MCP servers; the next matching operation starts language servers lazily. Flat `mcp_reload` separately re-reads and reconciles MCP configuration, starts configured servers, and leaves the old configuration and processes untouched when parsing fails. A selective reload applies only the entries it names; changes to other entries remain pending for their own reload. If a server's configuration changes again while its reload is in flight, the differing newer configuration is queued behind that attempt instead of being recorded as applied without running.

### close

```json
{ "action": "close", "node": "dev", "name": "proj" }
```

Opening acquires a lease for the calling Agent, and Agent disposal releases it. The host keeps a disposal release pending across a temporary disconnect or request failure and retries it when the node reconnects; recreating the same Agent ID waits for the previous incarnation's release, so a delayed disposal cannot remove the replacement's leases. Close first checks other Agents' leases: if any remain it returns `precondition_failed` with `data.reason: "ws_in_use"` and `holder_count`, without changing the binding, lifecycle, or processes. With no other holder it enters `closing`, rejects new work, drains in-flight operations, stops language servers and MCP servers, and removes the binding only after cleanup succeeds. The grouped close uses a 30-second host wait; flat `ws_close` requires its millisecond `timeout`. A timeout returns `data.reason: "ws_close_in_progress"` while accepted cleanup continues, and `status` exposes `lifecycle` plus `holder_count`. Files are untouched. Opening the same root after cleanup recreates the workspace.

## Services

A workspace owns two configuration files, each read only at `open` and `reload`:

| File        | Declares                          | Started by                                                                                                 |
| ----------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `.lsp.json` | Language servers (`servers` map). | A matching `write`/`edit`, or `lsp diagnostics`.                                                           |
| `.mcp.json` | MCP servers (`mcpServers` map).   | `ws_open`/`workspace open`; after idle reclaim or failure, flat `mcp_reload` or grouped `start`/`restart`. |

Both are documented where their tools are: `docs/lsp.md` and the MCP section below. Neither file has a fallback name, a second search location, or a built-in entry list.

## The `open` context push

A successful `open` may append one prose block: the rules and skill index that apply to the workspace, read at open time. It is part of the result, not a separate message and not a system message.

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

### Lifecycle

```json
{ "action": "start", "workspace": "proj" }
{ "action": "restart", "workspace": "proj", "server": "files" }
```

`server` is optional: omit it to act on every configured server, or name one to act on that one. `start` on a healthy server is idempotent; `restart` always replaces the instance. Results carry one row per selected server:

```json
{ "workspace": "proj", "servers": [{ "server": "files", "status": "running" }] }
```

A server that fails carries `error` next to the servers that succeeded.

### Listing and calling

`mcp` needs a workspace, from the call or the anchor. Without one it is `target_required`.

```json
{ "workspace": "proj" }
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

- `action: "list"` returns tool summaries only, at most 32 per server, with `truncated`, `total`, and `next_selector` when tools remain. The selector is an item range over tools, rejects `raw`, and needs exactly one `server`.
- The default list covers every running server and never expands resources. Use `action: "resources"` with one `server` for the resource catalog; its selector is the same item range (default 32, `raw` rejected) and a page that leaves resources unread carries `next_selector`. A server that did not declare the resources capability reports `mcp_unsupported` instead of an empty list. The resource catalog is a node-side snapshot: the node pages through the upstream list once, and a later `list_changed` clears it.
- `action: "describe"` with `server` and `tool` returns the tool's model-facing SDK text: a generated TypeScript type, an `mcp_tool_call({ ... })` fragment with its required millisecond `timeout`, and the raw `inputSchema` in a JSON fence. It accepts a logical/folded selector over that text: omitting it keeps the legacy whole document, while `[]` selects `folded:1-2000`. A partial page carries `next_selector` and a complete `next: mcp { action: "describe", ... }` call. The wire envelope also carries the original tool object, but the model only receives the SDK text. Large schemas are never inlined into a listing.

```json
{
  "action": "call",
  "workspace": "proj",
  "server": "files",
  "tool": "read_file",
  "arguments": { "path": "README.md" }
}
```

`arguments` is the tool's own argument object; omitting it means `{}`. The result is the server's native `CallToolResult`, including `content`, optional `structuredContent`, `isError`, and `_meta`. `isError: true` is the upstream tool's answer, not a transport failure.

```json
{ "action": "resource", "workspace": "proj", "server": "files", "uri": "file:///notes.md" }
```

Resource reads answer `{ "server": ..., "contents": [{ "uri", "mimeType?", "text?" }] }`, plus `first_line`, `last_line`, `total_lines`, `truncated`, and `next_selector` for text. The text selector is a real-line range and accepts `raw`; omit it for the first 300 lines. All text parts form one document in response order. The first text part carries the current page with its own URI/MIME; a later text part with empty `text` contributed no lines to that page, not an invented blank line. A binary part is never returned as base64: its placeholder is `[Binary content: <mime>, <n> base64 chars]`. Templates are listed, never expanded.

`max_bytes` bounds the returned text page even when the resource has multiple parts. Unread text carries `next_selector`, and the rendered `next: mcp { action: "resource", ... }` reuses the original request URI. Resource reads never create a stored result or return an `id`; only dynamic `action: "call"` answers use the stored-result path.

`ws_open` and grouped `workspace open` perform the initial start for configured workspace servers. Ordinary `mcp` operations never implicitly restart a stopped or idle-reclaimed server; they answer `mcp_unavailable`, and flat `mcp_reload` or the grouped lifecycle actions are the recovery entrypoints. Node/global servers are configured separately and stay resident. Prompts and MCP tasks are not exposed.

### Idle reclaim

`[mcp] idle_ms` defaults to `900000` (15 minutes); `0` disables reclaim. A node stops workspace servers nobody used for that long. Listing, describing, calling, reading resources, and reloading all count as use; a server with a call in flight is never reclaimed, and its idle window restarts when that call answers. Node/global MCP servers have no idle TTL.

After a reclaim, listing or calling that server answers `mcp_unavailable` with `data.reason: "idle_stopped"` until flat `mcp_reload` or a grouped start/restart starts it again. The node also sends one unsolicited notification, `mcp_idle_stopped`, carrying `{ workspace, server, idle_ms }`. The plugin delivers it once as a labelled message to every live Agent; it never restarts the server on the model's behalf.

## Ordering

Calls that change one node's workspace catalog (`open`, `close`, `reload`) are serialized per node, so two of them never race. `list` and `status` are ordinary reads.

## Errors

| Code                                  | Meaning                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `node_required`                       | `open`/`close`/`reload`/`status` named no node and the anchor has none. |
| `node_offline`                        | The node is known but not connected.                                    |
| `ws_unknown`                          | No node holds that workspace alias.                                     |
| `ws_ambiguous`                        | The workspace exists on several nodes; also pass `node`.                |
| `ws_name_taken` / `ws_path_taken`     | `open` reused a name, or the path is already open under another name.   |
| `target_required`                     | An MCP or LSP call resolved no workspace.                               |
| `mcp_unavailable` / `mcp_unsupported` | The server is not running, or cannot answer that capability.            |
| `upstream_error`                      | The node rejected the configuration; `data.reason` names it.            |

## Limits

- One alias per `(node, name)`; one canonical path per node. There are no workspace globs and no wildcards in `name`.
- `open` takes an absolute path; every other action takes a name.
- `close` and `reload` name exactly one workspace.
- A workspace-relative path never escapes its root: a parent segment or an absolute path is refused with `path_invalid`.
