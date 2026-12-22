# Language servers

Fifteen flat tools talk to language servers running on the selected node, inside one workspace. None of them ever starts a server on the dsh host. A workspace's servers come from exactly one file, `.lsp.json`.

## The fifteen tools

Every `lsp_*` tool accepts only a workspace target, `ws:<workspace>`; omitting `target` is allowed only when this Agent's default target is a workspace. A `global` or `node:` target is refused as `target_invalid` (`kind_not_allowed`) before any request is sent. Every call also requires `timeout` in **seconds**, between 5 and 300.

| Tool                  | Arguments                                                                                      | Does                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `lsp_ls`              | `target?`, `selector?`, `timeout`                                                              | List the workspace's servers and their lifecycle status.                |
| `lsp_stat`            | `target?`, `selector?`, `timeout`                                                              | Report lifecycle and indexing status for every server.                  |
| `lsp_capabilities`    | `target?`, `path?`, `selector?`, `timeout`                                                     | Describe the capabilities of matching servers, or all servers.          |
| `lsp_diagnostics`     | `target?`, `path`, `selector?`, `timeout`                                                      | Return each matching server's diagnostics for that document.            |
| `lsp_definition`      | `target?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout`                      | Return where the symbol is defined, per server.                         |
| `lsp_implementation`  | `target?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout`                      | Return implementations, per server.                                     |
| `lsp_type_definition` | `target?`, `server?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout`           | Return type definitions, per server.                                    |
| `lsp_references`      | `target?`, `server?`, `path`, `line`, `column`, `include_declaration?`, `selector?`, `timeout` | Return references, per server. `include_declaration` defaults true.     |
| `lsp_hover`           | `target?`, `path`, `line`, `column`, `selector?`, `timeout`                                    | Return hover text, per server.                                          |
| `lsp_symbols`         | `target?`, `server?`, `path`, `query?`, `selector?`, `timeout`                                 | List symbols in one file, or search workspace symbols with `path: "*"`. |
| `lsp_code_actions`    | `target?`, `path`, `line`, `column?` or `symbol?`, `query?`, `apply?`, `selector?`, `timeout`  | List code actions, or apply one with `apply: true`.                     |
| `lsp_rename`          | `target?`, `path`, `line`, `column?` or `symbol?`, `new_name`, `apply?`, `timeout`             | Rename a symbol and its references; `apply: false` previews.            |
| `lsp_rename_file`     | `target?`, `path`, `new_name`, `apply?`, `timeout`                                             | Move a file and rewrite imports; `apply: false` previews.               |
| `lsp_request`         | `target?`, `query`, `payload?`, `path?`, `line?`, `column?`, `symbol?`, `timeout`              | Send one raw LSP method with a JSON payload.                            |
| `lsp_reload`          | `target?`, `server?`, `timeout`                                                                | Re-read LSP configuration and restart one server, or every server.      |

`path` follows the file rules: relative for a `ws:` target (the only target these tools accept). `server` is optional where it appears and narrows the call to one configured server; omitting it lets the node choose among the servers that match the path, or act on all servers for `lsp_reload`.

### Selectors

Every tool that answers with a document takes the same line selector over the Markdown it renders; there is one unit and one default:

| Accepts                                        | Omitted selector | `raw`                             |
| ---------------------------------------------- | ---------------- | --------------------------------- |
| logical ranges, folded ranges, `folded:1-2000` | `folded:1-2000`  | accepted, suppresses line numbers |

`lsp_ls`, `lsp_stat`, `lsp_capabilities`, `lsp_diagnostics`, `lsp_definition`, `lsp_implementation`, `lsp_type_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`, and `lsp_code_actions` all page the rendered answer as text. A server, a location, a symbol, or a code action is one logical line of that document, so `folded:` counts display height exactly and no tool has an item count. A page that leaves lines unread carries `next_selector`, and the continuation names the same flat tool with the request to repeat.

`lsp_request` has no selector. It runs its method once; when the reply crosses the inline budget the whole document is sealed in the caller's result store, and the answer names the id plus a `result_read` selector for later pages. `lsp_rename`, `lsp_rename_file`, and `lsp_reload` return receipts and take no selector.

`lsp_stat` and `lsp_capabilities` page the current live state, so their document can change between calls; a sealed `lsp_request` reply is immutable. Neither kind of page ever allocates a result id.

`line` and `column` are **1-based and counted in characters**, not bytes and not UTF-16 code units. The node converts the pair to the position LSP speaks by reading the document, so a line with non-ASCII text before the column still addresses the character you meant. Where the declaration offers `symbol`, it is a substring of the symbol name; `#N` selects the Nth match on that line, and the node resolves it without the host inventing a column.

### list and stat

```json
{ "target": "ws:proj", "timeout": 30 }
```

```json
{ "servers": [{ "server": "pyright", "status": "running" }] }
```

`lsp_ls` reports what the node has configured and its current lifecycle state, using the same `stopped`/`running`/`degraded` vocabulary as `ws_stat`. The body is one `| Server | Status |` table ordered by server name; it starts nothing. A workspace with no `.lsp.json` has no servers, which is a configuration fact, not a broken tool.

`lsp_stat` adds the indexing view the server reports. Its document is one `| Server | Status | Initialized | Indexing |` table. `Indexing` carries the progress windows the server has opened and not ended, in the order it reported them. The selector pages the table, so a long progress list pages like any other document.

### capabilities

```json
{ "target": "ws:proj", "path": "src/a.py", "timeout": 30 }
```

`lsp_capabilities` answers each matching server's advertised capabilities. `path` is optional and only selects which configured servers match; omitting it asks about every server. The body is one section per server, ordered by name: a heading with `(initialized)` or `(not initialized)`, then the server's own `capabilities` object as one compact fenced JSON block, so a value can never end the fence early. The selector pages the document. Answering needs a live handshake, so a matching server that is not running is started first; one that cannot start reports `initialized: false` with `null` capabilities instead of failing the other entries.

### diagnostics

```json
{ "target": "ws:proj", "path": "src/a.ts", "timeout": 30 }
```

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "version": 12,
  "page": {
    "text": "1:## pyright (1 diagnostics)\n2:\n3:| Line | Column | Severity | Source | Code | Message |\n4:| --- | --- | --- | --- | --- | --- |\n5:| 5 | 11 | error | pyright |  | undefined name |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
```

- Diagnostics reads the file and queues that exact version for every matching server, starting any that are not running. It then waits up to 1000 ms for that version to be published.
- `version` is the document version every section describes. The page shows 1-based lines and columns.
- Each matching server has its own section in the workspace's declared order. A failed server does not erase another server's answer.
- A wait that expires gives that server `timeout` with `data.reason: "lsp_wait_expired"` rather than another version's results.

The selector pages that Markdown document, including its section headings and table headers. The public tool's structured value carries `{workspace, path, version, page}`; version-pinned diagnostic facts are internal to mutation advisories.

### definition, implementation, type definition, references

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout": 30 }
```

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "servers": [
    {
      "server": "pyright",
      "locations": [{ "path": "src/a.ts", "line": 8, "column": 5 }]
    }
  ]
}
```

- Navigation asks only the servers that are already tracking that document. It does not start a server and does not rescan the file. An empty `servers` array means no server tracks the document yet — open or write it first — not that nothing is defined.
- `locations[]` is a field triple: `{ path, line, column }`, both numbers 1-based and counted in characters. `path` is relative to the workspace root — the spelling the same target's `read` accepts — and may be a different file from the one asked about; a hit beside the root keeps its absolute spelling.
- `lsp_references` returns the same shape; `include_declaration` (default `true`) decides whether the symbol's own line is included.
- `lsp_implementation` and `lsp_type_definition` use the same position rules and return the same location shape.

The body is one document of `## <server> (<n> locations)` sections, each holding a `| Path | Line | Column |` table; a server that failed states its error in its own section. Paths in that document are workspace-root-relative, like every other file path a workspace call returns, and the selector pages the document.

### hover

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout": 30 }
```

`lsp_hover` returns `{ path, workspace, servers: [{ server, contents, range?, error? }] }`. `contents` is the server's answer flattened to plain text; `range` is the span the server attributed it to, when it named one, with points 1-based and counted in characters like `locations`. `contents` honours the server's `MarkupContent` kind: `markdown` and `plaintext` are returned as their text unchanged. The body is a `## <server>` section per server holding those authored lines and, when present, the range line naming the document they describe; the server's own prose is never reflowed, and the selector pages the document.

### symbols

```json
{ "target": "ws:proj", "path": "src/a.ts", "timeout": 30 }
{ "target": "ws:proj", "path": "*", "query": "Widget", "timeout": 30 }
```

`lsp_symbols` lists the symbols of one file, or searches the workspace when `path` is `"*"` and `query` names the search. Rows carry the symbol name, kind, container, path, and 1-based line/column. The body is one `## <server> (<n> symbols)` section per server with a `| Name | Kind | Container | Path | Line | Column |` table, ordered as the server listed them; paths are workspace-root-relative. Workspace search asks only servers that declare the capability; a server without it carries its own error rather than failing the call.

### code actions

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout": 30 }
```

Listing is the default (`apply` false). With `apply: true`, `query` selects the action by title substring or by its index in the listing; the call then applies that action's workspace edit and returns the edit receipts. A position with no actions is an empty page, not an error. The listing body is one `## <server> (<n> actions)` section per server with a `| # | Title | Kind | Disabled | Edit | Command |` table; `#` is the action's place in that server's own list, which is what an all-digit `query` selects.

### rename and rename_file

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "new_name": "total", "apply": false, "timeout": 30 }
{ "target": "ws:proj", "path": "src/a.ts", "new_name": "src/b.ts", "timeout": 30 }
```

- `lsp_rename` asks the server for a symbol rename and applies its edits by default; `apply: false` returns the preview only. The result lists the files and edit counts it changed or would change.
- `lsp_rename_file` moves one file and rewrites imports and references; `apply: false` previews the same edits.
- An edit the node cannot apply is refused rather than partially written.

### request

```json
{
  "target": "ws:proj",
  "query": "textDocument/codeAction",
  "payload": "{\"textDocument\":{\"uri\":\"file:///home/dev/proj/src/a.ts\"},\"range\":{\"start\":{\"line\":41,\"character\":6},\"end\":{\"line\":41,\"character\":6}},\"context\":{\"diagnostics\":[]}}",
  "timeout": 30
}
```

`lsp_request` sends one raw LSP method and its JSON payload to one server — `server` when named, otherwise the first startable entry the workspace declares. With `payload` omitted, the node builds the parameters from `path`, `line`, `column`, `symbol`, and `query` when those fields are present; an explicit `payload: null` is sent as `null`, not treated as absent. It is the escape hatch for methods the flat tools do not cover.

The call runs the method exactly once and answers `{ workspace, server, method, result, page, result_id? }`:

- `result` is the server's answer unchanged.
- A string answer is supplied line for line, exactly as the server wrote it; every other JSON value, `null` included, becomes one deterministic fenced JSON block with two-space layout and sorted object keys, so a real `null` answer stays distinguishable from a failed call.
- When the document fits the fixed 50 KiB inline budget, `page` holds it whole and there is no `result_id`. A larger reply is sealed in the caller's result store and `result_id` names it; the body then carries a `next:` hint with the `result_read` call and selector for the rest of that same document.
- Later pages read the sealed copy. The method is never replayed for a page, so a call count does not increase and a stateful method does not run twice.
- A reply that cannot be stored whole — past the result store's retention — is `overloaded` with `data.reason: "result_too_large"`; it is never saved truncated. A protocol error stays an error rather than becoming a successful page.

### reload

```json
{ "target": "ws:proj", "timeout": 30 }
{ "target": "ws:proj", "server": "pyright", "timeout": 30 }
```

`lsp_reload` re-reads `.lsp.json` and reconciles the named server, every server when `server` is omitted or `"*"`. The required `timeout` is the caller's wait budget in seconds, not a cancellation token: an accepted reload continues after expiry, which answers `timeout` with `data.reason: "lsp_reload_in_progress"`. A concurrent reload of the same server joins the accepted attempt instead of starting a second one. After a timeout, observe with `lsp_stat` rather than sending another reload.

## Configuration: `.lsp.json`

A workspace's servers are exactly what this file declares. The undotted `lsp.json` is never read, even when `.lsp.json` is absent. There is no built-in server table and nothing is merged in from elsewhere.

Creating, replacing or deleting `.lsp.json` in an open workspace changes the pending configuration, not the running servers. Check `lsp_stat` or `ws_stat`, then use `lsp_reload` on the affected workspace and server. A malformed file does not replace the last applied definitions. There is no node or host LSP configuration.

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
- `initOptions` and `settings` must be objects. A bad field is a configuration error naming the file: on `ws_open` it fails the open, and on `lsp_reload` the previous configuration and processes stay.

## Lifecycle

- `ws_open` starts no language-server process.
- `lsp_reload` stops the old server after the new configuration parses; an invalid reload keeps the old configuration and processes.
- Each configured server has at most one process per node and workspace, shared by all Agents rather than duplicated per Agent.
- `lsp_ls` and `lsp_stat` observe the current slots and start nothing.
- `lsp_diagnostics`, `lsp_capabilities`, `lsp_symbols`, `lsp_code_actions`, `lsp_rename`, `lsp_rename_file`, and `lsp_request` need an answer from a server, so a matching server that is not running is started first.
- Navigation (`lsp_definition`, `lsp_implementation`, `lsp_type_definition`, `lsp_references`) and `lsp_hover` ask only servers that already track the document. When none does, the answer carries no server rows; open or write the file first.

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

## Writes, diagnostics, and configuration hints

A successful workspace `write` or `edit` of a matching file queues the new full text for every matching server and returns one `lsp` receipt per server, all naming the same version. The diagnostics request keeps that mutation's own workspace and workspace-relative path, so opening a nested workspace cannot re-attribute it. When that exact version publishes diagnostics, the mutation result also carries one `lsp-diagnostics` advisory per server, preserving error, warning, information, and hint entries; an empty publication adds no advisory. The same version can always be read again with `lsp_diagnostics`.

A `node:` or `global` mutation emits neither the receipt nor the advisory. `delete` never emits file diagnostics, and a failed write neither starts nor updates a server. No language-server failure turns a successful file mutation into a file error.

When an enabled provider finds a new LSP configuration example, a workspace `ws_open` or a successful workspace mutation may carry one `lsp-config` advisory. Provider absence, no new example, deduplication, timeout, or failure produces nothing and never fails the operation.

## Common errors

| Code                    | Meaning                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, no target and no default, or a kind these tools do not accept (only `ws:`).                                                             |
| `target_denied`         | The workspace is outside this Agent's permissions.                                                                                                        |
| `target_required`       | The call resolved no workspace.                                                                                                                           |
| `path_invalid`          | A navigation call names neither `column` nor `symbol`, or the path is unusable.                                                                           |
| `bad_frame`             | The timeout is outside 5–300 seconds, or the selector mixes units or pairs `raw` with `folded:`.                                                          |
| `lsp_unavailable`       | The server is not available to answer; `data.reason` says why.                                                                                            |
| `upstream_error`        | The configuration is invalid, or a server failed; the file is named.                                                                                      |
| `overloaded`            | An `lsp_request` reply cannot be stored whole; `data.reason: "result_too_large"`.                                                                         |
| `timeout` / `cancelled` | The query deadline elapsed, or the call was cancelled. An accepted `lsp_reload` that outlived its budget answers `timeout` with `lsp_reload_in_progress`. |

## Limits

- Every LSP operation is workspace-only; `global` and bare `node:` targets have no language servers.
- Every call requires a timeout in seconds between 5 and 300.
- Diagnostics waits at most 1000 ms for its version; the call's own deadline still applies.
- `lsp_ls` and `lsp_stat` start nothing. Navigation and hover ask only servers already tracking the document; every other answering call, including `lsp_request`, may start a matching server.
- `lsp_request` executes once; pages after the inline window read the sealed result and never re-run the method.
- Several servers may analyse one file; each has its own process, its own answer, and its own error entry.
