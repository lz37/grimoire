# Grimoire Mode 实施计划

> 2026-11-09 · 状态：待执行
>
> 本文件是 `plan/plan.md` §16（TypeScript 结构）在 “Grimoire mode” 这件事上的补充与执行清单。
> 与 `plan/plan.md` 冲突时，本文件优先；完成后必须把结论回写到 `plan/plan.md`，避免两份计划漂移。

## 0. 一句话目标

把 Grimoire 从“覆盖 dsh 默认工具面”改成 **dsh 原生的 agent preset 模式**：

- `standard` preset 完全保持 dsh 默认行为；
- 新增 `grimoire` preset，只有选择它的会话才看到远程工具、`grimoire-workflow` 和本地工具 mask；
- `/sigil` 监听常驻，整个 dsh 进程只有一份；
- 不增加 dsh 进程、pod 或额外的 host 服务；
- `dsh-grimoire` 变成薄适配层，业务逻辑分别收敛到 `packages/sigil` 和 `packages/arcanist`。

---

## 1. 所有功能都必须通过的门禁

每个可验收功能切片（一个里程碑或一个独立行为）必须按以下顺序完成，**不得先提交再补门禁**。

### Gate A：reviewer 审核

- 使用 `reviewer` subagent 审核当前 diff，不接受自审。
- reviewer 必须检查：
  - 是否遵守 host/mode、arcanist/sigil 的依赖方向；
  - 是否出现重复 `/sigil`、重复 registry、全局 prompt 泄漏；
  - 是否改变 `standard` preset 的行为；
  - 是否把 dsh 类型泄漏进 `arcanist` 或 `sigil`；
  - 测试是否覆盖真实失败路径，而不是只覆盖 happy path。
- reviewer 提出问题必须修复或明确记录为 out-of-scope；不能静默忽略。

reviewer brief 模板：

```text
Review the current diff against plan/mode.md. Do not edit files.

Check, with file:line evidence:
1. host/* never imports mode/*; mode/* never imports host/*.
2. mode does not create WebSocketServer, SigilLink, or a second registry.
3. standard preset behavior is unchanged; no global systemPrompt section.
4. /sigil is registered exactly once.
5. arcanist has no @deepseek-ai/cordis/dsh imports; sigil has no arcanist/dsh imports.
6. backfill filters by agent.session.header.agentPreset.
7. tests cover failure paths, not only happy paths.

Report findings ordered by severity. If there are none, state what you checked
and which commands/tests you inspected. Do not approve based on comments alone.
```

### Gate B：静态 E2E

“静态 E2E” 指：

- 不调用真实模型；
- 使用 scripted OpenAI stub 作为 provider；
- 但使用**真实 dsh、真实 weaved、真实 preset、真实插件、真实工具调用**；
- 断言工具面、preset 隔离、监听单例、回填和错误路径；
- 必须可重复，不依赖手工点击或 `/tmp` 里的历史状态。

每次提交前至少跑：

```bash
pnpm check
pnpm test
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --all-targets
node e2e/mode/run.mjs
```

静态 E2E 的产物写到 `e2e/mode/artifacts/<run-id>/`，至少包含：

```text
summary.json                    # 每个 scenario 的 pass/fail、断言、耗时
<scenario>/dsh.stdout.log
<scenario>/dsh.stderr.log
<scenario>/weaved-a.log
<scenario>/weaved-b.log
<scenario>/tool-calls.jsonl     # 每次 tool call 的名称、参数、结果摘要
```

`summary.json` 必须记录 commit hash（或工作树状态）和使用的 dsh/weaved 版本。

### Gate C：提交

- 每个功能切片一个 commit，不混纯重构和行为变更。
- commit 前工作树中只能有该切片的改动。
- commit body 记录门禁结果，例如：

```text
Gate: reviewer=pass
Gate: static-e2e=e2e/mode/artifacts/2026-11-09T12-00-00Z/summary.json
```

- 使用项目现有的 conventional commit 风格。
- 不允许 `--no-verify`，不允许跳过 formatter/linter/test。

### Gate D：最终真实模型实验

全部功能完成后，必须按 §11 在 `/tmp` 新建目录，用真实 `dsh` + 真实 provider 调用真实模型，完成实验后才能收尾。

---

## 2. 硬性要求

| 编号 | 要求                                                                                                           |
| ---- | -------------------------------------------------------------------------------------------------------------- |
| R1   | `standard` preset 的工具、prompt、行为与改动前完全一致；不得再全局 patch `agent-instructions`。                |
| R2   | 新增 `grimoire` preset；只有该 preset 的 Agent 注册远程工具、mask 本地工具、注册 `grimoire-workflow`。         |
| R3   | `/sigil` 监听在 dsh 进程内常驻，只注册一次；`standard` 会话不因监听存在而获得任何远程工具。                    |
| R4   | 不新增 dsh 进程、pod、独立 host 服务；host 面是同一 dsh 进程内的 Cordis service。                              |
| R5   | `dsh-grimoire` 只做 dsh 适配；WebSocket/link/registry 归 `sigil`，domain/sources/tools/runtime 归 `arcanist`。 |
| R6   | `arcanist` 不 import `@deepseek-ai/*`、`cordis`、`dsh-*`；`sigil` 不 import `arcanist` / `dsh`。               |
| R7   | `mode` 插件不创建 WebSocketServer、不 new `SigilLink`、不持有第二份 registry。                                 |
| R8   | 模式切换只发生在新会话/空会话；已有 Agent 保持创建时的 composition，不中途换工具。                             |
| R9   | `agentPreset` 是 durable session header；resume 必须恢复同一 preset，缺失 preset 时必须明确失败。              |
| R10  | 每个里程碑都必须有 reviewer 通过、静态 E2E 通过、再提交。                                                      |
| R11  | 最终必须完成 §11 的真实模型实验；失败则修复后重跑，不能以“已知问题”收尾。                                      |

---

## 3. 非目标

- 不做会话中途切换 preset 的命令或 UI。
- 不做第二个 dsh 进程/host 服务。
- 不做“关闭 `/sigil` 以省资源”的按需监听；监听常驻。
- 不改 `standard` preset 的本地 `read`/`write`/`shell`/`glob`/`grep`/`job_*`。
- 不在本工作中实现 PTC 路线、per-Agent 并发配额、Windows Job Object 验收。
- 不保留 `res://` 资源语法；本工作顺带清理残留。
- 不把 dsh 的 `ToolDefinition`、`systemPrompt`、`storageDomain`、attachment store 塞进 `arcanist` 或 `sigil`。

---

## 4. 术语

| 术语                  | 含义                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| host plane            | dsh 进程内的单例层：`/sigil`、NodeRegistry、Runtime、storage、结果存储         |
| agent plane           | preset/Agent 作用域：工具注册、mask、prompt section、push、hints               |
| preset                | dsh 原生的 `@deepseek-ai/dsh-agent-preset`，按会话选择的一套 child plugins     |
| mode                  | 本文件里特指 `grimoire` preset，不是 dsh 的 plan mode / tool presentation mode |
| static E2E            | 真实 dsh + weaved + preset + 插件，scripted provider，不调用真实模型           |
| real-model experiment | 真实 dsh + 真实 provider + 真实模型，在 `/tmp` 隔离目录里手工/半自动实验       |

---

## 5. 目标架构

```mermaid
flowchart LR
  subgraph DSH["一个 dsh 进程（一个 pod）"]
    H["host plane<br/>dsh-grimoire<br/>/sigil · NodeRegistry · Runtime · Storage"]
    P["agent plane<br/>dsh-grimoire/mode<br/>tools · prompt · masks"]
    S["standard preset<br/>dsh 默认"]
    G["grimoire preset"]
    H -->|"ctx.grimoireHost（进程内 service）"| P
    G -->|"挂载"| P
    S -.->|"不挂载"| P
  end

  A["weaved node A"] -->|"WSS /sigil"| H
  B["weaved node B"] -->|"WSS /sigil"| H
```

依赖方向：

```text
dsh-grimoire ──▶ arcanist ──▶ sigil
      └────────────────────▶ sigil
```

- `sigil`：协议、帧、认证、握手、link、hub、registry、请求关联、心跳、通知。
- `arcanist`：scope/anchor/path/domain、sources、tools、render、runtime composition、workspace mirror、fan-out、结果快照。
- `dsh-grimoire`：Cordis/dsh 适配、工具注册、system prompt、storage/attachment 端口、Agent 事件。

---

## 6. 包边界

### 6.1 `packages/sigil`

新增 `SigilHub`，把现在 `dsh-grimoire/src/index.ts` 的连接生命周期搬进来。

目标文件：

```text
packages/sigil/src/
  hub/
    hub.ts          # SigilHub：accepted、replacement、route、request、notify 事件
    server.ts       # WebSocketServer + upgrade handler
    links.ts        # 每个 node_id 的 link 表
  sigil/
    link.ts         # 已有，保留
    registry.ts     # 已有，保留
    ...
  names.ts          # 只保留 isNodeName / nodeNameMatcher
```

删除或收敛：

- `resources/res-path.ts` 的 `res://node|ws|mcp` 语法；
- `resources/selector.ts` 的 `:selector` 解析；
- `index.ts` 里对上述模块的 public export；
- 仅保留 `isNodeName`、`nodeNameMatcher` 这类真正被使用的名字校验。

`SigilHub` 责任：

- 持有 `WebSocketServer`；
- 处理 upgrade；
- 接受 handshake、认证、版本检查；
- 维护 accepted set 和 node_id → link；
- 处理同 id replacement、4003/4007 等关闭；
- 心跳与掉线；
- 暴露 `request(node, method, params, opts)`；
- 暴露 `registry`、`linkFor(nodeId)`；
- 暴露 `onNotify`、`onIdentityReplaced`、`onClosed`；
- `close()` 关闭所有 socket 和 server。

`SigilHub` 不负责：

- dsh 工具注册；
- system prompt；
- Agent 消息注入；
- storageDomain；
- attachment store。

### 6.2 `packages/arcanist`

把 `dsh-grimoire/src/adapter/runtime.ts` 里的业务逻辑收进 arcanist。

目标文件：

```text
packages/arcanist/src/
  runtime/
    compose.ts          # createArcanist(ports, options)
    bindings.ts         # workspace alias + mirror + per-node 串行化
    fanout.ts           # MCP/LSP 跨 workspace 发现
    deadlines.ts        # 默认请求预算，可由部署覆盖
  ports/
    types.ts            # RpcPort / NodeRegistryPort / GlobalStorePort / ImagePort / ...
  sources/
    fs.ts               # 已有，保留
    mcp.ts              # 已有，保留
    lsp.ts              # 已有，保留
    ...
  results/
    store.ts            # 从 dsh-grimoire/results/store.ts 移入
  push/
    gather.ts           # 从 dsh-grimoire/push/gather.ts 移入纯读取部分
    render.ts           # 从 dsh-grimoire/push/render.ts 移入纯渲染部分
```

允许：

- `arcanist` import `sigil` 的协议类型与常量（`NodeMeta`、`WorkspaceInfo`、`MAX_SEARCH_RESULTS`、`METHOD_*`、DTO）。
- 用 `RpcPort` 抽象 request；不 import `SigilLink`。

禁止：

- `arcanist` import `@deepseek-ai/*`、`cordis`、`dsh-*`；
- `arcanist` 读环境变量、开文件、连数据库；
- 把 dsh 的 `ToolRunContext` 带进 core。

`createArcanist` 的目标形状：

```ts
export interface RuntimePorts {
  readonly rpc: RpcPort
  readonly registry: NodeRegistryPort
  readonly global: GlobalStorePort
  readonly results: ResultStorePort
  readonly image: ImagePort
  readonly clock: Clock
  readonly metrics: Metrics
}

export interface ArcanistOptions {
  readonly deadlines?: Readonly<Record<string, number>>
  readonly fanout?: {
    readonly maxWorkspaces: number
    readonly concurrency: number
  }
}

export interface Arcanist {
  readonly anchors: AnchorStore
  readonly observations: ObservationStore
  contextFor(call: CallContext): ToolContext
}

export function createArcanist(ports: RuntimePorts, options?: ArcanistOptions): Arcanist
```

`contextFor(call)` 负责：

- 读取该 Agent 的 anchor；
- 组装 `bindings`、`fs`、`node`、`workspace`、`mcp`、`lsp`、`global`、`result`、`shell`、`job`、`metrics`；
- 不再接受 dsh 的 `ToolRunContext`。

### 6.3 `packages/dsh-grimoire`

目标文件：

```text
packages/dsh-grimoire/src/
  index.ts                 # host 入口：dsh-grimoire
  mode.ts                  # agent 入口：dsh-grimoire/mode
  contract.ts              # host ↔ mode 契约

  host/
    plugin.ts              # Config、SigilHub、route、createArcanist、Agent 生命周期
    ports.ts               # dsh 侧 RuntimePorts 实现
    storage.ts             # storageDomain 适配
    attachments.ts         # dsh attachment store 适配
    notices.ts             # NodeNotice -> Agent 消息

  mode/
    plugin.ts              # preset 子插件 apply
    install.ts             # RemoteToolInstaller
    definitions.ts         # createTools() -> toDshTool
    prompt.ts              # grimoire-workflow，按 Agent 注册
    policy.ts              # MASKED_TOOL_NAMES

  adapter/
    tool.ts                # ToolSpec -> dsh ToolDefinition
    schema.ts              # JSON Schema 子集
    result.ts              # ToolOutcome -> dsh result

  tools/harness.ts         # dsh 错误边界
```

`index.ts` 只做 host 面；不得 import `#src/mode/*`。
`mode.ts` 只做 agent 面；只能 import `#src/contract`、`#src/adapter/*`、`#src/tools/harness`，不得 import `#src/host/*`。

### 6.4 边界门禁

增加一个纯文本边界测试，防止 review 漏看：

```ts
// packages/dsh-grimoire/test/boundaries.test.ts
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('plane boundaries', () => {
  it('mode never imports host internals', async () => {
    for (const file of await filesUnder('src/mode')) {
      const source = await readFile(file, 'utf8')
      expect(source).not.toMatch(/from ['"]#src\/host\//)
    }
  })

  it('host never imports mode internals', async () => {
    for (const file of await filesUnder('src/host')) {
      const source = await readFile(file, 'utf8')
      expect(source).not.toMatch(/from ['"]#src\/mode\//)
    }
  })
})
```

同时保留 `arcanist` 无 dsh 依赖的门禁：

```bash
rg -n "@deepseek-ai|from 'cordis'|from '#src" packages/arcanist/src && exit 1 || true
```

---

## 7. 示例代码

以下代码是**目标签名示意**，实现时可以调整参数名，但不能改变职责边界。

### 7.1 `packages/dsh-grimoire/src/contract.ts`

```ts
import type { CallContext, ToolContext } from 'arcanist'
import type { SigilToolErrorBoundary } from '#src/tools/harness'

/** The one service the host plane publishes to the agent plane. */
export const GRIMOIRE_HOST = 'grimoireHost' as const

export interface GrimoireHost {
  /** Build one call's complete arcanist context. */
  contextFor(call: CallContext): ToolContext
  /** The process-wide dsh failure boundary. */
  readonly errorBoundary: SigilToolErrorBoundary
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    grimoireHost: GrimoireHost
  }
}
```

### 7.2 `packages/dsh-grimoire/src/index.ts`

```ts
export { name, inject, Config, apply } from '#src/host/plugin'
export type { GrimoireHost } from '#src/contract'
```

### 7.3 `packages/dsh-grimoire/src/mode.ts`

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTools } from 'arcanist'
import { toDshTool } from '#src/adapter/tool'
import { RemoteToolInstaller, type AgentToolTarget } from '#src/mode/install'
import { MASKED_TOOL_NAMES } from '#src/mode/policy'
import { registerWorkflowSection } from '#src/mode/prompt'

export const name = 'dsh-grimoire-mode'
export const inject = ['grimoireHost', 'agents', 'tools']

export interface ModeConfig {
  /**
   * Session header value this plugin installs for.
   * Omit for a dedicated single-mode deployment; `*` installs for every Agent.
   */
  readonly preset?: string
}

export function apply(ctx: Context, config: ModeConfig = {}): void {
  const host = ctx.grimoireHost
  const log = ctx.logger(name)

  const definitions = createTools().map((spec) =>
    toDshTool(spec, host.contextFor, (message) => log.debug(message)),
  )

  const installer = new RemoteToolInstaller({
    log,
    errorBoundary: host.errorBoundary,
    definitions,
    maskedNames: MASKED_TOOL_NAMES,
  })

  const belongs = (agent: Agent): boolean =>
    config.preset === undefined ||
    config.preset === '*' ||
    agent.session.header.agentPreset === config.preset

  const target = (agent: Agent): AgentToolTarget => ({
    id: String(agent.id),
    tools: {
      get: (toolName) => ctx.tools.get(toolName, agent),
      register: (definition) => agent.ctx.tools.register(definition),
      restrict: (filter) => agent.ctx.tools.restrict(filter),
      presentAs: (mode) => agent.ctx.tools.presentAs?.(mode),
    },
    inject: agent.inject.bind(agent),
  })

  const install = (agent: Agent): void => {
    if (!belongs(agent)) return
    registerWorkflowSection(agent.ctx, (message) => log.warn(message))
    installer.install(target(agent))
  }

  ctx.on('agent/created', ({ agent }) => {
    // Creation fails with us: an Agent that belongs to this preset must not
    // run with the local read/shell instead.
    install(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    installer.remove(String(agent.id))
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) {
      try {
        install(agent)
      } catch (error) {
        // A live Agent cannot fail closed by aborting creation; the installer's
        // deny state is the closed surface.
        log.error(`mode: cannot backfill agent ${String(agent.id)}: ${String(error)}`)
      }
    }
    return () => installer.dispose()
  })
}
```

### 7.4 `packages/dsh-grimoire/src/host/plugin.ts`

```ts
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { createArcanist, ResultStore } from 'arcanist'
import { parseTrustedKeys, SigilHub, SIGIL_WS_PATH } from 'sigil'
import { GRIMOIRE_HOST, type GrimoireHost } from '#src/contract'
import { buildPorts } from '#src/host/ports'
import { deliverNotice } from '#src/host/notices'
import { SigilToolErrorBoundary } from '#src/tools/harness'

export const name = 'dsh-grimoire'
export const inject = ['webServer', 'agents']

export const Config = z.object({
  trusted: z
    .array(z.object({ name: z.string().required(), key: z.string().required() }))
    .default([]),
  heartbeat: z
    .object({
      pingIntervalMs: z.natural().min(1).default(20_000),
      pongTimeoutMs: z.natural().min(1).default(45_000),
    })
    .default({}),
  lsp: z
    .object({
      formatOnWrite: z.boolean().default(false),
      configHints: z.boolean().default(true),
    })
    .default({}),
  results: z
    .object({
      ttlMs: z
        .natural()
        .min(1)
        .default(60 * 60 * 1000),
      maxBytesPerAgent: z
        .natural()
        .min(1)
        .default(64 * 1024 * 1024),
    })
    .default({}),
})

export function apply(ctx: Context, config: z.infer<typeof Config>): void {
  const log = ctx.logger(name)

  const hub = new SigilHub({
    trusted: parseTrustedKeys(config.trusted),
    heartbeat: config.heartbeat,
    now: () => new Date(),
    log,
  })

  const results = new ResultStore(config.results)
  const arcanist = createArcanist(buildPorts(ctx, hub, results))
  const errorBoundary = new SigilToolErrorBoundary()

  const host: GrimoireHost = {
    contextFor: arcanist.contextFor,
    errorBoundary,
  }

  ctx.provide(GRIMOIRE_HOST, host)

  ctx.on('tools/result', (exec) => errorBoundary.clear(exec.token))
  ctx.effect(() => () => errorBoundary.clearAll())

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.registerUpgrade({
      path: SIGIL_WS_PATH,
      handler: (request, socket, head) => hub.handleUpgrade(request, socket, head),
    })
    return async () => {
      disposeRoute()
      await hub.close()
    }
  })

  // Node identity replacement and unsolicited notices stay on the host plane.
  hub.onIdentityReplaced((replacement) => {
    const text =
      `Node ${replacement.name} replaced: node_id ` +
      `${replacement.previousNodeId} -> ${replacement.nodeId}. ` +
      `Re-check this node's status and workspace list before continuing.`
    for (const agent of ctx.agents.list()) {
      agent.inject(
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }),
      )
    }
  })

  hub.onNotify((link, notice) => {
    deliverNotice({ ctx, hub, link, notice, log })
  })

  // Anchors and snapshots are per Agent, but they belong to the host plane:
  // standard Agents simply never use them.
  ctx.on('agent/created', ({ agent }) => {
    const parent = ctx.agents
      .list()
      .find((candidate) => candidate.id !== agent.id && ctx.agents.isOwnedBy(agent.id, candidate))
    if (parent !== undefined) {
      arcanist.anchors.replace(String(agent.id), arcanist.anchors.get(String(parent.id)))
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    arcanist.anchors.delete(String(agent.id))
    results.disposeAgent(String(agent.id))
  })

  ctx.effect(() => () => {
    results.dispose()
    arcanist.observations.clear()
  })
}
```

> 注：示例把 `ResultStore` 作为 arcanist 的纯工具实例化在 host 面；如果最终决定结果快照仍由 dsh 拥有，则把 `results` 换成 dsh 的 store，但 `RuntimePorts.results` 和 Agent disposal 清理的职责不变。

### 7.5 `packages/dsh-grimoire/src/host/ports.ts`

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { NodeInfo, NodeRegistryPort, ResultStore, RuntimePorts } from 'arcanist'
import type { SigilHub } from 'sigil'
import { dshGlobalStore } from '#src/host/storage'
import { dshImageStore } from '#src/host/attachments'

export function buildPorts(ctx: Context, hub: SigilHub, results: ResultStore): RuntimePorts {
  const registry: NodeRegistryPort = {
    async list() {
      return hub.registry.list().map(projectNode)
    },
    async info(name) {
      const meta = hub.registry.findByName(name)
      return meta === undefined ? undefined : projectNode(meta)
    },
  }

  return {
    rpc: {
      request: (node, method, params, options) => hub.request(node, method, params, options),
    },
    registry,
    global: dshGlobalStore(ctx),
    results: {
      list: async (agentId) => results.list(agentId),
      read: async (agentId, id, offset, limit) => results.read(agentId, id, offset, limit),
    },
    image: dshImageStore(ctx),
    clock: { now: Date.now },
    metrics: {
      observe: (tool, milliseconds, agentId) =>
        ctx.logger('grimoire.metrics').debug(`${tool} ${milliseconds}ms ${agentId}`),
    },
  }
}

function projectNode(meta: import('sigil').NodeMeta): NodeInfo {
  return {
    name: meta.name,
    online: meta.status === 'online',
    machine: meta.machine || undefined,
    nodeId: meta.node_id,
    description: meta.description_summary || undefined,
    capabilities: [...meta.capabilities],
  }
}
```

> `projectNode` 的完整字段（`status`、`os`、`arch`、`shells`、`last_seen`）在另一个工作项里补齐；本文件只要求 mode 拆分不依赖 dsh 类型。

### 7.6 `packages/sigil/src/hub/hub.ts`

```ts
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocketServer } from 'ws'
import { NodeRegistry, SigilLink } from '#sigil/...'
import type { HeartbeatBudget, NodeNotice, SigilLogger, TrustedKey } from '#sigil/...'

export interface SigilHubOptions {
  readonly trusted: readonly TrustedKey[]
  readonly heartbeat: HeartbeatBudget
  readonly now: () => Date
  readonly log: SigilLogger
}

export interface IdentityReplacement {
  readonly name: string
  readonly previousNodeId: string
  readonly nodeId: string
}

export class SigilHub {
  readonly registry = new NodeRegistry()
  readonly #server: WebSocketServer
  readonly #links = new Map<string, SigilLink>()

  constructor(options: SigilHubOptions) {
    /* ... */
  }

  /** `ctx.webServer.registerUpgrade` handler. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    /* upgrade -> handshake -> admit -> links.set */
  }

  /** Route one call by registry name; the hub owns name -> id -> link. */
  request<T>(
    node: string,
    method: string,
    params: unknown,
    options?: { signal?: AbortSignal; deadlineMs?: number },
  ): Promise<T> {
    /* node_unknown / node_offline / link.request */
  }

  linkFor(nodeId: string): SigilLink | undefined {
    return this.#links.get(nodeId)
  }

  onNotify(listener: (link: SigilLink, notice: NodeNotice) => void): () => void {
    /* ... */
  }

  onIdentityReplaced(listener: (replacement: IdentityReplacement) => void): () => void {
    /* ... */
  }

  async close(): Promise<void> {
    /* close links and server */
  }
}
```

### 7.7 `packages/dsh-grimoire/package.json`

```json
{
  "exports": {
    ".": {
      "types": "./lib/index.d.ts",
      "default": "./lib/index.js"
    },
    "./mode": {
      "types": "./lib/mode.d.ts",
      "default": "./lib/mode.js"
    }
  }
}
```

`scripts/build.ts` 已经按 `src/**.ts` 逐个 emit，`src/mode.ts` 会自动产出 `lib/mode.js`。

### 7.8 `preset-grimoire` 配置

> 2026-11-10 落地：这份声明已内置到 `packages/dsh-grimoire/src/host/preset.ts`，由 host 插件在 `agentPresets` 服务出现时注册，profile 不再手写。下面的 YAML 是代码里那份 `PresetDefinition` 的等价参考；`e2e/mode/preset-grimoire.yml` 现在只有 host 行与 `default` 覆盖。`preset.enabled: false` 关掉内置声明；composition 自己声明同一 id 时，内置注册只记一行 warn 并让位。

```yaml
- insert:
    - id: preset-grimoire
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: grimoire
        name: Grimoire
        description: Remote nodes through weaved
        order: 5
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a coding agent powered by the {{model}} model.

          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
              instructionFileCandidates: []
              localInstructionFileCandidates: []

          - id: time-context
            name: '@deepseek-ai/dsh-time-context'

          - id: grimoire-mode
            name: 'dsh-grimoire/mode'
            config:
              preset: grimoire

          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'

          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'

          - id: delegation
            name: cordis:group
            group: true
            isolate:
              workflowEngine: true
            config:
              - id: tool-subagent-control
                name: '@deepseek-ai/dsh-tool-subagent-control'
              - id: tool-subagent
                name: '@deepseek-ai/dsh-tool-subagent'
                config:
                  provider: spawn
                  toolName: subagent
```

注意：

- 不要放 `tool-bash`、`tool-fs`、`tool-fs-search`、`tool-jobs`。
- `agent-instructions` 的清空配置必须在 preset 子行里；不要继续用顶层 `- id: agent-instructions` patch。
- `grimoire-mode` 的 `preset` 必须与 preset `id` 一致。

### 7.9 host profile patch

```yaml
# profile cordis.patch.yml
- insert:
    - id: dsh-grimoire
      name: dsh-grimoire
```

默认 preset 保持 dsh 默认：

```yaml
- id: agent-preset-registry
  config:
    default: standard
```

想默认 Grimoire：

```yaml
- id: agent-preset-registry
  config:
    default: grimoire
```

---

## 8. 功能规格

### 8.1 常驻监听

- `SigilHub` 在 host `apply` 时创建并注册 `/sigil`；与是否有 Grimoire 会话无关。
- 关闭 host 插件时：先注销 route，再 `hub.close()`，等待所有 link 关闭。
- 不允许 mode 插件创建 server、route 或 `SigilLink`。
- 不允许第二个 host 实例注册同一路径；如果 Cordis 重复加载，第二个实例必须失败并给出明确错误。

### 8.2 Grimoire preset

- preset `id` 固定为 `grimoire`。
- preset 的 child plugins 决定工具面；不要依赖 host 的全局 mask 作为主机制。
- 子 Agent 默认继承父 Agent 的 preset；`tool-subagent` 不显式设置 `agentPreset` 时必须沿用父级。
- `agent-instructions` 清空 host project 候选，只保留 dsh 的用户全局链。
- 不复制 `standard` 里本地执行工具行。

### 8.3 mode 激活

- mode 插件只在 `grimoire` preset 里挂载。
- `ModeConfig.preset` 与 preset `id` 一致；`*` 只用于单模式部署。
- `agent/created` 安装前检查 `agent.session.header.agentPreset`。
- 插件 reload 后的 backfill 也使用同一检查；`ctx.agents.list()` 是全局的，不能直接全装。
- `agent/disposed` 删除 installer 记录；Agent scope 自己负责工具和 prompt 的 unwind。
- 安装失败必须让 Agent 创建失败（fail closed），不能留下可用的本地 `read`/`shell`。

### 8.4 工具面

mode 注册的集合与 `plan/plan.md` §10 一致：

```text
node workspace anchor read write edit delete
global global_write global_edit global_delete result
mcp lsp shell glob grep
job_output job_list job_kill
```

mask 集合至少包括：

```text
read write edit glob grep lsp read_image
bash pwsh working_directory str_replace_editor
job_output job_list job_kill
skill workflow schedule_*
run_code 通过 presentAs/native 处理，不与其他 mask 混在一起
```

`standard` preset 不注册、不 mask 这些名字，保持 dsh 默认。

### 8.5 prompt

- `grimoire-workflow` section 只在 mode 安装的 Agent scope 注册。
- 不允许在 host `apply` 里调用 `ctx.systemPrompt.section`。
- section 随 Agent disposal 自动移除；插件 reload 时重新注册。
- 不允许 section 出现在 standard 会话的 prompt 中。

### 8.6 默认与选择

| 目标                             | 配置                                                                |
| -------------------------------- | ------------------------------------------------------------------- |
| 默认 standard，按会话选 Grimoire | `agent-preset-registry.default: standard`（dsh 默认）               |
| 默认 Grimoire，仍可手动切回      | `agent-preset-registry.default: grimoire`                           |
| 单模式 headless                  | 只用 `standard` 或只用 `grimoire` 的 profile；或 mode `preset: "*"` |
| 两个独立部署                     | 两个 profile，各自只加载需要的 bundle；不是本计划推荐路径           |

已有会话不能中途切换 preset；需要新会话或空会话。

### 8.7 错误与回滚

| 情况                             | 行为                                                          |
| -------------------------------- | ------------------------------------------------------------- |
| host 插件未加载，mode 插件被挂载 | mode 加载失败，错误信息说明缺少 `grimoireHost`                |
| mode 安装工具失败                | Agent 创建失败；不允许带着本地 read/shell 继续                |
| backfill 安装失败                | 记录错误；该 Agent 保持 mask 的 closed 状态，不影响其他 Agent |
| preset 定义缺失                  | dsh 拒绝 resume；错误里包含 preset id                         |
| host 插件 reload                 | route 注销、socket 关闭；节点重连后 registry 重建             |
| mode 插件 reload                 | 旧 Agent 保持原 composition；新 Agent 使用新插件实例          |
| `/sigil` 已被占用                | 启动失败，不静默换端口                                        |

---

## 9. 里程碑

每个里程碑都必须走 Gate A → Gate B → Gate C。

### M0：计划与基线

范围：

- 本文件；
- 记录当前 `standard` 行为基线；
- 把 `.dsh-dev/e2e/field` 的脚本复制/整理为受版本控制的 `e2e/mode`（不要依赖 gitignored 目录）。

验收：

- `e2e/mode/run.mjs` 在未改动代码上跑通现有 field 场景；
- 基线 summary 记录 dsh/weaved 版本和 commit hash。

提交：

```text
docs(plan): add the grimoire mode implementation plan
```

### M1：`SigilHub` 抽离

范围：

- 新增 `packages/sigil/src/hub/*`；
- 把 `dsh-grimoire/src/index.ts` 的 `WebSocketServer`、upgrade、accepted、replacement、heartbeat、registry 接线搬入；
- `dsh-grimoire` 只 `registerUpgrade` + `hub.close()`；
- 删除 `sigil/resources/res-path.ts`、`selector.ts` 中不再使用的导出，保留名字校验。

验收：

- `sigil` 单测覆盖：握手、trusted 拒绝、同 id replacement、4003/4007、heartbeat 掉线、`close()`；
- `dsh-grimoire` 测试仍通过；
- 静态 E2E 的 `s-mode-4`、`s-mode-5`、`s-mode-10` 通过；
- `rg "WebSocketServer|new SigilLink" packages/dsh-grimoire/src` 只出现在测试或没有。

提交：

```text
refactor(sigil): own the node hub and upgrade lifecycle
```

### M2：`createArcanist` 与 workspace mirror 抽离

范围：

- 新增 `packages/arcanist/src/runtime/*`；
- 把 `dsh-grimoire/src/adapter/runtime.ts` 的 `Bindings`、`NodeChains`、workspace mirror、MCP/LSP fan-out、deadline 表、`nodePort`/`globalPort`/`resultPort` 的纯逻辑搬入；
- `dsh-grimoire/src/host/ports.ts` 只保留 dsh 端口实现；
- `adapter/tool.ts` 的 `RuntimeFor` 改成 `ContextFor`；
- 用 `sigil` 的 `METHOD_*`、`MAX_SEARCH_RESULTS`、DTO，删除手抄常量。

验收：

- `arcanist` 不出现 `@deepseek-ai` / `cordis` / `#src`；
- workspace mirror、fan-out、deadline 有表驱动测试；
- `dsh-grimoire/src/adapter/runtime.ts` 删除；
- 静态 E2E 的 `s-mode-1`、`s-mode-2`、`s-mode-6`、`s-mode-8` 通过。

提交：

```text
refactor(arcanist): own runtime composition and workspace resolution
```

### M3：image / result / push 的纯逻辑

范围：

- `adapter/image.ts` 的 chunk 校验、媒体类型、尺寸、metadata 计算移入 `arcanist/src/sources/image.ts`；
- dsh 只实现 `AttachmentStorePort`；
- `results/store.ts` 移入 `arcanist/src/results/store.ts`；
- `push/gather.ts`、`push/render.ts` 的纯读取/渲染移入 `arcanist/src/push/*`；dsh 保留注入、去重、Agent 事件。

验收：

- image 的非法类型、空文件、超大、chunk 截断、version 变化都有测试；
- result store 的 TTL/LRU/Agent 隔离测试在 arcanist；
- 静态 E2E 的 `s-mode-2` 和现有 field 图片/结果场景通过。

提交：

```text
refactor(arcanist): move pure image, result, and push logic
```

### M4：host/mode 拆分与 Grimoire preset

范围：

- 新增 `contract.ts`、`mode.ts`、`host/plugin.ts`、`host/ports.ts`、`mode/*`；
- `index.ts` 只导出 host；
- package `exports` 增加 `./mode`；
- `cordis.patch.yml` 只插入 host；
- 新增 `preset-grimoire` patch/sample；
- 把 `agent-instructions` 覆盖移进 preset 子行；
- 默认 `agent-preset-registry.default: standard`。

验收：

- `standard` Agent 看不到远程工具，本地 `read` 仍在；
- `grimoire` Agent 看到远程工具，本地 `read` 被 mask；
- standard prompt 中没有 `grimoire-workflow`；
- backfill 只安装 `agentPreset === grimoire` 的 Agent；
- 子 Agent 继承父 preset；
- `/sigil` 只注册一次；
- 静态 E2E 的 `s-mode-1` 到 `s-mode-7` 全部通过。

提交：

```text
feat(dsh-grimoire): add the grimoire agent preset mode
```

### M5：清理与计划收敛

范围：

- 删除 `res://` 资源语法、selector、`selector_fallback`（如果涉及协议字段变化，先更新协议版本并记录）；
- 删除 `unplugin-macros` 和 `res://docs` 遗留注释；
- 修正 `read ...:img`、`res open` 等陈旧注释；
- 更新 `plan/plan.md` §16 的依赖图、包边界、测试计数；
- 更新 `docs/modes.md`（新建）或 `docs/index.md` 的 preset 说明。

验收：

- `rg "res://" packages crates` 只剩历史注释/内部 key（如果有，必须逐条解释）；
- `pnpm check`、`cargo fmt/clippy/test` 全绿；
- 静态 E2E 全量通过。

提交：

```text
refactor: remove the retired res:// surface and document mode
```

### M6：真实模型实验与收尾

范围：

- 按 §11 在 `/tmp` 新建隔离目录；
- 真实 dsh + 真实 provider + 真实模型；
- 完成 §11 的实验表；
- 记录日志、summary、命令、版本；
- 修复发现的问题，重新走 Gate A/B/C，再重跑。

提交：

```text
docs(mode): record the real-model acceptance run
```

如果实验暴露代码问题，修复提交单独成 commit，不混入文档提交。

---

## 10. 静态 E2E 场景

> 2026-11-09: 受版本控制的 headless harness 实际运行 `s0-standard` + `s1`～`s10`。
> 下面的 `s-mode-*` 是 Web preset 矩阵的目标定义，未在 headless harness 中实现；
> M6 已用真实 Web session 验证 standard/grimoire 隔离与默认 preset。里程碑里对
> `s-mode-*` 的引用按此口径视为历史目标，不冒充已运行的静态场景。

新增 `e2e/mode/`（受版本控制），不要依赖 `.dsh-dev`。

```text
e2e/mode/
  run.mjs
  provider.mjs
  weaved.toml.tpl
  presets.yml
  artifacts/          # gitignored
```

### 场景表

| ID          | 场景              | 断言                                                                               |
| ----------- | ----------------- | ---------------------------------------------------------------------------------- |
| `s-mode-1`  | standard 会话隔离 | standard Agent 没有 `node`/`workspace`/远程 `read`；本地 `read` 可调用             |
| `s-mode-2`  | grimoire 会话     | grimoire Agent 有 `node`/`workspace`/远程 `read`；本地 `read` 被 mask              |
| `s-mode-3`  | prompt 隔离       | standard 的 system prompt 不含 `grimoire-workflow`；grimoire 含                    |
| `s-mode-4`  | 常驻监听          | 没有 grimoire 会话时节点仍在线；随后创建 grimoire 会话，调用不需要重连             |
| `s-mode-5`  | 单例路由          | 两个 preset 同时存在时，`/sigil` upgrade 只注册一次；registry 只有一份             |
| `s-mode-6`  | backfill/reload   | reload 后 standard Agent 不被安装；grimoire Agent 被安装                           |
| `s-mode-7`  | 子 Agent 继承     | grimoire 父 Agent spawn 的子 Agent 继承 `grimoire`，拥有远程工具                   |
| `s-mode-8`  | 默认 standard     | `agent-preset-registry.default: standard` 时新会话默认 standard                    |
| `s-mode-9`  | 默认 grimoire     | 覆盖 `default: grimoire` 时新会话默认 grimoire                                     |
| `s-mode-10` | 错误路径          | host 缺失时 mode 加载失败；tool 安装失败时 Agent 创建失败；resume 缺失 preset 失败 |

### `summary.json` 形状

```json
{
  "commit": "aa5394d",
  "dsh": "0.2.1-rc.2",
  "weaved": "0.1.0",
  "startedAt": "2026-11-09T12:00:00.000Z",
  "scenarios": [
    {
      "id": "s-mode-1",
      "pass": true,
      "assertions": 8,
      "durationMs": 1200
    }
  ]
}
```

### `run.mjs` 结构

```js
// e2e/mode/run.mjs — outline, not the final implementation.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = await mkdtemp(path.join(tmpdir(), 'grimoire-mode-e2e-'))
const artifacts = path.join(root, 'artifacts')
await mkdir(artifacts, { recursive: true })

// 1. build the real artifacts this run uses.
await exec('pnpm', ['-r', 'build'])
await exec('cargo', ['build', '-p', 'weaved'])

// 2. start two real weaved nodes with their own state dirs.
const nodeA = await startWeaved({ root, name: 'node-a', port: 44001 })
const nodeB = await startWeaved({ root, name: 'node-b', port: 44002 })

// 3. start the real dsh web/headless profile with the mode patch.
//    The provider is a scripted OpenAI stub, not a real model.
const dsh = await startDsh({
  root,
  patch: 'e2e/mode/presets.yml',
  provider: 'e2e/mode/provider.mjs',
})

// 4. drive preset-scoped sessions through the dsh test API.
const standard = await dsh.createSession({ preset: 'standard' })
const grimoire = await dsh.createSession({ preset: 'grimoire' })

// 5. assert the scenarios from the table.
const results = []
results.push(await assertStandardIsolation(standard))
results.push(await assertGrimoireSurface(grimoire, nodeA))
results.push(await assertPromptIsolation(standard, grimoire))
results.push(await assertListenerStaysUp(dsh, grimoire, nodeA))
results.push(await assertSingleRoute(dsh))
results.push(await assertBackfill(dsh))
results.push(await assertSubagentInheritance(grimoire))
results.push(await assertDefaultPreset(dsh))
results.push(await assertErrorPaths(dsh, standard, grimoire))

// 6. write the evidence and exit non-zero if any scenario failed.
await writeFile(
  path.join(artifacts, 'summary.json'),
  JSON.stringify(
    {
      commit: await gitHead(),
      dsh: dsh.version,
      weaved: nodeA.version,
      startedAt: new Date().toISOString(),
      scenarios: results,
    },
    null,
    2,
  ),
)
await dsh.close()
await nodeA.close()
await nodeB.close()
process.exit(results.every((row) => row.pass) ? 0 : 1)
```

关键点：

- `startDsh` 必须加载真实的 `preset-grimoire` 配置，而不是用测试替身；
- `provider.mjs` 只替换模型输出，不替换 dsh/weaved/插件；
- 每个断言失败都要记录实际工具列表、prompt 片段和 `/sigil` route 数量；
- 失败时保留临时目录，打印路径；成功时也保留 `summary.json` 供 commit body 引用。

---

## 11. 最终真实模型实验

### 11.1 目录

```bash
ROOT=/tmp/grimoire-mode-$(date +%Y%m%d-%H%M%S)
mkdir -p "$ROOT"/{host,node-a,node-b,profile,logs,artifacts}
```

```text
$ROOT/
  host/               # dsh 宿主工作区（standard 会话用）
  node-a/             # weaved node A 的工作区
  node-b/             # weaved node B 的工作区
  profile/            # 真实实验的 cordis patch
  logs/               # dsh/weaved/tool 日志
  artifacts/          # 截图、transcript、summary
```

### 11.2 启动

- 使用当前部署的 `dsh`（`which dsh`）和 `weaved`（`cargo build` 或部署二进制）。
- provider 使用真实 Litellm endpoint 和真实模型；不得用 scripted stub。
- `weaved.toml` 使用独立 state dir、独立 trust key、`sigil = ws://127.0.0.1:<port>/sigil`。
- dsh profile 只加载 host 插件 + `preset-grimoire`；`agent-preset-registry.default: standard`。
- 记录 dsh/weaved 版本、模型名、provider、启动命令。

示例 `node-a/weaved.toml`：

```toml
node_id = "<weaved init 输出的 node_id>"
name = "node-a"
sigil = "ws://127.0.0.1:43827/sigil"
description = """Temporary Grimoire mode experiment node A."""
machine = "mode-experiment"

global_shell = true

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
```

示例启动顺序：

```bash
ROOT=/tmp/grimoire-mode-$(date +%Y%m%d-%H%M%S)

# 1. node identity + config skeleton（只写 state dir，配置自己保存）
weaved init \
  --sigil ws://127.0.0.1:43827/sigil \
  --state-dir "$ROOT/node-a/.weaved" \
  --name node-a > "$ROOT/node-a/skeleton.toml"

# 2. 按 skeleton 写 node-a/weaved.toml，然后启动节点
weaved --config "$ROOT/node-a/weaved.toml" \
       --state-dir "$ROOT/node-a/.weaved" \
  >"$ROOT/logs/node-a.log" 2>&1 &

# 3. 启动真实 dsh（profile 里带 dsh-grimoire + preset-grimoire）
dsh --profile web --patch "$ROOT/profile/cordis.patch.yml" \
  >"$ROOT/logs/dsh.log" 2>&1 &

# 4. 从 dsh 输出确认监听地址，然后在 Web UI 新建会话
```

示例 `profile/cordis.patch.yml`（按实际 bundle 调整；不要重复 insert 已在 bundle 里的行）：

```yaml
# dsh-grimoire 行由 bundle patch 插入时，这里只覆盖 config。
- id: dsh-grimoire
  config:
    trusted:
      - name: node-a
        key: 'ed25519:<node-a 公钥>'
    heartbeat:
      pingIntervalMs: 20000
      pongTimeoutMs: 45000
    lsp:
      formatOnWrite: false
      configHints: true
    results:
      ttlMs: 3600000
      maxBytesPerAgent: 67108864

# 新 preset 的完整 child list 见 §7.8；如果它由 bundle patch 声明，
# 这里只改默认选择，不要用不完整 plugins 列表覆盖。
- id: agent-preset-registry
  config:
    default: standard
```

如果需要在本 profile 里新增 `preset-grimoire`，把 §7.8 的完整 YAML 放进
`profile/cordis.patch.yml` 的 `insert` 列表；不要只写一个 `grimoire-mode`
子行，否则 preset 会缺少 persona、instructions、compaction 和 delegation。

真实模型通过 dsh profile 的 provider 配置接入 Litellm；模型名和 base URL 记录在
`$ROOT/artifacts/summary.md`。不要用 `e2e/mode/provider.mjs` 替代真实 provider。

### 11.3 实验表

| 实验             | 操作                                                                                  | 必须观察到                                                               | 证据                  |
| ---------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------- |
| E1 standard 隔离 | 新建 standard 会话，要求模型 `read host/hello.txt`、`write host/out.txt`              | 使用本地工具；结果在 `host/`；没有 `node`/`workspace` 工具               | transcript、文件 hash |
| E2 grimoire 远程 | 新建 grimoire 会话，要求模型 `node` 列表、`workspace open node-a`、`read/write/shell` | 工具来自远程；文件只出现在 `node-a/`，`host/` 不变                       | transcript、两侧 hash |
| E3 常驻监听      | 关闭所有 grimoire 会话，等待 30s，再新建 grimoire 会话                                | 节点一直在线；新会话调用不需要节点重连；handshake 只有 1 次              | dsh/weaved 日志       |
| E4 单例路由      | 同一进程同时存在 standard 和 grimoire 会话                                            | `/sigil` 只有一条 route；registry 一份；无端口冲突                       | 启动日志、netstat     |
| E5 默认 preset   | 分别用 `default: standard` 和 `default: grimoire` 启动                                | 新会话按配置进入对应模式                                                 | transcript            |
| E6 子 Agent      | grimoire 父 Agent spawn 子 Agent，要求子 Agent 读远程文件                             | 子 Agent 继承 grimoire，拥有远程工具                                     | transcript            |
| E7 错误路径      | standard 会话要求 `node` 工具；grimoire 会话指向离线节点                              | standard 没有该工具；grimoire 得到 `node_offline`/`ws_unknown`，不落本地 | transcript            |
| E8 清理          | 关闭会话、dsh、weaved                                                                 | 无残留 `/sigil` 监听、无孤儿 weaved/MCP/LSP 进程                         | `ps`、端口检查        |

### 11.4 收尾条件

- 8 个实验全部通过；
- 每个实验都有 transcript 或日志路径；
- 文件 hash 证明 remote 写入没有落到 host，standard 写入没有落到 node；
- 没有“已知问题”留在实验记录里；有问题就修复、重新走 Gate A/B/C，再重跑；
- 最终 summary 写入 `$ROOT/artifacts/summary.md`，并把关键结论回写 `plan/plan.md`。

---

## 12. 风险与处理

| 风险                                                 | 处理                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 复制 `standard` preset 导致漂移                      | 在 `preset-grimoire` 旁注明来源；加一个测试断言关键 child rows（compaction/delegation/persona）存在 |
| preset 子插件加载顺序导致 Agent 创建时 mode 未就绪   | preset 在 Agent 创建前完成 mount；backfill 兜底；测试覆盖 reload                                    |
| `ctx.agents.list()` 是全局的，backfill 误装 standard | 强制 `agentPreset` 过滤；测试 `s-mode-6`                                                            |
| mode 插件创建第二份 socket/registry                  | 边界测试 + 代码审查 + `rg` 门禁；host 是唯一 `new WebSocketServer`                                  |
| prompt section 泄漏                                  | 只在 agent scope 注册；`s-mode-3` 断言                                                              |
| 已有会话无法切换 preset                              | 文档明确“新会话/空会话”；不提供中途切换                                                             |
| `agentPreset` 缺失（旧会话/headless）                | `preset: "*"` 或专用 profile；测试覆盖                                                              |
| 协议字段删除（selector_fallback）导致旧节点不兼容    | 先升协议版本，记录在 plan；必要时分两个版本过渡                                                     |
| 静态 E2E 依赖 gitignored 目录                        | 本计划要求把 `e2e/mode` 纳入版本控制                                                                |
| 真实模型实验受 provider/配额影响                     | 记录 provider/model；失败重试；不以 stub 结果替代真实实验                                           |

---

## 13. 完成定义（DoD）

- [ ] `standard` preset 行为与基线一致，且有测试。
- [ ] `grimoire` preset 存在，Web UI 可选择；`default` 可配置。
- [ ] host 监听常驻，`/sigil` 只有一份。
- [ ] mode 插件不创建 socket/registry。
- [ ] host/mode、arcanist/sigil 边界测试通过。
- [ ] `adapter/runtime.ts` 删除，业务逻辑在 arcanist。
- [ ] `index.ts` 只做 host 适配；`mode.ts` 只做 agent 适配。
- [ ] `res://` 资源语法和 selector 残留清理完成。
- [ ] `pnpm check`、`pnpm test`、`cargo fmt/clippy/test` 全绿。
- [x] 现有全量静态 E2E（`s0-standard` + `s1`～`s10`）全绿；Web preset 隔离由 M6 E3/E4/E5 的真实 session 覆盖。
- [ ] §11 真实模型实验 E1～E8 全绿。
- [ ] `plan/plan.md` 与 `docs/` 已回写，`plan/pending.md` 已处理。
- [ ] 每个里程碑的 reviewer 结论和静态 E2E 证据都在 commit body 或 artifacts 中可追溯。

---

## 14. 提交顺序（建议）

```text
docs(plan): add the grimoire mode implementation plan
refactor(sigil): own the node hub and upgrade lifecycle
refactor(arcanist): own runtime composition and workspace resolution
refactor(arcanist): move pure image, result, and push logic
feat(dsh-grimoire): add the grimoire agent preset mode
refactor: remove the retired res:// surface and document mode
docs(mode): record the real-model acceptance run
```

每个 commit 前必须完成：

1. reviewer 审核通过；
2. 静态 E2E 通过；
3. `pnpm check` / `pnpm test` / Rust 门禁通过（按改动范围）；
4. 工作树只包含该切片；
5. commit body 记录 Gate 结果。

最终以 `$ROOT/artifacts/summary.md` 和 `plan/plan.md` 的回写作为“完成”的唯一依据。
