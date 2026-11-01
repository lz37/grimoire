# Nodes

A node is one machine running an agent that connected to this dsh. Its name is the address you write; its `node_id` is identity metadata only.

## list

`res://node` — every registered node, online or not.
`res://node/<name-glob>` — nodes whose name matches; `*` is any run, `?` is one character.
`res://node/<name>/meta` — exactly one node.

```json
{ "action": "list", "path": "res://node" }
```

```json
{ "action": "list", "path": "res://node/win-*" }
```

```json
{ "action": "list", "path": "res://node/alpha/meta" }
```

Result:

```json
{
  "action": "list",
  "path": "res://node",
  "total": 2,
  "nodes": [
    {
      "node_id": "0192f0...",
      "name": "alpha",
      "os": "linux",
      "arch": "x86_64",
      "status": "online",
      "capabilities": ["fs", "image", "job", "lsp", "search", "shell", "workspace"],
      "shells": { "bash": { "available": true }, "pwsh": { "available": false } },
      "last_seen": "2026-10-29T09:12:44Z"
    }
  ]
}
```

`list` is registry-only: it contacts no node and works with every node offline. `last_seen` is the last time a frame from that node arrived.

## status

`res://node/<exact-name>/status` pings the node and answers only after it replies.

```json
{ "action": "status", "path": "res://node/alpha/status" }
```

Result:

```json
{
  "action": "status",
  "path": "res://node/alpha/status",
  "node": { "name": "alpha", "status": "online", "...": "..." }
}
```

Use `status` when a recent `list` said `online` but a file or shell call failed: `list` reads a registry, `status` proves liveness. A wildcard in a `status` path is refused. The ping deadline is 5 seconds.

## Choosing a node

- `meta` and `status` differ: `meta` is a snapshot, `status` is a round trip.
- `shells` tells you whether to call `bash` or `pwsh`; the wrong one fails with `shell_unavailable`.
- `capabilities` tells you which method families the node serves. Treat a missing capability as "do not call it". `job` gates `shell.start` and `job_*`; `image` gates `read_image` / `fs.image`; a node without them still serves text `fs` and foreground shell calls.

## Common errors

| Code           | Meaning                                                      |
| -------------- | ------------------------------------------------------------ |
| `node_unknown` | no node is registered under that name                        |
| `node_offline` | registered, but not currently connected                      |
| `path_invalid` | the `path` is not one of the accepted shapes for that action |
| `timeout`      | the ping did not answer in time                              |

A name that was renamed in dsh configuration is simply gone: the old name answers `node_unknown` or `node_offline` until the node reconnects under its new name. Re-run `list` instead of retrying the old address.

## Limits

- Name globs must be legal names plus `*` and `?`; `.` and `..` are not globs.
- `res://node` and `res://node/<name>/meta` are the only listing shapes. There is no deep path below a node.
- Every operation that executes on a node (remote filesystem `read`, `read_image`, `write`, `edit`, `bash`, `pwsh`, `job_*`, `glob`, `grep`, `lsp`, workspace actions, `res search`) requires that node to be `online`. Embedded `res://docs` reads do not execute on a node and work while every node is offline.
