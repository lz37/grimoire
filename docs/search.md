# Search

Two tools: `glob` lists paths, `grep` searches contents. Both walk **one root on one node or one workspace**. There is no multi-node search and no global search: to search three machines, make three calls.

Use `glob` when you want names, `grep` when you want text.

## Common fields

| Field      | Notes                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `target`   | `node:<node>` or `ws:<workspace>`. Omit to use this Agent's default target.                                                                                              |
| `path`     | Optional. The root to walk: relative for `ws:`, absolute for `node:`. Omitting it uses the target's safe default directory.                                              |
| `pattern`  | Required. A glob for `glob`; a Rust regular expression for `grep`.                                                                                                       |
| `include`  | `grep` only: one positive root-relative glob file pattern such as `*.ts` or `*.{js,jsx}`. Filters files before matching, counting, and paging. No lists or `!` negation. |
| `selector` | Line ranges over the rendered document. Default `["folded:1-2000"]`; `raw` drops `N:`.                                                                                   |

`path` follows the file path rules (`docs/files.md`): relative and inside the workspace root for a `ws:` target, absolute for a `node:` target. The root must exist. A wildcard in `path` is a literal path character, and a path that contains one is usually just not found. Every path in a result uses the same spelling: the node's native absolute path for `node:`, and the path relative to the workspace root for `ws:` — not relative to the searched subdirectory. The `global` target is not accepted, because the global layer is not a filesystem to walk.

When `path` is omitted, the search reuses the target's safe default root:

- For `ws:`, that is the workspace root `.`.
- For `node:`, the node resolves, in order, an explicitly configured `[shells] default_workdir`, the executing user's effective HOME or system user directory, and a trusted non-root startup directory. It never reads the dsh host's HOME and never automatically falls back to `/`. If no valid directory is available, the caller must supply `path`.
- An explicitly configured `/` is allowed only as an explicit node default. Invalid configuration, an explicit empty or `null` path, an out-of-bounds path, or a non-directory fails without fallback.
- Omitting `path` never creates a full-disk or `global` search; the same path shape, permissions, and target checks apply as for an explicit path. Search results use the same page and selector rules as before.

## glob

```json
{ "target": "ws:proj", "path": ".", "pattern": "src/**/*.ts" }
```

```json
{
  "path": ".",
  "matches": [
    { "path": "src/a.ts", "kind": "file" },
    { "path": "src/lib", "kind": "dir" }
  ],
  "total": 2,
  "page": {
    "text": "1:| Path | Kind |\n2:| --- | --- |\n3:| src/a.ts | file |\n4:| src/lib | dir |",
    "first_line": 1,
    "last_line": 4,
    "total_lines": 4,
    "truncated": false
  }
}
```

- `pattern` is a glob over the **root-relative** path, spelled with `/` on every target. A pattern with no `/` matches the basename at any depth, so `*.ts` means the same as `**/*.ts`.
- An absolute pattern, a NUL byte, or a `..` segment is a broken request: each of those is a way to mean something outside the root.
- The document is a `Path`/`Kind` table ordered by path. `matches` are the rows that page served; `total` counts every match in the walk, so a short page is the selector's doing, not a hidden cap. `kind` is `file`, `dir`, or `link`; links are entries, never followed. With no rows the body is one line, `No matches.` (prefixed `1:` unless `raw`).
- `matches[].path` is the literal model path. In the Markdown table cell a `|` is escaped as `&#124;` (and CR/LF as `&#13;`/`<br>`), so a pipe-bearing path in `page.text` is not byte-for-byte the structured path. Long table rows fold at 240 graphemes in `page.text` like any other page line.

## grep

```json
{ "target": "ws:proj", "path": "src", "pattern": "TODO" }
```

```json
{
  "path": "src",
  "rows": {
    "mode": "content",
    "matches": [{ "path": "src/a.ts", "line": 12, "text": "  // TODO: retry" }]
  },
  "total": 1,
  "page": {
    "text": "1:    src/a.ts:12:   // TODO: retry",
    "first_line": 1,
    "last_line": 1,
    "total_lines": 1,
    "truncated": false
  }
}
```

- `pattern` is a Rust regular expression matched one line at a time, case-sensitively. An empty pattern or one that does not compile is a broken request.
- `path` may name one file or a directory. A file named explicitly is read even when it is hidden or matches an ignore rule: you asked for that file, not for a tree it happens to live in; a supplied `include` pattern still has to match that file.
- `include` is a single glob in the same root-relative form as a `glob` pattern: a pattern without `/` matches the basename at any depth (`*.ts` means `**/*.ts`), while `src/*.ts` is scoped to that directory. It filters files before matching or counting, so `total`, match rows, counts, and pages all describe only included files. An empty pattern, a leading `!`, NUL, an absolute pattern, or a `..` segment is rejected as `bad_frame`; lists are not accepted.
- The content document is one row per matching line, `    <path>:<line>: <text>`, ordered by path then line. `line` is 1-based, and `text` is the file's own line without its terminator, so a CRLF file's `\r` is not part of it; the excerpt is never escaped. In the rendered path label only CR/LF are escaped (`\r`, `\n`), so a pipe or Markdown punctuation in the path stays literal.
- `mode: "count"` replaces the matching lines with one row per file that matched, `- <path>: <count>`. The default mode is `content`. Either way `total` counts the rows of the complete document, and `rows` carries the served subset.

## What the walk skips

- Hidden entries and entries excluded by an ignore file (`.gitignore` and the other ignore files the walk honours) are skipped.
- Symlinks are never followed, so a match cannot name something a `read` of the same root would refuse.
- A file that is not UTF-8 text, or that contains a NUL byte, is skipped as binary instead of being reported line by line.
- A line longer than 8 MiB makes its file unreadable as lines; the file is skipped as binary rather than buffered.
- Directory entries are visited in path order, so the same tree answers in the same order.

## Results and budgets

- `glob` answers `{ path, matches, total, page, workspace? }`; `grep` answers `{ path, rows, total, page, workspace? }` with `rows.mode` naming the document. `path` is the root the walk started at, in the model spelling; `workspace` is present when the node tied the root to one.
- The document holds every match; the selector alone decides the page. `truncated: true` means the selector left rows unread, and `next_selector` is the range to pass back. Narrow the `path` or the pattern, or continue with `next_selector` instead of guessing an offset. `raw` drops the `N:` prefixes only; it does not disable 240-grapheme folding or continuation markers in `page.text`.
- `matches` and `rows` are the same served subset as the page's rows, not the complete match set: `total` is the complete count, and a continuation call is how you read further pages. A selector past EOF returns an empty completed page (`text: ""`, `truncated: false`, no `next_selector`).
- The structured rows carry unfolded values from the same node answer: a grep `text` is the complete terminator-free line even when `page.text` folds it with `↳`, and a glob `path` is literal even when the table escapes it. `page.text` remains the rendered Markdown/code-block page; there is no separate all-matches machine field beyond the served `matches`/`rows` and `total`.
- `grep mode: "count"` counts matching lines per file across the complete walk before taking a page.
- `glob` and `grep` are searches, not file reads: a hit does not record a file observation, so editing a hit's file still needs a `read` (`docs/files.md`).
- There is no size, mtime, or kind filter on `glob`. `grep` has one positive `include` glob file filter (no lists, negation, or size filters).
- Cancelling the underlying request stops the walk.

## Common errors

| Code                    | Meaning                                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, a target kind this tool does not accept (including `global`), or no target and no default.                                                            |
| `target_denied`         | The target is outside this Agent's permissions.                                                                                                                         |
| `path_invalid`          | The root shape is wrong, or the root does not exist.                                                                                                                    |
| `bad_frame`             | The pattern is malformed: an absolute, NUL-bearing, or `..` glob, an empty or uncompilable regex, or an invalid `include` (empty, leading `!`, absolute, NUL, or `..`). |
| `timeout` / `cancelled` | The call's deadline elapsed, or it was cancelled.                                                                                                                       |

## Limits

- One root per call on one node or workspace.
- One pattern per call.
- `path` is optional and defaults only to the target's safe root; it never defaults to `/`, host HOME, or a whole filesystem.
- No fixed match cap: the selector serves the requested lines of the complete result set.
- Ignore rules and hidden-entry rules apply; there is no flag to include them.
- No node-wide or cross-node search, and no global search.
