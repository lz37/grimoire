# Language servers

The `lsp` tool talks to language servers running on the selected node, inside one workspace. It never starts a server on the dsh host. A workspace's servers come from exactly one file, `.lsp.json`.

## The `lsp` tool

| `action`      | Needs                    | Does                                                                |
| ------------- | ------------------------ | ------------------------------------------------------------------- |
| `list`        | a workspace              | List the workspace's servers and their lifecycle status.            |
| `diagnostics` | `path`                   | Return each matching server's diagnostics for that document.        |
| `definition`  | `path`, `line`, `column` | Return where the symbol is defined, per server.                     |
| `references`  | `path`, `line`, `column` | Return references, per server. `include_declaration` defaults true. |
| `hover`       | `path`, `line`, `column` | Return hover text, per server.                                      |

`lsp` needs a workspace, from the call or the anchor; without one it is `target_required`. `path` follows the file rules: relative when `workspace` is set, absolute otherwise. `server` is optional and narrows the call to one configured server.

Every action accepts the shared `selector` as an item range by default: servers for `list`, diagnostics for `diagnostics`, and locations/contents for navigation. The default is 300 items, `raw` is rejected, and a page that leaves items unread carries `next_selector`; a selector on a workspace-wide `list` needs one resolved workspace. The rendered answer also prints the next call.

`diagnostics`, `definition`, and `hover` also accept `selector_profile: "logical"`. The selector then reads the rendered `page` as logical lines, with `folded:` ranges for display segments and `raw` to suppress line numbers; an omitted selector means `folded:1-2000`. `list` and `references` reject the logical profile with `selector_unsupported`. Omitting `selector_profile`, or setting it to `item`, preserves the item contract. Continuation hints name the surface that produced them: grouped `lsp` calls keep the grouped spelling (including `selector_profile` for logical pages), while flat operations name their own tool. A selected logical page has no 256 KiB line or page truncation: its only byte ceiling is 16 MiB raw, exceeded as `bad_frame` with reason `output_too_large` rather than a clipped page.

`line` and `column` are **1-based and counted in characters**, not bytes and not UTF-16 code units. The node converts the pair to the position LSP speaks by reading the document, so a line with non-ASCII text before the column still addresses the character you meant.

### list

```json
{ "workspace": "proj" }
```

```json
{ "servers": [{ "server": "pyright", "status": "running" }] }
```

Listing reports what the node has configured and its current lifecycle state, using the same `stopped`/`running`/`degraded` vocabulary as `workspace status`. It starts nothing. A workspace with no `.lsp.json` has no servers, which is a configuration fact, not a broken tool.

### diagnostics

```json
{ "action": "diagnostics", "workspace": "proj", "path": "src/a.ts" }
```

```json
{
  "workspace": "proj",
  "path": "/home/dev/proj/src/a.ts",
  "version": 12,
  "servers": [
    {
      "server": "pyright",
      "diagnostics": [
        {
          "range": {
            "start": { "line": 4, "character": 10 },
            "end": { "line": 4, "character": 14 }
          },
          "severity": 1,
          "message": "…"
        }
      ]
    }
  ]
}
```

- Diagnostics reads the file and queues that exact version for every matching server, starting any that are not running. It then waits up to 1000 ms for that version to be published.
- `version` is the document version every entry describes. Positions inside `diagnostics` keep the server's own LSP spelling: zero-based lines and UTF-16 code units.
- `servers` holds one entry per matching server, in the workspace's declared order. An entry that could not answer carries `error` and empty `diagnostics`; one failed server never erases another's answer.
- An empty `diagnostics` array means that server published nothing for the version — not that the query is still running.
- A wait that expires gives that server `timeout` with `data.reason: "lsp_wait_expired"` rather than another version's results.

### definition, references, hover

```json
{ "action": "definition", "workspace": "proj", "path": "src/a.ts", "line": 42, "column": 7 }
```

```json
{
  "workspace": "proj",
  "path": "/home/dev/proj/src/a.ts",
  "servers": [
    {
      "server": "pyright",
      "locations": [{ "path": "/home/dev/proj/src/a.ts", "line": 8, "column": 5 }]
    }
  ]
}
```

- Navigation asks only the servers that are already tracking that document. It does not start a server and does not rescan the file. An empty `servers` array means no server tracks the document yet — open or write it first — not that nothing is defined.
- `locations[]` is a field triple: `{ path, line, column }`, both numbers 1-based and counted in characters. `path` is a target-native absolute path and may be a different file from the one asked about.
- `references` returns the same shape; `include_declaration` (default `true`) decides whether the symbol's own line is included.
- `hover` returns `{ path, workspace, servers: [{ server, contents, range?, error? }] }`. `contents` is the server's answer flattened to plain text; `range` is the span the server attributed it to, when it named one, with points 1-based and counted in characters like `locations`.
- Per-server `error` is local to that server. Partial success is success.

## Configuration: `.lsp.json`

A workspace's servers are exactly what this file declares. The undotted `lsp.json` is never read, even when `.lsp.json` is absent. There is no built-in server table and nothing is merged in from elsewhere.

```json
{
  "servers": {
    "pyright": {
      "command": "pyright-langserver",
      "args": ["--stdio"],
      "fileTypes": [".py"],
      "languageId": "python",
      "rootMarkers": ["pyproject.toml"],
      "initOptions": {},
      "settings": {}
    }
  }
}
```

| Field         | Meaning                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `command`     | Program to run. An entry without one is listed but never run.                                                         |
| `args`        | Arguments passed unchanged and unquoted.                                                                              |
| `fileTypes`   | File suffixes this server handles, compared against the file name.                                                    |
| `languageId`  | The `textDocument.languageId` to declare; omitted means infer it per file.                                            |
| `rootMarkers` | Files whose presence in the workspace root makes this entry apply. Empty or absent applies anywhere.                  |
| `initOptions` | Object sent verbatim as the handshake's `initializationOptions`.                                                      |
| `settings`    | Object sent as `workspace/didChangeConfiguration`, and the answer to the server's `workspace/configuration` requests. |
| `disabled`    | Boolean; a disabled entry is listed and never started.                                                                |

- `rootMarkers` only filters applicability. Markers are looked for in the opened root: never in a parent and never below it. A marker may be a one-level glob such as `*.cabal` or `*.sln` matched against the root's own entries; a pattern that would have to descend matches nothing. An absolute marker or a `..` segment is invalid.
- A relative `command` is resolved from the workspace root; a bare command is found through the node's `PATH`. The node never downloads or installs a server; a missing binary is reported when something tries to start it.
- `initOptions` and `settings` must be objects. A bad field is a configuration error naming the file: on `open` it fails the open, and on `reload` the previous configuration and processes stay.

## Lifecycle

- Opening or reloading a workspace starts no process. Reloading stops the old servers after the new configuration parses; an invalid reload keeps the old configuration and processes.
- Each configured server has at most one process per node and workspace, shared by all Agents rather than duplicated per Agent.
- `diagnostics` may start a matching server; navigation never does.

## Format-on-write

Format-on-write is off by default and is enabled in the plugin configuration:

```yaml
lsp:
  formatOnWrite: true
```

When it is on, a `write` or `edit` inside a workspace asks the node to format the new bytes inside the same mutation:

1. The given bytes are written and queued for every matching server.
2. The node asks one server that advertises `documentFormattingProvider` for edits.
3. The formatter's edits are applied and written; the result's `after` is the final content.
4. The result carries `format: { server, status, error? }`, where `status` is `formatted`, `unchanged`, or `failed`.

A formatter that is slow, broken, or returns edits the node cannot apply never turns a successful mutation into a failed one: the written bytes stay on disk and the pass reports `failed`. A file no server can format carries no `format` field at all.

`FormattingOptions` are resolved per file, highest priority first:

- `.editorconfig` from the file's directory up to the workspace root: the nearest declaration wins, `root = true` ends the walk, and `unset` clears a property an outer file set. `indent_style`, `indent_size` (a number or `tab`), and `tab_width` are honoured; patterns support `*`, `**`, `?`, `[...]`, and `{a,b}`. Nothing above the workspace root is read.
- Otherwise the file's own indentation is used as a hint.
- `trimTrailingWhitespace`, `insertFinalNewline`, and `trimFinalNewlines` are always sent as `true`.

Edits are applied in the LSP's own coordinates — zero-based lines and UTF-16 code units — with every offset resolved against the original text and applied from the end backwards. An overlapping, reversed, or out-of-range edit is refused rather than guessed at.

## Writes and diagnostics

A successful write or edit of a matching file queues the new full text for every matching server and returns one `lsp` receipt per server, all naming the same version. The diagnostics request keeps that mutation's own workspace and workspace-relative path, so opening a nested workspace cannot re-attribute it. When that exact version publishes diagnostics, the mutation result also carries one `LSP DIAGNOSTICS` advisory per server, preserving error, warning, information, and hint entries; an empty publication adds no advisory. Diagnostics can always be read again with `lsp diagnostics`. Advice that fails or times out never turns the successful mutation into an error, and `delete` never emits file diagnostics. A failed write neither starts nor updates a server; no language-server failure turns a successful file mutation into a file error.

## Common errors

| Code                            | Meaning                                                              |
| ------------------------------- | -------------------------------------------------------------------- |
| `node_required`                 | No node in the call and none in the anchor.                          |
| `target_required`               | The call resolved no workspace.                                      |
| `node_unknown` / `node_offline` | Unknown alias, or known but not connected.                           |
| `ws_unknown` / `ws_ambiguous`   | The workspace alias is unknown, or exists on several nodes.          |
| `lsp_unavailable`               | The server is not available to answer; `data.reason` says why.       |
| `upstream_error`                | The configuration is invalid, or a server failed; the file is named. |
| `timeout` / `cancelled`         | The query deadline elapsed, or the call was cancelled.               |

## Limits

- Diagnostics and navigation only; rename, code actions, symbols, and formatting-as-an-action are not exposed.
- Diagnostics waits at most 1000 ms for its version; the call's own deadline still applies.
- Navigation only asks servers already tracking the document.
- Several servers may analyse one file; each has its own process, its own answer, and its own error entry.
