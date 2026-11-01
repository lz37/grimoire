# Shell

Two tools with identical arguments: `bash` runs `bash -c`, `pwsh` runs `pwsh -Command`. Which one a node serves is in its `shells` field (`res://docs/nodes`). Calling the wrong one is `shell_unavailable`.

## Arguments

| Field               | Notes                                                             |
| ------------------- | ----------------------------------------------------------------- |
| `description`       | required, 5–10 words, active voice; shown in the UI               |
| `command`           | required; the command line passed to that shell                   |
| `workdir`           | required in practice: the directory the command runs in           |
| `timeout_ms`        | foreground budget for the command; default 120000, maximum 600000 |
| `run_in_background` | optional; `true` starts a job and returns immediately. See below. |

`workdir` takes the same two path forms as files:

```text
res://fs/<node>/abs/<absolute-directory>
res://fs/<node>/ws/<workspace>/<relative-directory>
```

## Example

```json
{ "description": "List repository root", "command": "ls -la", "workdir": "res://fs/alpha/ws/web" }
```

```json
{
  "description": "Run unit tests",
  "command": "pnpm test -- --run",
  "workdir": "res://fs/alpha/ws/web",
  "timeout_ms": 300000
}
```

```json
{
  "description": "Show PowerShell version",
  "command": "$PSVersionTable.PSVersion.ToString()",
  "workdir": "res://fs/win-box/abs/C:/work"
}
```

```json
{
  "description": "Start the dev server",
  "command": "pnpm dev",
  "workdir": "res://fs/alpha/ws/web",
  "run_in_background": true
}
```

## Result

Foreground:

```json
{
  "exit_code": 0,
  "stdout": "total 24\n...",
  "stderr": "",
  "stdout_lost": false,
  "stderr_lost": false
}
```

Background:

```json
{
  "kind": "background",
  "jobId": "alpha:bash-0123456789abcdef",
  "cwd": "/home/dev/proj"
}
```

- `exit_code` is the process exit code, or `null` when a signal ended it; `signal` is present exactly then.
- `stdout` and `stderr` are already reduced to their tails by the node. `stdout_lost` / `stderr_lost` say whether anything was dropped, so a non-zero exit plus `true` means the reason may be above the returned window.
- A background result has no exit code and no output. Use `job_output` with `jobId` to read it, `job_list` to rediscover jobs, and `job_kill` to stop it (`res://docs/jobs`).
- `timeout_ms` belongs to foreground calls. It is not sent to the node for a background job and has no effect there; background jobs have no command timeout and are stopped with `job_kill`.

## Rules that bite

- **Fresh shell per foreground call.** No `cd` or exported variable persists between calls. Background jobs do persist after the call returns and are addressed by `jobId`, not by a shell session. Encode state in the command or on disk.
- **`cd` is not a workdir.** A call without `workdir` fails with `target_required`; do not compensate with `cd` when a workdir exists.
- **Minimal environment.** Only basic variables are set. Activate inside the command: `direnv exec . pnpm test`, `nix develop -c cargo test`, `source .venv/bin/activate && pytest`.
- **Timeout kills the process group (foreground only).** On expiry the node terminates the whole group and the call fails with `timeout`; the error includes output produced so far. Do not treat it as a successful exit or blindly retry a command that may already have had side effects. Background jobs have no command timeout; stop them with `job_kill`.
- **No interactive input.** Do not call `sudo` prompts, pagers, or editors that wait on stdin. Pass non-interactive flags (`-y`, `--no-pager`).

## Common errors

| Code                                     | Meaning                                                        |
| ---------------------------------------- | -------------------------------------------------------------- |
| `target_required`                        | no `workdir`                                                   |
| `shell_unavailable`                      | the node does not serve that shell                             |
| `path_invalid`                           | the workdir is malformed, or not a directory the node will use |
| `path_denied`                            | the node refuses that workdir                                  |
| `bad_frame`                              | `timeout_ms` above 600000 or otherwise unusable                |
| `node_offline` / `timeout` / `cancelled` | see `res://docs/nodes`                                         |

## Limits

- One foreground command per call, and no shell session to resume. Background execution returns a job handle instead of a session (`res://docs/jobs`).
- Background jobs live in the node process: they keep running when the dsh connection drops or restarts, and their `<alias>:<id>` handles still resolve, but they are lost when the node agent restarts. The node keeps at most 64 jobs and 1 MiB of output per job; a new job evicts the oldest finished one, and `overloaded` means every slot is still running.
- Jobs are visible to every Agent on that node. There are no completion notifications: poll `job_output` or `job_list` when you need the result.
- `working_directory` is permanently excluded, not temporarily unavailable: nothing stores a cwd between calls, so every call carries its own `workdir`. `res://docs/index` separates permanent exclusions from temporary ones.
- Output is text. Binary output arrives mangled; write it to a file and use `read` if you need text, or `read_image` for a supported image (`res://docs/files`).
- `timeout_ms` bounds a foreground command only. Cancelling a foreground tool call aborts it too; cancelling the `shell.start` call does not kill the background job.
- Nothing runs locally, including when every node is offline: the call fails instead.
