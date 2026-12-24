# Background jobs

`shell` runs in the foreground by default. Add `"run_in_background": true` and the node starts the command as a job, owns the process from then on, and answers immediately:

```json
{
  "target": "ws:proj",
  "workdir": "src",
  "command": "pnpm dev",
  "run_in_background": true
}
```

```json
{
  "resolved_as": "bash",
  "id": "7-1",
  "workdir": "/home/dev/proj/src"
}
```

The `id` is the node's own physical job-control id: an epoch and counter, written in base36. It is unique on that node, not across nodes; the target travels with a job reference for `wait` and `job_kill`. It is not the stored result's address. The call also issues a trusted read receipt (`execution.stored` for programmatic callers, and `read with read { target: "result", path: "...", selector: ["-200"] }` in the model-facing hint).

A background job is not a resumable shell. It has no command timeout, no stdin, and no session; `job_kill` is how it ends early. `timeout` is optional, and a background start is not sent a command budget whether `timeout` is omitted or supplied: the job runs until it ends or is killed.

## Output is a stored result

A job's output is not a separate stream to poll. The node creates the stored result when it admits the job and appends to it while the command runs, so the output is readable _before_ the command ends. Its trusted result receipt carries the `read` arguments:

- `read({ "target": "result", "path": "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", "selector": ["-200"] })` reads the last 200 lines.
- The same call with `"selector": ["1-300"]` reads the head, and `["100-200", "330-440"]` a union of ranges. A continuation keeps `target` and `path` and changes only `selector`.
- Line numbers are the merged stream's own: one monotonically increasing number per real line across `stdout` and `stderr`. `↳` marks the continuation of a folded long line.
- `raw` in the selector suppresses the `N:` prefix but keeps `↳`.

The result carries `facts`: `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and (for a command) `exit_code`, `signal`, `duration_ms`.

## Listing and killing

The listing's `Target` is a **control address** for `wait` and `job_kill`, not a result address. Jobs are listed once per node, so that target can differ from the one used to start a job. Keep the trusted read receipt returned by `shell`. If you lose it, list this Agent's visible stored results with `read({ target: "result", path: "." })`; do not substitute a `job_ls` target or job id for a result path.

| Tool       | Arguments               | Returns                                                                             |
| ---------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `job_ls`   | `targets?`, `selector?` | Jobs across the named targets, or every permitted target when `targets` is omitted. |
| `job_kill` | `target`, `id`          | What the kill did, and the job after it.                                            |

`job_ls` accepts `targets?: string[]`. Omitting it lists jobs across every permission-visible target; supplying it filters one or more `node:`/`ws:` targets. An explicitly empty list is invalid. Running jobs are included even with redirected or empty output, each row carries its target and id, and a target that cannot answer stays visible as a failure row rather than being silently dropped. Targets are authorized before any node is asked, aliases for one node are queried once, and the selector is applied to the merged document so page boundaries stay stable. The answer is one Markdown table over every target — `Target | Job | Status | Shell | Command | Description | Detail | Bytes | Lines | Exit` — with a `## Failed targets` table after it when some target could not answer. `value` carries the served `jobs`, the `total`, the `page`, and those `failures`. The default page is `folded:1-2000`; `raw` drops the line numbers and an unread page carries `next_selector`.

`job_kill` takes one `target` (`node:` or `ws:`), or omits it to use this Agent's default target, plus one id. Job ids live on the node, so a workspace target is only a way to name that node; the id is for job control, not a stored result address. The receipt states what the call did: a signal that was sent reads `cancellation requested for <id>`, a job that had already ended reads `<id> had already finished; nothing was signalled`. Only an observed terminal state of killed is described as killed; `value.outcome` and `value.job` carry the node's own answer. A killed job keeps its result: the bytes it produced stay readable through its logical result address until the normal lifetimes remove them.

The `global` target is not a job target.

## job_finished

When the command ends, the node writes the result's `end` record and sends a `job_finished` notification. The host delivers one labelled message to the Agent that started the job:

```
[job finished] job 7-1 finished (completed, exit 0, 24188 lines); read: read { target: "result", path: "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", selector: ["-200"] }
```

- The notification is one event per job, never coalesced with another job's. Its read hint uses the same logical result reference as admission and is independent of the job id.
- Every read is visible only to the stable Agent that created the result; losing source-target permission or changing the default target does not hide it from that Agent, while other Agents, including parents, children, and job controllers, cannot read it merely by knowing the job or its result address. Using a different job listing alias does not change the result address. If result registration failed or no confirmed read target is available, the notice still reports the outcome and job id, suggests `read({ target: "result", path: "." })` when allowed, and issues no dead link.
- Delivery follows the Agent's state: a busy Agent receives it as a next-step injection without a second turn, and an idle Agent is woken with a follow-up turn. Advisories belong to the job or the subagent that settled, never to `wait`; any message or advisory interrupts an active `wait`, which then reports the references that were still pending.
- If the notice is lost, `job_ls` still reports the job and its id for control.

## wait

`wait` blocks without polling until a reference settles, a message or advisory arrives, or the wait budget elapses:

```json
{
  "jobs": [{ "target": "ws:proj", "id": "7-1" }],
  "mode": "all",
  "timeout": 30000
}
```

- `jobs` are `{ id, target? }` references on any mix of node and workspace targets; omitting `target` uses this Agent's default target for that item only. Every reference, including one that uses the default, is authorized before waiting starts or duplicates are dropped. `subagents` are ids returned by `subagent`. Both may be combined in one call.
- Jobs are matched internally by node and id, not by the caller's spelling: two aliases that resolve to the same job on one node wait once and keep the first authorized `target` spelling, while the same id on two different nodes remains two references. The default target may change while the wait runs without changing the spelling in its answer.
- At settlement each `ws:` reference is checked again against the current bindings and permissions. It stays `ws:` only while that alias still names the original execution node uniquely and this Agent may use it; otherwise the answer switches to the original `node:` if that target is allowed, or omits `target` and says to rediscover with `ws_ls` then `job_ls`. The outcome, status and id are always kept, so timeout, cancellation and message interruptions are never lost.
- Copy a job reference such as `{"target":"ws:proj","id":"7-1"}` directly into `jobs` or `job_kill`. To read output, copy the trusted read receipt from `shell` or the completion notice and call `read` with `target: "result"`. A node alias that can control a workspace job cannot read its stored bytes, and the job id is not a result path. The `value` rows keep the raw execution `node` alongside any reusable `target` and `id`; `jobs` lists all observations and `pendingJobs` the unfinished subset. A row without `target` is not reusable, and `value.rediscover` repeats the rediscovery instruction when any row is stale.
- `mode: "all"` (default) waits until every reference is terminal; `mode: "any"` returns on the first terminal reference. Failure and cancellation count as terminal.
- `timeout` is optional, defaults to 30000 ms, and is capped at 600000. An explicit invalid value is rejected rather than converted. Timeout, interruption, or cancellation returns the pending references without cancelling the underlying work.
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
- `permissions` is required and fixed at creation. Omitting `allow` means all targets before `deny`, not a copy of the parent's policy. A restricted parent must supply rules narrow enough to pass the subset check. `allow: []` allows none. A `node:<node>` rule covers that node and its workspaces, and `deny` wins over `allow`.
- The child cannot widen its permissions. It may later change only its own default target inside them, and a child's permissions must remain a subset of its parent's.
- Completion produces exactly one `subagent_finished` advisory carrying the complete final answer or failure diagnosis — not only the id. `wait` can block for that id, alone or combined with jobs.

## Lifetime

A job's result remains with its original provider and is read through its logical result address:

| Rule              | Default |
| ----------------- | ------- |
| idle time-to-live | 1 h     |
| absolute lifetime | 24 h    |
| node quota        | 2 GiB   |

The janitor only removes **closed** results (those with an `end` record); a running job's result is never deleted. On startup a provider seals any result left open by a previous process with `incomplete_reason: "node-shutdown"`. Expiry removes the result from future reads and listings; a late notice cannot revive it. Restoring the original identity and binding permits continuation of an unexpired result.
