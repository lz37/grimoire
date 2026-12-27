# 备忘：自动回忆与核心职责

状态：已确定 `reflect` 的使用边界，其余设计待评估。本文是备忘，不是执行计划。

## 1. `reflect` 只用于 Agent 自动上下文，不用于工具

由 Arcanist 在组装 [Agent 自动上下文](../docs/memory.md#automatic-context-and-privacy)时选择回忆方式。判断依据是触发场景，不是记忆空间的类型。

- **主 Agent**：收到首条有实质内容的用户请求时，可针对请求在 `global` 空间使用 `reflect`，综合历史决策、偏好和长期约束。
- **子 Agent**：启动时根据自己的任务和实际授权回忆。允许独立配置为 `recall` 或 `reflect`，建议默认 `recall`，避免频繁委派放大推理费用和等待时间。选择发生在子 Agent 组装上下文时，不给 `subagent` 工具增加模式参数。
- **工具**：不暴露 `reflect`，也不在工具执行或附带回忆时隐式调用它。`node_info`、`ws_open` 成功后可用 `recall` 补充近期事实、读取已有心智模型，不现场生成或刷新。主动 `recall` 保持检索语义，直调与 Code Mode 一致。

自动回忆遵守 `autoRecall`、当前授权和上下文预算。评估时比较同一批委派任务在两种子 Agent 配置下的有效信息、总推理成本和等待时间。确认归纳内容只来自当前授权空间，纠错或遗忘后旧结论不会再次出现；无法确认来源或时效时跳过增强内容。

## 2. dsh-grimoire 与 Arcanist 的职责边界

**整体混淆程度：6/10。** 普通工具已经有统一的参数校验、目标授权、执行和结果投影。问题集中在跨多次调用的流程：Arcanist 提供了权限计算、版本回执等基础能力，但有些决定仍由 dsh-grimoire 把这些能力串起来时做出。换一个宿主，开发者就得重新决定子 Agent 能否启动、等待何时结束、哪次写入可以附带诊断等行为。

这是对当前源码的静态判断，不是故障统计，也不表示已经发生越权或数据丢失。评分看三个问题：**换掉 dsh 要重写多少产品规则？同一规则有几个地方能改？改错后会影响哪些入口？** 分数越高，越需要厘清职责。整体分不是各项的算术平均，也不按文件大小打分。

| 范围                 | 混淆程度 | 最值得核对的决定                                   |
| -------------------- | -------: | -------------------------------------------------- |
| 子 Agent 与权限委派  |     9/10 | 谁批准委派，何时登记权限，启动失败如何撤销？       |
| `wait` 与任务协调    |     9/10 | 多个任务、消息、取消和超时同时发生时，返回什么？   |
| LSP 自动诊断         |     8/10 | 诊断是否确实属于刚才那次写入？                     |
| Code Mode 结果处理   |     7/10 | 哪些输出能复用原结果，失败后模型应收到什么回执？   |
| Global 文件系统      |     7/10 | 哪些虚拟路径合法，删除的单位是文件还是整个 Skill？ |
| Agent 生命周期与通知 |     6/10 | 谁能收到通知，哪些状态随 Agent 或会话结束？        |
| 记忆                 |     4/10 | 直调和 Code Mode 如何判断只读角色可见的方法？      |
| MageHand 命令桥接    |     3/10 | 命令目录可见性和实际调用授权是否分开？             |
| 普通工具调用         |     2/10 | 适配器是否只做宿主转换，避免再解释工具参数？       |

### 2.1 子 Agent：宿主负责启动，核心决定是否可以启动

[子 Agent 包装器](../packages/dsh-grimoire/src/host/subagent.ts#L137) 的 `childPolicy` 解析权限和默认目标，查工作区归属，判断默认目标是否可用。[执行入口](../packages/dsh-grimoire/src/host/subagent.ts#L247) 再检查父 Agent 记录、验证权限子集、登记子 Agent 权限、启动实例并在失败后清理。底层的[权限子集计算](../packages/arcanist/src/domain/permissions.ts#L290)已经在核心，但由适配器决定何时调用。父 Agent 记录缺失的错误分支还重复了核心的 [`requireAgentAccess`](../packages/arcanist/src/domain/access.ts#L29)。

建议把「校验父子权限和默认目标 → 先登记授权 → 调用宿主启动 → 启动失败清理」作为一个可复用的委派流程交给 Arcanist。dsh 保留 `subagent` 工具注册、会话 ID、`startActivation`、持久化读写和父会话消息投递。不要让核心依赖 dsh 的 `Session` 或 `Agent` 类型。

**回归重点**：越权委派在启动前拒绝；子 Agent 的第一条调用就受授权限制；启动失败清理记录且不掩盖原错误；父 Agent 已销毁时，迟到的完成消息不能投给复用同一 ID 的新实例。以后加入动态授权或委派预算时，不应让每个宿主各写一遍。

### 2.2 Wait：最需要重新审视的是接口本身

[核心 `settleWait`](../packages/arcanist/src/operations/wait.ts#L176) 解析并授权目标，对 Job 和子 Agent 去重，安排预算队列，结束后重新判断返回地址是否仍可用。[宿主 `settleWait`](../packages/dsh-grimoire/src/host/wait.ts#L322) 再做一次去重，按节点分组，合并 Job 和子 Agent 状态。`any`、`all` 的[满足条件](../packages/dsh-grimoire/src/host/wait.ts#L196)和[取消、失败、就绪、超时、消息中断之间的判定顺序](../packages/dsh-grimoire/src/host/wait.ts#L508)也在宿主。

例如，父 Agent 等待一个后台 Job 和一个子 Agent 时，完成消息恰好唤醒了等待。返回 `ready` 还是 `message` 会影响模型下一步动作。dsh 知道消息什么时候送达，但不应该要求另一个宿主重新推导这条规则。

现有 [`WaitSource`](../packages/arcanist/src/sources/types.ts#L400) 明确把合并和待完成项计算交给宿主。这是现行接口的分工，不是适配器单方面违反接口。建议让 Arcanist 统一协调等待、去重和结果判定；宿主提供节点请求、子 Agent 状态与变更通知、消息唤醒和取消请求的能力。只搬动文件、保留原来的整套宿主决策接口，解决不了问题。

**回归重点**：同一节点的重复 Job 只等待一次；纯子 Agent 等待也受预算约束；排队耗时不延长截止时间；消息与完成、超时与迟到快照相遇时结果一致；停止等待不终止底层任务。工作区重绑后不得给出指向另一节点任务的地址。

### 2.3 LSP：普通查询与写后诊断需要共享规则，而非强行做成一种调用

Arcanist 已经记录[每次写入对应的服务器和文档版本](../packages/arcanist/src/runtime/advice.ts#L9)。[普通诊断查询](../packages/arcanist/src/sources/lsp.ts#L273)面向当前文件；写入后的建议则由 [dsh 直接构造请求](../packages/dsh-grimoire/src/lsp-hints/diagnostics.ts#L232)，指定 `workspace`、`server`、`version`、`wait_ms`，并[自行检查返回版本和服务器](../packages/dsh-grimoire/src/lsp-hints/diagnostics.ts#L94)。

两种查询目的不同。普通查询可以看最新版本；写入 A 后又有写入 B 时，B 的错误不能附在 A 的回执上。建议由核心的内部诊断查询处理版本匹配、请求预算和结果解释。dsh 保留配置开关、连接、建议收集和消息展示。无需给模型侧 `lsp_diagnostics` 增加内部版本参数。

**回归重点**：旧版本被替代时不附加诊断；单个服务器失败不抹掉其他服务器的有效诊断；诊断超时不改变写入本身的成功或失败。

### 2.4 Code Mode：把结果含义和进程管理分开

[KernelPool](../packages/dsh-grimoire/src/kernel/pool.ts#L203) 管理执行进程并通过 Arcanist 的 `ProgramSession` 分派调用，这个边界合理。混淆主要在 [`RunReceipts.observe`](../packages/dsh-grimoire/src/kernel/receipts.ts#L43)：它知道 `shell.run_in_background`、`stdout`、`stderr` 和 MCP 单个文本块的结构，据此判断脚本返回值能否复用已存结果。[`finish`](../packages/dsh-grimoire/src/kernel/receipts.ts#L164) 还决定失败、未完成调用、截断与恢复提示怎样呈现。

建议让掌握工具返回结构的核心生产者给出可复用的结果信息，由 Arcanist 结合真实执行回执决定复用和模型提示。宿主继续负责进程生命周期、队列、内存限制、分块传输和实际结果发布。沿用现有[执行回执与预览逻辑](../packages/arcanist/src/sources/result.ts#L30)，不让宿主为每个新工具增加特判。

**回归重点**：完整且相同的单一输出可以复用；混有 stderr、被截断或脚本改写后的输出不能误指向旧结果；脚本自己返回的字段不能冒充真实回执。脚本中途失败时，已产生的副作用和可读取的大结果仍要如实报告，不能暗示可以安全重跑。

### 2.5 Global 文件系统：存储键不应决定产品规则

[核心 Global 文件操作](../packages/arcanist/src/sources/global.ts#L169)维护读取证据和版本；[宿主存储实现](../packages/dsh-grimoire/src/storage/global.ts#L101)定义合法文件路径、Skill 名称和可删除对象；[宿主端口](../packages/dsh-grimoire/src/host/ports.ts#L146)还负责把删除对象展开成实际键，并限制删除数量。比如，读写可以指定 `skills/report/SKILL.md`，删除却应指定 `skills/report`。这条用户可见规则目前要到存储实现里才能找到。

建议把虚拟路径、删除单位和操作上限放在核心统一定义；宿主负责表、键值读写、写入串行化及提交时的原子版本比较。不能为了把规则移出宿主，就把版本检查拆成一次读取和一次无条件写入。

**回归重点**：直调和 Code Mode 对相同路径的含义一致，保留各自的读取证据要求；无效路径和超量删除在实际删除前拒绝；并发修改后不能用旧版本覆盖新内容。

### 2.6 生命周期与通知：区分宿主事实和业务后果

[会话来源识别与事件接入](../packages/dsh-grimoire/src/host/plugin.ts#L1211)必须理解 dsh 的会话来源、继承事件、Preset 和压缩事件，应当留在宿主。需要单独审视的是[配置变化的接收者筛选](../packages/dsh-grimoire/src/host/plugin.ts#L747)和[父 Agent 销毁后的状态处理](../packages/dsh-grimoire/src/host/plugin.ts#L1259)。前者已复用核心权限计算；后者同时处理根权限、子任务记录和工作区租约，不能简单按文件整体迁移。

建议先列出哪些状态属于运行中的 Agent、哪些属于持久会话，再判断哪些决定可以随委派和等待流程一起进入核心。dsh 仍负责识别真实会话、判断当前实例能否接收消息，并调用 `inject` 或 `followup`。

**回归重点**：销毁运行实例不删除受管会话的持久授权；恢复时缺失授权不能视作 Root；配置变化只通知有权访问相应目标的 Agent；同一任务结束不重复唤醒父 Agent。

### 2.7 记忆：统一角色可见性，不合并发现与执行校验

现有分层基本合理：[dsh 转换消息](../packages/dsh-grimoire/src/host/memory.ts#L62)，[Arcanist 选择任务、空间和上下文预算](../packages/arcanist/src/memory/context.ts#L101)，LegendLore 负责存储、提供方和回退。留下的具体重复是 [dsh 的直接工具列表](../packages/dsh-grimoire/src/mode/plugin.ts#L89)和 [Code Mode 的方法分类](../packages/arcanist/src/program/methods.ts#L26)各自认定 `memory.recall` 是唯一只读操作。新增第二个只读操作时，两处必须同步修改。

建议由核心定义一次角色与操作的关系，两个入口各自展示。保留 Code Mode 的逐目标绑定检查和[执行前的实时写权限检查](../packages/arcanist/src/memory/runtime.ts#L177)。可见不等于获准执行，重复检查不同时间点的权限不是重复策略。

后续第 1 节的 `recall` / `reflect` 选择属于 Arcanist 的自动上下文策略；第 3 节的 Bank 映射属于 LegendLore 的 Hindsight 实现。两者都不应落入 dsh 的 `pre-step` 回调或工具注册代码。

### 2.8 保持现状为主：命令桥与普通工具

- **MageHand**：[宿主命令目录](../packages/dsh-grimoire/src/host/command-scope.ts#L80)按当前 Shell 绑定和 Agent 权限过滤可见命令，实际调用仍进入核心工具的 `execute`。保留这个分工，不把命令目录搬进 Arcanist。目录或别名不能代替调用时的授权，工作区重新绑定后不能沿用原命令通道。
- **普通工具**：[dsh 适配器](../packages/dsh-grimoire/src/adapter/tool.ts#L135)传递调用身份和取消信号、收集建议并转换返回格式；[核心执行管线](../packages/arcanist/src/tools/pipeline.ts#L359)按 Pkl 契约校验参数、选择和授权目标、执行操作并投影结果。这是其他入口可以参考的分工。宿主注册、Preset、内置工具屏蔽、Sigil Hub 与宿主 MCP 生命周期仍归 dsh-grimoire。

### 2.9 建议顺序与停止条件

1. **先整理委派和等待。** 先明确父子关系、授权记录和完成事件由谁持有，再调整 `WaitSource`。用同一组委派和等待场景验证实际宿主与核心的行为，不让两边各自定义预期。
2. **再整理写后诊断与 Code Mode 回执。** 优先消除适配层对具体工具业务数据的解释，保留宿主收发和资源管理。
3. **按收益处理其余部分。** Global 路径规则单独评估；生命周期只移动已经确认可复用的决定；记忆角色分类在扩展前统一。建议先做上述边界整理，再推进独立 Bank 和自动 `reflect`，不要求先重写所有适配器。

判断是否整理到位：假设换掉 dsh，新宿主需要实现的是会话、事件、存储、连接和进程等能力，而不是重写授权、等待结果、诊断归属或恢复语义。每项调整都要能指出移除的重复决定和保留的调用方行为；仅仅拆短文件、增加接口或把宿主类型搬进核心，不算完成。

## 3. Hindsight：支持按记忆空间独立分 Bank

在现有「部署共用一个 Bank，按标签隔离」之外，增加可选的独立 Bank 模式。按**记忆空间身份**分配，不是按 `global`、`node`、`ws` 三种类型各建一个，也不按 Agent 或会话分库。

- `global` 独占一个 Bank；每台已认证的节点各一个；每个已确认的项目各一个。同一项目在多个节点上的工作区共享项目 Bank，同名但不同身份的项目不共享。
- 先由 Arcanist 确认空间和权限，再由 LegendLore 内的 Hindsight 实现映射 Bank。Bank 名不是授权凭据，模型不能指定。读写、心智模型、`reflect` 和待处理操作都要落在原空间。
- 先厘清 Bank 的创建与回收、切换模式时旧数据如何迁移、在途写入和删除回执如何处理。切换配置不能把旧操作重放到新 Bank，也不能在查不到时改查其他 Bank。

建议先验证独立 Bank 的隔离，再接入自动归纳。重点检查：一个项目的事实能否进入另一个项目的心智模型或 `reflect` 答案；同一项目跨节点能否延续记忆而不带出节点私有信息。
