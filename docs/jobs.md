# Background jobs

`shell` runs in the foreground by default. Add `"run_in_background": true` to start the command as a job and return immediately; the node owns the process and its output from then on. The rest of the call is the same as a foreground one: the optional `shell` argument selects the family, and the node resolves it from its OS when you omit it (`res://docs/shell`).

```json
{
  "description": "Start the dev server",
  "command": "pnpm dev",
  "workdir": "res://fs/alpha/ws/web",
  "run_in_background": true
}
```

```json
{
  "kind": "background",
  "jobId": "dev:bash-0123456789abcdef",
  "cwd": "/home/dev/proj",
  "resolved_as": "bash"
}
```

`resolved_as` is the family the node actually used, reported the same way as in a foreground result. The job's `kind` carries that value from then on, so a job started without `shell` still tells you whether `bash` or `pwsh` is interpreting it.

A model-visible job id is `<node-alias>:<weaved-job-id>`, for example `dev:bash-0123456789abcdef`. The left side is the node's configured alias; the right side is the id the node generated, which starts with the family it resolved (`bash-` or `pwsh-`) followed by 16 lowercase hex digits. The node RPC only sees the raw right side; dsh adds the prefix when returning a job and strips it before every call. That is why the id survives a dsh restart: the alias resolves the node, and no in-process routing table is needed.

Three tools manage that job. They take these public `job_id` values, not `res://` paths, and the single `shell` tool changed nothing about them: no shell family is passed to `job_output` or `job_kill`, because the family is already fixed on the job.

| Tool         | Arguments                                        | Returns               |
| ------------ | ------------------------------------------------ | --------------------- |
| `job_list`   | none                                             | an array of `JobInfo` |
| `job_output` | `job_id`, optional `wait`, optional `timeout_ms` | `{ text, job }`       |
| `job_kill`   | `job_id`, optional `reason`                      | `{ outcome, job }`    |

`JobInfo` uses the host's camelCase fields:

```json
{
  "id": "dev:bash-0123456789abcdef",
  "kind": "bash",
  "label": "pnpm dev",
  "status": "running",
  "startedAt": 1761800000000
}
```

`kind` is `bash` or `pwsh`, the family the node resolved when the job started — the same value the `shell` result reported as `resolved_as`. The node's raw job id begins with it too (see below). `label` is the command text exactly as you passed it; the node does not rewrite it, and it is not a unique key. `detail` may carry a progress note or the reason the job ended. Times are Unix epoch milliseconds; `finishedAt` is absent until the job ends.

## Statuses

| Status      | Meaning                                                                      |
| ----------- | ---------------------------------------------------------------------------- |
| `running`   | the process group is alive                                                   |
| `stopping`  | termination was requested, or the leader exited and pipes are still draining |
| `completed` | the process exited 0                                                         |
| `failed`    | non-zero exit, spawn failure, or another runtime failure                     |
| `killed`    | `job_kill` terminated it                                                     |

A kill request first moves a `running` job to `stopping`; the final snapshot becomes `killed` after the process group is reclaimed. The `job` returned by `job_kill` may still be `stopping`; `killed` appears on a later `job_output` or `job_list`. A killed job's `detail` reads `killed: <reason>` when a reason was supplied, otherwise `killed by request`; a natural non-zero exit gives `failed` with `exit code N` or the ending signal.

## Reading output

```json
{ "job_id": "dev:bash-0123456789abcdef", "wait": true, "timeout_ms": 120000 }
```

```json
{
  "text": "VITE ready in 412 ms\n",
  "job": { "id": "dev:bash-0123456789abcdef", "status": "running", "...": "..." }
}
```

- Each Agent has its own cursor per job. `job_output` returns only output after that cursor and advances it on success; you do not pass a sequence number.
- stdout and stderr share one ordered sequence, so the node reads them in arrival order. The rendered `text` writes stdout in that order, then appends one `[stderr]` section when stderr produced anything; it is not a byte-for-byte concatenation of interleaved pipes.
- When earlier unread output was evicted, the rendered text ends with `[some output was dropped by the node before this read]`.
- `wait` defaults to `false`: return what is available now. With `wait: true`, the call waits up to `timeout_ms` (default 30000) for the job to reach a terminal status, then returns everything retained after the cursor. A larger budget is capped at 600000. If the job is still running at the timeout, it returns the current output with a `running` job. A wait timeout does not kill the job and is not an error; call again to keep waiting.
- The rendered answer appends a `[status: ...]` line after the output; use it, not the presence of text, to tell a finished job from a quiet one. With no delta it renders `(no new output)` before that status line.
- An empty `text` with a `running` job means the job produced no retained output before the answer, not that the process is idle or finished.
- Output is cached per job, up to 1 MiB. When the cache is full the node drops the oldest chunks. If unread output was dropped, the next `text` starts at the oldest retained chunk and the skipped output is not recoverable; keep polling long-running jobs.

## Listing and stopping

```json
{}
```

`job_list` asks every currently online node, prefixes each returned id with that node's alias, and returns the combined array sorted by start time and then by public id. Offline nodes are skipped. If any online node fails, the entire list fails instead of hiding that node's jobs.

```json
[
  {
    "id": "dev:bash-0123456789abcdef",
    "kind": "bash",
    "label": "pnpm dev",
    "status": "running",
    "startedAt": 1761800000000
  }
]
```

```json
{ "job_id": "dev:bash-0123456789abcdef", "reason": "dev server no longer needed" }
```

```json
{
  "outcome": "cancellation-requested",
  "job": { "id": "dev:bash-0123456789abcdef", "status": "stopping", "...": "..." }
}
```

`outcome` is `cancellation-requested` for a running or already-stopping job, and `already-finished` for a terminal one. Repeating a kill on a stopping job is safe: it stays `cancellation-requested`.

## Lifetime and sharing

- Jobs live in the node agent's process. A dropped dsh connection does not stop them.
- A dsh process restart does not stop them either, and the public id carries the node alias, so `dev:bash-...` still resolves after restart without any in-memory routing table.
- The node agent restart loses every job. An old id then fails with `gone` (`job_unknown`); there is no cross-restart recovery.
- If the alias is now bound to a different node identity (identity replacement), the public id resolves to the new node, which does not hold the old raw id; it fails as `gone`.
- A direct `job_output` or `job_kill` for a node that is currently offline fails with `node_offline`. An alias that is no longer registered fails with `node_unknown`.
- Jobs are scoped to the node, not to an Agent. Any Agent connected to the same node can list, read, or kill any job. Use labels and ids to avoid stepping on another Agent's work.
- The node retains at most 64 jobs. Creating one when full evicts the oldest terminal job. If every retained job is `running` or `stopping`, the start fails with `overloaded` (`job_capacity`).
- There are no completion notifications. A finished job is not appended to your context and does not interrupt the turn; poll `job_output` or `job_list` when you need it.
- `job_kill` and a graceful node shutdown terminate the process group. On Windows, full subtree reclamation still depends on the host's Job Object support.

## Common errors

| Code                                                      | Meaning                                                                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `gone`                                                    | the node no longer holds that raw id (`job_unknown`), including after its restart or an alias identity replacement                        |
| `overloaded`                                              | 64 retained jobs are all running or stopping (`job_capacity`), or a snapshot exceeds the 2 MiB + 64 KiB wire limit (`response_too_large`) |
| `bad_frame`                                               | unusable `timeout_ms`, a cursor ahead of retained output, or a job id without `<alias>:`/raw parts                                        |
| `node_unknown` / `node_offline` / `timeout` / `cancelled` | see `res://docs/nodes`                                                                                                                    |

## Rules that bite

- Use background jobs for servers and long builds. A foreground call is still bounded by `timeout_ms` and by its request deadline.
- `timeout_ms` has no effect on a background call: it is not sent to the node. Stop the job with `job_kill` instead.
- Do not start a detached process with `nohup` or shell redirection just to avoid jobs: the job tools are the supported handle, and the node reclaims the process group on kill.
- Cancelling the `shell.start` call only cancels spawning. It does not kill the job that was already registered.
