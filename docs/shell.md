# Shell

One tool: `shell`. Every call runs on the node the call resolves, in a fresh shell. Nothing runs on the machine hosting dsh, and there is no local fallback when every node is offline.

## Arguments

| Field               | Notes                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `node`              | Node alias. Falls back to the anchor.                                                     |
| `workspace`         | Workspace alias. Falls back to the anchor.                                                |
| `workdir`           | Required. Relative when `workspace` is set, absolute otherwise.                           |
| `command`           | Required. The command line passed to that shell.                                          |
| `shell`             | `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd`. Omitted, the node resolves it from its OS. |
| `run_in_background` | `true` starts a job and returns immediately (`docs/jobs.md`).                             |
| `timeout`           | Foreground command budget in milliseconds. Default 120000.                                |

`workdir` follows the same two path forms as files:

```json
{ "node": "dev", "workdir": "/home/dev/proj", "command": "pnpm test" }
{ "node": "dev", "workspace": "proj", "workdir": "src", "command": "pnpm test" }
```

It must name an existing directory. When `workspace` is set, `workdir` is joined to that root and the joined path is resolved exactly like an absolute one. A relative `workdir` without a workspace is `path_invalid` (`not_absolute`).

## Choosing the shell

Leave `shell` out unless the command needs a particular family. The node then chooses from its own OS: `windows` gives `pwsh`, every other OS gives `bash`. That is the node's decision, so a node that reports a different OS picks a different default without any change here.

To choose deliberately, read the node row: `shells` reports each family with `available` and, when configured, the executable that would run. Naming a family the node does not serve fails with `shell_unavailable`, and the error lists the families it does serve.

The families invoke their command as:

| Family                      | Invocation                   |
| --------------------------- | ---------------------------- |
| `bash`, `sh`, `zsh`, `fish` | `<shell> -c <command>`       |
| `pwsh`                      | `<shell> -Command <command>` |
| `cmd`                       | `<shell> /C <command>`       |

On a Windows node, `bash` means whatever POSIX environment the operator configured — Git Bash, MSYS2, Cygwin, or a custom path. The node does not probe or pick between several, and WSL is never used as a stand-in: to get a Linux environment, address a Linux node.

## Where a command may run

- A `workdir` inside an open workspace inherits that workspace's environment, including the variables direnv exported when it opened.
- A `workdir` outside every open workspace is allowed only when the node sets `global_shell = true`. Otherwise the call fails with `shell_unavailable` and `data.reason: "global_shell_disabled"`, which is a node policy answer, not a mistake in the command.
- The `workspace` field selects one workspace explicitly. Without it, the node uses the deepest open workspace containing the workdir.

## Example

```json
{ "node": "dev", "workspace": "proj", "workdir": "src", "command": "pnpm test" }
```

```json
{
  "resolved_as": "bash",
  "exit_code": 1,
  "signal": null,
  "stdout": "…",
  "stderr": "…",
  "stdout_lost": false,
  "stderr_lost": false
}
```

### Foreground result

| Field                         | Meaning                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `resolved_as`                 | The family that actually interpreted the command.                                                     |
| `exit_code`                   | The exit code, or `null` when a signal ended the process.                                             |
| `signal`                      | The signal name, present exactly when `exit_code` is `null`.                                          |
| `stdout` / `stderr`           | The tails of both streams, already reduced by the node.                                               |
| `stdout_lost` / `stderr_lost` | Whether either stream dropped bytes. A failure plus `true` means the reason may sit above the window. |

`resolved_as` also appears on a background acknowledgement, and the job's `kind` carries the same value from then on, so a job started without `shell` still says whether `bash` or `pwsh` interpreted it.

### Background result

```json
{ "resolved_as": "bash", "job_id": "dev:bash-3f9a1c4e7b2d8056", "workdir": "/home/dev/proj/src" }
```

A background call returns an id and no output. `job_output` reads it, `job_list` rediscovers it, and `job_kill` stops it. `timeout` belongs to foreground calls only: it is not sent with a background job and has no effect there.

## Deadlines

- `timeout` bounds the command itself. When it elapses the node stops the whole process group and answers `timeout` with `data.reason: "command_timeout"`, `data.timeout_ms`, and the output produced so far.
- The request's own transport deadline is separate and bounds an answer that never arrives. It is not a second command budget.
- A cancel stops the command's process group and answers `cancelled`.

## Environment

A command inherits the documented basics and nothing else, so a secret the node daemon happens to hold never reaches a command:

- Unix: `HOME`, `PATH`, `LANG`, `TMPDIR`, `USER`, `SHELL`.
- Windows: `USERPROFILE`, `PATH`, `USERNAME`, `TEMP`, `TMP`, `SYSTEMROOT`, `PATHEXT`.

`PATH` is always injected, even when the node's environment lacks it, so a command can resolve its own name. A workspace with a resolved direnv environment adds the variables that environment exported.

## Rules that bite

- **Fresh shell per call.** No `cd` and no exported variable survives between calls. Encode state in the command or on disk.
- **No session.** A background job is a job, not a resumable shell; it is addressed by `job_id`.
- **No wrapper.** The node runs the command directly; no confinement layer sits between the shell and the machine. The node's `global_shell` policy decides whether a workdir outside every workspace is allowed at all.
- **Output is a tail.** Long output is reduced at the node before it is returned; `stdout_lost` and `stderr_lost` say whether anything was dropped. Use a background job for a long build or a server.

## Common errors

| Code                            | Meaning                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `node_required`                 | No node in the call and none in the anchor.                                                                                          |
| `node_unknown` / `node_offline` | Unknown alias, or known but not connected.                                                                                           |
| `ws_unknown` / `ws_ambiguous`   | The workspace alias is unknown, or exists on several nodes.                                                                          |
| `path_invalid`                  | The workdir shape is wrong (`not_absolute`, `traversal`), it is missing (`not_found`), or it is not a directory (`not_a_directory`). |
| `shell_unavailable`             | The requested family is not configured, or `global_shell` is off for workdir outside a workspace.                                    |
| `timeout` / `cancelled`         | The command budget elapsed, the transport deadline elapsed, or the call was cancelled.                                               |

## Limits

- One command per call.
- `timeout` applies to foreground calls only.
- A background job returns an id, not a session.
- No shell family is passed to `job_output` or `job_kill`: the family is fixed on the job when it starts.
