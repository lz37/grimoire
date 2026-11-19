# Background jobs

`shell` runs in the foreground by default. Add `"run_in_background": true` and the node starts the command as a job, owns the process from then on, and answers immediately:

```json
{
  "target": "ws:proj",
  "workdir": "src",
  "command": "pnpm dev",
  "run_in_background": true,
  "timeout": 120000
}
```

```json
{ "resolved_as": "bash", "id": "7-1", "workdir": "/home/dev/proj/src" }
```

The id is the node's own result name: an epoch and a counter, written in base36. It is unique on that node, not across nodes; the target travels with the job reference.

A background job is not a resumable shell. It has no command timeout, no stdin, and no session; `job_kill` is how it ends early. `timeout` is still required by the `shell` schema, but a background start is not sent a command budget.

## Output is a stored result

A job's output is not a separate stream to poll. The node creates the result when it admits the job and appends to it while the command runs, so the output is readable _before_ the command ends:

- `{ "target": "ws:proj", "id": "7-1", "selector": ["-200"] }` with `result_read` reads the last 200 lines.
- The same call with `"selector": ["1-300"]` reads the head, and `["100-200", "330-440"]` a union of ranges.
- Line numbers are the merged stream's own: one monotonically increasing number per real line across `stdout` and `stderr`. `↳` marks the continuation of a folded long line.
- `raw` in the selector suppresses the `N:` prefix but keeps `↳`.

The result carries `facts`: `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and (for a command) `exit_code`, `signal`, `duration_ms`.

## Listing and killing

| Tool       | Arguments               | Returns                                                                             |
| ---------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `job_ls`   | `targets?`, `selector?` | Jobs across the named targets, or every permitted target when `targets` is omitted. |
| `job_kill` | `target`, `id`          | What the kill did, and the job after it.                                            |

`job_ls` accepts `targets?: string[]`. Omitting it lists jobs across every permission-visible target; supplying it filters one or more `node:`/`ws:` targets. An explicitly empty list is invalid. Running jobs are included even with redirected or empty output, each row carries its target and id, and a target that cannot answer stays visible as a failure row rather than being silently dropped. Targets are authorized before any node is asked, aliases for one node are queried once, and the selector is applied to the merged document so page boundaries stay stable. The answer is one Markdown table over every target — `Target | Job | Status | Shell | Command | Description | Detail | Bytes | Lines | Exit` — with a `## Failed targets` table after it when some target could not answer. `value` carries the served `jobs`, the `total`, the `page`, and those `failures`. The default page is `folded:1-2000`; `raw` drops the line numbers and an unread page carries `next_selector`.

`job_kill` takes one `target` (`node:` or `ws:`), or omits it to use this Agent's default target, plus one id. Job ids live on the node, so a workspace target is only a way to name that node. The receipt states what the call did: a signal that was sent reads `cancellation requested for <id>`, a job that had already ended reads `<id> had already finished; nothing was signalled`. Only an observed terminal state of killed is described as killed; `value.outcome` and `value.job` carry the node's own answer. A killed job keeps its result: the bytes it produced stay readable until the normal lifetimes remove them.

The `global` target is not a job target.

## job_finished

When the command ends, the node writes the result's `end` record and sends a `job_finished` notification. The host delivers one labelled message to the Agent that started the job:

```
[job finished] job 7-1 finished (exit 0, 24188 lines); read: result_read { target: "ws:proj", id: "7-1", selector: ["-200"] }
```

- The notification is one event per job, never coalesced with another job's.
- Delivery follows the Agent's state: a busy Agent receives it as a next-step injection without a second turn, and an idle Agent is woken with a follow-up turn. Advisories belong to the job or the subagent that settled, never to `wait`; any message or advisory interrupts an active `wait`, which then reports the references that were still pending.
- Losing it costs nothing: `job_ls` still reports the job and its id.

## wait

`wait` blocks without polling until a reference settles, a message or advisory arrives, or the wait budget elapses:

```json
{
  "jobs": [{ "target": "ws:proj", "id": "7-1" }],
  "mode": "all",
  "timeout": 30000
}
```

- `jobs` are `{ id, target? }` references on any mix of node and workspace targets; `subagents` are ids returned by `subagent`. Both may be combined in one call.
- `mode: "all"` (default) waits until every reference is terminal; `mode: "any"` returns on the first terminal reference. Failure and cancellation count as terminal.
- `timeout` defaults to 30000 ms and is capped at 600000. Timeout, interruption, or cancellation returns the pending references without cancelling the underlying work.
- `wait` owns no advisory and never releases or forwards a job's completion message.

## subagent

`subagent` starts one managed child and answers its activation id immediately:

```json
{
  "description": "audit parser tests",
  "prompt": "Run the parser test suite and report the failing cases with file and line.",
  "default_target": "ws:proj",
  "permissions": { "allow": ["node:dev"] }
}
```

- `description` is a short 3–5 word summary; `prompt` is the child's complete task, because the child does not see this conversation.
- `default_target` is optional and is never inherited from the parent. Omitting it starts the child with no default target.
- `permissions` is required and closed at creation. `allow` lists the permitted `global`/`node:<node>`/`ws:<workspace>` scopes; omitting it allows every target the parent itself may use before `deny`, and `[]` allows none. `deny` is applied after `allow`, and denying a node also forbids all of its workspaces. A node entry covers that node and its workspaces.
- The child cannot widen its permissions. It may later change only its own default target inside them, and a child's permissions must remain a subset of its parent's.
- Completion produces exactly one `subagent_finished` advisory carrying the complete final answer or failure diagnosis — not only the id. `wait` can block for that id, alone or combined with jobs.

## Lifetime

A job's result lives under the node's `streams` directory like any other result:

| Rule              | Default |
| ----------------- | ------- |
| idle time-to-live | 1 h     |
| absolute lifetime | 24 h    |
| node quota        | 2 GiB   |

The janitor only removes **closed** results (those with an `end` record); a running job's file is never deleted. On startup the node seals any result left open by a previous process with `incomplete_reason: "node-shutdown"`.
