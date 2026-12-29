# Files

Six tools: `read`, `write`, `edit`, `delete`, `apply_patch`, and `present`. Every filesystem call runs on the target it resolves: a node, a workspace on a node, or the host's global storage layer. `apply_patch` and `present` accept only `node:`/`ws:` targets, not `global`. There is no fallback to the dsh host for a node or workspace call, and no local file layer. `read` alone also accepts the read-only resource target `result` for stored execution results; it never reads a file through that target, changes a default target, or accepts `img` there.

`read` answers a file window or a directory listing, decided by the target provider. An image is a file `read` whose selector carries exactly one image token; there is no separate image tool, no `mode` argument, and no image suffix on a path.

## Targets and paths

| Target           | `path` must be                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ws:<workspace>` | Relative to that workspace root.                                                                                                                                                                                                            |
| `node:<node>`    | Absolute.                                                                                                                                                                                                                                   |
| `global`         | A path in the global virtual layer: `.` is the root; `AGENTS.md`, `commands/<name>.md`, `skills/<name>/SKILL.md`, and skill attachments under `skills/<name>/...` are files; directories are `commands`, `skills`, and `skills/<name>/...`. |
| `result`         | `read` only: exact `.` lists this Agent's visible stored results; otherwise a system-issued opaque 32-character lowercase hexadecimal logical result ID. Not a filesystem path.                                                             |

```json
{ "target": "node:dev", "path": "/home/dev/proj/src/a.ts" }
{ "target": "ws:proj", "path": "src/a.ts" }
{ "target": "global", "path": "AGENTS.md" }
```

| `target` | Refused before the call                                                                                                                                                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ws:`    | absolute path → `path_invalid` (`absolute_in_workspace`)                                                                                                                                                                                                                                             |
| `ws:`    | `..` segment → `path_invalid` (`traversal`)                                                                                                                                                                                                                                                          |
| `node:`  | relative path → `path_invalid` (`not_absolute`)                                                                                                                                                                                                                                                      |
| any      | empty → `path_invalid` (`empty`), NUL → `path_invalid` (`nul`)                                                                                                                                                                                                                                       |
| `result` | accepted only by `read`; exact `.` lists, and any other path must be a system-issued opaque logical result ID. Missing, `null`, empty/whitespace, `./`, multi-segment, traversal, and URI forms are rejected with `bad_frame` (`data.reason: "invalid_params"`, field `path`) without normalization. |

`result` is a read-only resource target, not an execution location. It cannot be set as a default, and `shell`, MCP, LSP, `glob`, `grep`, writes, edits, deletes, `apply_patch`, `present`, `transfer`, workspace tools, and job control refuse it before dispatch. Explicit `target: "result"` neither reads nor changes this Agent's default and does not require `global` permission. A same-named file under a normal file target reads normally; the target, not the path spelling, decides whether this is a file read or a result read.

The core checks the shape only. The node canonicalizes the path and decides the target filesystem's own rules: case sensitivity, drive letters, UNC paths, symlinks. An absolute path is recognized in POSIX form (`/`, `//`) and Windows form (`\\`, `C:\`).

### The global layer

The global layer is a virtual text filesystem on the host storage domain, not a host directory. Its paths are relative and use the lowercase resource alphabet (letters, digits, `.`, `_`, `-`; `.` and `..` are not names); absolute spellings, traversal, backslashes, NULs, and unknown path shapes are refused.

| Path                     | What it is                                           |
| ------------------------ | ---------------------------------------------------- |
| `AGENTS.md`              | The global rules file.                               |
| `commands/<name>.md`     | One user command template.                           |
| `skills/<name>/SKILL.md` | One skill's manifest and discovery entry.            |
| `skills/<name>/...`      | That skill's attachments, references, and templates. |

- `read`, `write`, `edit`, and `delete` work on those paths and in `target('global').fs`. Reading a virtual directory (`commands`, `skills`, `skills/<name>`, or a nested attachment directory) lists the stored files below it with their full virtual paths, paged with the same selector and continuation rules as other listings; a path that names a file is not a directory, and an empty directory renders `No entries.`.
- A single file body is capped at 64 KiB (`path_invalid`, `data.reason: "body_too_large"`); already-stored oversized bodies stay readable. A skill directory may hold at most 32 files including its manifest and attachments, so every skill remains removable by the normal group-delete rule.
- `delete` of `AGENTS.md`, one command, or one skill attachment removes only that file. `delete` of `skills/<name>` removes the whole skill directory (manifest and attachments) in one atomic unit; more than 32 stored members is refused with `path_invalid`, `data.reason: "too_many_entries"`, and nothing is removed. `skills/<name>/SKILL.md` is not removable on its own: the skill must be removed through its directory so the group guard cannot be bypassed.
- Direct `delete` keeps the ordinary unguarded rule, but validates the target and member count before removing any member. In Code Mode, `fs.rm` requires a complete observation of a file before removing it; removing a skill requires observations of its manifest and every current attachment, with unchanged versions. A changed, newly added, or unobserved member refuses the whole deletion with `precondition_failed` (`stale_version` or `not_observed`) and leaves every member in place. A successful removal forgets the recorded versions of every removed path.
- The layer is text only: it has no image, shell, search, LSP, or job surface, and stored execution results remain addressed through `target: "result"`.

## read

```json
{ "target": "ws:proj", "path": "src/a.ts", "selector": ["1-200"] }
```

| Field      | Notes                                                                                                                                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`   | `global`, `node:<node>`, or `ws:<workspace>`; omit to use this Agent's default target. `result` is accepted only here and is a read-only resource target, never a default.                                                                      |
| `path`     | Required. For filesystem and global targets follows the table above; for `result` it is exact `.` or an opaque logical result ID.                                                                                                               |
| `selector` | Logical ranges (`"100-200"`, `"-100"`, `"100+20"`), folded ranges (`"folded:1-2000"`), `"raw"`, or one image token for file targets. Omitting it asks for `folded:1-2000`. The `result` target accepts text selectors only, never image tokens. |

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

### Stored results

With `target: "result"`, `read` lists this Agent's visible stored results when `path` is exactly `.`, or pages one captured result when `path` is an opaque logical result ID:

```json
{ "target": "result", "path": "." }
{ "target": "result", "path": "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", "selector": ["-200"] }
```

- List and content pages use the same logical-line, folding, `raw`, and `next_selector` rules as other reading tools, but never accept `img`. A continuation keeps `target: "result"` and the same `path`; only `selector` changes. Open streams, missing heads, truncation, and incomplete facts remain visible, and continuation never reruns the producing command or RPC.
- The list contains only records currently visible to this Agent, with the logical ID in the `Result` column. Listing does not fetch bodies, broadcast to other providers, or renew a result lease. A read fetches only the requested page from the original provider.
- To recover earlier output, inspect the original target with `node_info` (global or node) or `ws_stat` (workspace). The host checks up to 64 metadata entries for this Agent per target and store, once per node connection or global host session. After a node reconnects, inspect it again to pick up streams closed while disconnected. Inspection neither copies the output nor extends its lifetime. Node results without a verifiable producing identity, including untagged pre-v4 files, are not imported. An online node must identify the original store before its receipts become visible or readable again.
- A trusted receipt supplies directly reusable arguments of the form `{ "target": "result", "path": "...", "selector": [...] }`; these exact arguments can be passed to `read`. Programmatic callers see the same reference at `execution.stored` with no `.id`; model-facing hints print it as `read with read { ... }`, `stored: read { ... }`, `next: read { ... }`, or `; read: read { ... }`. A business payload field with a similar name is not a trusted reference.
- The logical ID is not a physical locator: it is not a provider-local id, job id, node/workspace alias, filesystem path, storage path, or URI, and it does not reveal where the provider stores the result.
- Every result list, read, and recovery is visible only to the stable Agent that created it; visibility does not recheck current permission on the source target. Changing model or default target, or losing source-target permission, does not affect existing results. Other Agents, including parents, children, and job controllers, cannot read them; the source provider still checks original ownership and physical availability. File-read permission does not grant access to arbitrary results, and knowing an ID does not grant access. Unknown, unauthorized, and expired results are indistinguishable as `gone` with `data.reason: "result_unavailable"`; only the original owner may learn that the provider is temporarily offline. Reading a result never proves a file version or grants work on its source target.
- The body stays with the original provider. Logical addressing is registered before an ID is published and is stable for the result's lifetime; a provider-local id collision never makes one result readable through another's address. Workspace results remain bound to the original Agent, alias, and canonical root: reopening the same alias on another directory does not transfer access, and a sibling workspace or enclosing `node:` target cannot read them. Restoring the original identity and binding permits reading unexpired results. Registration failure leaves the execution fact without a dead link and never replays the producer. A late notice cannot revive an expired result.
- Reading a result never observes a file. It does not establish an observation for a same-named file and cannot authorize a later `write` or `edit` of that file.
- A program reading a result receives one structured page, including its continuation when present. The page counts toward its byte budget, and a remote read uses the original provider's node concurrency limit, regardless of the current default target.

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

## apply_patch

```json
{
  "target": "ws:proj",
  "input": "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+hello\n*** End Patch"
}
```

`apply_patch` changes several UTF-8 files, or separated regions of one file, on exactly one node or workspace target. Workspace paths are relative to the workspace root; node paths are absolute, including move destinations. The input must start with `*** Begin Patch` and end with `*** End Patch` and may contain:

- `*** Add File: path` followed by `+` lines; an empty add creates a zero-byte file.
- `*** Delete File: path`.
- `*** Update File: path`, optional `*** Move to: path`, and one or more `@@` hunks using space for context, `-` to remove, and `+` to add.

All paths, duplicate targets (including move destinations), ordinary read observations, and every update hunk are validated before anything is written. Existing files must have been read first under the ordinary file-observation rules; a missing, stale, or ambiguous hunk refuses the whole patch with no writes. Update hunks match lines in order; a hunk with context or removed lines must match exactly one contiguous region at or after the previous hunk, and a pure `+` hunk appends at the end of the file. Untouched lines keep their own terminators, added lines use the file's existing newline style (LF when it has none), an update preserves whether the file ended with a newline, and a new file's lines end with LF.

Validated files commit one at a time through the same guarded atomic write/delete path as `write`/`edit`/`delete`. The first commit failure stops the patch: earlier files remain applied, and no cross-file rollback is attempted. The report is:

```json
{
  "applied": [{ "operation": "update", "path": "src/a.ts", "version": "..." }],
  "failed": {
    "operation": "add",
    "path": "src/b.ts",
    "error": { "code": "...", "message": "..." }
  },
  "unattempted": [{ "operation": "move", "from": "src/c.ts", "path": "src/d.ts" }]
}
```

`operation` is `add`, `update`, `delete`, or `move`; a move names both `from` and `path`. Re-read affected files and reconcile before retrying after a partial commit. `apply_patch` does not bypass Code Mode's `fs` observation boundary: a program still needs its own complete file reads.

## present

`present` declares one to four existing regular files on one node or workspace target as final deliverables for the user in a host with a presentation channel (Grimoire Web; a foreground Root session). It is not available from Code Mode, a shell command bridge, or a child, and a host without a presentation channel answers `target_denied`.

```json
{
  "target": "ws:proj",
  "files": [{ "path": "report.md", "description": "Build report" }, { "path": "dist/app.tar.gz" }]
}
```

Each entry has `path` (workspace-root-relative on `ws:`, absolute on `node:`) and an optional short `description`. All paths are resolved on the same target, never on the controller; a local file with the same name is irrelevant, and an entry must be a regular file (`path_invalid` otherwise). The receipt names the target and paths.

Presenting references the files in place and grants no access: it does not copy the file into the host or expose it to other Agents, and a Result ID cannot stand in for a file. A user download is authorized for the presenting Agent and target binding; the file is read from the node only when requested. If the file changes, the target binding or registration changes, the node disconnects, or the presenting Agent ends, the presented entry becomes stale and the user is told to present the current file again. The host may show presented files only after the turn ends; when a final response suffices, no `present` call is needed.

## transfer

```json
{
  "from": { "target": "ws:linux", "path": "candidate" },
  "to": { "target": "ws:windows", "path": "incoming" },
  "include": ["src/**", "*.toml"],
  "exclude": ["target/**"],
  "gitignore": true,
  "overwrite": false,
  "timeout_ms": 600000
}
```

`transfer` copies one regular file or a directory tree between two explicit endpoints. Each endpoint needs both `target` (`node:<node>` or `ws:<workspace>`) and `path` (workspace-root-relative or node-absolute); there is no implicit default target and no `global` or `result` endpoint. Same-node, cross-workspace, and cross-node copies are supported. The caller needs target authority for both endpoints, which may come from different grants (for example `ws:linux` and `ws:windows`); the node does not require a separate read/write permission split. Both endpoints are pinned before work starts and rechecked across asynchronous steps and before commit; a failure never switches to another alias or target.

- `include` and `exclude` are arrays of source-relative file patterns; they select or skip entries without renaming anything. `gitignore: true` honors Git ignore rules while preserving files tracked by the source repository; without a Git identity it does not invent history. `.git` metadata is never copied.
- Directory structure is preserved relative to the source root, including empty directories, empty files, and binary files. Links, junctions, and Windows reparse points are not followed; escaping paths, identical source and destination, recursive overlap, target-platform name collisions, and illegal paths are refused and reported rather than silently adjusted. Existing destination extras are never deleted, and permissions, credentials, branches, history, environment, and local caches are not synchronized or copied.
- `overwrite` defaults to `false`, so an existing destination file is a conflict. With `overwrite: true`, an existing unchanged regular file may be replaced at the commit point; a concurrent destination change or a changed source still fails the copy. The destination stages data near the target and publishes a complete file only after verification; a partial file is never presented as finished.
- `timeout_ms` defaults to `600000` and accepts `1`–`86400000` (24 hours). It bounds setup, transfer, and commit as one hard deadline, including after a `wait_ms` handoff. `wait_ms` defaults to `30000`; `run_in_background: true` starts independently. All three share the [job](jobs.md) lifecycle: a handoff or background start returns a controller reference `{id}` (`ctl:...`) for `wait`/`job_kill`, and output is never replayed. Transfer stores statistics and diagnostics only, never file bodies; a large entry list is paged through `read` with `target: "result"` from the trusted receipt.

The receipt carries `from`, `to`, `status` (`completed`, `failed`, `partial`, or `unknown`), `files`, `bytes`, `directories_created`, `directories_reused`, `skipped`, `skip_reasons`, `conflicts`, `gitignore`, `failed`/`unknown` causes, and any unprocessed entries or omitted detail count. `partial` means some files committed before a later failure; `unknown` means the final publication acknowledgement was lost and the destination must be inspected before any retry. A source change, cancellation, disconnect, disk failure, or deadline stops both sides and cleans up unfinished staging. Confirmed completed files are kept and there is no bulk rollback or automatic retransmission; inspect the destination and start a new deliberate copy when needed. Transferring files does not execute project configuration or grant trust to it.

## Observations and staleness

No file tool takes a `version`, a `reason`, or a preview argument.

- A text `read` of a file and an image read record the node-resolved path and the opaque `version` of those bytes; a successful `write` or `edit` records the new version, so a chain of mutations needs no reread. A directory read, a `read` of `target: "result"`, and the `glob`/`grep` searches do not observe a file: a search hit or result read is not proof that the file was read, and editing that file without a file read is refused by the node. A read that fails records nothing.

The guard itself lives on the node, per connection link: one entry per canonical path for 10 minutes, capped at 4096 entries. The plugin only remembers versions to hand back and never stats or refuses locally; its in-memory record is shared by every call and Agent in this process, mirroring that link:

- A `write` or `edit` for an existing path this connection has not read is not refused before the call; the node answers `precondition_failed` with `data.reason: "not_observed"`. A create at an absent path is allowed and guarded `absent`.
- A file that changed since your read answers `precondition_failed` with `data.reason: "stale_version"`; nothing is overwritten. A file that disappeared is the same failure with the same reason.
- A read older than the node's 10-minute window answers `precondition_failed` with `data.reason: "watch_expired"`. Reconnecting to a node starts that link with nothing observed on the node, so a remembered version answers `not_observed`.
- A create that expected an absent path and found one answers `precondition_failed` with `data.reason: "already_exists"`.
- Ordinary observations are shared per node link, not isolated per Agent: on the same link one Agent's ordinary read authorizes another Agent's mutation, and any mutation refreshes the version all callers see. A caller whose own read is older can therefore use another Agent's newer version instead of receiving `stale_version`.
- Program reads do not authorize ordinary writes. A program can use the version of a complete read only within its own Agent and registration. A refused, partial or over-budget read supplies no new write authority.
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
- On `target: "global"`, delete follows the whole-skill unit and Code Mode observation rules described in [The global layer](#the-global-layer): deleting a skill directory is atomic, refuses more than 32 members or any changed/unobserved member before removing anything, and cannot be redirected by deleting its `SKILL.md`.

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

| Code                               | Meaning                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`                   | Malformed target, wrong kind, or no target and no default.                                                                                                                            |
| `target_denied`                    | The target is outside this Agent's permissions.                                                                                                                                       |
| `path_invalid`                     | Shape, traversal, `not_found`, `not_empty`, `too_many_entries`, `illegal_on_target`; also a non-regular presented file.                                                               |
| `precondition_failed`              | `not_observed`, `watch_expired`, `stale_version`, `already_exists`, or a changed presentation; when preflight refuses a patch nothing was written.                                    |
| `edit_no_match` / `edit_ambiguous` | Literal replacement found nothing, or several matches without `replace_all`; patch hunk failures use `data.reason: "patch_hunk_no_match"` or `"patch_hunk_ambiguous"` before writing. |
| `bad_frame`                        | A result path is malformed, a patch input or path is invalid, or a selector mixes coordinate systems or combines image and text tokens.                                               |
| `upstream_error`                   | The node or global provider failed, including `data.reason: "file_changed"` during a read.                                                                                            |
| `gone`                             | Unknown, unauthorized, or expired stored result on `target: "result"` (`data.reason: "result_unavailable"`).                                                                          |
| `timeout` / `cancelled`            | The call's deadline elapsed, or it was cancelled.                                                                                                                                     |

## Limits

- One file per call (or one multi-file `apply_patch` on one target; `present` takes 1–4 existing files on one target). There is no stat tool: `read` is how you learn a path's kind and size.
- The default page is 2000 folded lines at 240 graphemes; an explicit selector is served whole. A page never has a byte budget, and a file far larger than any transport frame is still readable as a small range.
- `write` replaces the whole file; `edit` is a literal replacement, not a regex; `apply_patch` uses the explicit patch grammar above and never rolls back already-committed files.
- `delete` removes one entry, or one tree when `recursive` is true, capped at 10 000 entries.
- Global files are text only; the global target has no image, shell, search, LSP, or job surface. Global single-file writes are capped at 64 KiB; a skill directory is capped at 32 files and whole-skill deletion refuses anything larger before removing a member.
- The `result` target is a read-only resource target, not a filesystem target: it supports listing and page reads only, never image tokens, writes, search, execution, or file observations.
