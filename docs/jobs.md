# Background jobs

`shell`, `code_mode`, and `transfer` each run in the foreground by default. A job means the same work continues under one of two ownership models:

- A `shell` job belongs to the node. Its execution follows the command process tree on that node, and its control reference is `{target, id}` with a node-local job id.
- A `code_mode` or `transfer` job belongs to the controller. Its execution stays on the host (a Code Mode Kernel or a controller-coordinated copy), and its control reference is `{id}` with an opaque id such as `ctl:<uuid>` that never matches a node job id.

A foreground run that finishes in time returns its normal result and creates no job and no completion notice. Work becomes a job in exactly these ways:

1. **Explicit background** — `run_in_background: true` starts an independent job immediately and returns its reference. A background `shell` has no command budget whether `timeout_ms` is omitted or supplied; explicit background `code_mode` still uses `timeout_ms` (host default and cap) and explicit background `transfer` still uses `timeout_ms` (default `600000`, maximum `86400000`).
2. **Foreground handoff** — a running foreground call whose `wait_ms` expires (default `30000`) is handed off in place without replay or resetting its hard `timeout_ms`. `shell` keeps its shell slot while the handed-off command runs; `code_mode` keeps its persistent Kernel and queues later calls behind the handed-off round; `transfer` keeps its total transfer deadline. `wait_ms` is ignored for explicit background calls.

A background `shell` is not a resumable shell: it has no stdin and no interactive session, and `job_kill` is how it ends early. `fresh` governs foreground shell state only and has no effect on a job.

## References and output

Copy the returned reference exactly:

```json
{ "target": "ws:proj", "id": "7-1" }
```

```json
{ "id": "ctl:8f2c9a1e-..." }
```

The node job `id` is that node's own physical job-control id, unique on the node rather than across nodes; it is not a stored result address. The controller id is issued by the host and is disjoint from node ids. An unknown or expired controller reference never falls back to a node lookup. A controller job reference has no `target` and does not depend on this Agent's default target.

Output is separate from control:

- A `shell` job's output is a node stored result created when the job is admitted and appended while it runs, so it is readable before the job ends.
- A `code_mode` job's small result appears inline in its completion notice and job detail; a large script output becomes a controller stored result, and large inner results already produced by `shell`, MCP, or LSP also stay stored even if the script later throws.
- A `transfer` job stores only its statistics and diagnostics (receipt, conflicts, skipped items, per-entry details when large), never file bodies. Large reports are read through `read` with `target: "result"` using the trusted read receipt printed in the result or notice.

When a result is stored, the tool result, background acknowledgement, or completion notice carries a trusted read receipt (`execution.stored` for programmatic callers, and `read with read { target: "result", path: "...", selector: ["-200"] }` in model-facing hints). Read output with:

```json
{ "target": "result", "path": "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", "selector": ["-200"] }
```

`job_ls`, `job_kill`, and `wait` control work; none grants access to stored bytes. Only the stable Agent that created a result can read it, and a job id never substitutes for a result path.

A `shell` job's stored result carries `facts`: `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and, for a command, `exit_code`, `signal`, `duration_ms`. Line numbers are the merged stream's own: any channel's newline ends one real line, and `↳` marks the continuation of a folded long line. `raw` drops the `N:` prefix but keeps `↳`.

## Listing and killing

| Tool       | Arguments                  | Returns                                                                        |
| ---------- | -------------------------- | ------------------------------------------------------------------------------ |
| `job_ls`   | `targets?`, `selector?`    | Visible jobs across the named targets, or every permitted target when omitted. |
| `job_kill` | `target?`, `id`, `reason?` | What the cancellation request did, and the job after it.                       |

`job_ls` accepts `targets?: string[]` of `node:`/`ws:` targets; an omitted list includes all permission-visible targets and controller jobs owned by this Agent, while an explicitly empty list is invalid. Controller jobs appear without a target and with their `kind` (`code_mode` or `transfer`), description, status, and progress facts; when `targets` is supplied, a `transfer` controller job appears only when a pinned endpoint origin overlaps one of those targets, and a pure Code Mode job appears only when `targets` is omitted. The table header is `| Target | Job | Status | Kind | Command | Description | Detail | Bytes | Lines | Exit |`; controller rows leave `Target` blank, and `## Failed targets` follows when some target could not answer. Running jobs are included even with empty output. A target that cannot answer remains visible as a failure row rather than disappearing. Targets are authorized before any node is asked, aliases for one node are queried once, and the selector pages one merged document with a stable global coordinate. The response also carries `jobs` (the visible rows on this page) and `failures[]` for failed targets.

`job_kill` takes one `id` and optional `reason`. For a node job, `target` selects the node or workspace (`node:`/`ws:`), or is omitted to use this Agent's default target for that item; a workspace target is only a way to name the node. `reason` is passed to the execution owner and recorded with the job. For a controller job (`ctl:` id), pass only `id`; supplying `target` is rejected. The receipt distinguishes a request that was sent (`cancellation-requested`) from a job that had already ended (`already-finished`); only an observed terminal state of killed is described as killed. Repeated cancellation is idempotent. A killed job keeps its result until normal lifetimes remove it, and cancelling a wait does not kill the job.

The `global` target is not a job target. A node job reference `{target,id}` and a stored result address `{target:"result",path}` are distinct and neither grants the other.

## job_finished

When a job reaches a terminal state and its result has been sealed, the owner produces exactly one `job_finished` advisory for the Agent that started it. Inline foreground completions produce none, and a job that finishes while being handed off produces one notice, not two. A node notice names the job and its trusted result read receipt; a controller notice carries the kind and reference and the result/read hint when one exists:

```text
[job finished] job 7-1 finished (completed, exit 0, 24188 lines); read: read { target: "result", path: "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", selector: ["-200"] }
```

- A notification is one event per job, never coalesced with another job's. Its read hint uses the same logical result reference as admission and is independent of the job id. `code_mode` and `transfer` controller jobs use the same once-only completion path with their `ctl:` reference.
- Every read is visible only to the stable Agent that created the result; losing source-target permission or changing model, default target, or job listing alias does not hide it from that Agent. Other Agents, including parents, children, and job controllers, cannot read it merely by knowing the job or its result address. If result registration failed or no confirmed read target is available, the notice still reports the outcome and job id, suggests `read({ target: "result", path: "." })` when allowed, and issues no dead link.
- Delivery follows the Agent's state: a busy Agent receives it as a next-step injection without a second turn, and an idle Agent is woken with a follow-up turn. Advisories belong to the job or the subagent that settled, never to `wait`; any message or advisory interrupts an active `wait`, which then reports the references that were still pending.
- If the notice is lost, `job_ls` still reports the job and its reference for control. A late notice cannot revive an expired result.

## wait

`wait` blocks without polling until a reference settles, a message or advisory arrives, or the wait budget elapses:

```json
{
  "jobs": [{ "target": "ws:proj", "id": "7-1" }, { "id": "ctl:8f2c9a1e-..." }],
  "subagents": ["<activation_id>"],
  "mode": "all",
  "timeout_ms": 30000
}
```

- `jobs` holds `{target?, id}` node references and `{id}` controller references, mixed freely; omitting `target` on a node reference uses this Agent's default target for that item only. Every reference, including one that uses the default, is authorized before waiting starts or duplicates are dropped. `subagents` are activation ids returned by `subagent`/`subagent_fork` (not agent names). Both arrays may be combined; at least one reference is required.
- Jobs are matched internally by node and id, or by controller id, not by the caller's spelling: two aliases that resolve to the same node job wait once and keep the first authorized `target` spelling, while the same id on two different nodes remains two references. The default target may change while the wait runs without changing the spelling in its answer.
- At settlement each `ws:` reference is checked again against the current bindings and permissions. It stays `ws:` only while that alias still names the original execution node uniquely and this Agent may use it; otherwise the answer switches to the original `node:` if that target is allowed, or omits `target` and says to rediscover with `ws_ls` then `job_ls`. Controller rows keep their `{id}` without a target. The outcome, status and id are always kept, so timeout, cancellation and message interruptions are never lost.
- `mode: "all"` (default) waits until every reference is terminal; `mode: "any"` returns on the first terminal reference. Failure and cancellation count as terminal.
- `timeout_ms` is optional, defaults to `30000` ms, and is capped at `600000`. An explicit invalid value is rejected rather than converted. Timeout, interruption, or cancellation returns the pending references without cancelling the underlying work.
- Stopping a wait — by its own `timeout_ms`, a message, or cancellation — never cancels a job or subagent. `wait` owns no advisory and never releases or forwards a completion message.

## subagent

`subagent` starts a managed child with its own permissions and returns immediately:

```json
{
  "name": "parser-audit",
  "description": "audit parser tests",
  "prompt": "Run the parser test suite and report the failing cases with file and line.",
  "default_target": "ws:proj",
  "permissions": { "allow": ["node:dev"] },
  "provider": "openai",
  "model": "gpt-5",
  "reasoning_effort": "high"
}
```

```json
{ "name": "parser-audit", "activation_id": "..." }
```

- `description` is a short 3–5 word summary; `prompt` is the child's complete task, because an ordinary child does not see this conversation.
- `name` is optional and must be unique among siblings: 1–32 characters, starting with a lowercase letter, then lowercase letters, digits, or hyphens. `lead` is reserved. Omitting it auto-assigns `agent-1`, `agent-2`, and so on. Reusing a name later never takes over an earlier activation.
- `provider` and `model` must be supplied together; `reasoning_effort` requires both. Use the visible `list_subagent_models` tool, when present, to discover authorized routes; an unavailable route is refused rather than silently changed.
- `default_target` is optional and never inherited from the parent. Omitting it starts the child with no default target. It must be inside the child's `permissions`.
- `permissions` is required and fixed at creation. Omitting `allow` means all targets before `deny`, not a copy of the parent's policy. A restricted parent must supply rules narrow enough to pass the subset check. `allow: []` allows none. A `node:<node>` rule covers that node and its workspaces, and `deny` wins over `allow`.
- The child does not inherit the parent's conversation, default target, or permissions. It cannot widen its permissions; it may later change only its own default target inside them.
- The returned `name` is the canonical name for `list_agents` and `send_message`; `activation_id` is the value for `wait`. Completion produces exactly one `subagent_finished` advisory carrying the complete final answer or failure diagnosis — not only the id. Authorization, identity, and cleanup are registered before the child's first call; failed, cancelled, or terminal activations are cleaned up while a new activation with the same name remains distinct.

`subagent_fork` shares this parent's conversation through the last completed step, including earlier tool results; the current step's new requirements belong in `prompt`. The child inherits no target permissions or default target, so `permissions` and `default_target` are explicit again. A Fork is admitted only when the child's effective target permissions equal the parent's and the completed history is provably shareable under current authority; a lower-authority delegation must use `subagent`. It never copies the in-flight call, credentials, Kernel or Shell state, Job ownership, Result access, or pending approvals, and it never silently falls back to an empty-history child when sharing cannot be proven.

## Lifetime

A node job's result remains with its original provider and is read through its logical result address:

| Rule              | Default |
| ----------------- | ------- |
| idle time-to-live | 1 h     |
| absolute lifetime | 24 h    |
| node quota        | 2 GiB   |

The janitor only removes **closed** results (those with an `end` record); a running job's result is never deleted. On startup a provider seals any result left open by a previous process with `incomplete_reason: "node-shutdown"`. Expiry removes the result from future reads and listings; a late notice cannot revive it. Restoring the original identity and binding permits continuation of an unexpired result.

Controller jobs and their results are owned by the live Agent incarnation. A controller exit or Agent disposal stops its controller jobs and clears their visible entries; it does not claim to resume arbitrary JavaScript or restart a transfer. Node jobs already accepted by a node keep running independently of a lost host connection, and a stale command bridge is not reused after its authority ends.
