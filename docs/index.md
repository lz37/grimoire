# Grimoire

Grimoire moves the model's execution surface onto nodes. Files, shell, search, language servers, MCP servers, and background jobs all run on a node, never on the machine that hosts dsh. There is no local fallback: a call that names no reachable node fails instead of running here.

The tool surface is installed by the `grimoire` agent preset; the `standard` preset is unchanged. See [Grimoire mode](modes.md) for the host/mode split and the profile sample.

Every call addresses its target with **fields**, not with a string. Nothing is assembled, parsed, or percent-decoded on the way: the model copies values out of one result into the next call.

## Nodes, workspaces, and paths

Three fields carry every target:

| Field       | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `node`      | Node alias, as the registry reports it.                                 |
| `workspace` | Alias of one directory on one node, created by `workspace open`.        |
| `path`      | A real path: relative when `workspace` is set, absolute when it is not. |

- A node is one machine running weaved. The alias is the value to pass; `node_id` is identity metadata and is never an address.
- A workspace is an alias for a real absolute path on one node. It is a convenience and a service home (`.lsp.json`, `.mcp.json`), not a boundary: with `node` alone, an absolute `path` reaches the same bytes.
- `path` is never an alias and `workspace` is never a path. A call that swaps them fails on the shape check.

## The anchor

`anchor` sets an Agent's defaults so most calls do not repeat `node` and `workspace`:

```json
{ "node": "dev", "workspace": "proj" }
```

- **Whole-set replacement, never a merge.** `anchor { "node": "dev" }` leaves `node=dev` and `workspace=undefined`; `anchor {}` clears both. A merge would let a stale workspace survive a node change.
- An explicit `node` or `workspace` on a call always wins over the anchor.
- A subagent inherits its parent's anchor at creation. `anchor { "agent": "<id>", ... }` sets another Agent's anchor by id.
- The anchor is ergonomics, not a permission or a limit: an explicit field can always point somewhere else.

## Resolving a call

```text
explicit node/workspace  >  anchor.node/anchor.workspace  >  error
```

- Neither a field nor the anchor names a node or workspace: `node_required`.
- Only a workspace is known (from the call or the anchor): it is resolved against the nodes that currently hold that alias. One match is used, several are `ws_ambiguous` (the candidates are in `error.data`), none is `ws_unknown`.
- With a workspace resolved, `path` must be relative. Without one, `path` must be absolute. The shape is checked before anything is sent; the node canonicalizes the path and decides what the target filesystem means.

## Tool surface

| Tool            | Parameters                                                                                       | Does                                                  |
| --------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `node`          | `name?`                                                                                          | List nodes; with `name`, describe one.                |
| `workspace`     | `action?`, `node?`, `name?`, `path?`                                                             | List, open, close, reload, or show status.            |
| `anchor`        | `node?`, `workspace?`, `agent?`                                                                  | Replace the default node/workspace.                   |
| `read`          | `node?`, `workspace?`, `path`, `offset?`, `limit?`, `mode?`                                      | File window, directory entries, or an image           |
| `write`         | `node?`, `workspace?`, `path`, `content`                                                         | Create or replace one file.                           |
| `edit`          | `node?`, `workspace?`, `path`, `old_string`, `new_string`, `replace_all?`                        | Literal replacement in one file.                      |
| `delete`        | `node?`, `workspace?`, `path`, `recursive?`                                                      | Remove one entry or a tree.                           |
| `global`        | `file?`                                                                                          | List global files, or read one.                       |
| `global_write`  | `file`, `content`                                                                                | Write one global file.                                |
| `global_edit`   | `file`, `old_string`, `new_string`, `replace_all?`                                               | Edit one global file.                                 |
| `global_delete` | `file`                                                                                           | Delete one global file or one whole skill.            |
| `result`        | `id?`, `offset?`, `limit?`                                                                       | List snapshots, or read one.                          |
| `mcp`           | `action?`, `node?`, `workspace?`, `server?`, `tool?`, `arguments?`, `uri?`                       | List servers/tools, call, read a resource, lifecycle. |
| `lsp`           | `action?`, `node?`, `workspace?`, `server?`, `path?`, `line?`, `column?`, `include_declaration?` | List servers, diagnostics, navigation.                |
| `shell`         | `node?`, `workspace?`, `workdir`, `command`, `shell?`, `run_in_background?`, `timeout?`          | Run one command in a fresh shell.                     |
| `glob`          | `node?`, `workspace?`, `path`, `pattern`                                                         | List matching paths under one directory.              |
| `grep`          | `node?`, `workspace?`, `path`, `pattern`, `mode?`                                                | Search file contents under one directory.             |
| `job_output`    | `job_id`, `from_seq?`, `limit_bytes?`                                                            | Read a background job's output.                       |
| `job_list`      | `node?`, `workspace?`                                                                            | List a node's background jobs.                        |
| `job_kill`      | `job_id`                                                                                         | Cancel one background job.                            |

The surface does not grow with the number of nodes, workspaces, servers, or jobs: those are values inside results, and the listing tools report them. `node` and `workspace` are how the model discovers names; both accept an optional filter, and the fields a row returns are the fields the next call takes.

## How calls flow

The cross-tool rules live in one system section rather than in twenty descriptions:

1. `workspace open {node, path}` returns a `name`; every later call passes that name as `workspace`.
2. `anchor {node?, workspace?}` replaces the defaults wholesale; explicit fields always win.
3. With a workspace, `path` is relative; without one, `path` is absolute.
4. List before calling: `mcp` lists a workspace's servers, naming one expands its tools, then `mcp` with `action: "call"` runs a tool. `lsp` lists servers, then `action: "diagnostics" | "definition" | "references" | "hover"`.
5. Results are fields. Copy `node`, `workspace`, `path`, `server`, `tool`, and ids into the next call instead of building strings.
6. The common errors name the fix: `node_required` means pass `node` or set the anchor; `ws_ambiguous` means also pass `node`; `ws_unknown` means `workspace open` or `workspace list`.

## The global layer

`global*` is the one dsh-side file layer. It needs no node and no workspace; it is backed by dsh's storage domain and holds the user-global rules and skills:

| Path                     | What it is                   |
| ------------------------ | ---------------------------- |
| `AGENTS.md`              | The global rules file.       |
| `skills/<name>/SKILL.md` | One global skill's manifest. |

- `global` with no arguments lists `{ files: [{ file, bytes, updatedAt }] }`.
- `global { "file": "AGENTS.md" }` returns the stored text, with `file` and `updatedAt` alongside it.
- `global_write`, `global_edit`, and `global_delete` change one entry each. The write is the write: no preview and no second step.
- `global_edit` follows the same literal rule as `edit`: zero matches is `edit_no_match`, several without `replace_all` is `edit_ambiguous`.
- `global_delete` names one unit. `AGENTS.md` is one key; `skills/<name>` removes the whole skill (at most 32 stored keys) and is the only way to remove a skill — deleting `skills/<name>/SKILL.md` is not a removal target.
- A body over 64 KiB is refused with `path_invalid` and `data.reason: "body_too_large"`. A stored body above that cap stays readable.
- Skill names use lowercase letters, digits, `.`, `_`, and `-`, excluding `.` and `..`.
- When the deployment has no open `grimoire_files` domain, every `global` call answers `storage_unavailable` and writes fail closed. There is no in-memory or local fallback.
- The domain is append-audited: each change records the domain, the operation, a hash of the key, and the outcome — never the body. Secrets do not belong in this layer.
- Rules and skills are ordinary files in all three tiers (global, node, workspace). `read`, `write`, `edit`, and `delete` are the verbs; there is no skill-specific tool.

## Result snapshots

A foreground `shell` result or an MCP `action: "call"` result larger than the inline preview (300 lines or 64 KiB) is stored as an immutable, Agent-scoped snapshot. The model sees a bounded preview plus an id.

- `result` with no arguments lists `{ snapshots: [{ id, kind, bytes }] }`.
- `result { "id": "<id>", "offset": 1, "limit": 200 }` reads a window of that snapshot with the same `offset`/`limit` rules as `read`.
- Snapshots are private to the Agent that produced them: another Agent's id, a missing id, and an expired id are all refused.
- They live in plugin memory, expire after one hour without a read, are evicted least-recently-used once an Agent exceeds 64 MiB, and are removed when the Agent is disposed or the plugin unloads. They do not survive a restart and are never written to logs.

## Errors

`error.code` is a stable identifier and is never reused. `error.message` may change and is not meant to be parsed; structured detail lives in `error.data`.

| Code                                              | Meaning                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `node_required`                                   | The call names no node and the anchor has none.                                      |
| `node_unknown` / `node_offline` / `node_degraded` | Unknown alias, known but disconnected, or connected with gaps.                       |
| `ws_unknown` / `ws_ambiguous`                     | No node holds the workspace alias, or several do.                                    |
| `target_required`                                 | The operation needs a workspace (MCP, LSP) and none was resolved.                    |
| `path_invalid`                                    | Path shape, traversal, a missing target, a non-empty directory, or too many entries. |
| `timeout` / `cancelled`                           | The deadline elapsed, or the call was cancelled.                                     |
| `version_mismatch`                                | The node speaks an incompatible protocol version.                                    |
| `overloaded`                                      | Too many requests in flight, or too many retained jobs.                              |
| `upstream_error`                                  | The node refused or failed; `data.reason` carries the structured detail.             |

Field-validation failures are schema errors raised before the call, not `path_invalid`. Node routing codes are decided before any request leaves; path and capability codes are decided by the node.

## Pages

- `docs/nodes.md` — the `node` tool, node metadata and descriptions, configuration, identity, deployment.
- `docs/workspaces.md` — workspace aliases, lifecycle, services, the `open` context push, MCP.
- `docs/files.md` — `read`, `write`, `edit`, `delete`, images, path shapes.
- `docs/shell.md` — the single `shell` tool, families, workdirs, environment, results.
- `docs/jobs.md` — background jobs: ids, cursors, statuses, lifetime and limits.
- `docs/search.md` — `glob` and `grep`.
- `docs/lsp.md` — language servers, `.lsp.json`, diagnostics, navigation, format-on-write.

These pages document the tool contract for humans. Grimoire registers no documentation tool: the model discovers capabilities by listing them (`node`, `workspace`, `mcp`, `lsp`), and errors name the next step.
