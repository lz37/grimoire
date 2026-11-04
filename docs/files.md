# Files

Four tools: `read`, `write`, `edit`, and `delete`. Remote filesystem calls take a full `res://fs` address and run on the node, never here. `read` also accepts an embedded `res://docs` page and a node's `res://node/<name>/description`; both are answered locally from the plugin and the registry, so neither needs an online node. `write`, `edit`, and `delete` accept neither form. An image is read through `read` with an explicit `:img` suffix on a `res://fs` path; there is no separate image tool.

## Path forms

```text
res://fs/<node>/abs/<absolute-path>          the node's own absolute path
res://fs/<node>/ws/<workspace>/<rel-path>    relative to one registered workspace
res://fs/<node>/ws/<workspace>               the workspace root itself
```

`abs` tails are literal: no percent decoding, no Unicode normalization, no `..` collapsing. The three shapes follow from dropping the URI's leading slash:

| You write                     | The node opens             |
| ----------------------------- | -------------------------- |
| `abs/home/dev/web/src/app.ts` | `/home/dev/web/src/app.ts` |
| `abs/C:/work/x.txt`           | `C:/work/x.txt`            |
| `abs//nas/share/x.txt`        | `//nas/share/x.txt`        |

`ws` tails are checked before they leave: `..`, a leading `/` or `\`, a drive letter, and NUL are `path_invalid`. A NUL or a `\\?\` long-path prefix is refused in the `abs` form too.

## read

```json
{ "file_path": "res://fs/alpha/ws/web/src/app.ts" }
```

```json
{ "file_path": "res://fs/alpha/ws/web/src/app.ts", "offset": 120, "limit": 40 }
```

Line-numbered text. `offset` is 1-based and defaults to 1; `limit` defaults to 2000, which is also the maximum. Without `:img`, reading is UTF-8 text only and never starts a language server; images require the explicit `:img` selector described below.

Filesystem result fields: `path` (the node's canonical absolute path), `offset`, `lines` (`[{number, text}]`), `totalLines`, `version`, `resolved_as`, and `workspace` when the node tied the path to one. After reading, call `edit` normally: the host observation policy carries `version` automatically; you do not pass it as an argument. Embedded document and node-description results carry the window fields and no filesystem `version`.

### Line selectors

Append one to `file_path`:

| Suffix          | Meaning                                                                            |
| --------------- | ---------------------------------------------------------------------------------- |
| `:raw`          | no selector line slicing; the normal 2000-line and 256 KiB output caps still apply |
| `:50`           | line 50                                                                            |
| `:50-80`        | lines 50 to 80 inclusive                                                           |
| `:50-`          | line 50 to end of file                                                             |
| `:50+150`       | starting at line 50, 150 lines                                                     |
| `:-60`          | the last 60 lines                                                                  |
| `:5-16,960-973` | several ranges, returned in file order with their original line numbers            |

```json
{ "file_path": "res://fs/alpha/ws/web/src/app.ts:50-80" }
```

A selector applies only when no file has that whole literal name, so a real `notes:12` still reads as itself. `resolved_as` tells you which happened: `literal` or `lines`. Groups must be integers of at least 1; anything else stays part of the filename. In a comma-separated selector, overlapping or adjacent ranges are merged and the result still comes back in file order with the file's own line numbers. If the returned window stops before `totalLines` because of the line or byte cap, continue with `offset` set to the next unread line. Node description reads (`res://node/<name>/description`) accept the same selectors; they return `path`, `offset`, `lines`, and `totalLines`. `:img` is not a line selector: it selects an image read and is accepted only on `res://fs` paths (see below).

## write

```json
{ "file_path": "res://fs/alpha/ws/web/src/new.ts", "content": "export const x = 1\n" }
```

Creates or fully replaces the file, byte for byte, with no line-ending conversion and no trailing-newline guessing. Prefer writing complete files; use `edit` for a targeted change.

Result: `path`, `operation` (`create` or `update`), `before` (previous content, or `null` when created), `after`. The `before` copy is what lets you undo deliberately. When the deployment enables format-on-write, `after` is the formatter's final content and the result also carries a `Formatting:` line saying what that pass did; see `res://docs/lsp`.

## edit

```json
{
  "file_path": "res://fs/alpha/ws/web/src/app.ts",
  "old_string": "const port = 3000",
  "new_string": "const port = 8080"
}
```

```json
{
  "file_path": "res://fs/alpha/ws/web/src/app.ts",
  "old_string": "  ",
  "new_string": "    ",
  "replace_all": true
}
```

`old_string` must match exactly once unless `replace_all` is true. Matching is byte-exact, so line endings and indentation must match what you read. `new_string` may be empty to delete the match.

Result: `path`, `before`, `after` (whole file each time). With format-on-write enabled, `after` is the formatted final content and a `Formatting:` line reports the pass.

Successful writes and edits in an open workspace can queue diagnostics from every matching language server. Findings that arrive within 500 ms are included in the file result; slower findings are appended to the modifying Agent later. See `res://docs/lsp`.

## delete

```json
{ "file_path": "res://fs/alpha/ws/web/src/obsolete.ts" }
```

```json
{ "file_path": "res://fs/alpha/ws/web/dist", "recursive": true }
```

Removes one entry, or a directory tree when `recursive` is true. It accepts only a `res://fs` address, in the same `abs` and `ws` forms as `read`; `res://docs`, `res://node/...`, `res://ws/...`, and any other kind are `path_invalid`. There is no selector: `:` is an ordinary path character here, never a line window or `:img`.

A symlink is removed as the link itself and never followed. Without `recursive`, a non-empty directory is refused with `path_invalid` and `data.reason: not_empty`; an empty directory is removed. With `recursive`, the node plans the whole tree before removing anything, so the whole call is refused — and nothing is removed — when the tree holds more than 10 000 entries (`path_invalid` with `data.reason: too_many_entries`). A protected entry anywhere in the tree refuses the whole call as well, so the entire tree counts as a protected change (`Protected configuration` below).

There is no `version` argument and no precondition: a removal is not guarded by an observation, because the target has nothing left to compare against. A path that does not exist is `FS_NOT_FOUND`.

Result: `path` (the node's canonical absolute path), `count`, `deleted`, and `failed`. `deleted` lists every entry that is gone, deepest first, each as `{ path, kind, bytes? }` where `kind` is `file`, `dir`, or `link` and `bytes` is present only for a file. `failed` lists the entries that stayed as `{ path, reason }` with the node's own reason: a removal that fails part-way through a tree reports the survivors instead of aborting, and `count` always equals `deleted.length`.

## Protected configuration

These paths cannot be changed directly by `write`, `edit`, or `delete`:

- `.weaved.toml`, `.mcp.json`, `.lsp.json`, and `AGENTS.md`, at any depth.
- every path below an `.agents` directory.
- the node's own weaved configuration directory, and its state directory (`<state-dir>`, which holds `identity.toml` and the node's private key — a writable key is a replaceable node).
- direnv's approval and configuration directories (`~/.local/share/direnv`, `~/.config/direnv`, and their `XDG_*` equivalents).

They decide which roots a child may read or write, which servers run on the next mutation, and which rules later sessions read, so touching one is a request rather than a write. A `write`, `edit`, or `delete` aimed at one must carry `reason`: a non-empty, human-facing sentence saying why. The argument is ignored for ordinary files, and a missing or empty value fails with `reason_required`.

A node may disable enforcement in its own `weaved.toml` with `[protect] enforce = false`; on such a node a protected write is an ordinary write — no refusal, no `reason`, no request — and the shell overlay described below is not mounted either. A workspace's `.weaved.toml` cannot change the switch.

A root Agent's request reaches the human through dsh's approval seam, and the tool call blocks until the decision arrives. A subagent cannot prompt: its request returns `approval_pending` with a request id, and the main Agent relays it with the `approvals` tool — `list`, `reject`, or `forward`; it never approves. On approval the approval queue performs the operation, not the requester.

A request can end without a change as `approval_rejected`, `approval_cancelled`, `approval_unavailable`, or `approval_expired`, each reported as `path_denied` with that value in `data.reason`. A prompt that times out is neither approval nor rejection, and nothing is applied. For a subagent's request the parked request survives the expiry and can still be forwarded; for a root Agent's own call nothing was queued, so the call reports `approval_expired` and must be asked again. The seam itself carries no free text: it answers with one of those closed outcomes and nothing else. The only note in the flow belongs to the main Agent's `approvals` call — `reject` may pass a short `note`, which is injected into the requesting Agent as a labelled message; it comments on the refusal, and it is neither part of the tool result nor a grant.

`shell` has no approval path. A command that changes one of these files is not asked about, and it is only partly stopped. On a node with a sandbox backend the protected entries a writable root exposes are overlaid with read-only binds, but that overlay is best-effort: the names at a writable root's top level are bound unconditionally, while deeper entries are found by a walk that visits at most 4096 entries per writable root and does not descend through symlinked directories — so a protected name beyond that bound stays writable from a shell, and a write that succeeds produces no hint. `write`, `edit`, and `delete` remain the durable gate; the overlay is a second line of defence. When it does refuse the write, the failed run carries `protected_write_hint` plus one explanatory line with its exit code and output unchanged (`res://docs/shell`). On `backend = "none"` there is no overlay.

## Images (`read ...:img`)

```json
{ "file_path": "res://fs/alpha/ws/web/assets/logo.png:img" }
```

Append `:img` to a `res://fs` address to read an image. The selector is explicit: a path without `:img` is always read as UTF-8 text, even when its extension or magic bytes look like an image, and a path with `:img` never falls back to a text window. `:img` accepts the same `ws` and `abs` forms as `read`; `res://docs`, `res://node/...`, `res://ws/...`, `res://result/...`, or any other resource kind with `:img` is `path_invalid`. It never falls back to this machine and never starts a language server.

The returned value is a dsh image attachment, not text:

```json
{
  "path": "/home/dev/proj/assets/logo.png",
  "image": {
    "attachmentId": "att_...",
    "mediaType": "image/png",
    "bytes": 532480,
    "width": 1280,
    "height": 720
  }
}
```

- Supported media types are PNG (`png`), JPEG (`jpg`, `jpeg`), WebP (`webp`), and GIF (`gif`). A file with another extension is refused. With no extension the node sniffs the magic bytes. A declared type that does not match the bytes is refused too.
- Maximum file size is 8 MiB, and the deployment's `maxImageBytes` / `maxMessageImageBytes` can lower the delivery limit further. Anything above the effective limit fails with `image_too_large`; the node neither downscales nor re-encodes it.
- The node reads the file into chunks and the plugin validates the sequence, chunk count, canonical base64, byte count, full-size non-final chunks, and `lost` flag before saving the attachment. A malformed stream is `bad_frame`; mismatched response metadata is `upstream_error`. Image bytes are never pasted into the text context.
- The attachment store may downscale an image under the deployment's dimension or pixel limits. When it does, `originalDimensions` names the on-disk size so you can map coordinates back; the stored attachment is what the model sees.
- The pre-read and post-read stat must agree. If the file changes during the read, the call fails with `upstream_error` (`file_changed`); retry against a stable file.
- If the host has no attachment service, the deployment rejects the media type, or the model route does not declare image input, the call fails before any node RPC is sent with `path_denied` and a `data.reason` of `attachments_unavailable`, `image_type_not_accepted`, or `image_input_unsupported`. The message names the repair.

An unsupported extension is refused by the plugin before any RPC with `path_invalid`. When the node itself rejects the file, it reuses `path_invalid` with `data.reason: illegal_on_target` and a `data.detail` of `empty`, `unsupported_image_type`, `not_an_image`, `image_type_mismatch`, `image_too_large`, or `not_a_regular_file`. Missing files, permissions, denied roots, and workspace errors keep the usual meanings.

## Guarded operations

When the host policy is active, `write` and `edit` require that you read the existing file first. The plugin supplies the observed version automatically. An unread existing file fails with `FS_NOT_OBSERVED`; a file that changed after the read fails with `FS_STALE_VERSION`. Re-read, then retry.

## Common errors

| Code                                        | Meaning                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `path_invalid`                              | bad URI shape, `..` or absolute head in a `ws` tail, NUL, `\\?\`, or a path the node says does not exist |
| `path_denied`                               | the node's filesystem or policy refuses that path, or an approval request ended without one              |
| `FS_NOT_FOUND`                              | the path does not exist on the node                                                                      |
| `reason_required`                           | a protected `write`, `edit`, or `delete` came without a non-empty `reason`                               |
| `approval_pending`                          | a subagent's protected change waits for the main Agent to relay it with `approvals`                      |
| `FS_NOT_OBSERVED`                           | the existing file has not been read under the active host policy                                         |
| `FS_STALE_VERSION`                          | the file changed after it was read; re-read before retrying                                              |
| `FS_EDIT_NOT_FOUND`                         | `old_string` is not in the file                                                                          |
| `FS_AMBIGUOUS_EDIT`                         | `old_string` appears more than once; add context or `replace_all`                                        |
| `upstream_error`                            | node-side failure; for `read ...:img`, `file_changed` means the file changed during the read             |
| `node_unknown` / `node_offline` / `timeout` | see `res://docs/nodes`                                                                                   |

## Limits

- One file per call. There is no directory read, no stat, and no recursive copy here; use `glob` for paths (`res://docs/search`).
- Text and images share one tool but never one mode: without `:img`, `read` is UTF-8 text only; `:img` accepts only the four image types above, up to 8 MiB. There is no content sniffing and no automatic image detection.
- One image per call. There is no resize, crop, format conversion, or multi-image argument.
- `read` does not open SQLite/database files, extract PDFs, enumerate archives, or decode video, and there is no `:conflicts` selector. Use a node command for those formats.
- `str_replace_editor` is permanently excluded by Grimoire and stays masked even if the host provides it; `edit` covers the same literal replacement. `working_directory` is excluded for the same reason: every call carries its own target. `res://docs/index` lists the permanently excluded and temporarily unavailable built-ins separately.
- A `ws` path requires the workspace to exist on the node already; if it does not, use `abs` or `open` it first (`res://docs/workspaces`).
- Nothing is retried automatically. A failed write or edit may still have changed nothing; re-read before you repeat it.
