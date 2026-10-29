# Search

Three entry points: `glob` and `grep` walk **one concrete root on one node**; `res search` fans the same two forms out over **an explicit scope of roots**.

Use `glob`/`grep` when you already know the node and directory. Use `res search` only when you genuinely need several roots or several machines in one answer.

## glob

| Field     | Notes                                                            |
| --------- | ---------------------------------------------------------------- |
| `pattern` | required; glob over the root-relative `/`-separated path         |
| `path`    | required; one concrete root, no wildcards                        |
| `limit`   | default 50, maximum 1000; a larger value is refused, not clamped |

A pattern with no `/` matches the basename at any depth, so `*.ts` searches the whole tree; `src/**/*.ts` does not.

```json
{ "pattern": "**/*.ts", "path": "res://fs/alpha/ws/web/src" }
```

```json
{ "pattern": "*.toml", "path": "res://fs/alpha/ws/web", "limit": 200 }
```

Result: `root` (the node's absolute root), `paths` (absolute on the node, in the node's order), `truncated`, `resource` (the address you wrote), and `workspace` when the node tied the root to one.

## grep

| Field         | Notes                                                      |
| ------------- | ---------------------------------------------------------- |
| `pattern`     | required; regular expression matched one line at a time    |
| `path`        | required; one concrete file or directory, no wildcards     |
| `include`     | one glob over root-relative paths; not a list, no negation |
| `ignore_case` | Unicode simple case folding; default false                 |
| `limit`       | matching lines; default 50, maximum 1000                   |

```json
{ "pattern": "TODO\\([^)]*\\)", "path": "res://fs/alpha/ws/web", "include": "**/*.{ts,tsx}" }
```

Result: `matches` (`[{path, lineNumber, line}]`, rendered grouped by file), `truncated`, `resource`, and `workspace` when known.

### Wildcards in `path` are refused

`{"pattern": "*.ts", "path": "res://fs/alpha/ws/web/src/*"}` fails with `scope_invalid`. Fanning out across roots is `res search`'s job; silently narrowing or expanding there would search something you did not ask for.

## res search

```json
{
  "action": "search",
  "kind": "grep",
  "scope": "res://fs/*/ws/*/src",
  "pattern": "deprecated_api",
  "include": "**/*.{ts,tsx}",
  "mode": "matches"
}
```

```json
{
  "action": "search",
  "kind": "glob",
  "scope": ["res://fs/alpha/ws/web", "res://fs/beta/ws/api"],
  "pattern": "**/package.json",
  "mode": "count"
}
```

| Field         | Notes                                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| `scope`       | required; one address or an array of them                                      |
| `pattern`     | required; glob or per-line regex, per `kind`                                   |
| `kind`        | `glob` or `grep`; default `grep`                                               |
| `mode`        | `matches` (merged) or `count` (one count per root); default `matches`          |
| `include`     | `grep` only; one root-relative file glob                                       |
| `ignore_case` | `grep` only; default false                                                     |
| `limit`       | tightens the **distinct-machine cap**; it can only lower the configured budget |

### Scope syntax

```text
res://fs/<node>/ws/<workspace>[/<path>]
res://fs/<node>/abs/<path>
```

Only the node and workspace segments may contain `*` or `?`. The path tail is literal, and an `abs` root is a whole target path whose node segment must be exact. Duplicates collapse by `(node, workspace, path)`, and roots are searched in a deterministic order.

### Result

```json
{
  "action": "search",
  "kind": "grep",
  "mode": "matches",
  "matches": [
    {
      "node": "alpha",
      "workspace": "web",
      "path": "/home/dev/web/src/a.ts",
      "line": 42,
      "text": "old deprecated_api()"
    }
  ],
  "skipped": [
    {
      "node": "beta",
      "workspace": "api",
      "path": ".",
      "code": "node_offline",
      "message": "node beta is offline"
    }
  ],
  "partial": true,
  "coverage": { "limit": 3, "machines": 2, "roots": 3, "skipped": 1, "truncated": false }
}
```

In `count` mode you get `counts` (`[{node, workspace?, path, count, truncated}]`) instead of `matches`. Before concluding anything is absent, check `partial`, `skipped`, and `coverage.truncated`; in `count` mode also check every count row's `truncated`. One root failing never discards another root's answer, and a truncated answer can still have `partial: false`.

## Budgets

The machine budget is the smallest of the configured `maxMachines`, a configured fraction of currently online machines, and your `limit`. A workspace wildcard additionally expands up to `maxRootsPerMachine` roots per node. Offline nodes are still expanded — they show up under `skipped` rather than being hidden.

Over budget fails before any request is sent: `scope_too_broad`. Narrow the node glob, name roots explicitly, or raise the setting.

## Common errors

| Code              | Meaning                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------- |
| `scope_invalid`   | wildcard in a forbidden segment, `..`, `//`, a non-`res://fs` address, or a malformed name   |
| `scope_empty`     | the scope expanded to no root at all, including an exactly named node that is not registered |
| `scope_too_broad` | the machine or per-node root budget was exceeded                                             |
| `bad_frame`       | missing or unusable `pattern`, empty `include`, or `limit` out of range                      |
| `node_offline`    | per-root, reported under `skipped` during a fan-out; fatal for `glob`/`grep`                 |
| `timeout`         | `glob`/`grep` have a 30-second deadline; a fan-out marks unfinished roots skipped            |

## Limits

- `glob` returns paths only; there is no file size, mtime, or kind filter.
- `grep` reads text files, one line at a time; a match is one line, not a context block.
- `res search` merges and orders results by node, then workspace, then path, then line number. It does not deduplicate a file reached through two roots.
- Nothing is searched locally, and searching starts no workspace, language server, or MCP server.
