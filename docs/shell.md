# Shell

Two tools with identical arguments: `bash` runs `bash -c`, `pwsh` runs `pwsh -Command`. Which one a node serves is in its `shells` field (`res://docs/nodes`). Calling the wrong one is `shell_unavailable`.

## Arguments

| Field         | Notes                                                   |
| ------------- | ------------------------------------------------------- |
| `description` | required, 5–10 words, active voice; shown in the UI     |
| `command`     | required; the command line passed to that shell         |
| `workdir`     | required in practice: the directory the command runs in |
| `timeout_ms`  | budget for the command; default 120000, maximum 600000  |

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

## Result

```json
{
  "exit_code": 0,
  "stdout": "total 24\n...",
  "stderr": "",
  "stdout_lost": false,
  "stderr_lost": false
}
```

- `exit_code` is the process exit code, or `null` when a signal ended it; `signal` is present exactly then.
- `stdout` and `stderr` are already reduced to their tails by the node. `stdout_lost` / `stderr_lost` say whether anything was dropped, so a non-zero exit plus `true` means the reason may be above the returned window.

## Rules that bite

- **Fresh shell every call.** Nothing persists between calls: no `cd`, no exported variable, no background job you can attach to later. Encode state in the command or on disk.
- **`cd` is not a workdir.** A call without `workdir` fails with `target_required`; do not compensate with `cd` when a workdir exists.
- **Minimal environment.** Only basic variables are set. Activate inside the command: `direnv exec . pnpm test`, `nix develop -c cargo test`, `source .venv/bin/activate && pytest`.
- **Timeout kills the process group.** On expiry the node terminates the whole group and the call fails with `timeout`; the error includes output produced so far. Do not treat it as a successful exit or blindly retry a command that may already have had side effects.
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

- One command per call, and no session to resume.
- `job_output`, `job_list`, and `job_kill` are currently unavailable, so there is no background job handle. Run a foreground command with `timeout_ms`, or start a detached process on the node and inspect it with a later call.
- `working_directory` is currently unavailable: nothing stores a cwd between calls, so every call carries its own `workdir`. `res://docs/index` lists the other temporarily unavailable built-ins.
- Output is text. Binary output arrives mangled; write it to a file and use `read` if you need bytes.
- `timeout_ms` bounds the command only. Cancelling the tool call aborts it too.
- Nothing runs locally, including when every node is offline: the call fails instead.
