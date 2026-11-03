# Language server diagnostics and formatting

The `lsp` tool reads diagnostics from language-server processes running on the selected node. It never starts a language server on the dsh host. Its only explicit action is `diagnostics`; definition, references, hover, symbols, rename, and code actions are not available. Successful writes and edits can also request format-on-write through the plugin configuration described below.

## Configuration

Open the project first (`res://docs/workspaces`). A workspace's language servers come from exactly one file on the node: `.lsp.json`. The undotted `lsp.json` is never read, even when `.lsp.json` is absent, so a workspace that only has `lsp.json` behaves as if it had no configuration file at all. There is no built-in server table and nothing is merged into the file: an entry the file does not write is a server the node does not have.

The OMP-style `servers` map names each server and gives it:

| Field         | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `command`     | Program to run. Required for an entry that should ever start.                                  |
| `args`        | Argument vector, passed without a shell.                                                       |
| `fileTypes`   | File suffixes (or bare names such as `Dockerfile`) the server handles.                         |
| `rootMarkers` | Optional files whose presence in the workspace root makes the entry apply.                     |
| `languageId`  | `textDocument.languageId`; inferred from the extension when omitted.                           |
| `initOptions` | Object sent verbatim as the handshake's `initializationOptions`.                               |
| `settings`    | Object pushed as `workspace/didChangeConfiguration` and answered to `workspace/configuration`. |
| `disabled`    | `true` lists nothing and starts nothing.                                                       |

```json
{
  "servers": {
    "rust-analyzer": {
      "command": "rust-analyzer",
      "args": [],
      "fileTypes": [".rs"],
      "rootMarkers": ["Cargo.toml"]
    },
    "gopls": {
      "command": "gopls",
      "args": ["serve"],
      "fileTypes": [".go"],
      "rootMarkers": ["go.mod"]
    }
  }
}
```

`rootMarkers` only filters applicability. Markers are looked for in the opened root itself: never in a parent, and never below it. A marker may be a one-level glob such as `*.cabal` or `*.sln`, matched against the root's own entries; a pattern that would have to descend matches nothing. Absolute markers and `..` are `config_invalid`, and an empty array (or no field) means the entry applies anywhere.

A relative `command` is resolved from the workspace root, and a bare command is found through the node's `PATH`. Arguments are passed directly, without a shell. Grimoire does not download or install a missing binary: it reports the server as unavailable when something tries to start it. Several matching servers may analyze the same file; each has its own process, receives the same document version, and reports a separate diagnostics or error entry.

### Example hints from Arcanist

A workspace with no `.lsp.json` has no language servers, which is easy to mistake for a broken `lsp` tool. After a successful `res open`, and after a successful `write`/`edit` that the node associated with a workspace, Arcanist may append one message to that agent suggesting a configuration.

- The message starts with `LSP CONFIG EXAMPLE — NOT APPLIED`, and it never writes a file or starts a server. It is advice the Agent may choose to act on.
- It is built from the bundled OMP example table (`packages/dsh-grimoire/src/arcanist/defaults.json`), filtered to the entries whose root markers exist in that workspace and whose file types match the mutated file, minus every language the workspace already declares. Declarations are read from the workspace file itself and count as user intent, `disabled` included. For `open`, a group is dropped when one of its members is declared or a declaration's file types overlap the group's; for a `write`/`edit`, any declaration whose file types cover the file means that language is configured, so nothing is suggested for that trigger. A declared custom server that claims `.rs` therefore hides the bundled `rust-analyzer`. A group of alternatives is shown as an explicit `OR` with one generic sentence per group, never as a combined plan; the Agent decides which one the node can run.
- The configuration is read through the node (`fs.stat`, then `fs.read`, for `.lsp.json` only; an undotted `lsp.json` is not consulted). A file larger than 256 KiB, longer than 256 lines, or one whose read or JSON parse fails means no hint at all. The shape is validated the way the node validates it — a server entry must be an object, `disabled` a boolean, `command`/`languageId` non-empty strings, `args`/`fileTypes`/`rootMarkers` arrays of non-empty strings, `initOptions`/`settings` objects, and a marker must stay inside the root — and any violation means no hint. Unknown fields are ignored. What the file says selects the message: no file → a complete `{"servers": {…}}` document to create; a file without `servers` → the `servers` object to add at its top level, keeping its other fields; a file with `servers` → only the missing `"name": {…}` members to insert, without the outer `servers` object, so the existing entries are never replaced.
- A root marker is evidence, not proof of a language. Entries that match only `.git` are not suggested after `open`, because every repository has one; the same entry is still suggested after a `write`/`edit`, where the file type is direct evidence.
- `command` and `args` in an example are examples. The program must already exist on the node, and its name or path can differ per node.
- Delivery is deduplicated per Agent, node identity, workspace and group (`alternativeGroup` or the server name), so each Agent keeps its own record. `open` and `write`/`edit` share the group key, so a group is appended at most once per scope while that record stands, and one message marks every group it actually contained. Adoption is irrelevant: after a successful append the group stays delivered even if no configuration is written, and later edits or a `close` + a re-open never repeat it. The record outlives those triggers but not the message it describes: disposing the Agent, replacing that node's identity, or a `compaction/end` session event for that Agent clears it.
- That reset is scoped to one Agent and one event. Only the compacted Agent's delivered groups are cleared; another Agent's history, the live scopes, pending probes and the node identity state stay as they were, and `compaction/start`, `prune` and `summary` clear nothing. Compaction also cancels no pending probe and retries no failed append, so a probe that lands after the compaction may append one example again — accepted, because an Agent that is never told again is worse than one told twice.
- A group suppressed by the current declarations was never delivered, so it is not consumed: removing that declaration leaves one future chance. Only a successful append consumes a group. A failed append, an unreadable or invalid configuration, and a probe interrupted by `close`/re-open all release without delivering, and can be retried by a later trigger. A stale probe can neither deliver, nor mark a group delivered, nor disturb a claim created later.
- Markers and declarations are read again for every hint; nothing is cached across a `write` or `edit`, so a file created by the mutation itself, or a configuration changed under the workspace, is reflected.

This is a dsh plugin behavior, controlled by the plugin configuration `lsp.configHints`:

```yaml
lsp:
  configHints: true
```

It defaults to `true` and is independent of `formatOnWrite`. With `configHints: false` the plugin makes no detection request at all — it does not ask the node for markers, configured servers or configuration files, and appends nothing. The node has no equivalent option and never reads the example table.

### Settings and initialization options

Two optional objects configure a server's own behaviour:

```json
{
  "servers": {
    "typescript-language-server": {
      "initOptions": { "preferences": { "quotePreference": "single" } },
      "settings": { "format": { "enable": true }, "lint": { "quiet": false } }
    }
  }
}
```

`initOptions` is sent verbatim as the handshake's `initializationOptions`. `settings` is sent as `workspace/didChangeConfiguration` once the server is initialized, and is also the answer to that server's own `workspace/configuration` requests — one object for every section it asks about. Each is one field, passed through unchanged; there is no other layer to inherit from or to override. Both must be objects; anything else is a `config_invalid` report naming the file.

Opening or reloading a workspace does not spawn a process. Each configured server has at most one process per node and workspace, shared by all Agents rather than duplicated per Agent.

## Explicit diagnostics

Use a workspace-relative file:

```json
{
  "action": "diagnostics",
  "file_path": "res://fs/alpha/ws/web/src/main.rs"
}
```

Or an absolute file already associated with an open workspace:

```json
{
  "action": "diagnostics",
  "file_path": "res://fs/alpha/abs/home/dev/web/src/main.rs"
}
```

An explicit query may lazily start every matching server. It waits up to 1000 ms for the current document version; process initialization and the outer RPC have their own deadline. The result includes the full resource and workspace addresses, the shared document version, and a `servers` array. Each server entry contains its own diagnostics or structured error, so one failed server does not erase another server's answer. LSP ranges use zero-based lines and characters:

```json
{
  "range": {
    "start": { "line": 4, "character": 2 },
    "end": { "line": 4, "character": 8 }
  },
  "severity": 1,
  "message": "..."
}
```

An empty diagnostics array means that server published no diagnostics for the shared version. It does not mean the query is still waiting or that another server failed.

Not every server puts the document version into its `publishDiagnostics`. Such a publish cannot be tied to the version it describes, so it is held rather than filed: it never replaces a publish that named a version, a newer version queued for the document drops it, and it only counts as the answer once that server has said nothing newer about the file for 250 ms. A publish that names the version, from a server that does, always answers first. The remaining limit is in the protocol rather than in Grimoire: a settled publish may describe the previous version instead of the current one, so exactness is only guaranteed for servers that name versions.

## Diagnostics after writes

A successful `write` or `edit` of a matching file queues the new full text for every matching server. Diagnostics that arrive within 500 ms are included in that tool result; slower diagnostics are appended to the modifying Agent later, with each server/version delivered exactly once through one channel. A newer write supersedes older pending notifications rather than appending stale results.

A failed write or edit does not start or update a server. Language-server failure never turns a successful file modification into a file error. Ordinary `read` and shell calls do not start or actively rescan a server, although a running rust-analyzer may watch files on its own.

## Formatting after writes

Format-on-write is off by default. Enable it in the plugin configuration:

```yaml
lsp:
  formatOnWrite: true
```

When it is on, a `write` or `edit` inside a workspace asks the node to format the new file. The node performs one pass inside the same mutation that wrote the bytes:

1. the given bytes are written and queued for every matching server;
2. the first configured server that handles the file type and advertised `documentFormattingProvider` is asked for `textDocument/formatting`;
3. if its edits change the document, the result is written over the file and queued again;
4. the result's `lsp` receipts always name that final document version, so diagnostics describe the bytes that are actually on disk.

The tool result's `after` is the final content, and a short `Formatting:` line reports what the pass did. A file no server can format gets no line at all. A formatter that is slow, broken or returns edits this node cannot apply changes nothing that already succeeded: the bytes as written stay on disk, the receipt still describes them, and the report says the file was written without formatting. Formatting never turns a successful write into a failed one.

The request's `FormattingOptions` are resolved per file, highest priority first:

- `.editorconfig`, read from the file's directory up to the workspace root. The nearest declaration wins, `root = true` ends the walk, and `unset` clears a property an outer file set. `indent_style`, `indent_size` (a number or `tab`) and `tab_width` are honoured; patterns support `*`, `**`, `?`, `[...]` and `{a,b}`. Nothing above the workspace root is read.
- the indentation the file's own content already uses — the first indented line decides spaces versus tabs, and the greatest common divisor of the indented widths gives the stride.
- 2 spaces.

`trimTrailingWhitespace`, `insertFinalNewline` and `trimFinalNewlines` are always sent as `true`. Edits are applied in the LSP's own coordinates: zero-based lines and UTF-16 code units, with every offset resolved against the original text, applied from the end backwards. An overlapping, reversed or out-of-range edit is refused rather than guessed at.

The node's own deadline still bounds the wait, so a formatter that never answers ends the pass instead of holding the call. Diagnostics keep their existing two channels and budgets for whichever version is current; format-on-write does not delay or change them.

## Lifecycle and errors

- `res reload` stops old servers after successfully parsing new configuration; the next matching operation starts them lazily. An invalid reload keeps the old configuration and processes.
- `res close` removes the workspace and stops its servers. Files are unchanged.
- `ws_unknown`: no open workspace owns the file. Open one first; Grimoire does not register it implicitly.
- `lsp_unavailable`: as a top-level error, no matching server is configured or the file type does not match. As a server entry's `error.code`, that server could not start, exited, or produced no result. Install or fix the affected server on the node and retry; other server entries remain usable.
- `gone` with `stale_lsp_version`: a newer document version superseded the requested diagnostics. Query the current version.
