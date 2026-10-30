# Grimoire resources

Everything you address lives in the `res://` namespace. Remote execution never falls back to the local machine: a filesystem, shell, or search call travels to one node over its connection, while registry reads use dsh's current records. The `res://docs` pages on this index are the exception to node routing: they are embedded in the plugin and read locally without filesystem access.

## Pages

| URI                     | Page                                                          |
| ----------------------- | ------------------------------------------------------------- |
| `res://docs`            | this index                                                    |
| `res://docs/index`      | this index (same content)                                     |
| `res://docs/nodes`      | list, inspect, and ping nodes                                 |
| `res://docs/workspaces` | list, open, status, reload, and close workspaces              |
| `res://docs/files`      | read, write, and edit files; `res://fs` paths; line selectors |
| `res://docs/lsp`        | language-server diagnostics and format-on-write               |
| `res://docs/shell`      | `bash` and `pwsh` on a node                                   |
| `res://docs/search`     | single-node `glob` and `grep`, and cross-node `res search`    |

Read a page with the `read` tool:

```json
{ "file_path": "res://docs/nodes" }
```

These pages are built into the plugin. They are available even when no node is online.

## Recommended reading order

1. `res://docs/nodes` — which machines exist and what they report.
2. `res://docs/workspaces` — the named project roots inside a node.
3. `res://docs/files` — every path form you will type, plus line selectors.
4. `res://docs/lsp` — language-server diagnostics and optional formatting after opening a workspace.
5. `res://docs/shell` — running commands once you know a workdir.
6. `res://docs/search` — finding paths and text, first on one node, then across nodes.

## The fixed tool surface

| Tool    | Purpose                                                  |
| ------- | -------------------------------------------------------- |
| `res`   | node registry, workspace lifecycle, cross-node search    |
| `read`  | read a remote text file or a built-in documentation page |
| `write` | create or fully replace a remote text file               |
| `edit`  | replace literal text in a remote file                    |
| `lsp`   | read language-server diagnostics on a node               |
| `bash`  | run a POSIX shell command on a node                      |
| `pwsh`  | run a PowerShell command on a node                       |
| `glob`  | match paths under one root on one node                   |
| `grep`  | match file contents under one root on one node           |

The surface does not grow with the number of nodes or workspaces. Discover detail by calling `res` with `list` or `status` on the corresponding `res://node...` or `res://ws...` address.

## Rules that apply everywhere

- **Node names** are lowercase letters, digits, `.`, `_`, `-`. They come from dsh configuration, not from the node's self-report.
- **Workspace names** use the same alphabet. They are unique per node.
- **No implicit target.** Remote `read`, `write`, `edit`, `lsp`, `bash`, `pwsh`, `glob`, and `grep` calls take a full `res://fs/<node>/...` address. There is no default node and no fallback to this machine: an address that names no node is `path_invalid`, and a missing shell workdir is `target_required`. Built-in `res://docs` reads are the separate, node-free exception.
- **Offline nodes are discoverable.** `res list res://node` reports `offline` nodes too. Anything that has to execute fails with `node_offline`.
- **Errors are structured codes**, not prose. Remote RPC failures use wire codes; guarded filesystem operations can also surface native `FS_*` codes. See `res://docs/files` and the list at the end of `res://docs/nodes`.

## Not implemented yet

`lsp` currently exposes only language-server diagnostics as an explicit action; format-on-write is part of `write`/`edit`, not a separate LSP action. Navigation and file-changing LSP actions such as rename and code actions are not available. There is no MCP tool: a workspace can report `.mcp.json` entries, but no MCP server is started or addressable.

## Host built-ins that are currently unavailable

Grimoire manages the host built-ins on its own tool surface, and nothing here falls back to this machine. The entries below are **temporarily** unavailable: each will later be enabled for remote use or replaced by a remote implementation. Until then, use the listed alternative.

| Unavailable built-in                                                        | Use instead                                                                                                                                                          |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `working_directory`                                                         | Nothing remembers a cwd. Pass `workdir` — a full `res://fs/<node>/...` directory — to every `bash` and `pwsh` call.                                                  |
| `read_image`                                                                | No remote equivalent yet. `read` returns UTF-8 text only; inspect an image on the node with `bash` (`file`, `identify`, `ffprobe`) and copy it elsewhere to view it. |
| `job_output` / `job_list` / `job_kill`                                      | No background job handle. Run a foreground command with `timeout_ms` (maximum 600000), or start a detached process on the node and inspect it with a later call.     |
| `skill`                                                                     | There is no skills registry. Read skills and instruction files as ordinary remote files with `read`, `glob`, and `grep`.                                             |
| `workflow`                                                                  | Run the individual commands with `bash` or `pwsh`.                                                                                                                   |
| `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete` | No scheduler in the tool surface. Use the node's own scheduler through a shell call if it has one.                                                                   |
| `str_replace_editor` (when the host provides it)                            | Use `edit`; it has the same literal-replacement semantics.                                                                                                           |
| `run_code` / PTC                                                            | No remote code runner. Use `bash`/`pwsh` on a node, and `read`/`write`/`edit` for files.                                                                             |

These entries cover host built-ins managed by Grimoire only. Tools registered by other plugins are not hidden, denied, or intercepted here; if another plugin provides a tool, use it as that plugin documents.
