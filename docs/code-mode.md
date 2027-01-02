# Code mode

`code_mode` runs one async TypeScript function body in a Kernel owned by the calling Agent. The Kernel is an isolated process, optionally in a dedicated container or Pod. It is not a Grimoire target. Guest code has no direct filesystem, environment, process, module, or network access. Every file, search, MCP, LSP, and shell operation goes through an explicit target receiver and the same Arcanist authorization, budgets, cancellation, call records, and receipts as a direct tool call.

## Arguments

| Field               | Notes                                                                                                                                                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `code`              | Required string. One async TypeScript body; `await` and top-level `return` are available.                                                                                                                                                                                                                    |
| `description`       | Optional short summary for the tool card and background job listing.                                                                                                                                                                                                                                         |
| `timeout_ms`        | Optional integer milliseconds, at least `1`, maximum `2147478647`. It is the hard execution limit, including queued time, preparation, awaited calls, and user interaction. No schema default: the deployed host supplies the omitted default and caps the value at `codeMode.timeoutMs` (default `120000`). |
| `wait_ms`           | Optional foreground handoff clock in milliseconds, at least `1`, default `30000`. After it expires, a running round continues in place as a controller job; the hard `timeout_ms` deadline continues. Ignored for explicit background starts.                                                                |
| `run_in_background` | Optional boolean. `true` runs immediately in a separate disposable Kernel without inheriting or updating persistent state; cannot be combined with `reset: true`. An explicit background start still uses `timeout_ms`.                                                                                      |
| `reset`             | Optional boolean. `true` replaces this Agent's persistent Kernel when the call reaches the front of its queue; jobs and results survive.                                                                                                                                                                     |

```json
{
  "code": "const ws = target(\"ws:proj\")\nconst text = await ws.fs.readFile({ path: \"README.md\" })\nreturn { characters: text.length, head: text.slice(0, 80) }",
  "timeout_ms": 30000
}
```

Types are erased before execution and never checked. Erasable TypeScript is accepted, including generics such as `f<T>(x)`; syntax that would emit runtime code (for example `enum` or parameter properties) is rejected. There is no language selector. A syntax error executes nothing and leaves the Kernel unchanged. Ordinary exceptions keep the state produced so far.

## Targets and receivers

`target("global")`, `target("node:<node>")`, and `target("ws:<workspace>")` synchronously bind an explicit target address. Binding performs no I/O, opens nothing, and does not consult or change this Agent's default target. Query the default with the direct `get_default_target` tool; code mode has no `current()` and no mutable default.

```ts
const ws = target('ws:proj')
const node = target('node:dev')

const files = await ws.fs.readdir({ path: 'src' })
const listing = await node.shell({ command: 'ls -la' })
return { files, listing }
```

Each receiver is derived from the active Pkl tool contracts; there is no second catalog. The standalone `transfer({from, to, ...})` copies between two explicit node or workspace endpoints (`include`, `exclude`, `gitignore`, `overwrite`, `timeout_ms`, `wait_ms`, `run_in_background` as in the direct tool); it is not a receiver method and accepts neither `global` nor `result` endpoints. File data uses `receiver.fs`:

- `readFile({ path })` returns the full UTF-8 text as a string, without display formatting or paging;
- `readdir({ path })` returns directory entries as data;
- `writeFile({ path, content })` creates or replaces a file under the target's path and observation rules;
- `rm({ path, recursive? })` removes one entry; `recursive` is not available on `global` (removing `skills/<name>` removes the whole skill directory);
- `glob` and `grep` are available on `node` and `ws` and return raw data without `selector`.

Before replacing or deleting a file, read its current contents with `fs.readFile` in the same Kernel. For recursive removal this applies to each file in the tree; for a global skill, read `skills/<name>/SKILL.md` and every current attachment under `skills/<name>/` before removing `skills/<name>` (`fs.rm` refuses a changed, added, or unobserved member without deleting any file). If an observation expires or the file changes, read it again and reconsider the edit. A page from a stored result is not a file observation.

Execution methods keep the tool's own name and take one object of business arguments, with the top-level `target` and display `selector` removed. Nested business fields are untouched. For example:

```ts
const ws = target('ws:proj')
const refs = await ws.lsp_references({ path: 'src/app.ts', line: 12, column: 5 })
const described = await target('node:dev').mcp_tool_describe({
  server: 'github',
  tool: 'search_code',
})
return { refs, described }
```

Session operations without one execution target stay direct: for example `node_ls`, `get_default_target`, `set_default_target`, `job_ls`, `wait`, and `subagent` are not receiver methods. Direct targets still enforce their own rules:

- `global` has no `shell`, `glob`, or `grep`; its files are virtual text.
- LSP methods exist only on `ws` receivers.
- Networking and remote execution require an explicit receiver's MCP or `shell`; a failure on one route never retries another target.
- Recursive calls into `code_mode` are refused.

### Discovering members and MCP tools

Use the receiver's on-demand catalog instead of assuming every member:

```ts
const ws = target('ws:proj')
const members = await ws.tools()
const referencesHelp = await ws.describe({ name: 'lsp_references' })
const { tool, sdk, example } = await ws.describe({ name: 'github/search_code' })
return { members, referencesHelp, tool, sdk, example }
```

MCP tools are grouped by target and server. Prefer the generated member group, preserving the server's raw tool names (use brackets for names that are not identifiers):

```ts
const github = target('ws:proj').mcp.github
return await github.search_code({ query: 'createTarget' })
```

```ts
const tools = target('ws:proj').mcp['github']
return await tools['search-code']({ query: 'createTarget' })
```

`mcp_tool_call` remains available on the receiver for explicit calls:

```ts
return await target('node:dev').mcp_tool_call({
  server: 'github',
  tool: 'search_code',
  arguments: { query: 'createTarget' },
})
```

The catalog declares members; every call is still checked against this Agent's current permissions and the receiver's actual address at execution time. A nonzero shell exit or MCP `isError` is business data. Catch dispatch failures with `try`/`catch`; an incomplete or oversized value is not returned as complete data.

## Session host tools

`host` represents session tools available to this Agent in the current session; it is not the `global` target, a node, or an arbitrary executor. Discover the current list with `await host.tools()` (returns `{ builtin: [{ name, description }] }`) and one signature with `await host.describe({ name })`; call a permitted method with its business arguments, for example `await host.todo_write({ todos })` or `await host.get_goal({})`. `host` itself has only `tools` and `describe`; a reserved `tools` or `describe` tool name is not exposed under it. The same calls are available to shell scripts through `targetcall host ls` and `targetcall host <method>` (see [Shell](shell.md#command-bridge)).

Mounted, currently visible to this Agent, allowed for programmatic batch calls, and allowed to deliver its result to this node are separate checks, all re-evaluated at dispatch and after queueing; a disabled, replaced, reloaded, cancelled, or unauthorized tool cannot be used through a cached reference.

- `todo_write` and `get_goal` operate on this Agent's own task and goal state. `list_agents`, `send_message`, and `list_subagent_models` follow the Agent's visible roster and fields. `subagent` and `subagent_fork` route through the managed Grimoire replacements, never restoring a masked native implementation.
- `create_goal`, `update_goal`, `subagent_fork`, and mounted session queries (`session_search`, `session_event_search`, `session_trace`, `session_event_trace`) require the current foreground request; they are not offered to a background job or a stale call. `session_event_read` is denied because it exposes raw events as one opaque string, and `session_send_message` is denied because there is no native proof of a request for that exact delivery. Neither is listed, and a call is refused rather than routed to the native tool.
- `ask_user_question` is available only to a foreground Root with a live interactive channel; see below. It is refused with `interaction_unavailable` before a card is shown in a child, a background job, a nested call, or when no interactive channel exists.
- The bridge and Code Mode never expose a native execution tool (`code_mode` recursively, host local file/process tools, or untargeted network access) or hand out credentials, raw events, or internal session handles. A method that is not mounted or not visible to this Agent is simply absent from the listing.

On a node script, `host` is further narrowed to `todo_write`, `get_goal`, `list_agents` (only the `lead` row), `send_message` (only to `lead`), and foreground Root `ask_user_question`. Its results contain only approved fields: task counters for `todo_write`, goal phase/revision/rounds/activation for `get_goal`, `{ delivered: true }` for `send_message`, and the native structured answers (`id`, `selected`, optional `custom`) for a question. Creation/update of goals, session queries, subagent creation, and other high-authority methods are not offered. See [Shell](shell.md#command-bridge).

## Questions and interactions

A directly called `ask_user_question` keeps its native behavior. A programmatic call from a foreground Root shows the native question card, attributed to the asking Agent; a node script's question states on the card which target or script will receive the answer. An answer resumes the original script branch without another model round. The question budget defaults to 60 seconds and is at most 90 seconds, further bounded by the enclosing hard `timeout_ms` minus return time.

While waiting for the user, only foreground `wait_ms` clocks pause; `timeout_ms` keeps running. After the answer the remaining foreground time continues. An unanswered question expires with `interaction_timeout` (catchable inside the script) and never returns success, auto-approves, or converts the call to a background job; if the outer hard budget expires first, the round is terminated without promising a catchable error. Skipping, cancelling, a host pending response, and a late answer are kept distinct; a late answer never resumes an ended program. A question and a handoff cannot both win at the same instant. Questions are refused before the card for subagents, background jobs, nested calls, and non-interactive hosts with `interaction_unavailable`.

## Memory on one or more targets

Use a receiver for one target. For several, pass a nonempty `targets` array to the same named function. Do not combine a receiver with `targets`. Standalone calls do not depend on a mutable default.

```js
const recent = await target('ws:proj').recall({})
const shared = await recall({ targets: ['ws:proj', 'node:dev'], match: 'all', query: 'build' })
return shared.items
```

The functions return structured values, not display pages. Do not pass a display selector. Large script output still uses the outer Code Mode Result. A Workspace grant is not a Node grant; every selection must be authorized at the time of the call.

Only Root can call `retain`, `memory_edit`, `forget` or `memory_delete`. Use the [same business arguments](memory.md) as direct calls, omitting `targets` on a receiver. Local deletion has no `scope`; Hindsight requires `record` or `source`. A captured receiver cannot authorize a later call. Resetting a Kernel does not clear saved memories.

## Kernel lifetime and state

One Kernel belongs to one Agent in one session. Calls for that Agent are serialized until each round finishes; independent tool calls inside a round may run concurrently, and different Agents run in parallel. Changing model, compacting context, or changing the default target does not reset it.

Each round runs in a new lexical scope over the existing top-level bindings. New declarations shadow earlier ones without rewriting closures that captured them; assigning an unshadowed `let` binding is visible to those closures. The Kernel stores values and closures, not type declarations, and it never replays earlier source.

```ts
// First call
const repo = target('ws:proj')
const read = (path: string) => repo.fs.readFile({ path })
return await read('README.md')
```

```ts
// Second call: repo and read still exist; this new repo shadows only in this scope
const repo = target('ws:api')
return await read('README.md')
```

`reset: true` replaces this Agent's persistent Kernel when the call reaches the front of its queue. A syntax error runs nothing. Memory exhaustion, forced termination, or an executor crash destroys the Kernel and notifies this Agent once on its next inference: variables and functions are lost, queued rounds are cancelled as not executed, and earlier side effects are not replayed. Registered background jobs and stored results are independent of the Kernel and remain usable. The next call creates a new Kernel. An explicitly background round (`run_in_background: true`) runs in its own disposable Kernel, does not inherit or update persistent variables, observations, or functions, and rejects `reset: true`; it never blocks other Agents' jobs.

## Async calls, budgets, and background jobs

The script must `await` what it needs; Grimoire never inserts `await` or makes asynchronous tools synchronous. `return promise`, `await`, and `Promise.all` all wait normally. When a round ends, it stops accepting new inner calls, waits within the remaining round budget for already-dispatched calls, and reports calls still in flight or failed. Expiry cancels outstanding requests without promising to roll back side effects. Unfinished requests and callbacks do not cross rounds.

A saved promise can acquire new handlers in a later round, but uncompleted handlers from the old round are detached. `FinalizationRegistry` is unavailable because a cleanup callback could otherwise run in a later round.

Three tools can create jobs:

- `target("ws:proj").shell({ command: 'npm test', description: 'run tests', run_in_background: true })` starts a node job; an inner shell only registers a job when `run_in_background: true` is set on the shell call, not because the outer script is backgrounded. Shell calls that are only `await`ed keep waiting for the real result; they are not silently converted to jobs. The shell job keeps its target, node job id, completion notice, and stored-result address.
- A foreground `code_mode` round that exceeds its `wait_ms` (default `30000`) is handed off in place as a controller job with reference `{id}` (`ctl:...`). The same persistent Kernel keeps running, later calls for this Agent queue behind it, and the original `timeout_ms` deadline continues. It is never snapshotted, migrated, or replayed. `run_in_background: true` instead starts an immediate disposable-Kernel job with its own `timeout_ms` (host default and cap).
- `transfer({from: {target, path}, to: {target, path}, ...})` uses the same foreground clock and controller job model, with `timeout_ms` default `600000` and maximum `86400000`. Explicit background or a `wait_ms` handoff returns `{id}` for `wait`/`job_kill`; the copy is never replayed and its total deadline continues across handoff.

For a shell job the round waits only for the start receipt, not for job completion; the script may end while the job continues and later failures do not cancel it. Use direct `wait`, `job_ls`, `job_kill`, or `read` with the separate result receipt for later control and output. Controller jobs appear in `job_ls` as `code_mode` or `transfer` rows without a target and are visible only to their owning Agent incarnation. A job reaches completion once only after its result is sealed; see [Background jobs](jobs.md).

Tool-call count is only measured, never capped for a round, Agent, or Kernel. The default deployed limits are:

| Limit                         | Default | Host option            |
| ----------------------------- | ------- | ---------------------- |
| Memory per Kernel             | 256 MiB | `codeMode.memoryMiB`   |
| Total Kernel memory on host   | 2 GiB   | `codeMode.totalMiB`    |
| Host budget cap / default     | 120 s   | `codeMode.timeoutMs`   |
| Concurrent tool requests/call | 16      | `codeMode.concurrency` |

A queued request counts against the round budget and is not dispatched after the deadline. Under memory pressure the host reclaims the least-recently-used Kernel with no executing or queued work; it never evicts another Agent's running Kernel. If there is no safe space, a new Kernel is refused rather than evicting running work. Idle Kernels are not killed on a fixed timer, and an Agent's Kernel is released when the Agent is destroyed.

## Host configuration and requirements

The native Linux controller defaults to a local process isolated with bubblewrap (`namespace`). The x86_64 Linux OCI controller defaults to `stdio`: its executor applies a syscall allowlist before reading guest code. Neither local mode needs a container engine. The operator can instead [schedule Kernels with Docker or Kubernetes](development/packaging.md#code-mode-backend-and-isolation). The controller needs the chosen CLI and access to that endpoint; the guest receives neither. No backend falls back to a different isolation mode. Kernel state storage must support `flock` to distinguish a live controller from a crashed one.

Set `codeMode.enabled` in the trusted host configuration:

- `auto` (default): start an isolated executor once at plugin startup, without running a user script. If it cannot initialize, log the reason and omit `code_mode` and its instructions for all Agents. Direct tools, `transfer`, Shell and `targetcall` remain available.
- `true`: require the same check to succeed. Failure stops the Grimoire host plugin before it registers tools or accepts nodes. The packaged controller exits before any model request. A separate dsh installation controls its own startup policy and may keep running without the plugin.
- `false`: skip the check and disable Code Mode, even on a capable host.

Restart the host after fixing the runtime policy to try again. Each new Kernel still enforces isolation. If isolation fails later, the call fails without running untrusted code in dsh or an unconfined process.

The defaults can be adjusted in the trusted `dsh-grimoire` plugin config:

```yaml
- id: dsh-grimoire
  name: dsh-grimoire
  config:
    codeMode:
      enabled: auto
      memoryMiB: 256
      totalMiB: 2048
      timeoutMs: 120000
      concurrency: 16
```

`timeoutMs` is both the default when a call omits `timeout_ms` and the host's maximum per-call budget: a smaller explicit `timeout_ms` wins, while a larger value is capped at `timeoutMs`. The host options do not loosen any node, provider, or tool limit that is already stricter.

## Results

`code_mode` is resultable. A large script return value becomes a stored result on the host provider, without requiring `global` permission and without routing through a node; large inner results already produced by shell, MCP, or LSP calls also remain stored even if the script later throws or is summarized. Small outputs stay inline. Read them only with the read-only result receiver:

```ts
const receipt = await target('ws:proj').shell({ command: 'cat big.log' })
return receipt
```

```ts
return await target('result').read({ path: '.', selector: ['-200'] })
```

```ts
return await target('result').read({ path: '<opaque-id>', selector: ['-200'] })
```

`target("result")` has only `read`, never `fs` or execution methods, and is never an execution target or default. Every result belongs to the stable Agent that created it; changing model or default target, or losing permission on the original source target, does not hide existing results from that Agent. Other Agents, including parents, children, and job controllers, cannot read them, and an opaque ID alone grants nothing. Reading a result never proves a file version or grants work on its source target. Oversized script output includes read instructions; follow them instead of rerunning the script.
