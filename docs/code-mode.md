# Code mode

One tool: `code_mode`. It runs one async TypeScript function body in an isolated sandbox Kernel owned by the calling Agent. The sandbox is a separate restricted process on the Linux dsh host; it is not a Grimoire target and has no host filesystem, environment, process, module, or network access. Every file, search, MCP, LSP, and shell operation goes through an explicit target receiver and the same Arcanist authorization, budgets, cancellation, call records, and receipts as a direct tool call.

## Arguments

| Field     | Notes                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`    | Required string. One async TypeScript body; `await` and top-level `return` are available.                                                                                                                                 |
| `timeout` | Optional integer milliseconds, at least `1`. It bounds the whole call, including queued and in-flight work. No schema default: the deployed host supplies the omitted default and caps the value at `codeMode.timeoutMs`. |
| `reset`   | Optional boolean. `true` discards this Agent's current Kernel state before running; jobs and results survive.                                                                                                             |

```json
{
  "code": "const ws = target(\"ws:proj\")\nconst text = await ws.fs.readFile({ path: \"README.md\" })\nreturn { characters: text.length, head: text.slice(0, 80) }",
  "timeout": 30000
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

Each receiver is derived from the active Pkl tool contracts; there is no second catalog. File data uses `receiver.fs`:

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

## Memory on a receiver

Use `await target('ws:proj').recall({ query: 'release procedure' })` to search one confirmed project. Omit `query` for recent records. The reply contains structured items, not display pages. Use separate calls for separate targets. A workspace grant does not give access to the node's memory.

Only the root can call `retain`, `memory_edit`, `forget` or `memory_delete`. They take the [same business arguments](memory.md) as their direct counterparts, without `target`. A captured receiver cannot authorize a later call. A Kernel reset does not clear saved memories.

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

`reset: true` starts a fresh Kernel for this Agent. A syntax error runs nothing. Memory exhaustion, forced termination, or an executor crash destroys the Kernel and notifies this Agent once on its next inference: variables and functions are lost, queued rounds are cancelled as not executed, and earlier side effects are not replayed. Registered background jobs and stored results are independent of the Kernel and remain usable. The next call creates a new Kernel.

## Async calls, budgets, and background jobs

The script must `await` what it needs; Grimoire never inserts `await` or makes asynchronous tools synchronous. `return promise`, `await`, and `Promise.all` all wait normally. When a round ends, it stops accepting new inner calls, waits within the remaining round budget for already-dispatched calls, and reports calls still in flight or failed. Expiry cancels outstanding requests without promising to roll back side effects. Unfinished requests and callbacks do not cross rounds.

A saved promise can acquire new handlers in a later round, but uncompleted handlers from the old round are detached. `FinalizationRegistry` is unavailable because a cleanup callback could otherwise run in a later round.

Only a node or workspace `shell` with `run_in_background: true` registers a background job:

```ts
const ws = target('ws:proj')
const receipt = await ws.shell({
  command: 'npm test',
  description: 'run tests',
  run_in_background: true,
})
return receipt
```

The round waits for the start receipt, not for job completion. The job keeps its original target, job id, completion notice, and stored-result address; use direct `wait`, `job_ls`, `job_kill`, or `read` for later control. The script ended before the job does; the job does not disappear because later script code throws.

Tool-call count is only measured, never capped for a round, Agent, or Kernel. The default deployed limits are:

| Limit                         | Default | Host option            |
| ----------------------------- | ------- | ---------------------- |
| Memory per Kernel             | 256 MiB | `codeMode.memoryMiB`   |
| Total Kernel memory on host   | 2 GiB   | `codeMode.totalMiB`    |
| Host budget cap / default     | 120 s   | `codeMode.timeoutMs`   |
| Concurrent tool requests/call | 16      | `codeMode.concurrency` |

A queued request counts against the round budget and is not dispatched after the deadline. Under memory pressure the host reclaims the least-recently-used Kernel with no executing or queued work; it never evicts another Agent's running Kernel. If there is no safe space, a new Kernel is refused rather than evicting running work. Idle Kernels are not killed on a fixed timer, and an Agent's Kernel is released when the Agent is destroyed.

## Host configuration and requirements

Code mode runs on the dsh host and requires Linux with bubblewrap (`bwrap`) available. If isolation cannot start, `code_mode` refuses the call and never runs untrusted code in the dsh process or unisolated. Nodes may run other platforms; only the cloud host that hosts the Kernel is constrained to Linux.

The defaults can be adjusted in the trusted `dsh-grimoire` plugin config:

```yaml
- id: dsh-grimoire
  name: dsh-grimoire
  config:
    codeMode:
      memoryMiB: 256
      totalMiB: 2048
      timeoutMs: 120000
      concurrency: 16
```

`timeoutMs` is both the default when a call omits `timeout` and the host's maximum per-call budget: a smaller explicit `timeout` wins, while a larger value is capped at `timeoutMs`. The host options do not loosen any node, provider, or tool limit that is already stricter.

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
