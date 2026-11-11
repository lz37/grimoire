# Search

Two tools: `glob` lists paths, `grep` searches contents. Both walk **one root on one node**. There is no multi-node search: to search three machines, make three calls.

Use `glob` when you want names, `grep` when you want text.

## Common fields

| Field       | Notes                                                                    |
| ----------- | ------------------------------------------------------------------------ |
| `node`      | Node alias. Falls back to the anchor.                                    |
| `workspace` | Workspace alias. Falls back to the anchor.                               |
| `path`      | Required. The root to walk. Relative with a workspace, absolute without. |
| `pattern`   | Required. A glob for `glob`; a Rust regular expression for `grep`.       |
| `selector`  | Item ranges over matches. Default `["1-1000"]`; `raw` is rejected.       |

`path` follows the file path rules (`docs/files.md`): relative and inside the workspace root when one is set, absolute otherwise. The root must exist. A wildcard in `path` is a literal path character, and a path that contains one is usually just not found.

## glob

```json
{ "node": "dev", "workspace": "proj", "path": ".", "pattern": "src/**/*.ts" }
```

```json
{
  "path": "/home/dev/proj",
  "matches": [
    { "path": "/home/dev/proj/src/a.ts", "kind": "file" },
    { "path": "/home/dev/proj/src/lib", "kind": "dir" }
  ],
  "truncated": false
}
```

- `pattern` is a glob over the **root-relative** path, spelled with `/` on every target. A pattern with no `/` matches the basename at any depth, so `*.ts` means the same as `**/*.ts`.
- An absolute pattern, a NUL byte, or a `..` segment is a broken request: each of those is a way to mean something outside the root.
- `matches` is ordered by path. `kind` is `file`, `dir`, or `link`; links are entries, never followed.
- `truncated` says the walk stopped at the match budget and more may exist.

## grep

```json
{ "node": "dev", "workspace": "proj", "path": "src", "pattern": "TODO" }
```

```json
{
  "path": "/home/dev/proj/src",
  "matches": [{ "path": "/home/dev/proj/src/a.ts", "line": 12, "text": "  // TODO: retry" }],
  "truncated": false
}
```

- `pattern` is a Rust regular expression matched one line at a time, case-sensitively. An empty pattern or one that does not compile is a broken request.
- `path` may name one file or a directory. A file named explicitly is read even when it is hidden or matches an ignore rule: you asked for that file, not for a tree it happens to live in.
- `line` is 1-based, and `text` is the line without its terminator, so a CRLF file's `\r` is not part of it.
- `mode: "count"` replaces the matching lines with one row per file that matched, carrying its path and match count; `truncated` still says whether the walk stopped early. The default mode is `content`.

## What the walk skips

- Hidden entries and entries excluded by an ignore file (`.gitignore` and the other ignore files the walk honours) are skipped.
- Symlinks are never followed, so a match cannot name something a `read` of the same root would refuse.
- A file that is not UTF-8 text, or that contains a NUL byte, is skipped as binary instead of being reported line by line.
- A line longer than 8 MiB makes its file unreadable as lines; the file is skipped as binary rather than buffered.
- Directory entries are visited in path order, so the same tree answers in the same order.

## Results and budgets

- `glob` answers `{ path, matches, truncated, workspace? }`; `grep` answers the same shape with line matches, or count rows in `count` mode. `path` is the canonical root the walk started at; `workspace` is present when the node tied the root to one.
- One call returns at most 1000 matches by default. `truncated: true` means the walk stopped early or the selector left matches unread; `next_selector` is the range to pass back. Narrow the `path` or the pattern, or continue with `next_selector` instead of guessing an offset. `raw` is rejected because matches are items, not numbered lines.
- There is no size, mtime, or kind filter on `glob`, and no include-file filter on `grep`.
- Both tools are bounded and interruptible: a call that is cancelled stops the walk.

## Common errors

| Code                            | Meaning                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `node_required`                 | No node in the call and none in the anchor.                                                          |
| `node_unknown` / `node_offline` | Unknown alias, or known but not connected.                                                           |
| `ws_unknown` / `ws_ambiguous`   | The workspace alias is unknown, or exists on several nodes.                                          |
| `path_invalid`                  | The root shape is wrong, or the root does not exist.                                                 |
| `bad_frame`                     | The pattern is malformed: an absolute, NUL-bearing, or `..` glob, or an empty or uncompilable regex. |
| `timeout` / `cancelled`         | The call's deadline elapsed, or it was cancelled.                                                    |

## Limits

- One root per call on one node.
- One pattern per call.
- At most 1000 matches returned.
- Ignore rules and hidden-entry rules apply; there is no flag to include them.
