# Files

Four tools: `read`, `write`, `edit`, and `delete`. Every one runs on the node the call resolves: nothing falls back to the dsh host, and there is no local file layer.

`read` answers a file window or a directory listing, decided by the node. An image is a `read` with `mode: "img"`; there is no separate image tool and no image suffix on a path.

## Paths

```json
{ "node": "dev", "path": "/home/dev/proj/src/a.ts" }
{ "node": "dev", "workspace": "proj", "path": "src/a.ts" }
```

| `workspace` | `path` must be | Refused before the call                                        |
| ----------- | -------------- | -------------------------------------------------------------- |
| set         | relative       | absolute → `path_invalid` (`absolute_in_workspace`)            |
| set         | relative       | `..` segment → `path_invalid` (`traversal`)                    |
| unset       | absolute       | relative → `path_invalid` (`not_absolute`)                     |
| either      | non-empty      | empty → `path_invalid` (`empty`), NUL → `path_invalid` (`nul`) |

The core checks the shape only. The node canonicalizes the path and decides the target filesystem's own rules: case sensitivity, drive letters, UNC paths, symlinks. An absolute path is recognized in POSIX form (`/`, `//`) and Windows form (`\\`, `C:\`).

## read

```json
{ "node": "dev", "workspace": "proj", "path": "src/a.ts", "selector": ["1-200"] }
```

| Field       | Notes                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------- |
| `selector`  | Line ranges for text (default `["1-300"]`), item ranges for a directory (default `["1-2000"]`). |
| `mode`      | `text` (default) or `img`. `img` is valid only for a file and rejects `selector`.               |
| `max_bytes` | Page budget. Default 256 KiB; a page never cuts inside a real line.                             |

The selector is a list of tokens; `raw` is accepted only for text:

| Token | Meaning                             |
| ----- | ----------------------------------- |
| `A-B` | lines A through B, inclusive        |
| `A-`  | line A to the end of the file       |
| `-N`  | the last N lines                    |
| `A+C` | C lines starting at A               |
| `A`   | exactly line A                      |
| `raw` | suppress the `N:` prefix; `↳` stays |

Several tokens form the union, sorted and merged: `["1-20", "100-120"]`. A long
line is folded at 240 graphemes; its continuation lines start with `↳` and share
the first line's number. A directory's unit is one entry; `raw` is rejected there
and in every other item listing. Because the node decides whether a path is a
file or a directory by `stat`, a directory's `raw` rejection happens at the node,
after that one stat; a file's `raw` is accepted and the page is unchanged. An
empty page keeps `first_line = 1` and `last_line = 0`; the next call copies
`next_selector` unchanged instead of guessing an offset.

The node stats the path once before reading and once after:

- **A file** answers one page:

  ```json
  {
    "text": "1:export const a = 1\n2:…",
    "first_line": 1,
    "last_line": 200,
    "total_lines": 412,
    "next_selector": ["201-412"],
    "truncated": false,
    "version": "…",
    "resolved_as": "text"
  }
  ```

  `text` is the page as the model reads it: `N:` prefixes unless the selector had
  `raw`, and `↳` on continuations. `first_line`, `last_line`, and `total_lines`
  are real lines, not segments. A page that hits `max_bytes` sets `truncated` and
  returns `next_selector` for the ranges it did not serve; a page whose first line
  alone exceeds the budget returns that line's prefix with `truncated: true` and
  no in-line continuation. Reading no more than a few hundred lines keeps a page
  comfortably inside the budget.

- **A directory** answers entries:

  ```json
  {
    "path": "/home/dev/proj/src",
    "entries": [
      { "name": "a.ts", "kind": "file", "size": 210 },
      { "name": "lib", "kind": "dir" },
      { "name": "latest.ts", "kind": "link" }
    ],
    "total": 3,
    "truncated": false,
    "resolved_as": "entries"
  }
  ```

  Entries are sorted by name and capped at 2000, with `total` counting every entry and `truncated` saying the answer stopped. `kind` is `file`, `dir`, or `link`; a symlink is never followed, so a link's kind is the link itself. `size` is present for regular files only.

- `version` is an opaque observation token for the bytes that were read. It is data, not an argument: you never pass it to another call, and the plugin carries the observation into your next `write` or `edit`. A file that changed between the two stats answers `upstream_error` with `data.reason: "file_changed"` instead of a version for bytes that are already stale.
- A path that exists but is not regular text answers `path_invalid` with `data.reason: "illegal_on_target"` and a `detail` of `not_a_regular_file` or `not_utf8`. Reading never starts a language server.

## write

```json
{ "node": "dev", "workspace": "proj", "path": "src/a.ts", "content": "export const a = 2\n" }
```

Creates or fully replaces the file. The content is written as UTF-8 bytes exactly as given: no line-ending conversion, no trailing-newline guessing. The node writes a temp file in the target's own directory, syncs it, rechecks the precondition, and renames it over the target, so a reader sees the old bytes or the new ones and never a partial file.

```json
{
  "path": "/home/dev/proj/src/a.ts",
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
  "node": "dev",
  "workspace": "proj",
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
- More than one occurrence without `replace_all` is `edit_ambiguous`, with the count in `error.data`.
- The result carries `path`, `version`, `replacements`, `before`, `after`, and the same `lsp`/`format` fields as `write`. `before` and `after` are whole files, not the delta.

## Observations and staleness

No file tool takes a `version`, a `reason`, or a preview argument.

The plugin records the files you read and supplies the precondition itself:

- Writing or editing an existing file you have not read is refused before the call reaches the node. Read it first.
- A file that changed since your read answers `precondition_failed` with `data.reason: "stale_version"`; nothing is overwritten. A file that disappeared is the same failure with the same reason.
- A create that expected an absent path and found one answers `precondition_failed` with `data.reason: "already_exists"`.

The guard is checked on disk immediately before the rename, so a change that lands while the node is writing also fails the mutation instead of being silently replaced.

## delete

```json
{ "node": "dev", "workspace": "proj", "path": "src/old", "recursive": true }
```

```json
{
  "path": "/home/dev/proj/src/old",
  "deleted": [{ "path": "/home/dev/proj/src/old/a.ts", "kind": "file", "bytes": 210 }],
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
{ "node": "dev", "workspace": "proj", "path": "assets/logo.png", "mode": "img" }
```

`mode: "img"` selects an image read of one file. A path without it is always text, even when the extension or the bytes look like an image; a path with it never falls back to a text window on its own.

- Served types are PNG, JPEG, WebP, and GIF. When the file has an extension it decides; a file with no extension is identified by its magic bytes. An extension and content that disagree are refused.
- The file is capped at 8 MiB, and the deployment may cap it lower: the tighter of its per-image and per-message limits decides. A larger file is refused before the bytes reach the attachment store.
- The result is an attachment, never base64 in the text: it carries `mediaType`, `bytes`, `width?`, and `height?`, with the data held by the attachment store. The text beside it names the path, the media type, and the dimensions; when the store downscaled the image, it also names the original dimensions and the factor that maps coordinates measured on the attachment back onto the file.
- A deployment with no attachment store refuses before the node is asked, as `path_invalid` with `data.reason: "attachments_unavailable"`; one whose image policy rejects the media type refuses the same way with `"image_type_not_accepted"`. Neither sends the file anywhere.
- A refused image keeps `path_invalid` with `data.reason: "illegal_on_target"`; `data.detail` is one of `empty`, `unsupported_image_type`, `not_an_image`, `image_type_mismatch`, `image_too_large`, or `not_a_regular_file`. A file above the deployment's own limit reuses `illegal_on_target` with `image_too_large`, whether the node or the deployment decided it.
- `mode: "img"` on a directory is refused for the same reason: the mode is only meaningful for a file.

## Formatting and language servers

When the deployment enables format-on-write, a `write` or `edit` inside a workspace asks the node to format the new bytes in the same mutation. The result's `after` is the final content and its `format` field reports the pass. A formatter that fails never turns a successful mutation into a failed one: the written bytes stay on disk and the pass is reported as `failed`. Successful mutations also queue the new version for every matching language server and return `lsp` receipts. See `docs/lsp.md`.

## Common errors

| Code                               | Meaning                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `node_required`                    | No node in the call and none in the anchor.                                          |
| `node_unknown` / `node_offline`    | Unknown alias, or known but not connected.                                           |
| `ws_unknown` / `ws_ambiguous`      | The workspace alias is unknown, or exists on several nodes.                          |
| `path_invalid`                     | Shape, traversal, `not_found`, `not_empty`, `too_many_entries`, `illegal_on_target`. |
| `precondition_failed`              | `stale_version` or `already_exists`; nothing was written.                            |
| `edit_no_match` / `edit_ambiguous` | Literal replacement found nothing, or several matches without `replace_all`.         |
| `upstream_error`                   | The node failed, including `data.reason: "file_changed"` during a read.              |
| `timeout` / `cancelled`            | The call's deadline elapsed, or it was cancelled.                                    |

## Limits

- One file per call. There is no stat tool: `read` is how you learn a path's kind and size.
- A read window is at most 2000 lines and 256 KiB of text; a directory listing is at most 2000 entries.
- `write` replaces the whole file; `edit` is a literal replacement, not a regex or a patch.
- `delete` removes one entry, or one tree when `recursive` is true, capped at 10 000 entries.
