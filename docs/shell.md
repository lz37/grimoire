# Shell

One tool: `shell`. Every call runs on the node named by its `workdir`. Nothing runs on the machine hosting dsh, and there is no local fallback when every node is offline.

`shell` takes an optional `shell` argument that picks the family: `bash`, `sh`, `zsh`, and `fish` run `-c`; `pwsh` runs `-Command`; `cmd` runs `/C`. Omit it and the node resolves the family from its own OS: `windows` gives `pwsh`, every other OS gives `bash`. The canonical result and presentation metadata report the family that actually ran; foreground output and background acknowledgements also include a model-visible `[shell: <family>]` line.

## Arguments

| Field               | Notes                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `description`       | required, 5–10 words, active voice; shown in the UI                                            |
| `command`           | required; the command line passed to that shell                                                |
| `workdir`           | required: the directory the command runs in, on the target node                                |
| `shell`             | optional: `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd`. Omitted, the node resolves it from OS |
| `timeout_ms`        | foreground budget for the command; default 120000, maximum 600000                              |
| `run_in_background` | optional; `true` starts a job and returns immediately. See below.                              |

`workdir` takes the same two path forms as files:

```text
res://fs/<node>/abs/<absolute-directory>
res://fs/<node>/ws/<workspace>/<relative-directory>
```

## Choosing the shell

Leave `shell` out unless the command needs a particular family. The node then resolves it from its `os`: `windows` → `pwsh`, every other OS → `bash`. That is the node's decision, not the plugin's, so a node that reports a different OS picks a different default without any change here.

To choose deliberately, read the node row in `res list res://node`: each row carries `os` and a `shells` map whose entries report `available` per family and, when configured, the executable that family would run (`res://docs/nodes`). Naming a family the node does not serve fails with `shell_unavailable`, and the error lists the families it does serve. The OS default only says which family that OS prefers; it is not evidence that the other one is configured.

On a Windows node, `bash` means whatever POSIX environment the operator configured — Git Bash, MSYS2, Cygwin, or a custom path. The node does not probe or pick between several; it runs the one it was configured with. A wrong or missing `shells.bash.path` is configuration to fix on the node, not something to work around from here, and WSL is never used as a stand-in: to get a Linux environment, address a Linux node.

## Example

```json
{ "description": "List repository root", "command": "ls -la", "workdir": "res://fs/alpha/ws/web" }
```

```json
{
  "description": "Run unit tests",
  "command": "pnpm test -- --run",
  "workdir": "res://fs/alpha/ws/web",
  "shell": "bash",
  "timeout_ms": 300000
}
```

```json
{
  "description": "Show PowerShell version",
  "command": "$PSVersionTable.PSVersion.ToString()",
  "workdir": "res://fs/win-box/abs/C:/work",
  "shell": "pwsh"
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
  "stderr_lost": false,
  "resolved_as": "bash"
}
```

Background:

```json
{
  "kind": "background",
  "jobId": "alpha:bash-0123456789abcdef",
  "cwd": "/home/dev/proj",
  "resolved_as": "bash"
}
```

- `resolved_as` is one of `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd` and names the family that actually interpreted the command. Read it before blaming the command for a syntax error: when you omitted `shell`, the node chose, and this field says what it chose. A background result carries it too, and the job's `kind` is the same value.
- `exit_code` is the process exit code, or `null` when a signal ended it; `signal` is present exactly then.
- `stdout` and `stderr` are already reduced to their tails by the node. `stdout_lost` / `stderr_lost` say whether anything was dropped, so a non-zero exit plus `true` means the reason may be above the returned window.
- A background result has no exit code and no output. Use `job_output` with `jobId` to read it, `job_list` to rediscover jobs, and `job_kill` to stop it (`res://docs/jobs`).
- `timeout_ms` belongs to foreground calls. It is not sent to the node for a background job and has no effect there; background jobs have no command timeout and are stopped with `job_kill`.
- A failed foreground run whose output names protected configuration or says `Read-only file system` carries `protected_write_hint`. It adds one explanatory line to the rendered result; `exit_code`, `signal`, `stdout`, and `stderr` stay exactly what the node reported.

## Rules that bite

- **Fresh shell per foreground call.** No `cd` or exported variable persists between calls. Background jobs do persist after the call returns and are addressed by `jobId`, not by a shell session. Encode state in the command or on disk.
- **`cd` is not a workdir.** A call without `workdir` fails with `target_required`; do not compensate with `cd` when a workdir exists. The workdir is also the only routing input: there is no node argument, a malformed address is `path_invalid`, and a workdir that names a node nobody registered is `node_unknown`.
- **Minimal base environment, plus the workspace's resolved direnv export.** Only basic variables are set, then a workspace opened with direnv active overlays its exported environment. Explicit MCP `env` overrides direnv for MCP children. Activate other toolchains inside the command when the workspace did not resolve them: `nix develop -c cargo test`, `source .venv/bin/activate && pytest`.
- **Timeout kills the process group (foreground only).** On expiry the node terminates the whole group and the call fails with `timeout`; the error includes output produced so far. Do not treat it as a successful exit or blindly retry a command that may already have had side effects. Background jobs have no command timeout; stop them with `job_kill`.
- **No interactive input.** Do not call `sudo` prompts, pagers, or editors that wait on stdin. Pass non-interactive flags (`-y`, `--no-pager`).
- **A shell command is not an approval path.** `shell` cannot request approval per path, and a read-only mount is only a second line of defence: on a node with a sandbox backend the protected entries a writable root exposes are overlaid read-only, but the overlay walks at most 4096 entries per writable root and skips symlinked directories, so a protected name beyond that bound stays writable and no `protected_write_hint` appears. `write`, `edit`, and `delete` remain the durable gate; when the overlay does refuse the write the result carries `protected_write_hint`. On `backend = "none"`, and on a node that set `[protect] enforce = false` in its `weaved.toml`, there is no overlay, so the command may succeed; the hint is still matched against the failed command's own output, so an unrelated refusal that says `Read-only file system` still earns one. Use `write`, `edit`, or `delete` with a `reason` when a human should decide (`res://docs/files`).

## Common errors

| Code                                     | Meaning                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `target_required`                        | no `workdir`                                                                                  |
| `shell_unavailable`                      | the named family, or the node's OS default, is not available there; `data.available` lists it |
| `grant_denied`                           | the Agent lacks the `shell` process capability, or the workdir is outside its grant           |
| `path_denied`                            | the node's sandbox policy refuses that workdir                                                |
| `path_invalid`                           | the workdir is malformed, or not a directory the node will use                                |
| `node_unknown`                           | the workdir names a node that is not registered                                               |
| `path_denied`                            | the node refuses that workdir                                                                 |
| `bad_frame`                              | `timeout_ms` above 600000 or otherwise unusable                                               |
| `node_offline` / `timeout` / `cancelled` | see `res://docs/nodes`                                                                        |

## Limits

- One foreground command per call, and no shell session to resume. Background execution returns a job handle instead of a session (`res://docs/jobs`).
- Background jobs live in the node process: they keep running when the dsh connection drops or restarts, and their `<alias>:<id>` handles still resolve, but they are lost when the node agent restarts. The node keeps at most 64 jobs and 1 MiB of output per job; a new job evicts the oldest finished one, and `overloaded` means every slot is still running.
- Jobs are visible to every Agent on that node. There are no completion notifications: poll `job_output` or `job_list` when you need the result.
- `working_directory` is permanently excluded, not temporarily unavailable: nothing stores a cwd between calls, so every call carries its own `workdir`. The host `bash` and `pwsh` built-ins are excluded for the same reason — they cannot be given a remote target. `res://docs/index` separates permanent exclusions from temporary ones.
- Output is text. Binary output arrives mangled; write it to a file and use `read` if you need text, or `read ...:img` for a supported image (`res://docs/files`).
- `timeout_ms` bounds a foreground command only. Cancelling a foreground tool call aborts it too; cancelling the `shell.start` call does not kill the background job.
- Nothing runs locally, including when every node is offline: the call fails instead.
