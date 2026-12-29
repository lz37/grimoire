# Language servers

Fourteen flat tools talk to language servers running on the selected node, inside one workspace. None of them ever starts a server on the dsh host. A workspace's servers come from exactly one file, `.lsp.json`.

## The fourteen tools

Every `lsp_*` tool accepts only a workspace target, `ws:<workspace>`; omitting `target` is allowed only when this Agent's default target is a workspace. A `global` or `node:` target is refused as `target_invalid` (`kind_not_allowed`) before any request is sent. Every call accepts an optional `timeout_ms` in **milliseconds**, between 5000 and 300000 when supplied. The default is 30000 ms for ordinary calls and 60000 ms for `lsp_diagnostics`. An explicit `null`, zero, negative, fractional, out-of-range, or overflowing value is rejected, not converted or replaced. Configuration reload is the separate `reload` tool (`component: "lsp"`), with its own `timeout_ms` default of 60000 ms and range `1`–`2147478647`; see [Reloading targets](index.md#reloading-targets).

| Tool                  | Arguments                                                                                          | Does                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `lsp_ls`              | `target?`, `selector?`, `timeout_ms?`                                                              | List the workspace's servers and their lifecycle status.                |
| `lsp_stat`            | `target?`, `selector?`, `timeout_ms?`                                                              | Report lifecycle and indexing status for every server.                  |
| `lsp_capabilities`    | `target?`, `path?`, `selector?`, `timeout_ms?`                                                     | Describe the capabilities of matching servers, or all servers.          |
| `lsp_diagnostics`     | `target?`, `path`, `selector?`, `timeout_ms?`                                                      | Return each matching server's diagnostics for that document.            |
| `lsp_definition`      | `target?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout_ms?`                      | Return where the symbol is defined, per server.                         |
| `lsp_implementation`  | `target?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout_ms?`                      | Return implementations, per server.                                     |
| `lsp_type_definition` | `target?`, `server?`, `path`, `line`, `column?` or `symbol?`, `selector?`, `timeout_ms?`           | Return type definitions, per server.                                    |
| `lsp_references`      | `target?`, `server?`, `path`, `line`, `column`, `include_declaration?`, `selector?`, `timeout_ms?` | Return references, per server. `include_declaration` defaults true.     |
| `lsp_hover`           | `target?`, `path`, `line`, `column`, `selector?`, `timeout_ms?`                                    | Return hover text, per server.                                          |
| `lsp_symbols`         | `target?`, `server?`, `path`, `query?`, `selector?`, `timeout_ms?`                                 | List symbols in one file, or search workspace symbols with `path: "*"`. |
| `lsp_code_actions`    | `target?`, `path`, `line`, `column?` or `symbol?`, `query?`, `apply?`, `selector?`, `timeout_ms?`  | List code actions, or apply one with `apply: true`.                     |
| `lsp_rename`          | `target?`, `path`, `line`, `column?` or `symbol?`, `new_name`, `apply?`, `timeout_ms?`             | Rename a symbol and its references; `apply: false` previews.            |
| `lsp_rename_file`     | `target?`, `path`, `new_name`, `apply?`, `timeout_ms?`                                             | Move a file and rewrite imports; `apply: false` previews.               |
| `lsp_request`         | `target?`, `query`, `payload?`, `path?`, `line?`, `column?`, `symbol?`, `timeout_ms?`              | Send one raw LSP method with a JSON payload.                            |

`path` follows the file rules: relative for a `ws:` target (the only target these tools accept). `server` is optional where it appears and narrows the call to one configured server; omitting it lets the node choose among the servers that match the path.

### Selectors

Every tool that answers with a document takes the same line selector over the Markdown it renders; there is one unit and one default:

| Accepts                                        | Omitted selector | `raw`                             |
| ---------------------------------------------- | ---------------- | --------------------------------- |
| logical ranges, folded ranges, `folded:1-2000` | `folded:1-2000`  | accepted, suppresses line numbers |

`lsp_ls`, `lsp_stat`, `lsp_capabilities`, `lsp_diagnostics`, `lsp_definition`, `lsp_implementation`, `lsp_type_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`, and `lsp_code_actions` all page the rendered answer as text. A location, diagnostic, symbol, code-action, or server-table row is one logical document line and may fold into several display lines; `folded:` counts those display lines. No tool carries a separate item-count field; a section heading states its own count. A page that leaves lines unread carries `next_selector`, and the continuation names the same flat tool with the request to repeat.

Each tool's structured value is the RPC result object, whose `page` carries the rendered document shown as text; `lsp_ls` returns the workspace status result with its `page`. `lsp_request` has no selector. It runs its method once; when the reply crosses the inline budget the whole document is sealed in the caller's result store, and the answer carries a trusted read receipt for later pages. `lsp_rename` and `lsp_rename_file` return receipts and take no selector.

`lsp_stat` and `lsp_capabilities` page the current live state, so their document can change between calls; a sealed `lsp_request` reply is immutable. Neither kind of page ever creates a stored result.

`line` and `column` are **1-based and counted in characters**, not bytes and not UTF-16 code units. The node converts the pair to the position LSP speaks by reading the document, so a line with non-ASCII text before the column still addresses the character you meant. Where the declaration offers `symbol`, it is a substring of the symbol name; `#N` selects the Nth match on that line, and the node resolves it without the host inventing a column.

### Result shape and paging

Every answering flat tool returns the RPC result object itself as its structured value, with one required `page` field:

```json
{
  "text": "1:## pyright (1 location)\n2:\n3:| Path | Line | Column |\n4:| --- | --- | --- |\n5:| src/a.ts | 8 | 5 |",
  "first_line": 1,
  "last_line": 5,
  "total_lines": 5,
  "truncated": false
}
```

`text` is the rendered Markdown the model reads (with line numbers unless `raw`). `first_line`, `last_line`, `total_lines`, `truncated`, and optional `next_selector` describe the page, not a second answer. `lsp_request` is the exception: its `page` may also be sealed in the result store with a trusted read receipt. `lsp_ls` returns `workspace.status` with `view: "lsp"`, so its result is the workspace status object with a `page`; `lsp_stat` and `lsp_capabilities` add their own structured fields beside `page` (below). `lsp_rename` and `lsp_rename_file` return receipts and have no page or selector.

### list and stat

```json
{ "target": "ws:proj", "timeout_ms": 30000 }
```

`lsp_ls` returns the workspace status result (a flattened `WorkspaceInfo` plus `page` and optional `pending_config`):

```json
{
  "name": "proj",
  "path": "/home/dev/proj",
  "status": "running",
  "lifecycle": "open",
  "holder_count": 1,
  "lsp": [{ "server": "pyright", "status": "running" }],
  "mcp": [],
  "page": {
    "text": "1:| Server | Status |\n2:| --- | --- |\n3:| pyright | running |",
    "first_line": 1,
    "last_line": 3,
    "total_lines": 3,
    "truncated": false
  }
}
```

`lsp_ls` reports what the node has configured and its current lifecycle state, using the same `stopped`/`running`/`degraded` vocabulary as `ws_stat`; the page body is one `| Server | Status |` table ordered by server name. It starts nothing. A workspace with no `.lsp.json` has an empty `lsp` list and an empty table, which is a configuration fact, not a broken tool.

`lsp_stat` returns `{ workspace, servers, pending_config?, page }`. Each `servers[]` entry is `{ server, status, initialized, indexing }`, where `indexing` holds the open `$/progress` windows in reported order (`{ token, kind, title?, message?, percentage? }`, with `kind` one of `begin`, `report`, `end`). The page is one `| Server | Status | Initialized | Indexing |` table ordered by name; the selector pages it, so a long progress list pages like any other document.

```json
{
  "workspace": "proj",
  "servers": [
    {
      "server": "pyright",
      "status": "running",
      "initialized": true,
      "indexing": [
        {
          "token": "pyright/indexing",
          "kind": "report",
          "title": "Indexing",
          "message": "128/256",
          "percentage": 50
        }
      ]
    }
  ],
  "page": {
    "text": "1:| Server | Status | Initialized | Indexing |\n2:| --- | --- | --- | --- |\n3:| pyright | running | initialized | report Indexing: 128/256 50% |",
    "first_line": 1,
    "last_line": 3,
    "total_lines": 3,
    "truncated": false
  }
}
```

### capabilities

```json
{ "target": "ws:proj", "path": "src/a.py", "timeout_ms": 30000 }
```

`lsp_capabilities` returns `{ workspace, servers: [{ server, initialized, capabilities }], page }`. `capabilities` is the server's own `initialize` answer object, unmodified (or `null` when `initialized` is false). `path` is optional and only selects which configured servers match; omitting it asks about every server. Answering needs a live handshake, so a matching server that is not running is started first; one that cannot start reports `initialized: false` with `null` capabilities instead of failing the other entries. The page has one section per server, ordered by name: a heading with `(initialized)` or `(not initialized)`, then the server's `capabilities` object as one compact fenced JSON block, so a value can never end the fence early.

````json
{
  "workspace": "proj",
  "servers": [
    {
      "server": "pyright",
      "initialized": true,
      "capabilities": { "definitionProvider": true, "textDocumentSync": 1 }
    }
  ],
  "page": {
    "text": "1:## pyright (initialized)\n2:\n3:```json\n4:{\"definitionProvider\":true,\"textDocumentSync\":1}\n5:```",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
````

### diagnostics

```json
{ "target": "ws:proj", "path": "src/a.ts", "timeout_ms": 30000 }
```

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "version": 12,
  "page": {
    "text": "1:## pyright (1 diagnostic)\n2:\n3:| Line | Column | Severity | Source | Code | Message |\n4:| --- | --- | --- | --- | --- | --- |\n5:| 5 | 11 | error | pyright |  | undefined name |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
```

- Diagnostics reads the file and queues that exact version for every matching server, starting any that are not running. It then waits up to 1000 ms for that version to be published.
- `version` is the document version every section describes. For a public (unpinned) read the page shows 1-based lines and 1-based **character** columns, converted from the server's UTF-16 offsets against the exact snapshot queued for that version rather than a later reread of the file; a diagnostic with no range spells `0`/`0`. A version-pinned mutation read keeps the server's raw diagnostic objects and the existing pinned page semantics.
- Each matching server has its own section in the workspace's declared order. A failed server does not erase another server's answer.
- A wait that expires gives that server `timeout` with `data.reason: "lsp_wait_expired"` rather than another version's results.
- The RPC params also accept `server`, `version`, `wait_ms`, and `facts` even though the flat `lsp_diagnostics` contract does not expose them. A pinned `version` request carries the raw server objects as `servers: [{ server, diagnostics, error? }]` for the internal mutation advisory. An unpinned request with `facts: true` (RPC opt-in) carries only the complete diagnostic rows and selected failure lines the page served; each projected diagnostic has `{ line, column, severity?, source?, code?, message? }` with 1-based character line/column, and opaque fields such as `data` and `relatedInformation` are omitted. Without either, `servers` is omitted and the public tool's structured value is `{ workspace, path, version, page }`.

### definition, implementation, type definition, references

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout_ms": 30000 }
```

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "page": {
    "text": "1:## pyright (1 location)\n2:\n3:| Path | Line | Column |\n4:| --- | --- | --- |\n5:| src/a.ts | 8 | 5 |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
```

- Navigation asks only the servers that are already tracking that document. It does not start a server and does not rescan the file. An empty page (no sections) means no server tracks the document yet — open or write it first — not that nothing is defined.
- The default result is `{ workspace, path, page }`. The page is one document of `## <server> (<n> locations)` sections, each holding a `| Path | Line | Column |` table, in the workspace's declared order; a server that failed states its error in its own section. Paths in that document are workspace-root-relative, like every other file path a workspace call returns, and the selector pages the document.
- A location is `{ path, line, column }`: both numbers are 1-based and counted in **characters**, not bytes or UTF-16 units. `path` is relative to the workspace root — the spelling the same target's `read` accepts — and may be a different file from the one asked about; a hit beside the root keeps its absolute spelling.
- `lsp_definition` and `lsp_implementation` take `line` plus `column` or `symbol`; `lsp_type_definition` is the same plus optional `server`; `lsp_references` takes optional `server`, requires `column`, and adds `include_declaration` (default `true`), which decides whether the symbol's own line is included.

The navigation RPC (all four operations and `lsp.hover`) accepts the opt-in `facts: true`. With it, the response adds a `servers` array beside the unchanged page:

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "line": 42,
  "column": 7,
  "selector": ["raw"],
  "facts": true
}
```

The RPC request carries its `deadline_ms` in the frame envelope; the flat tool's `timeout_ms` millisecond field is not an RPC parameter.

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "page": {
    "text": "## pyright (1 location)\n\n| Path | Line | Column |\n| --- | --- | --- |\n| src/a.ts | 8 | 5 |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  },
  "servers": [
    {
      "server": "pyright",
      "locations": [{ "path": "src/a.ts", "line": 8, "column": 5 }]
    }
  ]
}
```

`servers[]` entries keep the document's server order, and their `locations` keep the server's row order (duplicates included). Only rows the page **completely** served appear: a heading-only selector, a folded row clipped by the window, or a row only partly selected contributes no location, and a failed server's `error` appears only when its error line is completely selected. Without `facts: true`, `servers` is absent. If the page serves no complete row or failure line, `servers` is `[]`. Locations are converted through a bounded target-line reader (a file larger than the whole-file cache budget still reads the target line) using the same 1-based character semantics as the page. The flat model-facing tools do not expose `facts`; this is an RPC opt-in for programmatic consumers.

### hover

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout_ms": 30000 }
```

The default `lsp_hover` result is `{ workspace, path, page }`. The page has a `## <server>` section per server holding the server's authored lines and, when present, a `range:` line naming the queried document and span; the server's prose is never reflowed, and the selector pages the document. An empty hover answer still keeps its server section with no content lines.

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "page": {
    "text": "1:## pyright\n2:\n3:fn main() -> ()\n4:\n5:range: `src/a.ts`:42:7-42:12",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
```

With `facts: true`, the RPC response adds `servers: [{ server, contents, range?, error? }]`. `contents` is the flattened hover text (string, `MarkupContent`, or `MarkedString` parts joined with blank lines); `range` uses 1-based character `LspPoint` values. A server appears only when the page completely served its whole hover section (or its failure line); a partially selected hover section carries no partial content fact.

### symbols

```json
{ "target": "ws:proj", "path": "src/a.ts", "timeout_ms": 30000 }
{ "target": "ws:proj", "path": "*", "query": "Widget", "timeout_ms": 30000 }
```

The default `lsp_symbols` result is `{ workspace, path, page }`. `lsp_symbols` lists symbols of one file, or searches the workspace when `path` is `"*"` and `query` names the search (the node passes `query` through; absent means `""`); optional `server` narrows the call. The page has one `## <server> (<n> symbols)` section per server with a `| Name | Kind | Container | Path | Line | Column |` table ordered as the server listed them; `kind` is LSP's numeric `SymbolKind`, and paths are workspace-root-relative. Workspace search asks only servers that declare the capability; a server without it carries its own error rather than failing the call. A document symbol request starts a matching server and queues the current bytes, unlike navigation.

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "page": {
    "text": "1:## pyright (1 symbol)\n2:\n3:| Name | Kind | Container | Path | Line | Column |\n4:| --- | --- | --- | --- | --- | --- |\n5:| Widget | 5 |  | src/a.ts | 42 | 7 |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  }
}
```

With `facts: true`, the RPC response adds `servers: [{ server, symbols: [{ name, kind, container?, path, line, column }], error? }]` for the complete rows and selected failure lines the page served, in server and row order. Without it, `servers` is absent.

### code actions

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "timeout_ms": 30000 }
```

Listing is the default (`apply` false and omitted): the result is `{ workspace, path, page }`, and a position with no actions is an empty page, not an error. The page has one `## <server> (<n> actions)` section per server with a `| # | Title | Kind | Disabled | Edit | Command |` table; `#` is the action's place in that server's own list, which is what an all-digit `query` selects. `query` always indexes the full server list, never just the rendered page; a continuation listing never re-applies an action.

With `apply: true`, `query` (title substring or 1-based index) selects one action and the response adds `applied`:

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "page": {
    "text": "## pyright (2 actions)\n\n| # | Title | Kind | Disabled | Edit | Command |\n| --- | --- | --- | --- | --- | --- |\n| 1 | Organize imports | quickfix |  | edit |  |",
    "first_line": 1,
    "last_line": 5,
    "total_lines": 5,
    "truncated": false
  },
  "applied": {
    "server": "pyright",
    "title": "Organize imports",
    "applied": true,
    "edits": [
      {
        "path": "src/a.ts",
        "edits": [
          {
            "start": { "line": 1, "column": 1 },
            "end": { "line": 1, "column": 1 },
            "new_text": "import os\n"
          }
        ]
      }
    ],
    "operations": []
  }
}
```

`applied.applied` is true only when every edit reached disk and any command was accepted by the offering server; `error` is present when it was not.

### rename and rename_file

```json
{ "target": "ws:proj", "path": "src/a.ts", "line": 42, "column": 7, "new_name": "total", "apply": false, "timeout_ms": 30000 }
{ "target": "ws:proj", "path": "src/a.ts", "new_name": "src/b.ts", "timeout_ms": 30000 }
```

`lsp_rename` returns `{ workspace, path, new_name, apply, edits, operations, applied, error? }`. It asks the server for a workspace edit and applies it by default; `apply: false` returns the same `edits` and `applied: false`, so a preview is never reported as applied. `lsp_rename_file` returns `{ workspace, from, to, apply, edits, operations, moved, error? }` and moves one file while rewriting imports/references; `apply: false` previews the same edits with `moved: false`. `edits` groups 1-based character `LspTextEdit`s by file, and `operations` lists any `create`/`rename`/`delete` file steps; an edit the node cannot apply is refused rather than partially written.

```json
{
  "workspace": "proj",
  "path": "src/a.ts",
  "new_name": "total",
  "apply": false,
  "edits": [
    {
      "path": "src/a.ts",
      "edits": [
        {
          "start": { "line": 42, "column": 7 },
          "end": { "line": 42, "column": 12 },
          "new_text": "total"
        }
      ]
    }
  ],
  "operations": [],
  "applied": false
}
```

```json
{
  "workspace": "proj",
  "from": "src/a.ts",
  "to": "src/b.ts",
  "apply": false,
  "edits": [],
  "operations": [],
  "moved": false
}
```

### request

```json
{
  "target": "ws:proj",
  "query": "textDocument/codeAction",
  "payload": "{\"textDocument\":{\"uri\":\"file:///home/dev/proj/src/a.ts\"},\"range\":{\"start\":{\"line\":41,\"character\":6},\"end\":{\"line\":41,\"character\":6}},\"context\":{\"diagnostics\":[]}}",
  "timeout_ms": 30000
}
```

`lsp_request` sends one raw LSP method and its JSON parameters to one server — the RPC `server` field when named, otherwise the first startable entry the workspace declares (the flat contract exposes `query` and a JSON-string `payload`, parsed before sending). With `payload` omitted, the node builds parameters from `path`, `line`, `column`, `symbol`, and `query` when present; an explicit `payload: null` is sent as `null`, not treated as absent. It is the escape hatch for methods the flat tools do not cover.

The call runs the method exactly once and answers `{ workspace, server, method, result, page }`, plus a trusted read receipt when the page is sealed:

````json
{
  "workspace": "proj",
  "server": "pyright",
  "method": "textDocument/hover",
  "result": { "contents": { "kind": "markdown", "value": "hover text" } },
  "page": {
    "text": "1:```json\n2:{\n3:  \"contents\": {\n4:    \"kind\": \"markdown\",\n5:    \"value\": \"hover text\"\n6:  }\n7:}\n8:```",
    "first_line": 1,
    "last_line": 8,
    "total_lines": 8,
    "truncated": false
  }
}
````

- `result` is the server's answer unchanged.
- A string answer is supplied line for line, exactly as the server wrote it; every other JSON value, `null` included, becomes one deterministic fenced JSON block with two-space layout and sorted object keys, so a real `null` answer stays distinguishable from a failed call.
- When the document fits the fixed 50 KiB inline budget, `page` holds it whole and there is no stored-result receipt. A larger reply is sealed in the caller's result store and the trusted receipt gives the `read` arguments (`target: "result"`, `path`, `selector`); the answer then carries a `stored: read ...` or `next: read ...` hint for the rest of that same document.
- Later pages call `read` with `target: "result"` using the receipt; the method is never replayed for a page, so a call count does not increase and a stateful method does not run twice. Pages remain visible only to the stable Agent that created the result, regardless of current source-target permission, model, or default target; the source provider still checks original ownership.
- A reply that cannot be stored whole — past the result store's retention — is `overloaded` with `data.reason: "result_too_large"`; it is never saved truncated. A protocol error stays an error rather than becoming a successful page.

### Reloading language servers

```json
{ "target": "ws:proj", "component": "lsp", "timeout_ms": 60000 }
{ "target": "ws:proj", "component": "lsp", "server": "pyright", "timeout_ms": 60000 }
```

Language-server configuration is not reloaded through an `lsp_*` tool. Use `reload` on the workspace with `component: "lsp"`, passing an exact `server` or omitting it for every server of the workspace; `"*"` and blank names are rejected. `component: "lsp"` is valid only on a `ws:` target, and `server` is accepted only with `component: "mcp"` or `"lsp"`. `timeout_ms` defaults to 60000 ms (range `1`–`2147478647`).

`reload` re-reads `.lsp.json` and reconciles changed, added, removed, and disabled entries. A completed or partial result returns `{ target, status: "completed" | "partial", outcomes: [...] }`; an LSP outcome is `{ component: "lsp", server, status, error? }` with status `restarted`, `stopped`, `unchanged`, or `failed`. It has no page or selector. A failed server does not roll back other services, and `partial` means at least one outcome failed. When other Agents are using the selected server, the call returns `{ status: "pending", request, expires_in_ms }` until they approve with `reload_reply`; see [Reloading targets](index.md#reloading-targets).

```json
{
  "target": "ws:proj",
  "status": "partial",
  "outcomes": [
    { "component": "lsp", "server": "pyright", "status": "restarted" },
    {
      "component": "lsp",
      "server": "ts",
      "status": "failed",
      "error": { "code": "upstream_error", "message": "server exited" }
    }
  ]
}
```

- `timeout_ms` is the caller's wait budget in milliseconds, not a cancellation token: an accepted reload continues after expiry, which answers `timeout` with `data.reason: "reload_in_progress"`. While a selected server is switching, still serving requests, or draining, another overlapping reload answers `precondition_failed` with `reload_busy`; a configuration change made during a reload can remain pending after it finishes. A malformed file keeps the previous configuration and processes. After a timeout, observe with `lsp_stat` rather than sending another reload. Reloading only `component: "lsp"` never resolves the workspace environment.

## Configuration: `.lsp.json`

A workspace's servers are exactly what this file declares. The undotted `lsp.json` is never read, even when `.lsp.json` is absent. There is no built-in server table and nothing is merged in from elsewhere.

Creating, replacing or deleting `.lsp.json` in an open workspace changes the pending configuration, not the running servers. Check `lsp_stat` or `ws_stat`, then use `reload` on the workspace with `component: "lsp"` and an exact `server` (or omit it for all servers). A malformed file does not replace the last applied definitions. There is no node or host LSP configuration.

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
- `initOptions` and `settings` must be objects. A bad field is a configuration error naming the file: on `ws_open` it fails the open, and on `reload` with `component: "lsp"` the previous configuration and processes stay.

## Lifecycle

- `ws_open` starts no language-server process.
- `reload` with `component: "lsp"` stops the old server after the new configuration parses; an invalid reload keeps the old configuration and processes.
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

| Code                    | Meaning                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, no target and no default, or a kind these tools do not accept (only `ws:`).                                                      |
| `target_denied`         | The workspace is outside this Agent's permissions.                                                                                                 |
| `target_required`       | The call resolved no workspace.                                                                                                                    |
| `path_invalid`          | A navigation call names neither `column` nor `symbol`, or the path is unusable.                                                                    |
| `bad_frame`             | The timeout is outside 5000–300000 milliseconds (or not an integer), or the selector mixes units or pairs `raw` with `folded:`.                    |
| `lsp_unavailable`       | The server is not available to answer; `data.reason` says why.                                                                                     |
| `upstream_error`        | The configuration is invalid, or a server failed; the file is named.                                                                               |
| `overloaded`            | An `lsp_request` reply cannot be stored whole; `data.reason: "result_too_large"`.                                                                  |
| `timeout` / `cancelled` | The query deadline elapsed, or the call was cancelled. Reload timeout reasons are described under [Reloading targets](index.md#reloading-targets). |

## Limits

- Every LSP operation is workspace-only; `global` and bare `node:` targets have no language servers.
- Every `lsp_*` call accepts an optional `timeout_ms` in milliseconds between 5000 and 300000 when supplied: 30000 ms by default for ordinary calls, 60000 ms for `lsp_diagnostics`. Configuration reload uses `reload` (`component: "lsp"`), with its own `timeout_ms` default of 60000 ms and range `1`–`2147478647`.
- Diagnostics waits at most 1000 ms for its version; the call's own deadline still applies.
- `lsp_ls` and `lsp_stat` start nothing. Navigation and hover ask only servers already tracking the document; every other answering call, including `lsp_request`, may start a matching server.
- `lsp_request` executes once; pages after the inline window read the sealed result and never re-run the method.
- Several servers may analyse one file; each has its own process, its own answer, and its own error entry.
