# Grimoire Pkl 工具契约全量落地执行文档

> 2026-11-17。本文是实施顺序、模块边界和验收清单，不把目标写成当前能力。
>
> `plan/plan.md` §22–§29 是行为背景；`conformance/tools/*.pkl` 是模型面、target、selector、执行模式和 advisory 的机器可读真源。冲突时先修 Pkl 或明确修订契约，不在代码里偷偷采用第三套规则。

## 0. 总结论

采用一条单一生产链：

**Pkl → 编译期宏求值与归一化 → Arcanist 工具注册表 / target 与 advisory 元数据 → 业务 operations → native 或 host ports。**

另有三条共享 Rust 核心链，不在 TypeScript 重写算法：

- `familiar/crates/schema-ts`：native 给 weaved 节点端，WASM 给 dsh 端/global MCP；同一包也可供前端复用；
- `crates/vfs-core` + `crates/result-core`：native 给 weaved，WASM 给宿主 global result provider；
- `crates/image-core`：仅在节点 native 编译，给图片读取做真实裁剪/缩放；不做 WASM 包，dsh/前端只接收处理后的图片附件。

最终一次性删除 15 个 grouped 工具及旧 `node/workspace/anchor/global_*` 模型面，只注册 Pkl 声明的 41 个平铺工具。开发期间可以逐层实现和测试，但不公开半套兼容面。

## 1. 当前基线与本轮已修正声明

### 1.1 代码事实

- 当前模型面仍是 15 个 grouped 工具；41 个 Pkl 文件没有生产消费者。
- `familiar/crates/schema-ts` 已是 weaved `mcp.describe` 的唯一 schema→TS 渲染核心；code-mode 渲染有库和测试，但没有生产调用方。
- 当前 selector 主要是 numeric/logical line；Pkl 的 folded、item、real-line、image profile 需要完整落地。
- 当前 LSP 只有部分查询；target 要求的其余 LSP 操作、workspace-only 校验和写后诊断仍需补齐。
- 当前没有统一 `wait`、global execution result、权限化 `subagent`、idle wake；`ws_open` 也不会自动启动 MCP。
- 当前图片路径只做格式校验、字节读取、分片与附件保存；没有 crop/scale。

### 1.2 已写入 Pkl 的修正

1. `TargetParameter.kinds` 结构化声明 `global/node/workspace`；`SelectorParameter.profile` 结构化声明 `logical/item/real-line/image`。它们是内部元数据，宏生成模型 JSON Schema 时必须删除。
2. 所有 `lsp_*` 只接受 `ws:<workspace>`；global 和裸 node 都没有 LSP。
3. LSP timeout 统一为必填整数秒、5–300；`shell` 与 `mcp_tool_call` 的 timeout 都是必填整数毫秒、最小 1，不虚构 300 秒上限。
4. `shell.description` 是可选的调用级显示摘要；`job_ls` / `job_kill` 参数不变。后台 job 保存并投影这个摘要。
5. `edit` / `write` 同时声明：
   - `lsp-diagnostics`：workspace 内、配置 LSP 匹配变更文档时，返回同一 mutation version 的非空 error/warning/information/hint；
   - `lsp-config`：缺少匹配配置时的条件建议；
   - `edit` 另保留 `retry`。
6. `delete` 不声明自动 LSP 诊断。删除后的 deleted URI 没有有效文档诊断，其他文件也缺乏 workspace 级版本与完成信号；不能用空结果制造安全假象。
7. `mcp_call` / `mcp_describe` 改名为 `mcp_tool_call` / `mcp_tool_describe`，与 `mcp_reload` 等 server 生命周期操作明确分名；旧名称不保留 alias。
8. 删除重复的 `ws_reload`，工具总数降为 41；LSP/MCP 配置重载分别由 `lsp_reload` / `mcp_reload` 承担。
9. `mcp_reload`、`lsp_reload` 的 timeout 只限制等待，不取消已接受 reload；`ws_close` 增加必填毫秒 timeout，并声明 `ws_in_use` 与 `ws_close_in_progress` 失败路径。
10. `selector-cases` 仅是回归语料；selector 及所有双实现模块必须收敛到单 Rust core 的 native/WASM 编译产物，见 §8.2。

本轮 Pkl 的 `lsp-diagnostics` 是对 `plan/plan.md` §29 的明确修订。实施第一阶段必须同步 §29.1 的 `carries`、§29.2/§29.4 的矩阵和验收，不得保留“write/edit 不得产生 diagnostics”的旧句子。

## 2. 权威边界与不变式

### 2.1 Pkl 负责什么

Pkl 直接决定：

- `name`、`description`、`parameters`、`required`；
- `adapter`、`execution`、`execution_parameter`、`interruptible`；
- `resultable`、`next_selectable`、`advisories`；
- 参数附带的 `target.kinds` 与 `selector.profile`；
- object 的 `properties/required/additionalProperties`、enum、整数上下限和数组 item 形状。

`Tool.Tool.description`、参数 description、Advisory.condition 都复制给模型或供人审计；**运行时不解析这些自然语言字符串推导行为**。机器行为只读结构化字段。

工具级和嵌套参数级 `description` 提到其他 Grimoire 工具时，精确工具名必须用 Markdown 反引号包裹，例如 `` `result_read` ``、`` `mcp_tool_call` ``；普通英文动词不机械加引号。P0 的结构扫描覆盖所有 description，不允许只修顶层示例。

### 2.2 TypeScript 负责什么

- 编译期把 Pkl 归一化为 JSON-safe `ToolContract[]`；
- 注册 `adapter -> operation`；
- target/default/permission 解析与调用编排；
- dsh/host 适配、异步工作所有权、消息和存储；
- 将核心返回的中立 DTO 投影成工具结果，不重复实现 fold/selector/schema/image 算法。

### 2.3 Rust 负责什么

- schema→TS/Markdown、selector/VFS、result 字节与页面、图片像素处理；
- weaved RPC 与节点资源生命周期；
- 同一核心跨 native/WASM 的确定性输出。

### 2.4 全局不变式

- 41 个工具、23 个 `next_selectable`、2 个 `resultable`、1 个 `interruptible`；只允许 Pkl 改变这些集合。
- 只有 `subagent` 是 async，只有 `shell` 是 `by_parameter(run_in_background)`，只有 `wait` 可中断。
- `kinds/profile` 不出现在模型 JSON Schema；description 不被代码解析。
- 所有 target 先过权限，再做存在性检查和 RPC；拒绝统一为 `target_denied`。
- 所有 LSP 与 LSP advisory 只在 workspace 生效。
- 静态资源走 `next_selector`，动态执行溢出走 result；`mcp_res` 永不转 result。
- foreground shell 无 advisory；后台 job/subagent 完成通知归生产者，`wait` 不拥有或转发它们。
- native 与 WASM 调同一 Rust 函数；TS 不得出现第二套算法。

## 3. 目标结构

```mermaid
flowchart LR
  Pkl[conformance/tools/*.pkl] --> Macro[compile-time Pkl macro]
  Macro --> Catalog[ToolContract catalog]
  Catalog --> Registry[41-tool registry]
  Registry --> Pipeline[target/permission/execute/project]
  Pipeline --> Ops[adapter operations]
  Ops --> Host[dsh/host ports]
  Ops --> Sigil[Sigil RPC / weaved]

  Schema[JSON Schema / MCP catalog] --> SchemaTs[familiar-schema-ts]
  SchemaTs --> SchemaNative[native weaved]
  SchemaTs --> SchemaWasm[schema-ts WASM]
  SchemaWasm --> GlobalDescribe[host/global describe + frontend]

  Vfs[vfs-core] --> ResultCore[result-core]
  Vfs --> VfsNative[native selectors]
  Vfs --> VfsWasm[host WASM]
  ResultCore --> ResultNative[node/ws results]
  ResultCore --> ResultWasm[global result WASM]

  Image[image-core + image crate] --> ImageNative[node image transform]
```

## 4. 编译期 Pkl contract kernel

### 4.1 依赖与构建

新增为开发/构建依赖，而不是运行时依赖：

- `@pkl-community/pkl`：宏中求值；
- `@pkl-community/pkl-typescript`：生成 raw Pkl DTO 类型；
- `unplugin-macros`：在 build/test 编译期执行宏并内联值。

接入点：

- `packages/arcanist` 的 esbuild 添加 macro plugin；
- Vitest 添加同一 macro plugin；
- macro 模块只含可擦除 TypeScript，使用 relative import，不依赖 `#arcanist/*` alias；
- raw DTO 生成文件进入明确的 generated 目录并由 `.gitignore` 排除，`prebuild` / `pretest` / `precheck` 先生成；
- 生产 `lib` 只含内联字面量，不含 Pkl evaluator、Pkl 文件路径或 `@pkl-community/*` import。

### 4.2 宏输入与输出

伪代码：

```ts
// contracts/pkl.macro.ts：仅编译期运行
export function loadContracts(): readonly ToolContract[] {
  const files = sortedPklFiles('conformance/tools/*.pkl')
  return files.map(evaluateAndNormalize)
}

// contracts/catalog.ts：被打包器在编译期替换为字面量
import { loadContracts } from './pkl.macro.ts' with { type: 'macro' }
export const CONTRACTS = loadContracts()
```

归一化一次完成：

1. 按文件名排序求值，校验 `output.value` 是 `Tool.Tool`；
2. 复制 description 原文；
3. 把 `Mapping<String, Parameter>` 递归变成 JSON Schema object；
4. 从参数提取 `kinds/profile` 到内部 metadata，再从模型 schema 删除；
5. 保留 enum、minimum/maximum、items、封闭 object 与 required；
6. 生成稳定的 `advisories` 顺序和 `trigger/kind/carries` 注册键；
7. 校验 adapter、执行字段和互斥关系，失败让构建失败。

宏返回 plain JSON value，不返回 Pkl object、class instance、函数或 Promise。

### 4.3 注册表与 operation 绑定

`createTools(CONTRACTS, OPERATIONS, runtime)` 只做组合：

- 每个 contract 恰好对应一个 operation；
- operation 名缺失、重复或有多余注册都在启动前失败；
- `ToolSpec` 增加内部 metadata，但 dsh schema 仍只接收 name/description/parameters；
- `packages/arcanist/src/tools/schema.ts` 与 dsh adapter 支持嵌套 object properties/required/additionalProperties；
- `BUILT_IN_TOOL_POLICY` 只管 dsh 内建遮蔽，只有 `subagent` 从 inherit 改为 replace，其他插件工具不受影响。

通用管线只编排一次：

`schema validation → target/default 解析 → permission → operation → 中立 outcome → result/next 选择 → sync advisory 收集 → adapter 投影。`

失败路径也经过同一个 outcome 投影，确保 `edit_ambiguous` 的 `retry` 带结构化 fields，而不是拼进错误文案后丢失。

### 4.4 设计模式约束与代码样例

只使用下面四组模式。它们是函数注册、窄接口和显式状态迁移，不是新增 class 继承体系。

#### Registry + Composition Root + Strategy

- **Registry** 只保存 `Pkl adapter -> operation`；**Composition Root** 只在 `createTools` 组装 catalog、operations 和 runtime；每个 operation 是可替换的 **Strategy**。
- operation 是普通函数，不为 41 个工具建立 abstract class、factory 或逐工具继承树。
- 启动前同时拒绝 missing 与 extra 注册；未知 adapter 不允许运行到调用时才失败。

```ts
type Operation = (args: ValidatedArgs, ctx: ToolContext) => Promise<ToolOutcome>

const OPERATIONS: Readonly<Record<string, Operation>> = {
  'mcp.tool_call': mcpToolCall,
  'mcp.tool_describe': mcpToolDescribe,
  'mcp.reload': mcpReload,
  'workspace.close': workspaceClose,
  // 其余 operation 同样以函数注册，不建立工具基类。
}

export function createTools(
  contracts: readonly ToolContract[],
  runtime: Runtime,
  operations: Readonly<Record<string, Operation>> = OPERATIONS,
): ToolSpec[] {
  assertExactAdapters(contracts, operations) // missing 与 extra 都在启动前失败
  return contracts.map((contract) => ({
    name: contract.name,
    description: contract.description,
    parameters: contract.parameters,
    execute: (args, ctx) =>
      executeContract(contract, operations[contract.adapter]!, args, ctx, runtime),
  }))
}
```

#### 固定 Pipeline，不用动态责任链

所有工具经过同一条固定顺序；步骤不能按 description 动态拼链，也不允许 operation 绕过权限直接调用 RPC。

```ts
async function executeContract(
  contract: ToolContract,
  operation: Operation,
  rawArgs: unknown,
  ctx: ToolContext,
  runtime: Runtime,
): Promise<Produced> {
  const outcome = await (async (): Promise<ToolOutcome> => {
    const args = validateArguments(contract.parameters, rawArgs)
    const target = await resolveTarget(contract, args, ctx.defaultTarget)
    await authorizeTarget(ctx.agentId, target, runtime.permissions)
    return operation(args, { ...ctx, target, runtime })
  })().catch(errorOutcome)
  return projectOutcome(outcome, contract) // 成功和失败共用 next/result/advisory/error 投影
}
```

#### Ports & Adapters

- 核心只暴露窄 DTO 接口；WASM、native RPC、host storage 和时钟都在边缘适配。
- 适配器不做第二套算法。下面两个 `DescribePort` 最终必须进入同一个 `schema-ts` Rust 核心，只是一个经 native RPC、一个经 WASM。

```ts
type DescribePort = (input: DescribeInput) => Promise<DescribeDocument>

const wasmDescribePort =
  (core: SchemaTsWasm): DescribePort =>
  (input) =>
    core.renderDescribe(input)

const remoteDescribePort =
  (rpc: RpcPort, target: NodeTarget): DescribePort =>
  (input) =>
    rpc.request(target.node, 'mcp.describe', { ...target, input })
```

#### 生命周期 State Machine

- MCP、LSP、job/subagent、workspace close 都集中定义状态和合法迁移；定时器、RPC 与通知只推进状态，不各自发明一套隐含状态。
- 纯 transition 决定能否迁移，副作用在 manager 执行。`ws_close` 在发现其他 Agent holder 时不得先移除绑定或停止进程。

```rust
pub enum WorkspaceState {
    Open { holders: BTreeSet<AgentId> },
    Closing { owner: AgentId },
    Closed,
}

pub fn begin_close(state: &mut WorkspaceState, caller: AgentId) -> Result<(), CloseError> {
    match state {
        WorkspaceState::Open { holders }
            if holders.iter().any(|holder| *holder != caller) =>
        {
            return Err(CloseError::InUse);
        }
        WorkspaceState::Open { .. } => *state = WorkspaceState::Closing { owner: caller },
        WorkspaceState::Closing { .. } => return Err(CloseError::AlreadyClosing),
        WorkspaceState::Closed => return Err(CloseError::Unknown),
    }
    Ok(())
}
```

**明确不采用**：动态 Chain of Responsibility、Template Method 工具基类、AbstractFactory 工具族、Visitor 渲染树、通用事件总线代替显式状态。只有出现本文未覆盖的真实变化点才能新增模式，且必须先修订本节。

## 5. schema-ts：weaved native 与 dsh/前端 WASM 复用

### 5.1 核心和适配器

双编译的目的很明确：**weaved 节点端 native，dsh 端 WASM，两端调用同一套 schema→TS 逻辑，不维护重复实现。** 前端复用是同一 dsh 包的附带收益，不是另起一套渲染器或图像处理路径。

保留 `familiar/crates/schema-ts` 的 borrowed native API 和现有 golden；增加 owned Serde DTO 与单一 JSON entry point。核心只依赖 `serde`/`serde_json`，不引入 fs、Tokio、weaved 或浏览器 API，也不提供二进制入口。

新增薄适配器：

- `familiar/crates/schema-ts-wasm`：`cdylib`/`rlib`，只把 JSON string 转交同一核心并返回 JSON string；
- `packages/schema-ts`：异步加载 `--target web` 生成的 ESM/WASM，导出 `renderTool`、`renderMcpDescribe`、`renderCodeModeSdk`。parity test 直接对照 native crate 与 WASM 库，不经过子进程。

请求使用 versioned operation envelope，错误使用稳定 code；schema 本身不支持的结构仍按现有行为降级为 `unknown + degraded`，不把降级变成传输错误。保留 inputSchema 缺省 `{}`、outputSchema 当前不参与渲染、tool 数组顺序和现有 `{tool,sdk}` wire 结果。

### 5.2 消费关系

- node/ws `mcp_tool_describe`：weaved 继续直接调 native crate；
- global `mcp_tool_describe`：dsh 端调 `packages/schema-ts` 的 WASM 加载器，与节点渲染完全一致；
- 前端：可复用同一包渲染工具 schema/MCP describe，不引用 arcanist、dsh 或 Node fs；
- code-mode SDK 仍不接入生产，除非另有 PTC 契约，不能借 WASM 包暗中开放 code-mode。

### 5.3 产物与加载

wasm-bindgen 产物放 `packages/schema-ts/lib/wasm`，沿用 `lib` ignore/package files 约定。加载器：

- 浏览器由调用方传入 WASM URL/bytes 或由 bundler 解析资产 URL；
- Node 测试显式读构建后的 bytes；
- import 时不做顶层初始化、不访问 fs、不假设 HTTP 服务；
- 初始化完成后才暴露调用；
- 大 schema 的输入输出大小单独设预算，`MAX_DEPTH=20` 不被误认为总字节限制。

## 6. 开发环境与 WASM 工具链

修改 `flake.nix`：

- dev shell 增加与 lockfile 对齐的 `wasm-bindgen-cli`；
- 在当前 flake pin 中确认对应 attribute 存在，不能用 live unstable 的结果替代 pin 验证；
- 构建脚本读取 CLI 版本并与 `Cargo.lock` 的 `wasm-bindgen` 完全匹配。

修改 `rust-toolchain.toml`：targets 增加 `wasm32-unknown-unknown`。flake 继续引用该 toolchain 文件；**不要**把 wasm target 加进 flake 的 host `systems`，也不要求用户手工 `rustup target add` 或 `cargo install`。

`wasm-bindgen` 只作为 WASM adapter 的 target/feature dependency，native weaved 不增加 wasm 运行时依赖。生成物、WASM glue 和 raw DTO 均不进 git。

## 7. target、默认目标与权限

实现 `packages/arcanist/src/domain/target.ts`、`permissions.ts` 和宿主持久索引：

1. 只接受 `global` / `node:<name>` / `ws:<name>`；异常 target 在路由前报 `target_invalid`。
2. 显式 target 完整替换默认目标；`set_default_target` 只改调用者，省略清空。
3. workspace 在宿主 catalog 全局唯一，包含离线绑定；`ws_ls` 省略 target 时不回落默认 node。
4. `TargetParameter.kinds` 驱动静态可接受集合和 operation 路由，operation 仍可附加 `ws_ls` 等例外语义。
5. `subagent.permissions` 使用封闭 object；allow 省略/空数组、deny 优先、node 覆盖其 ws、global 独立。
6. 子 Agent 权限必须是父权限子集，创建后不可变；默认目标不继承。
7. `grimoire_agents` 持久化 child Session 的权限和当前 default target；创建失败清理，冷启动/插件重载恢复，记录缺失失败关闭。
8. `node_ls/ws_ls` 先过滤权限；任何越权都在存在性检查之前返回 `target_denied`。

`AnchorStore` 的整组替换语义可以迁移成 `DefaultTargetStore`，但删除跨 Agent 设置和 anchor 合并模型，不保留兼容 alias。

## 8. vfs-core、selector 与静态续读

### 8.1 核心边界

新增 `crates/vfs-core`，只处理：

- typed selector 解析；
- logical/folded/real-line/item 坐标；
- 稳定排序后的窗口、raw 规则、默认页；
- `next_selector`；
- 图片 token 的语法解析，像素处理交给 image-core。

Pkl profile 与核心 driver 一一对应：

| profile     | 语义                                            |
| ----------- | ----------------------------------------------- |
| `logical`   | logical + folded + raw；默认 folded:1-2000      |
| `item`      | 条目编号；拒绝 raw                              |
| `real-line` | 真实行号；raw 只去编号                          |
| `image`     | logical/folded/raw 之外，允许一个互斥 img token |

operation 提供中立 `entries/documents`，核心返回 page，不再由每个 source 各写 selector 分支。宿主静态字符串选择走 `vfs-core` WASM；weaved 走 native。

`conformance/selector-cases.json` 只是回归语料，**不是允许两套实现长期存在的 parity 方案**。当前 `packages/arcanist/src/selection/select.ts` 与 `crates/weaved/src/selection/selector.rs` 各自解析、归并和生成 next，必须迁入同一 `vfs-core`；最终删除 TypeScript `parseSelector/normalize/nextSelector` 算法，而不是继续修改两边让测试对齐。

### 8.2 双实现清零任务：一个核心，native/WASM 两种编译产物

P5 开始先建立全仓 **dual-implementation inventory**，并在 P10 关闭。凡是 native/node 与 host/dsh 两端各有一份相同领域算法的模块，一律采用：

**单一纯 Rust 核心 + 同一 DTO + native adapter + WASM adapter + 删除旧双实现。**

| 模块                                                       | 当前或目标双实现风险                                    | 最终单源归属                                      |
| ---------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| selector 解析、clamp/merge、next                           | TS `selection/select.ts` + Rust `selection/selector.rs` | `vfs-core`                                        |
| logical/folded/real-line/item 渲染、折叠和分页             | TS selection/render 与 weaved selection                 | `vfs-core`；最终文本生产者同时负责 fold/page      |
| JSON Schema → TS/Markdown                                  | weaved native 与 global/frontend host 消费              | `familiar/crates/schema-ts`；禁止新增 TS renderer |
| result JSONL、facts、stream、retention、TTL、janitor、next | weaved 与宿主 global result                             | `result-core`                                     |
| 后续 inventory 发现的任何同算法副本                        | 不得以“已有 golden”豁免                                 | 同样抽 Rust core，native/WASM 共用                |

硬性约束：

1. 核心不含 fs/net/time/async/tokio；I/O、时钟、epoch、存储和 RPC 全部注入边缘 adapter。
2. native 与 WASM 调同一 Rust entry point；不得为核心逻辑另写 TypeScript fast path、host fallback 或 WASM 专用算法。
3. `selector-cases` 及其他 golden 同时跑 native 与 WASM，用来证明**同一核心跨编译目标确定**，不再用来证明两个实现相互追平。
4. 每迁完一行 inventory 就删除旧实现、旧测试副本、兼容 re-export 和调用分支；P10 用源码面 drift test 拒绝 TS 中重新出现 selector/fold/schema/result 算法。
5. image-core 只有节点 native 消费者，不构成双实现例外；若未来 host 也要执行像素算法，必须复用同一 Rust core，不得新增 JS 图像算法。

门禁不是“TS 与 Rust 测试都绿”，而是：**旧算法源码已删除，native/WASM 产物来自同一 crate，所有原消费者已切到对应 adapter。**

### 8.3 静态资源

- `node_info` 只分页 description，身份/metadata 完整保留，不恢复 node.describe RPC；
- `ws_stat` 合并 LSP/MCP 为稳定排序的 `{kind,server,status}` services 页，身份/path/environment 完整保留；
- `mcp_tool_describe` 支持 selector；
- `mcp_res` 在所有 target 直接分页，永不产生 result id；
- `result_read/result_ls` 的 target 只选择 provider，不混淆 global 文件与 execution result。

## 9. imageSelector 与多媒体库

### 9.1 库选择

首版使用 [`image 0.25.10`](https://docs.rs/image/latest/image/)：

```toml
image = { version = "0.25.10", default-features = false, features = ["png", "jpeg", "webp"] }
```

理由：同一 crate 提供内存解码、`DynamicImage::crop_imm`、resize、PNG 编码和 `ImageReader`/`Limits`；关闭默认格式可减少依赖和节点交叉编译风险。解码前设置 width/height/max_alloc，不能只在解码后检查文件字节。

不采用：

| 候选                  | 决定                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------- |
| `fast_image_resize`   | 首版不引入；它只解决 resize，额外 alpha/SIMD feature 复杂度需要真实性能数据才值得承担 |
| `sharp` / libvips     | 不采用；绑定系统 libvips，不适合当前无系统依赖的节点核心                              |
| FFmpeg                | 不采用；进程和系统依赖过重，静态图 crop/scale 不需要                                  |
| JS canvas / JS 解码库 | 不采用；会让 host/node/前端各自产生不同像素语义                                       |

### 9.2 image-core 契约

新增 `crates/image-core`，输入原始 bytes、media type 和一个 transform，输出图片 bytes与 metadata。**它只编译为 native 并链接进 weaved，不新增 `image-core-wasm` 或对应 pnpm WASM 包。** weaved 的文件、版本、分片、取消和附件协议留在外层；dsh/前端只接收最终附件，不执行像素处理。

- `img`：原字节、原 media type，完全保持现状；
- `img:rect=X,Y,W,H`：X/Y 为零基，W/H 必须大于零，矩形必须完全在图内，不自动 clamp；
- `img:scale=R`：R 必须有限且大于零，保持宽高比，宽高分别 round 后至少为 1，使用 `resize_exact(..., Lanczos3)`；
- 一个 selector 只能有一个 image token，rect/scale 不与 raw/文本范围组合；
- transform 后统一输出 PNG，media type 为 `image/png`，不写回源文件；
- 解码后先应用可获得的 EXIF orientation，再解释用户坐标；
- 只支持静态 PNG/JPEG/WebP transform。GIF 可原始读取，但 transform 拒绝；动画 WebP 或解码器无法保证静态语义的输入同样拒绝，不静默取第一帧；
- 输入仍受现有 `MAX_IMAGE_BYTES` 限制，另设解码宽高、总像素、max_alloc、输出像素和编码字节上限，所有运算先检查溢出再分配；
- global 不开放图片；node/ws 使用同一规则，ws 相对路径、node 绝对路径不变。

`FsImageParams` 增加可选 transform，`ImagePort.read` 传结构化选项；附件存储仍只接收最终 bytes 和最终 media type。原始 version 继续绑定源文件版本，transform 不制造第二份磁盘文件。

验收覆盖：PNG/JPEG/WebP 的 crop/scale、EXIF、透明通道、边界坐标、非法/非有限 scale、动画拒绝、超大尺寸与分配上限、原图不变、输出 PNG sniff 和现有 base64 分片回归。

## 10. LSP 与写后诊断

### 10.1 平铺工具

先复用现有 exchange/manager，再补 Pkl 声明的缺失操作：capabilities、code actions、implementation、reload、rename、rename_file、request、stat、symbols、type_definition。只有真正需要节点能力的操作才增加 Sigil RPC；host 投影不伪造 RPC。

所有 15 个工具：

- 只接受 workspace target；
- timeout 按 Pkl 必填并传递,LSP 查询使用 5-300 秒;
- selector 按各自 profile 由 vfs-core 处理;
- `lsp_diagnostics` / `lsp_definition` / `lsp_hover` / `lsp_implementation` / `lsp_code_actions` 的 frozen `logical` profile 与 P10 前 grouped `lsp` 的 item/300 共存:flat RPC 显式携带 profile,缺省保持 legacy item;logical 返回独立文本页并支持 folded/raw/默认窗口,不得改写 Pkl 或旧 grouped 结果;
- global/node target 在发 RPC 前拒绝。

### 10.2 `lsp-diagnostics` advisory

`edit/write` 成功后，operation 记录 `{node,workspace,path,version}`。provider：

1. 仅 workspace mutation 触发；global/node 不写 advisory；
2. 找匹配该文档的已配置 LSP server，复用 mutation 已排队的 version；
3. 用同一 version 请求诊断，避免把后续版本或旧快照混入；
4. 返回所有非空 severity：error、warning、information、hint；
5. 携带结构化 `{path,version,server,diagnostics[]}`，每项保留 range、severity、code、source、message；
6. 同一路径/version/诊断快照去重，空数组不产 advisory；
7. provider 未挂载、无 server、版本被取代、超时或失败都不改变已成功写入的结果。

配置建议 `lsp-config` 与诊断是独立条目，可以同时出现；诊断排在配置建议前。`edit_ambiguous` 没有成功 mutation，只产 `retry`。

`delete` 不调用 file-scoped diagnostics。若未来需要 workspace diagnostics，必须另立 LSP `workspace/diagnostic` 能力、等待、版本、降级和成本契约，不能复用 deleted URI 或假设所有 server 支持。

## 11. result-core 与 global result

按 `plan/plan.md` §28 抽取，不在本文重写 retention 规则：

1. **纯抽取**：固定现有 JSONL、fold、selection、stream、facts、retention、TTL 和 next golden，把确定性核心移入 `crates/result-core`，weaved 改调 native；
2. **同步存储抽象**：append、rewrite、snapshot、remove 由核心发计划，平台只做 I/O；时钟、epoch、计数器注入；
3. **WASM provider**：`crates/result-core-wasm` + `packages/result-core-wasm`，宿主提供专用 result 目录和同步存储适配；大 body 用 typed bytes，小 metadata 才走 JSON；
4. **global MCP 动态结果**：global call 在宿主执行，超预算写宿主 result；server 只来自 dsh-grimoire 受信任插件配置中的 stdio `mcp` 映射，不从 global files 读配置，也不转发到 node；result 默认使用 dsh home 下独立的 `grimoire/results` 目录（权限 0700，可由受信任配置覆盖），不能进入 global files domain；
5. **静态收束**：删除 MCP resource 超预算转 result 的旧路径和文案；
6. **删除重复**：TS 不保留 fold/selector/JSONL/retention/janitor 第二实现。

native/WASM 对同一语料必须逐字节一致，包括跨块 emoji、CRLF、非法 UTF-8、单行超预算、head drop、closed、TTL、页面和 next。

## 12. MCP/LSP 生命周期与 workspace 持有

### 12.1 工具边界与 reload

- 六个 MCP 工具是 `mcp_ls`、`mcp_tool_describe`、`mcp_tool_call`、`mcp_res_ls`、`mcp_res`、`mcp_reload`，全部接受 global/node/ws；global 由 host MCP port 执行，node/ws 由 weaved 执行。
- `mcp_tool_describe` 与 `mcp_tool_call` 只操作 MCP server **暴露的工具**；`mcp_reload` 只操作 MCP server 配置和生命周期。旧 `mcp_describe` / `mcp_call` 名称与 adapter 不保留 alias。
- **删除 `ws_reload`**：它就是 LSP/MCP 配置重载的重复组合入口。模型分别调用 `lsp_reload` 与 `mcp_reload`，不保留 `workspace.reload` adapter、旧 action 或兼容转发；内部同名 RPC 在没有其他消费者后同样删除。
- `lsp_reload` 重读 LSP 配置并 reconcile 选中 server；`mcp_reload` 重读对应目标 MCP 配置并 reconcile added/changed/removed/disabled server，down→start、running→restart。`server` 省略时作用于该目标全部已配置 server。
- 同一 target/server 的 reload 使用 single-flight；读取到相同配置的并发调用等待同一个已接受 operation，不得把同一 server 重叠 restart 两次。在途期间读到不同新配置时，必须接受一个接续执行的 follow-up；不得先记账为新配置已应用，却只等待并完成旧配置的 job。
- `mcp_reload.timeout` 为必填毫秒，`lsp_reload.timeout` 保持必填秒。**两者都是调用方等待预算，不是实际 reload 的取消令牌**：到期返回稳定 `timeout` 错误，`data.reason` 分别为 `mcp_reload_in_progress` / `lsp_reload_in_progress`，携带 target、可选 server 和 timeout；已接受的配置重载、进程停止与启动继续完成。
- 超时后模型用 `ws_stat` / `lsp_stat` / `mcp_ls` 观察结果；不能把 timeout 当成 reload 未发生，也不能自动再发一次造成重叠 restart。
- `mcp_tool_call.timeout` 与 lifecycle reload 不同：它是必填毫秒并取消上游 MCP call，不能只取消宿主等待而留下无归属工作。
- `ws_open` 成功后启动配置的全部 MCP server并等待所有尝试；有配置时必产一次同步 `mcp_startup`，逐 server running/error，单个失败不回滚 open。
- TTL 只用于 workspace；list/describe/call/resources/resource/reload 刷新 deadline，在途不回收，到期后普通访问不隐式重启。node/global MCP 随 node/host 常驻，不参与 ws open，也无 idle TTL。
- node/ws describe 继续 native schema-ts；global describe 调 WASM 包；同一 catalog 输入产生相同文本。`mcp_res` 直接 next，只有 `mcp_tool_call` 可 resultable。

### 12.2 `ws_close`：Agent lease、优雅退出与失败

- `ws_open` 为调用 Agent 获取该 workspace 的 lease；对同一 node/path 的重复 open 幂等获取自己的 lease，不替换其他 Agent 的持有。名字或路径冲突仍按现有错误拒绝。
- Agent dispose 释放自己的 lease；同 ID Agent 重建必须等待前一 incarnation 的 release，旧 dispose 不得删除替代 Agent 的持有。节点暂时离线或请求暂时失败时，宿主保留待 release 工作并在重连后重试，不得静默遗留 lease 与进程。workspace 的显式关闭仍只由 `ws_close` 发起。除 lease 外，runtime 还跟踪在途操作，close 不得把仍在执行的 RPC 当作已退出。
- 调用方提交 `ws_close { target, timeout }`，timeout 为必填毫秒。若存在**其他 Agent 的 lease**，在改变 binding、状态或进程之前返回 `precondition_failed`，`data.reason = "ws_in_use"`，并携带 `holder_count`；不提供 force 参数，不偷取或强清其他 Agent 的 lease。
- 无其他 holder 后，状态机从 `open` 进入 `closing`：停止接受新 lease 和新业务操作，等待已在途操作退出，然后对 LSP 发送 `shutdown`/`exit`、对 MCP 执行优雅 close。`ws_stat` 在此期间可读并显示 `closing`；binding 只有清理完成后才删除。close single-flight 以 workspace registration 为边界，同名旧 registration 的收尾不得让新 registration 的 close 加入旧 job 后无人清理。
- 在 timeout 内全部退出才返回成功。到期返回 `timeout`，`data.reason = "ws_close_in_progress"`，携带 target/timeout；不得返回“已关闭”。剩余进程在优雅期限后强制终止并继续清理，模型用 `ws_stat` 观察，最终删除后按现有规则为 `ws_unknown`。
- close 已进入 `closing` 后的基础设施失败返回 `upstream_error`，`data.reason = "workspace_close_failed"`，保留可重试的关闭状态和失败明细；不得删除 binding 后遗留进程。

Prompts、remote transport、MRTR、subscriptions、completion、annotations 仍按 §24.2 后续候选，不混入本轮。

## 13. shell、job、subagent、wait 与 advisory

### 13.1 shell/job

- `shell.description` 可选，仅作 tool card 和后台 job 显示摘要，不进入 shell 环境或命令文本。
- `shell.timeout` 必填毫秒；foreground 按现有 command budget 执行，request deadline另留响应余量。
- 后台 job 接受后返回 id；job 元数据保存 description，`job_ls` 行和 `job_finished` 可投影它，两个 job 工具的参数不变。
- `job_ls` 支持省略/多 target 聚合、权限过滤、稳定排序和 selector。
- 终态先提交 result `end`，再发一次 `job_finished`；foreground 即使产生 result id 也无 advisory。

### 13.2 subagent

包装器替换同名内建工具，只保留 `description/prompt/default_target/permissions`。调用 dsh `startActivation`，注册 activation 与 child Session 映射，完成时产生一次 `subagent_finished`，携带完整最终回答或失败诊断。`send_message`、`interrupt_agent` 保持 dsh 原实现。

### 13.3 wait 与投递

- 新 `job.wait` 只处理节点 job；host `wait` 聚合 node jobs 与 subagents，支持 all/any 和有界 timeout。
- 任意消息或 advisory 到达立即返回当前 ready/pending/interrupted；timeout/cancel 同样返回 pending，不取消底层工作。
- unknown、越权、已结束 id 的语义各有测试；不存在轮询忙等。
- 完成 advisory 有单一 pending/delivered 账本；忙时下一步注入，空闲 follow-up 唤醒，失败有界重试并记录，不重复投递。
- `wait` 不拥有、hold、release 或转发 job/subagent advisory。

## 14. 分阶段实施与门禁

### P0：契约冻结与文档同步

文件：`conformance/tools/**`、`plan/plan.md` §22–§29、本文件。

- 固定 target kinds、selector profiles、timeout、LSP workspace-only、写后诊断、delete 不诊断、image 规则。
- 固定 `mcp_tool_call` / `mcp_tool_describe` 新名称，删除 `ws_reload` 与旧名称 alias；同步 plan 中的旧目标契约，历史实现记录不改写。
- 增加机器校验：41/23/2/1、执行模式、producer、advisory kind/carries、required timeout、LSP target kinds、内部字段不属于模型 schema。
- 同步 §29 的 `lsp_diagnostics` 和 diagnostics 验收，消除旧文案冲突。

门禁：全部 Pkl eval 成功；contract invariant 测试通过。

### P1：构建与 WASM 工具链

文件：`flake.nix`、`rust-toolchain.toml`、`Cargo.toml/Cargo.lock`、`package.json/pnpm-lock.yaml`、`.gitignore`。

- 固定 Rust target、wasm-bindgen crate/CLI、Pkl/macro 依赖和 generated ignore。
- 用最小 hello core 验证 native 与 wasm32 编译链，不先迁移业务。

门禁：干净 devenv 中无需手工安装即可完成 native/WASM 构建。

### P2：Pkl macro 与 contract catalog

文件：`packages/arcanist/src/contracts/**`、构建/Vitest 配置、raw DTO generation。

- 完成宏求值、JSON Schema 归一化、内部 metadata 提取和校验。
- build/test 两条路径都得到同一份内联 catalog。

门禁：生产 bundle 无 Pkl runtime；catalog 与直接 Pkl eval 的结构化 golden 一致；description 原文不变。

### P3：平铺 registry、通用管线与 schema 支持

文件：`packages/arcanist/src/tools/**`、`runtime/**`、`packages/dsh-grimoire/src/adapter/**`。

- 建立 41 operations 注册约束、嵌套 object schema、统一 outcome 和错误 advisory 投影。
- 先迁移已有 operation，缺失 operation 在内部注册检查中明确报未实现，不公开不完整工具面。

门禁：现有 behavior golden 不变；Pkl↔registry drift test 能抓缺失、多余和参数差异。

### P4：target/default/permission 与子 Agent 持久索引

文件：`domain/target.ts`、`permissions.ts`、host ports、`grimoire_agents`、subagent wrapper 内部部分。

门禁：§25.4 全部行为测试，尤其 deny 优先、node 子树、冷恢复、缺失记录 fail-closed、无存在性泄露。

### P5：vfs-core、静态 next 与 image-core

文件：新 Rust crates、selector conformance、image port/protocol、相关 sources。

- 建立 §8.2 全仓 dual-implementation inventory；selector 首先把 weaved native 调用迁到 `vfs-core`，再让 host 调同一 crate 的 WASM。
- 删除 TS selector 解析、归并、next 与 fold/page 算法；`selector-cases` 只保留为同一核心的 native/WASM 回归语料。
- 静态资源全部脱离 result；完成图片 transform 和限制。

门禁：同一 `vfs-core` 的 native/WASM 语料一致、TS selector 算法源码已删除、image-core 的 native 像素语料通过、`mcp_res` 无 result id、global 无图片/LSP；不存在 image WASM 构建目标。

### P6：LSP 完整工具面与 mutation diagnostics

文件：weaved LSP、Sigil methods/types、Arcanist LSP operations、dsh diagnostics provider。

门禁：15 个 workspace-only 工具；所有 timeout 必填；`lsp_reload` 超时继续实际 reload 并返回 `timeout/lsp_reload_in_progress`；同一 mutation version 的四级诊断；空诊断无 advisory；edit/write 成功不被 advice 失败改写；delete 无伪诊断。5 个 logical flat 与 grouped item/300 的共存、folded/raw/默认窗口及 legacy 结果不变均有行为测试。

### P7：result-core native 抽取与 global WASM provider

文件：`crates/result-core*`、`packages/result-core-wasm`、weaved stream、host result port。

门禁：先证明节点字节/页面/facts/next 不变，再证明 global result round-trip、ownership、TTL 和重启封存；无 TS 算法副本。

### P8：MCP 三层路由、生命周期、workspace lease 与 describe 单核心

文件：MCP runtime/ports、workspace open/close、`familiar/crates/schema-ts-*`、`packages/schema-ts`。

门禁：ws_open 全量启动与逐 server advisory、TTL 只限 ws、无 ws_reload、mcp_reload 超时继续实际 reload、mcp_tool_call timeout/cancel、ws_close 的 ws_in_use/优雅退出/超时清理、global/node/ws 路由、同一 schema-ts 核心的 native/WASM/前端 describe 一致。

### P9：执行生命周期、wait 与完整 advisory 投递

文件：job manager/RPC、shell metadata、subagent tracking、wait broker、host follow-up。

门禁：all/any、消息打断、pending 不取消、完成一次投递、idle wake、shell description 渲染、retry 结构化 fields；现有 12 个 E2E 场景中相关断言先回放再改。

### P10：原子切换、删除旧面与真实验收

- 注册恰好 41 个工具；删除 grouped registrations、旧 action maps、`anchor/global_*`、`ws_reload`、旧 `mcp_call/mcp_describe`、旧 MCP 管理动作、废弃 selector/result 分支和兼容 shims。
- 关闭 §8.2 dual-implementation inventory：每一行都指向同一 Rust core 的 native/WASM adapter，旧 TS/Rust 算法副本、兼容 re-export 和双实现测试全部删除。
- 更新 `docs/index.md`、`docs/workspaces.md`、`docs/lsp.md`、`docs/jobs.md` 等；历史实现记录只加新章节，不篡改旧验收事实。
- 更新 E2E 到 target/permission/selector/LSP diagnostics/MCP startup、reload 超时后继续、ws_close 多 Agent 持有、global result/wait/idle wake。
- 先回放失败 artifact，再运行真实 dsh + weaved + 真实模型全量验收；新问题按 `plan/llm-problems.md` 记录工具事实，不依据模型 thinking 自述。

## 15. 最终验收矩阵

| 层              | 必须证明                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Pkl             | 41 个 eval；无 ws_reload/旧 MCP 名称；name/schema/required/execution/advisory/target/selector 全部结构化校验；kinds/profile 不泄露给模型 |
| Macro           | build 与 Vitest 产物一致；生产无 Pkl evaluator；description 原文不变                                                                     |
| Registry        | 41 operations 一一对应，无旧 alias；其他 dsh/plugin 工具不受影响                                                                         |
| Design patterns | 只有 Composition Root 组装；固定 Pipeline；Strategy 为函数；native/WASM 走 Ports & Adapters；生命周期用集中 State Machine                |
| Target          | 三种形式、默认替换/清空、权限先于存在性、子 Agent 子集与冷恢复                                                                           |
| schema-ts       | 同一 Rust core 的 native/WASM 库输出一致；浏览器资产加载实测；global/node describe 无 TS 第二 renderer                                   |
| VFS/result      | 同一 Rust core 编译 native/WASM；fold/item/real-line/raw/next、JSONL/facts/retention/TTL 一致；旧双实现源码已删除                        |
| Image           | crop/scale 像素 golden、PNG 输出、EXIF、动画拒绝、尺寸/分配上限、原始 img 不变                                                           |
| LSP             | 15 个 ws-only 工具、timeout、reload 超时继续后台执行并报错、四级写后诊断、delete 无假诊断                                                |
| MCP             | mcp_tool_* 新名称、三层路由、ws 自动启停、reload 超时继续后台执行并报错、call timeout/cancel、静态 next/动态 result                      |
| Workspace       | 多 Agent lease、ws_in_use 不改变状态、优雅 close、close timeout 可见、最终清理与 binding 删除顺序正确                                    |
| Execution       | shell description/timeout、job 元数据、subagent 权限与完成、wait 中断、完成一次投递与 idle wake                                          |
| Repo            | `cargo fmt`、严格 clippy、`cargo test`、`pnpm check`、`pnpm test`、相关 WASM/前端 smoke、真实 E2E 全绿                                   |

## 16. 非目标与明确不做

- 不在生产运行时 eval Pkl，不引入第二套手写工具 schema。
- 不把共享 `selector-cases` parity 当作最终架构；不保留 selector/fold/schema/result 或其他已识别模块的 TS/Rust 双算法实现。
- 不用 description/condition 文本驱动路由、selector 或 advisory。
- 不开放 global shell/job/LSP/image，不把 global result 映射成任意宿主文件。
- 不构建 image-core WASM；schema2ts 的 WASM 只承担 weaved/dsh 渲染逻辑复用，不承担图片处理。
- 不为 delete 伪造 workspace 诊断，不默认执行昂贵 lint/typecheck。
- 不接入 PTC/host code-mode、MCP prompts/remote transport 等后续候选。
- 不保留 ws_reload、旧 grouped 工具或旧 MCP 名称的兼容 alias，不写“暂时转发”的永久 shim。
- 不提供 ws_close force 参数，不强清其他 Agent 的 lease，不把 close timeout 报告成成功。
- 首版不引入 fast_image_resize、sharp/libvips、FFmpeg；只有像素 benchmark 证明需要时才另开性能切片。

## 17. 完成定义

只有以下全部成立才算完成：

1. Pkl 是唯一工具契约，宏在编译期消费，运行时没有 Pkl。
2. 41 个工具端到端可用，ws_reload、旧 MCP 名称、旧 15 个 grouped 工具及其死代码已删除。
3. §4.4 的 Registry/Composition Root/Strategy、固定 Pipeline、Ports & Adapters 和 State Machine 约束落实到真实源码，没有平行框架。
4. target/permission、selector/next、result、execution/advisory 的 drift test 与真实行为一致。
5. dual-implementation inventory 全部关闭：schema-ts、vfs/result 及后续发现的模块共享同一 Rust 核心，native/WASM 只是两种编译产物，旧算法副本已删除。
6. LSP workspace-only、edit/write 四级诊断、lsp_reload 超时继续执行并报错均落地；delete 的边界有明确测试与文档。
7. mcp_tool_call/mcp_tool_describe 与 server 管理隔离，mcp_reload 超时继续执行并报错；ws_close 的多 Agent 持有、优雅退出和失败路径可观察。
8. 图片 transform 使用受限解码和真实像素处理，不是仅改 selector 文案。
9. 所有静态/单元/集成/WASM/浏览器/真实 dsh 验收通过，文档与当前代码一致。

## 18. P4 落地记录（2026-11-17）

- `domain/target.ts` 只解析 `global` / `node:<name>` / `ws:<name>`；`runtime/target-stages.ts` 接入固定管线，权限拒绝发生在节点/workspace 存在性检查和 RPC 之前。默认目标按调用者替换或清空，拒绝时不改旧值；无持久记录的 managed Session 失败关闭。
- `domain/permissions.ts` 固定 allow 省略/空数组、deny 优先、node 子树和独立 global 语义。`node_ls` / `ws_ls` 在分页前过滤 RPC 与行；缺少策略时列表同样失败关闭，不能退化成全量可见。
- workspace catalog 可跨在线/离线绑定定位唯一名字。flat `ws_open` 的显式重名预检、省略名字后的冲突回滚，以及 `ws_close` 后名字复用都走同一宿主级顺序链；grouped 工具在 P10 前保留原逐 node 行为，lease 与 close timeout 仍归 P8。
- `grimoire_agents` 以 child Session id 保存权限和当前默认目标。root 只存在宿主内存；managed `get` 每次读取并解码权威 table，读不到或解不开都拒绝，不用私有快照或 root 兜底。check-write 在 table 级共享顺序链上执行，持久记录 create-only。
- 宿主按 facility/domain 共享 in-flight open，按 lease 计数并等待最后关闭；关闭期间的新 attach 等旧 domain 释放后再开。外部已打开但不归协调器所有的 domain 拒绝接管。root/resumed-child 分类有直接 host 测试，不依赖 mock 的 port 返回形状。
- P9 才接入实际 `subagent` 包装器、创建失败 `removeManaged` 和完成通知；P10 才原子公开 41 个工具并删除 grouped/anchor/global_*。因此本阶段不更新公开工具文档，也不宣称 §25.4 的端到端子 Agent 验收已提前完成。
- 验证：`pnpm check`、`pnpm test`、`pnpm e2e`、`pnpm e2e:full` 全绿；Arcanist 284、dsh-grimoire 230、Sigil 122、契约 5 项测试通过，12 个真实 dsh/weaved 场景与 21 项 scripted full acceptance 通过。

## 19. P5 落地记录（2026-11-17）

- 新增 `crates/vfs-core`：selector 语法、canonical selector error、capability、真实行与 item 分页、编号/raw/fold/byte budget/continuation 只有一个实现。`crates/vfs-core-wasm` 以 Node `wasm-bindgen` 导出同一核心，wasm-bindgen CLI 与 Cargo.lock 版本由构建脚本核对；weaved 的 `selection/` 与 `fold.rs` 已删除，fs/search/workspace/MCP/job/stream 全部改用该核心。
- `sigil-protocol` 的 TypeScript 导出器支持 enum 的 TypeScript literal union、Rust 数值 union 与运行时常量数组，registry 不再靠手写 `as const` 镜像 RPC 常量；构建时 re-export/import 链可加载，旧 consumer 不需要逐处增加 import。新旧 31 个 schema 的 emitted bytes 逐文件比对一致。
- MCP tool/resource 的静态文本页改由同一 vfs-core 选择，旧 grouped `mcp` 在省略 selector 时也得到默认首页和 `next` 续读文本；resource 不再创建 result id，dynamic tool call 仍可 resultable。`node_info` 只分页 description，`ws_stat` 对合并后的稳定 services 分页；global 文件路径保持旧行为，grouped 工具名与 result 归属在 P10 前不变，所有模型可见 continuation 在 P10 前只引用当前已公开的 grouped 工具。host `LinePage.firstLine` 按 native wire 表示本页首行，空文本仍为 1。
- `ImageOutputConfig` 进入协议和 native `fs.image`，受限解码的输出上限按目标格式检查。scale/crop/rotate/quality/format 由 node 流式读取、处理并写回，输出版本和文件版本分别校验；host `read mode=img` 增加与 read 共用的 selector 解析并传递 transform，最终仍是 PNG 附件，没有宿主像素算法或 image-core WASM。
- Reviewer 复审后补齐 frozen logical 契约：`node.info`、`mcp.tool_describe` 与 `read.text` 都是 logical/folded、默认 2000 个 folded units；未加前缀的 range 是 logical，`folded:` 可选择折行段，`raw` 只去掉行号，real-line/item 的既有资源不变。图片 selector 的 `img`、`img:rect`、`img:scale`、组合冲突与 canonical error 也全部进入 vfs-core/WASM，TS 图片语法副本已删除；图片读取记录真实 source version，后续 mutation 不再退化为无版本 precondition。
- grouped `node`、`workspace`、`mcp` 的显式 selector 现在真正传到 source；静态 `next` 调用包含 action、node/workspace 和 MCP server/tool/uri 等完整参数。非空文档的越界页统一显示 `(empty page)`，不再误报空 node/workspace/tool/resource。MCP multipart resource 按所有 text parts 的原始顺序组成一个文档分页，`max_bytes` 始终约束页面，后续 text part 以空 text 表示本页无贡献，binary part 保留摘要；host 续读始终使用调用方请求的 URI，不产生 result id，`source_complete` 与 bytes/lines facts 按实际上游读取和截断计算。
- `node_ls`/`job_ls` 改为 item selector profile，`ws_stat` 改为 item selector profile，与各自 source 的真实分页语义一致。本阶段没有接入 P6 的 LSP 完整工具面、P7 的 result-core、P8/P9 生命周期或 P10 的 41 工具原子切换；公开文档只同步现有 grouped 工具的 selector/resource/image 行为，不提前宣称 41 工具面已经切换。
- 验证：`cargo fmt --check`、严格 `cargo clippy`、`cargo test --workspace` 通过，共 883 个 Rust 测试（15 suites）；`pnpm check`、`pnpm test` 通过，共契约 5、Sigil 122、Arcanist 330、dsh-grimoire 230 个测试；`pnpm e2e` 12/12 场景通过（artifact `mode/2026-11-17T00-22-01-363Z`），`pnpm e2e:full` 真实模型全量验收通过（artifact `full/2026-11-17T00-22-25-203Z`），实际 MCP list 续读使用 `['33-34']`、resource 使用 `['301-301']`，s5 新增 grouped next 的 301 续读重放。

## 20. P6 落地记录（2026-11-17）

- weaved 已有 15 个 flat LSP 操作及直接/raw 调用；raw 在 caller 侧统一包装 `{method, params}`，由共享 transport lane 还原真实方法。code-action selector 在打开或同步文档前校验，非法 item/raw 不产生 server side effect。
- 协议新增 `selector_profile`，默认/显式 `item` 保持 grouped item/300 结果不变；diagnostics、definition、implementation、hover、code actions 支持 logical/folded/raw/默认 2000 窗口，grouped 当前公开的 diagnostics、definition、hover 也使用同一能力表校验与转发，item-only 动作用 `selector_unsupported` 拒绝 logical。
- write/edit 按 mutation 自带 server/version receipt 收集同一版本的 error/warning/information/hint；offer 的绝对路径以裸路径回传，由节点归属最深 open root，不与 workspace 组成非法请求。空诊断无 advisory，delete 无伪诊断，advice 失败不改写成功 mutation。
- 复审补齐 native 写入边界：workspace edit 在解析阶段 confine 所有 URI，有序 `documentChanges` 优先于 `changes`；一个 mutation slot 内逐步执行 confine/版本门禁、prepare→commit 和失败回滚，后续 step 能看到前序 create/rename 的结果，前序 step 也不能把 symlink 变成后续写入的逃逸通道。`rename_file` 询问所有可启动 server、确定性合并编辑并在同一 slot 最终移动；disabled code action 无任何副作用；当前 step 不可回滚的部分删除会如实报告 `applied: true` 与 `partial`；同一文档的重复 edit 只豁免上一次真实写入所接受的原版本，no-op 或其他旧版本不会绕过 stale 检查。reload 在 close/reopen 时重新校验注册并 fence start/stop，accept 也受调用方绝对 deadline 限制，超时后的已接受工作继续运行。
- logical page 不再经过 result 的 256 KiB 截断，选中页只受 16 MiB raw 硬上限，超限显式返回 `bad_frame/output_too_large`；raw request 保留显式 JSON `null` 与 absent 的区别。host 复审修正 mutation 的 node/workspace 归属诊断请求、nested workspace 归因、flat/grouped continuation 各自工具面与 logical profile，并保留 POSIX 文件名里的反斜杠。
- 验证：`cargo fmt --check`、严格 `cargo clippy`、`cargo test --workspace` 全绿，共 960 个 Rust 测试（15 suites）；`pnpm check`、`pnpm test` 全绿，共契约 5、Sigil 122、Arcanist 371、dsh-grimoire 246 个测试；`pnpm e2e` 12/12 场景通过（artifact `mode/2026-11-17T03-22-09-404Z`，s1 write/edit 四级诊断各 14 项检查通过），`pnpm e2e:full` 真实模型 21/21 通过（artifact `full/2026-11-17T03-23-08-642Z`）。
