# Shell

One tool: `shell`. Every call runs on the target the call resolves, in a fresh shell. Nothing runs on the machine hosting dsh, and there is no local fallback when every node is offline.

## Arguments

| Field               | Notes                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `target`            | `node:<node>` or `ws:<workspace>`. Omit to use this Agent's default target.                   |
| `workdir`           | Required. Relative for a `ws:` target, absolute for a `node:` target.                         |
| `command`           | Required. The command line passed to that shell.                                              |
| `description`       | Optional short summary for tool cards and background job listings; never part of the command. |
| `shell`             | `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd`. Omitted, the node resolves it from its OS.     |
| `run_in_background` | `true` starts a job and returns immediately (`docs/jobs.md`).                                 |
| `timeout`           | Required command budget in milliseconds for a foreground run.                                 |

There is no `max_bytes` argument: the inline budget is fixed at 50 KiB on every call. Output past it becomes a stored result with an id.

`workdir` follows the same path forms as files:

```json
{ "target": "node:dev", "workdir": "/home/dev/proj", "command": "pnpm test", "timeout": 120000 }
{ "target": "ws:proj", "workdir": "src", "command": "pnpm test", "timeout": 120000 }
```

It must name an existing directory. When the target is a workspace, `workdir` is joined to that root and the joined path is resolved exactly like an absolute one. A relative `workdir` without a workspace is `path_invalid` (`not_absolute`).

## Choosing the shell

Leave `shell` out unless the command needs a particular family. The node then chooses from its own OS: `windows` gives `pwsh`, every other OS gives `bash`. That is the node's decision, so a node that reports a different OS picks a different default without any change here.

To choose deliberately, name one of the six families. The node does not publish a per-family inventory to the model; naming a family it does not serve fails with `shell_unavailable`, and the error lists the families it does serve.

The families invoke their command as:

| Family                      | Invocation                   |
| --------------------------- | ---------------------------- |
| `bash`, `sh`, `zsh`, `fish` | `<shell> -c <command>`       |
| `pwsh`                      | `<shell> -Command <command>` |
| `cmd`                       | `<shell> /C <command>`       |

On a Windows node, `bash` means whatever POSIX environment the operator configured — Git Bash, MSYS2, Cygwin, or a custom path. The node does not probe or pick between several, and WSL is never used as a stand-in: to get a Linux environment, address a Linux node.

## Where a command may run

- A workspace target selects that workspace explicitly; its `workdir` is relative and inherits the workspace's environment, including the variables direnv exported when it opened.
- A node target uses an absolute `workdir`. When it lies inside an open workspace the node associates it with the deepest matching workspace for environment inheritance.
- A `workdir` outside every open workspace is allowed only when the node sets `global_shell = true`. Otherwise the call fails with `shell_unavailable` and `data.reason: "global_shell_disabled"`, which is a node policy answer, not a mistake in the command.
- The `global` target is not accepted: commands never run on the dsh host.

## Example

```json
{ "target": "ws:proj", "workdir": "src", "command": "pnpm test", "timeout": 120000 }
```

```json
{
  "resolved_as": "bash",
  "tail": { "stdout": "PASS src/a.test.ts\n", "stderr": "" },
  "facts": {
    "bytes_seen": 21,
    "bytes_kept": 21,
    "total_lines": 1,
    "head_dropped": false,
    "partial_first_line": false,
    "source_complete": true,
    "exit_code": 1,
    "duration_ms": 1204
  }
}
```

### Foreground result

| Field                         | Meaning                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `resolved_as`                 | The family that actually interpreted the command.                                                            |
| `tail.stdout` / `tail.stderr` | The folded suffix of each channel, one real line per line, `↳` marking a folded continuation.                |
| `id`                          | Present only when the output crossed the 50 KiB inline budget; the stored result to read with `result_read`. |
| `facts`                       | The honest half: what the tail is not showing, plus exit status and duration.                                |

`facts` carries `bytes_seen`, `bytes_kept`, `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason` (`ceiling`, `disconnect`, `decode`, `node-shutdown`), `exit_code`, `signal`, `duration_ms`.

A result past the budget is read with `result_read`:

```json
{ "target": "ws:proj", "id": "7-1", "selector": ["-200"] }
```

`resolved_as` also appears on a background acknowledgement.

### Background result

```json
{ "resolved_as": "bash", "id": "7-1", "workdir": "/home/dev/proj/src" }
```

A background call returns an id and no output. Use `result_read` with the original `shell` target and id. `job_ls` and `job_kill` control jobs on the node; the address in a job listing does not grant access to the output (`docs/jobs.md`). `timeout` is still required by the schema, but a background start is not sent a command budget: the job runs until it ends or is killed. When a background call supplies `description`, the job row and its `job_finished` advisory carry that summary as metadata; it never changes the command or its environment.

After sealing the result, the node sends one `job_finished` advisory with the id and, for a workspace launch, its original workspace name. Copy the `result_read` call if the notice supplies one. Changing the default target does not change the job's address. `wait` can block for one or more jobs without polling.

## Deadlines

- `timeout` bounds a foreground command. When it elapses the node stops the whole process group and answers `timeout` with `data.reason: "command_timeout"`, `data.timeout_ms`, and the output produced so far.
- The request's own transport deadline is separate and bounds an answer that never arrives. It is not a second command budget.
- A cancel stops the command's process group and answers `cancelled`.

## Environment

A command inherits the documented basics and nothing else, so a secret the node daemon happens to hold never reaches a command:

- Unix: `HOME`, `PATH`, `LANG`, `TMPDIR`, `USER`, `SHELL`.
- Windows: `USERPROFILE`, `PATH`, `USERNAME`, `TEMP`, `TMP`, `SYSTEMROOT`, `PATHEXT`.

`PATH` is always injected, even when the node's environment lacks it, so a command can resolve its own name. A workspace with a resolved direnv environment adds the variables that environment exported.

## Rules that bite

- **Fresh shell per call.** No `cd` and no exported variable survives between calls. Encode state in the command or on disk.
- **No session.** A background job is a job, not a resumable shell; it is addressed by its result id.
- **No wrapper.** The node runs the command directly; no confinement layer sits between the shell and the machine. The node's `global_shell` policy decides whether a workdir outside every workspace is allowed at all.
- **Output is a tail plus a result.** Up to 50 KiB stays inline; past it the node stores the whole run and returns an id with the tail. `facts` says whether lines were dropped.

## Common errors

| Code                    | Meaning                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, a target kind this tool does not accept (including `global`), or no target and no default.                                               |
| `target_denied`         | The target is outside this Agent's permissions.                                                                                                            |
| `path_invalid`          | The workdir shape is wrong (`not_absolute`, `traversal`), it is missing (`not_found`), it is not a directory (`not_a_directory`), or the command is empty. |
| `shell_unavailable`     | The requested family is not configured, or `global_shell` is off for a workdir outside a workspace.                                                        |
| `timeout` / `cancelled` | The command budget elapsed, the transport deadline elapsed, or the call was cancelled.                                                                     |

## Limits

- One command per call.
- `timeout` is required and applies to foreground calls only.
- A background job returns an id, not a session.
- No shell family is passed to `job_kill` or `result_read`: the family is fixed on the job when it starts.
- No global target and no host execution.
