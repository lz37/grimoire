# Background jobs

`shell` runs in the foreground by default. Add `"run_in_background": true` and the node starts the command as a job, owns the process from then on, and answers immediately:

```json
{
  "node": "dev",
  "workspace": "proj",
  "workdir": "src",
  "command": "pnpm dev",
  "run_in_background": true
}
```

```json
{ "resolved_as": "bash", "id": "7-1", "workdir": "/home/dev/proj/src" }
```

The id is the node's own result name: an epoch and a counter, written in base36. It is not node-qualified — the node travels as its own field, the same way every other call carries it.

A background job is not a resumable shell. It has no command timeout, no stdin, and no session; `job { action: "kill" }` is how it ends early.

## Output is a stored result

A job's output is not a separate stream to poll. The node creates the result when it admits the job and appends to it while the command runs, so the output is readable _before_ the command ends:

- `{ "tool": "result", "args": { "node": "dev", "id": "7-1", "selector": ["-200"] } }` reads the last 200 lines.
- The same call with `"selector": ["1-300"]` reads the head, and `["100-200", "330-440"]` a union of ranges.
- Line numbers are the merged stream's own: one monotonically increasing number per real line across `stdout` and `stderr`. `↳` marks the continuation of a folded long line.
- `raw` in the selector suppresses the `N:` prefix but keeps `↳`.

The result carries `facts`: `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and (for a command) `exit_code`, `signal`, `duration_ms`.

## The two actions

| Action | Arguments                          | Returns                                                                                |
| ------ | ---------------------------------- | -------------------------------------------------------------------------------------- |
| `list` | `node?`, `workspace?`, `selector?` | That node's jobs, oldest first: `<id> (<status>) <kind>: <label> …`; default 64 items. |
| `kill` | `node?`, `id`                      | What the kill did, and the job after it.                                               |

`list` needs a node, from the call or the anchor; without one it is `node_required`. Its selector is an item range and rejects `raw`; a page that leaves jobs unread carries `next_selector`, which the next call passes back unchanged. `kill` takes no selector.

`job_ls` accepts `targets?: string[]`. Omitting it lists jobs across every visible target; supplying it filters one or more targets. Running jobs are included even with redirected or empty output, each row carries its target, and per-target failures are reported rather than silently omitted. Targets are authorized before any node is asked, aliases for one node are queried once, and the selector is applied to the merged rows so page boundaries stay stable.

## job_finished

When the command ends, the node writes the result's `end` record and sends a `job_finished` notification. The host delivers one labelled message to the Agent that started the job:

```
[job finished] job 7-1 finished (exit 0, 24188 lines); read: result { node: "dev", id: "7-1", selector: ["-200"] }
```

- The notification is one event per job, never coalesced with another job's.
- Delivery follows the Agent's state: a busy Agent receives it as a next-step injection without a second turn, and an idle Agent is woken with a follow-up turn. Advisories belong to the job or the subagent that settled, never to `wait`; any message or advisory interrupts an active `wait`, which then reports the references that were still pending.
- Losing it costs nothing: `job { action: "list" }` still reports the job and its id.

## Lifetime

A job's result lives under the node's `streams` directory like any other result:

| Rule              | Default |
| ----------------- | ------- |
| idle time-to-live | 1 h     |
| absolute lifetime | 24 h    |
| node quota        | 2 GiB   |

The janitor only removes **closed** results (those with an `end` record); a running job's file is never deleted. On startup the node seals any result left open by a previous process with `incomplete_reason: "node-shutdown"`.

A killed job keeps its result: the bytes it produced stay readable until the normal lifetimes remove them.
