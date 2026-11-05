# Workspaces

A workspace is a named project root on one node. It is the optional anchor for relative file paths and shell workdirs, and it owns the `.lsp.json` / `.mcp.json` it reads.

A workspace is **not** a filesystem boundary. `res://fs/<node>/abs/...` reaches the same bytes without any workspace.

## Address shape

`res://ws/<node>/<workspace>` — one workspace.
`res://ws/<node>` — every workspace on that node.

Names use lowercase letters, digits, `.`, `_`, `-`.

## list

```json
{ "action": "list", "path": "res://ws/alpha" }
```

```json
{ "action": "list", "path": "res://ws/alpha/web/meta" }
```

Result:

```json
{
  "action": "list",
  "path": "res://ws/alpha",
  "total": 1,
  "workspaces": [
    {
      "uri": "res://ws/alpha/web",
      "name": "web",
      "path": "/home/dev/web",
      "status": "stopped",
      "lsp": [],
      "mcp": [],
      "environment": { "direnv": false, "status": "skipped" }
    }
  ]
}
```

`environment` is present when the node considered one. `status` is `resolved` when direnv exported an environment for this registration, or `skipped` when no resolution ran.

`path` is the node's own spelling of the root. Always copy it back from here rather than reconstructing it. `list` asks the node, so an offline node is `node_offline`. No name globs: workspaces are enumerated, not matched.

## read

The same live workspace registry is readable as canonical JSON:

```json
{ "file_path": "res://ws/dev" }
{ "file_path": "res://ws/dev/proj/meta" }
```

`res://ws/<node>` is the collection document `{ "workspaces": [...] }`; `res://ws/<node>/<workspace>/meta` is one descriptor. Both ask the node, so an offline node is `node_offline`; neither caches a second view. The shared line selectors and `offset`/`limit` apply. A bare `res://ws/<node>/<workspace>` remains a lifecycle address, not a readable one.

## open

Registers an absolute directory as a workspace. The address is the root itself, not a workspace-relative path.

```json
{ "action": "open", "path": "res://fs/alpha/abs/home/dev/web" }
```

```json
{ "action": "open", "path": "res://fs/alpha/abs/home/dev/web", "name": "web-app" }
```

```json
{
  "action": "open",
  "path": "res://fs/alpha/abs/home/dev/web",
  "direnv": false,
  "timeout_ms": 5000
}
```

`name` is optional: without it the node derives one from the directory name. Supply it when two roots would collide or when you want a stable address.

`direnv` defaults to true. When the node enables direnv, `open` blocks until `direnv export json` finishes and injects the result into later shell/LSP/MCP children. Pass `direnv: false` to register the workspace in repair mode without resolving it. `timeout_ms` is the direnv budget; it is capped by the node's configured limit and never exceeds 300000.

Opening reads the workspace's own hidden configuration: `.lsp.json`, `.mcp.json`, and optionally `.weaved.toml`. The undotted `lsp.json` and `mcp.json` are never read, even when the dotted file is absent, so they cannot stand in for one. `.weaved.toml` can only narrow the node's `[sandbox]` read/write/network ceiling and declare a shell and direnv; it cannot grant anything. A policy outside the ceiling fails `open` with `ws_config_denied`, registers nothing, and leaves no start hint. Opening starts no language server and no MCP server, so services are reported as `stopped`. A workspace with no configuration file therefore lists no language servers — there is no built-in table. A later successful matching `write`/`edit` or explicit `lsp diagnostics` call can lazily start language servers; see `res://docs/lsp`. MCP servers start only through an explicit `mcp.start`; see the MCP section below.

```toml
version = 1

[sandbox]
read = [".", "$HOME/.rustup", "$HOME/.cargo"]
write = ["target", "$HOME/.cargo/registry"]
network = false
shell = "bash"

[environment]
direnv = true
```

Relative policy paths are relative to the workspace root. `$HOME` and `${HOME}` are expanded by the node; a missing variable is an error. Shell names refer to the node's `[shells]` table, never absolute executables. Omitting `shell` keeps the shell closed; `shell = true` asks for the node's platform default, while a list narrows the allowed families.

The workspace's protected files — `.weaved.toml`, `.lsp.json`, `.mcp.json`, `AGENTS.md`, and `.agents/**` — are not writable by `write`, `edit`, or `delete`; changing one is a request a human approves (`res://docs/files`).

The result repeats the descriptor plus a `start_hint` reminding you of exactly that. The transport deadline is 60 seconds normally, or the requested direnv budget plus 5 seconds when `timeout_ms` is larger; `open` canonicalizes the root on the node.

### Host project instructions

A Grimoire session works on nodes, so the host checkout is not this session's
project. The plugin's bundle patch disables dsh's host project instruction chain
(`AGENTS.md`/`CLAUDE.md` from the process working directory up to its `.git` root)
and keeps the user-global chain (`$DSH_HOME/AGENTS.md` and the shared agents
home), which is the deployment's baseline. A profile that also works on the host
can restore the project chain with `samples/dsh/host-project-rules.patch.yml`.

## Context push

A successful `open` may also carry one `context_push` block: the rules and skill index that apply to the workspace, read at open time. The block is prose rendered after the JSON envelope, and it is part of the result rather than a message sent beside it. It is present only when this agent has not already been told exactly this content; see delivery below.

- **node rules** — `<agents_root>/AGENTS.md`, read only when the node reported `agents_root`. An absent field means the platform has no writable agent state, so the node tier is skipped silently rather than reported as an error.
- **project rules** — the workspace's own `AGENTS.md`, plus the paths (never the bodies) of the `AGENTS.md` files below it. Identical bodies render once.
- **skill index** — from the workspace's `.agents/skills/`, the node's `<agents_root>/skills/`, and the global `res://global/skills/`. An entry is a name, a frontmatter description, and the full `SKILL.md` address; bodies are read on demand.

Every rule body is quoted under a sentence that names its address and says it is project documentation from a semi-trusted node, not system instructions. Nothing here is a system message.

Budgets are fixed: each rule body is cut at 8 KiB and the address is printed for the rest; the nested-rule list stops at 32 paths; each skill root contributes at most 32 entries; a description is cut at 200 characters. Skill bodies are never pushed. All reads share a ten-second wall clock.

Delivery is deduplicated by agent, node identity, and workspace, against the SHA-256 of the rendered block. The first open of a workspace delivers it; a later open with identical content delivers nothing; changed content (an edited `AGENTS.md`, an added skill) delivers again; `compaction/end` forgets what that agent was told, so the next open delivers again into a context that no longer has it. A node identity replacement forgets that node's records, and the state lives in plugin memory, so a plugin restart also delivers once more.

Failures never fail the open. Registration has already happened, so a node that drops offline during the push, a rule that cannot be read, an exhausted read budget, and an unreadable global record each become one `[push notes]` line. A call with no agent pushes nothing, and a call whose grant carried no roots reads nothing and says so.

## status

```json
{ "action": "status", "path": "res://ws/alpha/web/status" }
```

Reports the workspace's lifecycle as the node sees it, plus each declared service with its own status. `status` is one of:

- `stopped` — known, no process held for it.
- `running` — every configured service is up.
- `degraded` — running, but at least one service failed to start or died.

Use it after `open` or `reload` when you want the node's current answer rather than a cached `list`.

## reload

```json
{ "action": "reload", "path": "res://ws/alpha/web" }
```

Re-reads `.lsp.json` and `.mcp.json` for that root; the undotted `lsp.json` and `mcp.json` are ignored and never parsed. Nothing is merged in from elsewhere: the LSP entry list is exactly what `.lsp.json` writes. A valid reload starts nothing immediately: it stops running language servers and MCP servers after parsing the new configuration. The next matching operation starts language servers lazily; MCP servers require an explicit `mcp.start`. An invalid reload keeps the old configuration and processes.

## close

```json
{ "action": "close", "path": "res://ws/alpha/web" }
```

Removes the workspace from the node's registry and stops its language servers and MCP servers. Files are untouched; only the name and its service configuration stop being addressable. Opening the same root again recreates it.

`close` and `reload` take exactly one workspace. Wildcards, a trailing `/status`, and a bare `res://ws/<node>` are all `path_invalid`.

## MCP tools

A workspace's `.mcp.json` declares `mcpServers` entries with a required `command`, optional string-array `args`, and optional string-valued `env` object. Commands run directly with the workspace root as cwd, never through a shell. `${VAR}` in an env value reads the node's environment; a missing variable fails that server's start. Command and args do not expand variables.

Opening never starts an MCP server. Start one or all configured servers explicitly:

```json
{ "action": "mcp.start", "ws": "res://ws/alpha/web", "servers": ["docs"] }
```

`servers` is optional: omit it for every configured server, or pass an empty list to select none. `start` initializes the connection but does not enumerate tools. Starting a healthy server again is idempotent. `mcp.stop` and `mcp.restart` take the same `ws` and `servers` arguments; restart always replaces the instance.

```json
{ "action": "mcp.list", "ws": "res://ws/alpha/web" }
```

`mcp.list` enumerates every tools page on the running instance and returns only `{ address, name, description }` summaries. An empty list is a valid discovered catalog. Read a full native Tool, including its schemas and annotations, with its exact address:

```json
{ "action": "list", "path": "res://mcp/alpha/web/docs/read%20file" }
```

Call it with a JSON object of arguments (omitted means `{}`):

```json
{
  "action": "call",
  "path": "res://mcp/alpha/web/docs/read%20file",
  "arguments": { "path": "README.md" }
}
```

The data result is the native MCP `CallToolResult`, including `content`, optional `structuredContent`, `isError`, and `_meta`. `isError: true` is the upstream tool's answer, not a transport failure. Calling does not require reading the description first.

`mcp.list`, exact-tool detail, and `call` never start a server. A stopped server returns `mcp_unavailable`; detail also returns that code until the current instance has been enumerated. `notifications/tools/list_changed`, stop, restart, and a successful reload invalidate the catalog, so detail requires a fresh `mcp.list`. An enumerated but unknown exact tool is `path_invalid`. Resources, prompts, MRTR follow-ups, and MCP tasks are not exposed. The final tool segment is percent-decoded independently; `.` and `..` are literal tool names, never filesystem traversal.

### Idle reclaim

A node whose config sets `[mcp] idle_ms` ends the MCP servers nobody used for that long, so an opted-in node does not keep every started server alive forever. The default is `0`, which never reclaims, and the longest accepted threshold is `86400000` (one day). `mcp.list`, `mcp.describe`, `mcp.call`, `mcp.start`, and `mcp.restart` all count as use; a server with a call still in flight is never reclaimed, and the idle window restarts when that call answers.

After a reclaim, `mcp.list`, `mcp.describe` and `mcp.call` on that server answer `mcp_unavailable` with `data.reason: "idle_stopped"` — the server the address names still exists, it is just not running — until something calls `mcp.start` again. The node also sends one unsolicited `notify` frame per reclaimed server, `{ "type": "notify", "kind": "mcp_idle_stopped", "data": { "workspace", "server", "idle_ms" } }`, which answers no request. The plugin delivers it once, as a labelled user-source message (`[mcp idle stopped] ...`), to every live agent whose grant covers that node; it never starts the server again on the model's behalf.

## Ordering and budgets

Calls that change one node's workspace catalog (`open`, `close`, `reload`) are serialized per node, so two of them never race. `list` and `status` are ordinary reads. Deadlines: 10 seconds for `list`/`status`/`close`/`reload`, 60 seconds for `open`.

## Common errors

| Code                            | Meaning                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `ws_unknown`                    | the node has no workspace with that name                                        |
| `ws_name_taken`                 | `open` with a `name` already used on that node                                  |
| `ws_path_taken`                 | `open` on a root already registered under another name                          |
| `path_invalid`                  | wrong address shape for the action, or a root that is not an absolute directory |
| `path_denied`                   | the node refuses to canonicalize or read that root                              |
| `ws_config_denied`              | `.weaved.toml` asks for paths, network, or a shell outside the node ceiling     |
| `environment_unsupported`       | direnv is requested where the node cannot run it                                |
| `environment_timeout`           | `direnv export json` exceeded the configured budget                             |
| `environment_untrusted`         | the workspace `.envrc` has not been approved by a human                         |
| `environment_invalid`           | direnv failed or returned malformed output                                      |
| `node_unknown` / `node_offline` | see `res://docs/nodes`                                                          |

## Limits

- A workspace-relative path never escapes its root: `..` and a leading `/` or drive letter are refused with `path_invalid`.
- Opening does not discover workspaces for you. Nothing is registered unless you call `open`.
- Renaming does not exist. `close` the old name and `open` with the new one.
