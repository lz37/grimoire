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
{ "resolved_as": "bash", "job_id": "dev:bash-3f9a1c4e7b2d8056", "workdir": "/home/dev/proj/src" }
```

The public `job_id` has the form `<node>:<job>`: the left side routes the call and the right side is the id the node generated — the family it resolved, a dash, and 16 lowercase hex characters. Pass the whole value back verbatim. `job_output` and `job_kill` take no `node`, because the id already names one.

A background job is not a resumable shell. It has no command timeout, no stdin, and no session; `job_kill` is how it ends early.

## The three tools

| Tool         | Arguments                             | Returns                                  |
| ------------ | ------------------------------------- | ---------------------------------------- |
| `job_output` | `job_id`, `from_seq?`, `limit_bytes?` | The job's state plus a window of chunks. |
| `job_list`   | `node?`, `workspace?`                 | That node's jobs, oldest first.          |
| `job_kill`   | `job_id`                              | What the kill did, and the job after it. |

`job_list` needs a node, from the call or the anchor; without one it is `node_required`.

## job_output

```json
{ "job_id": "dev:bash-3f9a1c4e7b2d8056" }
```

```json
{
  "job": {
    "id": "dev:bash-3f9a1c4e7b2d8056",
    "kind": "bash",
    "label": "pnpm dev",
    "status": "running",
    "started_at": 1762300000000
  },
  "chunks": [
    { "seq": 0, "channel": "stdout", "text": "ready\n" },
    { "seq": 1, "channel": "stderr", "text": "warn: …\n" }
  ],
  "next_seq": 2,
  "lossy": false
}
```

- Output is numbered by **one sequence over both pipes**, in the order the node read it, so `stdout` and `stderr` interleave as they happened. `channel` is `stdout` or `stderr`.
- `from_seq` is the cursor: absent means `0`, and the value to pass next time is the previous answer's `next_seq`. You never compute a sequence yourself.
- `limit_bytes` bounds the text this call returns, between 16384 and 262144 bytes; omitted means 65536. A value outside that range is a broken frame.
- `lossy` says this answer is missing something: the job dropped older chunks to stay bounded, the cursor was behind what is still retained, or bytes were not decodable as UTF-8. A lossy answer can still have `chunks`; it never silently pretends to be complete.
- A cursor past everything the job produced is a broken frame carrying `from_seq` and `next_seq` in `error.data`.

## job_list

```json
{ "node": "dev" }
```

```json
{
  "jobs": [
    {
      "id": "dev:bash-0000000000000001",
      "kind": "bash",
      "label": "pnpm dev",
      "status": "running",
      "started_at": 1762300000000
    },
    {
      "id": "dev:pwsh-0000000000000002",
      "kind": "pwsh",
      "label": "dotnet watch",
      "status": "failed",
      "detail": "exit code 1",
      "started_at": 1762290000000,
      "finished_at": 1762290600000
    }
  ]
}
```

Jobs are listed oldest admission first. `kind` is the shell family the node resolved, the same value the `shell` acknowledgement reported as `resolved_as`. `label` is the command text as given; it is not a unique key. `detail` is human-readable text about how a job ended, never machine-parsed. Times are Unix epoch milliseconds, and `finished_at` is absent until the job settles.

## job_kill

```json
{ "job_id": "dev:bash-3f9a1c4e7b2d8056" }
```

```json
{
  "outcome": "cancellation-requested",
  "job": {
    "id": "dev:bash-3f9a1c4e7b2d8056",
    "kind": "bash",
    "label": "pnpm dev",
    "status": "stopping",
    "started_at": 1762300000000
  }
}
```

- `outcome` is `cancellation-requested` for a running or already-stopping job, and `already-finished` for a terminal one.
- A kill first moves a running job to `stopping`; the terminal snapshot becomes `killed` once the process group is reclaimed. The `job` in the answer may still say `stopping`; `killed` appears on a later `job_output` or `job_list`.
- Repeating a kill on a stopping job is safe and stays `cancellation-requested`.
- A job's `detail` reads `killed: <reason>` when a reason was supplied, otherwise `killed by request`. A natural non-zero exit gives `failed` with `exit code N` or the ending signal.

## Statuses

| Status      | Meaning                                                                |
| ----------- | ---------------------------------------------------------------------- |
| `running`   | The process group is alive and producing output.                       |
| `stopping`  | A kill was requested; the group is being stopped or its pipes drained. |
| `completed` | The command exited with status 0 on its own.                           |
| `killed`    | The command ended because it was killed.                               |
| `failed`    | It exited non-zero, ended on a signal, or could not be spawned.        |

## Lifetime and sharing

- Jobs live in the node's weaved process. A dropped dsh connection or a dsh restart does not stop them; the ids resolve to the node again.
- A weaved restart erases every job. An old id answers `gone` with `data.reason: "job_unknown"`.
- Jobs are shared by all Agents on a node, not scoped to the Agent that started one. Output is what the job produced, and cursors are per call, so two readers do not consume each other's position.
- There is no completion notification and no follow-up event. Poll `job_output` (advancing `from_seq`) or `job_list`.

## Budgets

- A node retains at most 64 jobs. Starting one more is `overloaded` with `data.reason: "job_capacity"` and `data.max_jobs`.
- Each job keeps 1 MiB of output; older chunks are dropped and reported through `lossy`.
- One `job_output` answer carries at most 256 KiB of text, in chunks of at most 16 KiB.
- A `job_output` call has its own transport deadline; a slow job is not a slow call.

## Common errors

| Code                            | Meaning                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `node_unknown` / `node_offline` | The node in the id, or named by `job_list`, is not reachable.                 |
| `node_required`                 | `job_list` named no node and the anchor has none.                             |
| `gone`                          | The node no longer holds that job, including after a weaved restart.          |
| `overloaded`                    | The node already retains the maximum number of jobs.                          |
| `bad_frame`                     | The cursor is past the job's next sequence, or `limit_bytes` is out of range. |
| `timeout` / `cancelled`         | The call's deadline elapsed, or it was cancelled.                             |

## Limits

- No stdin: a job is a command line, not an interactive shell.
- No command timeout: `timeout` on `shell` applies only to foreground calls; use `job_kill`.
- No completion event: the model learns a job ended by reading its state.
- Job ids are opaque. Do not construct or parse one beyond passing it back.
