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
      "mcp": []
    }
  ]
}
```

`path` is the node's own spelling of the root. Always copy it back from here rather than reconstructing it. `list` asks the node, so an offline node is `node_offline`. No name globs: workspaces are enumerated, not matched.

## open

Registers an absolute directory as a workspace. The address is the root itself, not a workspace-relative path.

```json
{ "action": "open", "path": "res://fs/alpha/abs/home/dev/web" }
```

```json
{ "action": "open", "path": "res://fs/alpha/abs/home/dev/web", "name": "web-app" }
```

`name` is optional: without it the node derives one from the directory name. Supply it when two roots would collide or when you want a stable address.

Opening reads the workspace's own `.lsp.json`/`.mcp.json`, and nothing more: it starts no language server and no MCP server, so services are reported as `stopped`. A workspace with no configuration file therefore lists no language servers — there is no built-in table. A later successful matching `write`/`edit` or explicit `lsp diagnostics` call can lazily start language servers; see `res://docs/lsp`. MCP lifecycle operations are not implemented.

The result repeats the descriptor plus a `start_hint` reminding you of exactly that. Deadline is 60 seconds; `open` canonicalizes the root on the node.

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

Re-reads `.lsp.json` and `.mcp.json` for that root. Nothing is merged in from elsewhere: the LSP entry list is exactly what the selected configuration file writes. A valid reload starts nothing immediately: it stops running language servers after parsing the new configuration, and the next matching operation starts them lazily. An invalid reload keeps the old configuration and processes.

## close

```json
{ "action": "close", "path": "res://ws/alpha/web" }
```

Removes the workspace from the node's registry and stops its language servers. Files are untouched; only the name and its service configuration stop being addressable. Opening the same root again recreates it.

`close` and `reload` take exactly one workspace. Wildcards, a trailing `/status`, and a bare `res://ws/<node>` are all `path_invalid`.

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
| `node_unknown` / `node_offline` | see `res://docs/nodes`                                                          |

## Limits

- A workspace-relative path never escapes its root: `..` and a leading `/` or drive letter are refused with `path_invalid`.
- Opening does not discover workspaces for you. Nothing is registered unless you call `open`.
- Renaming does not exist. `close` the old name and `open` with the new one.
