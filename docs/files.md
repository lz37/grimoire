# Files

Four tools: `read`, `write`, `edit`, and `delete`. Every one runs on the target the call resolves: a node, a workspace on a node, or the host's global storage layer. There is no fallback to the dsh host for a node or workspace call, and no local file layer.

`read` answers a file window or a directory listing, decided by the target provider. An image is a `read` whose selector carries exactly one image token; there is no separate image tool, no `mode` argument, and no image suffix on a path.

## Targets and paths

| Target           | `path` must be                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `ws:<workspace>` | Relative to that workspace root.                                                                         |
| `node:<node>`    | Absolute.                                                                                                |
| `global`         | A path in the global virtual layer: `.` is the root, `AGENTS.md` and `skills/<name>/SKILL.md` are files. |

```json
{ "target": "node:dev", "path": "/home/dev/proj/src/a.ts" }
{ "target": "ws:proj", "path": "src/a.ts" }
{ "target": "global", "path": "AGENTS.md" }
```

| `target` | Refused before the call                                        |
| -------- | -------------------------------------------------------------- |
| `ws:`    | absolute path → `path_invalid` (`absolute_in_workspace`)       |
| `ws:`    | `..` segment → `path_invalid` (`traversal`)                    |
| `node:`  | relative path → `path_invalid` (`not_absolute`)                |
| any      | empty → `path_invalid` (`empty`), NUL → `path_invalid` (`nul`) |

The core checks the shape only. The node canonicalizes the path and decides the target filesystem's own rules: case sensitivity, drive letters, UNC paths, symlinks. An absolute path is recognized in POSIX form (`/`, `//`) and Windows form (`\\`, `C:\`).

## read

```json
{ "target": "ws:proj", "path": "src/a.ts", "selector": ["1-200"] }
```

| Field      | Notes                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`   | `global`, `node:<node>`, or `ws:<workspace>`; omit to use this Agent's default target.                                                                    |
| `path`     | Required. Follows the table above.                                                                                                                        |
| `selector` | Logical ranges (`"100-200"`, `"-100"`, `"100+20"`), folded ranges (`"folded:1-2000"`), `"raw"`, or one image token. Omitting it asks for `folded:1-2000`. |

The text selector is a list of tokens; `raw` is accepted only for text:

| Token                | Meaning                                   |
| -------------------- | ----------------------------------------- |
| `"100-200"`          | Logical lines 100 through 200, inclusive. |
| `"100-"`             | Logical line 100 to the end.              |
| `"-100"`             | The last 100 logical lines.               |
| `"100+20"`           | 20 logical lines starting at 100.         |
| `"folded:1-2000"`    | Folded display segments 1 through 2000.   |
| `"raw"`              | The selected text without `N:` prefixes.  |
| `"img"`              | The whole image.                          |
| `"img:rect=X,Y,W,H"` | A crop in display pixels.                 |
| `"img:scale=R"`      | A scaled image, aspect ratio preserved.   |

Logical tokens form one union, sorted and merged: `["1-20", "100-120"]`; folded tokens form a separate union. Do not mix the two coordinate systems. `raw` belongs to logical tokens only; combining it with a `folded:` token fails with `bad_frame` (`selector_unsupported` / `raw_folded`). A long line is folded at 240 graphemes; continuation segments after the first start with `↳` and carry no number. `first_line`, `last_line`, and `total_lines` remain logical line addresses even for a folded page. This is the only unit: a directory entry, a search match, a listing row, and an LSP result are each one logical line of the rendered document, and `raw` is accepted on every text page. Because the provider decides whether a path is a file or a directory by `stat`, a directory answers a generated Markdown listing rather than the file's own bytes. An empty page keeps `first_line = 1` and returns `text: ""` with no `next_selector`. The next call copies `next_selector` unchanged instead of guessing an offset.

The provider stats the path once before reading and once after:

- **A file** answers one page:

  ```json
  {
    "text": "1:export const a = 1\n2:…",
    "first_line": 1,
    "last_line": 2000,
    "total_lines": 2001,
    "next_selector": ["folded:2001-2001"],
    "truncated": true,
    "version": "…",
    "resolved_as": "literal"
  }
  ```

  `text` is the page as the model reads it: `N:` prefixes unless the selector had `raw`, and `↳` on folded continuations after a line's first segment. `first_line`, `last_line`, and `total_lines` are logical lines, not folded segments. A page with more text after its last selected line or segment sets `truncated` and returns `next_selector` in the same coordinate. An explicit range past EOF is an empty page. The omitted selector asks for the first 2000 folded lines, and no byte budget shortens a page.

  This is a model-facing page, not the file's original bytes. Each line loses its terminator: the `\r` of a CRLF pair is dropped and a missing final newline is not represented. `raw` removes `N:` prefixes only; it still folds at 240 graphemes, still prefixes continuation segments with `↳`, and still paginates. A content line that itself starts with `↳` therefore renders the same as a folded continuation, and folded text cannot be unfolded losslessly from `text`. The structured fields (`first_line`, `last_line`, `total_lines`, `truncated`, `next_selector`, `version`, `resolved_as`) come from the same node answer, but this surface has no raw-lines or original-bytes field; a program file layer is not implemented.

- **A directory** answers a generated Markdown page. This request uses `selector: ["folded:1-3"]`:

  ```json
  {
    "path": "src",
    "entries": [{ "name": "a.ts", "kind": "file", "size": 210 }],
    "total": 3,
    "page": {
      "text": "1:| Name | Kind | Size |\n2:| --- | --- | --- |\n3:| a.ts | file | 210 B |",
      "first_line": 1,
      "last_line": 3,
      "total_lines": 5,
      "truncated": true,
      "next_selector": ["folded:4-5"]
    }
  }
  ```

  The body is `page.text`; `entries` are the rows that page served, in the same order, and `total` counts every entry in the directory, so nothing is hidden by a cap. Rows are ordered by name in code-point order and each is `name`, `kind`, and `size` (regular files only). `kind` is `file`, `dir`, or `link`; a symlink is never followed, so a link's kind is the link itself. An empty directory renders one line, `No entries.` (prefixed `1:` unless `raw`).

- `version` is an opaque observation token for the bytes that were read. It is data, not an argument: you never pass it to another call, and the plugin carries the observation into your next `write` or `edit`. A file that changed between the two stats answers `upstream_error` with `data.reason: "file_changed"` instead of a version for bytes that are already stale.
- A path that exists but is not regular text answers `path_invalid` with `data.reason: "illegal_on_target"` and a `detail` of `not_a_regular_file` or `not_utf8`. Reading never starts a language server.

## write

```json
{ "target": "ws:proj", "path": "src/a.ts", "content": "export const a = 2\n" }
```

Creates or fully replaces the file. The content is written as UTF-8 bytes exactly as given: no line-ending conversion, no trailing-newline guessing. On a node or workspace target the node writes a temp file in the target's own directory, syncs it, rechecks the precondition, and renames it over the target, so a reader sees the old bytes or the new ones and never a partial file.

```json
{
  "path": "src/a.ts",
  "version": "…",
  "operation": "updated",
  "before": "export const a = 1\n",
  "after": "export const a = 2\n",
  "lsp": [{ "server": "pyright", "version": 12 }]
}
```

| Field       | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `operation` | `created` or `updated`.                                                                |
| `version`   | The file's new observation token, for your next mutation.                              |
| `before`    | Previous contents, `null` when the write created the file.                             |
| `after`     | Final contents: what was written, or the formatter's result on top of it.              |
| `lsp`       | One receipt per language server the new version was queued for (absent when none).     |
| `format`    | The formatting pass that ran, when format-on-write is enabled and a server can format. |

Prefer `write` for whole files and `edit` for one change.

## edit

```json
{
  "target": "ws:proj",
  "path": "src/a.ts",
  "old_string": "a = 1",
  "new_string": "a = 2"
}
```

| Field         | Notes                                                                    |
| ------------- | ------------------------------------------------------------------------ |
| `old_string`  | Literal text to find. Byte-exact, so indentation and endings must match. |
| `new_string`  | Replacement. May be empty to delete the match.                           |
| `replace_all` | Replace every occurrence. Defaults to false.                             |

- Zero occurrences is `edit_no_match`.
- More than one occurrence without `replace_all` is `edit_ambiguous`, with the count in `error.data` and a `retry` advisory carrying the match count.
- The result carries `path`, `version`, `replacements`, `before`, `after`, and the same `lsp`/`format` fields as `write`. `before` and `after` are whole files, not the delta.

## Observations and staleness

No file tool takes a `version`, a `reason`, or a preview argument.

A text `read` of a file and an image read record the node-resolved path and the opaque `version` of those bytes; a successful `write` or `edit` records the new version, so a chain of mutations needs no reread. A directory read and the `glob`/`grep` searches do not observe a file: a search hit is not proof that the file was read, and editing that file without a read is refused by the node. A read that fails records nothing.

The guard itself lives on the node, per connection link: one entry per canonical path for 10 minutes, capped at 4096 entries. The plugin only remembers versions to hand back and never stats or refuses locally; its in-memory record is shared by every call and Agent in this process, mirroring that link:

- A `write` or `edit` for an existing path this connection has not read is not refused before the call; the node answers `precondition_failed` with `data.reason: "not_observed"`. A create at an absent path is allowed and guarded `absent`.
- A file that changed since your read answers `precondition_failed` with `data.reason: "stale_version"`; nothing is overwritten. A file that disappeared is the same failure with the same reason.
- A read older than the node's 10-minute window answers `precondition_failed` with `data.reason: "watch_expired"`. Reconnecting to a node starts that link with nothing observed on the node, so a remembered version answers `not_observed`.
- A create that expected an absent path and found one answers `precondition_failed` with `data.reason: "already_exists"`.
- Observations are shared per node link, not isolated per Agent: on the same link one Agent's read authorizes another Agent's mutation, and any mutation refreshes the version all callers see. A caller whose own read is older can therefore use another Agent's newer version instead of receiving `stale_version`.
- A successful `delete` forgets the recorded versions of every removed path in that target scope (including every entry in `deleted` of a recursive delete); a following `write` to the same scope is a guarded create, not a stale-version edit against bytes that are gone. Entries reported in `failed` are still on disk and keep their observations. A separate scope that still holds a pre-delete version (for example the same file read through `node:` and deleted through `ws:`) is not rewritten by that delete.

The guard is checked on disk immediately before the rename, so a change that lands while the node is writing also fails the mutation instead of being silently replaced.

## delete

```json
{ "target": "ws:proj", "path": "src/old", "recursive": true }
```

```json
{
  "path": "src/old",
  "deleted": [{ "path": "src/old/a.ts", "kind": "file", "bytes": 210 }],
  "count": 1,
  "failed": []
}
```

- A symlink is removed as the link itself, never followed.
- Without `recursive`, a non-empty directory is refused with `path_invalid` and `data.reason: "not_empty"`; an empty directory is removed.
- With `recursive`, the node plans the whole tree before removing anything. A tree over 10 000 entries is refused as `path_invalid` with `data.reason: "too_many_entries"` and nothing is removed.
- A removal that fails part-way reports the survivors in `failed` as `{ path, reason }` instead of aborting; `deleted` lists what is gone, deepest first, each as `{ path, kind, bytes? }`. `count` always equals `deleted.length`.
- Deleting does not take a version or a precondition: there is nothing left to compare against. A missing path is `path_invalid` with `data.reason: "not_found"`.

## Images

```json
{ "target": "ws:proj", "path": "assets/logo.png", "selector": ["img"] }
```

Exactly one image selector token selects an image read. Without an image token a path is always text, even when the extension or the bytes look like an image; an image read never falls back to a text window on its own. `img` reads the original attachment, `img:rect=X,Y,W,H` crops it, and `img:scale=R` scales it. An image token cannot be combined with another image token, a text range, or `raw`.

- Rect coordinates and dimensions are unsigned decimal pixels with positive width/height; scale is a positive finite decimal. A rect must lie wholly inside the displayed image and is never clamped. EXIF orientation is applied before either transform, so coordinates are display pixels. A transform returns PNG and never modifies the source file; GIF, animated PNG, and animated WebP transforms are refused rather than silently taking one frame.
- The image read records the source file's version, so a following write or edit keeps the same observation precondition whether the attachment was original, cropped, or scaled.
- Served types are PNG, JPEG, WebP, and GIF. When the file has an extension it decides; a file with no extension is identified by its magic bytes. An extension and content that disagree are refused.
- The file is capped at 8 MiB, and the deployment may cap it lower: the tighter of its per-image and per-message limits decides. A larger file is refused before the bytes reach the attachment store.
- The result is an attachment, never base64 in the text: it carries `mediaType`, `bytes`, `width?`, and `height?`, with the data held by the attachment store. The text beside it names the path, the media type, and the dimensions; when the store downscaled the image, it also names the original dimensions and the factor that maps coordinates measured on the attachment back onto the file.
- A deployment with no attachment store refuses before the node is asked, as `path_invalid` with `data.reason: "attachments_unavailable"`; one whose image policy rejects the media type refuses the same way with `"image_type_not_accepted"`. Neither sends the file anywhere.
- A refused image keeps `path_invalid` with `data.reason: "illegal_on_target"`; `data.detail` is one of `empty`, `unsupported_image_type`, `not_an_image`, `image_type_mismatch`, `image_too_large`, or `not_a_regular_file`. A file above the deployment's own limit reuses `illegal_on_target` with `image_too_large`, whether the node or the deployment decided it.
- An image token on a directory is refused for the same reason. The global target does not serve image reads.

## Formatting and language servers

When the deployment enables format-on-write, a `write` or `edit` inside a workspace asks the node to format the new bytes in the same mutation. The result's `after` is the final content and its `format` field reports the pass. A formatter that fails never turns a successful mutation into a failed one: the written bytes stay on disk and the pass is reported as `failed`. Successful workspace mutations also queue the new version for every matching language server and return `lsp` receipts, plus a non-empty `lsp-diagnostics` advisory when that exact version publishes any. A `node:` or `global` mutation produces neither. See `docs/lsp.md`.

## Common errors

| Code                               | Meaning                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `target_invalid`                   | Malformed target, wrong kind, or no target and no default.                                  |
| `target_denied`                    | The target is outside this Agent's permissions.                                             |
| `path_invalid`                     | Shape, traversal, `not_found`, `not_empty`, `too_many_entries`, `illegal_on_target`.        |
| `precondition_failed`              | `not_observed`, `watch_expired`, `stale_version`, or `already_exists`; nothing was written. |
| `edit_no_match` / `edit_ambiguous` | Literal replacement found nothing, or several matches without `replace_all`.                |
| `bad_frame`                        | A selector mixes coordinate systems or combines image and text tokens.                      |
| `upstream_error`                   | The node or global provider failed, including `data.reason: "file_changed"` during a read.  |
| `timeout` / `cancelled`            | The call's deadline elapsed, or it was cancelled.                                           |

## Limits

- One file per call. There is no stat tool: `read` is how you learn a path's kind and size.
- The default page is 2000 folded lines at 240 graphemes; an explicit selector is served whole. A page never has a byte budget, and a file far larger than any transport frame is still readable as a small range.
- `write` replaces the whole file; `edit` is a literal replacement, not a regex or a patch.
- `delete` removes one entry, or one tree when `recursive` is true, capped at 10 000 entries.
- Global files are text only; the global target has no image, shell, search, LSP, or job surface.
