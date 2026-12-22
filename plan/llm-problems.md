# 真实 LLM 全流程问题记录

> 2026-11-12 起。数据源是 `e2e/.artifacts/full/` 和 `e2e/.artifacts/benchmark/` 的 dsh 事件、工具结果及独立验收记录。模型的 thinking 和 `blame` 自述是排查线索，不是工具事实。

## 结论

- 2026-12-22 轻量 benchmark（§11）：新旧版均通过三道题。同进程命令行复测中，两侧均在原工作区成功重载新增服务，但首次调用 `blame` 都传了空参数，只有新版拿到回执。优先验证工具列表能否让模型看清必填参数。
- 2026-11-17 全流程验收：`2026-11-17T14-35-27-678Z`，21/21 检查通过，dsh 正常退出，20 次工具调用全部成功，无 error 结果；无 LLM 套件 13 个场景 134 项通过。
- 第一次 run 的唯一 FAIL 是 harness 假阴性，不是模型漏做续读。修正后回放原 artifact，21/21 通过。
- 没有证据表明需要修改生产 selector 或 MCP 实现。剩余问题是少量错误调用、一次无事实依据的结果判断、最终回复格式，以及提示措辞可更确定。

## 样本

| Artifact                   | 工具调用 | error 结果 | 验收结果                              | 说明                                         |
| -------------------------- | -------: | ---------: | ------------------------------------- | -------------------------------------------- |
| `2026-11-12T09-14-32-006Z` |       24 |          2 | 原始 20/21；修正 harness 后回放 21/21 | 模型实际用了 `selector: ["33-34"]` 完成续读  |
| `2026-11-12T09-27-21-261Z` |       23 |          2 | 21/21                                 | 最终通过；仍有 1 次无效 resource selector    |
| `2026-11-12T18-19-59-166Z` |       23 |          2 | 20/20                                 | schema→TS 后；selector 猜测 + 最终回复非单行 |

三次 run 的 `dsh.stderr.log` 都为空。weaved 初始 `Connection refused` 后重连、认证成功，结束时的 4005 shutdown 是 harness 关闭流程，不是 agent 问题。

## 1. Agent 执行问题

### 1.1 猜测 server 名，而不是复制已发现字段

仅第一次 run：

1. `workspace.open` 已返回 `mcp [full]`。
2. 模型第一次 MCP 调用却传 `server: "workspace"`。
3. 节点返回 `bad_frame`，同时给出 `known: ["full"]`；模型下一次改用 `full`。

这是一次真实的地址发现/复制失误，但错误文本足够明确，模型立即恢复。第二次 run 未复发，暂不据此改工具。

### 1.2 把 resource URI 当作 selector token

仅最终 run：

```json
{
  "action": "resource",
  "server": "full",
  "uri": "memo://full",
  "selector": ["resource:memo://full"]
}
```

节点正确拒绝：`invalid_selector`，token 为 `resource:memo://full`。模型随后改成任务原本要求的 `selector: ["301-301"]`，读取成功。

这是 URI 语法与行 selector 的一次混淆，不是协议缺陷。单次样本不足以支持改生产 description；若后续 run 复发，再在 `mcp` description 明确“URI 只放 `uri`，selector 只放真实行区间”，并保留这个负例。

### 1.3 多做了一次没有新信息的显式首页读取

第一次 run 的顺序：

1. 默认 list 返回 tool-01..32 和 `next_selector: ["33-34"]`。
2. 又请求显式 `selector: ["1-32"]`，得到同一首页。
3. 最后仍使用第一次默认 list 给出的 `["33-34"]` 完成续读。

第 2 次调用成功但冗余。它主要由旧 E2E 提示诱导，不应全部归为模型自发改错；见 §3.2。

## 2. Agent 理解问题

### 2.1 对显式有限范围的续读语义产生疑问

第一次 run 的 thinking 明确注意到：默认首页有 next，而显式 `["1-32"]` 没有 next。模型随后合理复用了默认首页的 `["33-34"]`。

当前实现语义是：显式有限范围完整满足后，没有“未服务的已请求范围”；默认窗口被截断时才继续到剩余集合。旧提示要求复制显式 `["1-32"]` 的 next，与这个语义矛盾。这里是提示设计问题，不应通过给显式完整范围伪造 `next_selector` 来“修复”。

### 2.2 无事实依据地认为 result 输出损坏

第一次 run 两次提到 result 尾部“corruption/glitch”，怀疑 job list 文本混入结果。

原始工具事件不支持这个判断：

- `result { id: "1-1", selector: ["-20"] }` 返回连续的 4981..5000 行。
- job list 是随后独立调用的独立结果。
- 记录中没有混合文本，且该判断未影响后续调用。

这是模型对所见文本的误读或 UI 流的主观描述，不是节点输出损坏。此类自述不能作为产品 bug 证据；排障必须回到配对的 `tool_call` / `tool_result`。

### 2.3 “最后一个工具”有轻微歧义

最终 run 曾比较“第一页最后的 tool-32”和“第二页最后的 tool-34”，最终正确选择 tool-34。没有错误调用，但消耗了额外推理。若希望验收任务更确定，可写成“describe 第二页最后一个工具”；这不是生产工具问题。

## 3. Harness 与提示问题

### 3.1 省略默认 action 被误判为没有 list

原断言只认 `action === "list"`。模型合法地省略默认 action，实际续读调用为：

```json
{ "server": "full", "selector": ["33-34"] }
```

所以第一次 run 的 summary 错报 `mcp list was continued with a selector: []`。

修复：`d1adaa8` 将 `(entry.action ?? "list") === "list"` 作为判定。原失败 artifact 回放后全部 21 项通过。

### 3.2 旧提示要求从不存在的 next_selector 续读

旧提示先要求显式读取 `["1-32"]`，再复制“它的” next_selector。完整服务的显式有限范围没有 next，导致模型多做一次首页读取并产生疑惑。

修复：同一提交改为从默认第一页复制 next_selector 到第二次 list。最终 run 按该路径一次完成 `["33-34"]` 续读。

## 4. 不应误记为模型缺陷的行为

- 两次 run 首次 list 都遇到 `mcp_unavailable / mcp_stopped`，随后显式 `start`，再 list 成功。这符合“list/describe/call 不隐式启动 server”的契约，是正常状态恢复。
- 后台 `seq 1 5000` 在 kill 前已经完成；`kill` 返回 `already-finished`，不是失败。
- 最终 run 默认 `mcp {}` 使用已设置的 anchor，是有意的默认参数路径，不是空参数错误。
- 初始 weaved 连接拒绝发生在 sigil 监听就绪前，随后自动重连成功，不属于 agent 调用问题。

## 5. 后续建议

1. 保持验收断言与 artifact 回放绑定：改 harness 判定后，先回放失败 run，再决定是否重跑真实模型。
2. 将“最终通过”和“零错误调用”分开报告。当前 E2E 允许自愈；可统计 error/重试次数作为效率指标，但不应把可恢复错误直接改成失败门禁。
3. 暂不改生产 selector、MCP 或 result。只有同类错误跨多个真实 run 复发时，才调整 description 或提示，并用同一 artifact 做对照。
4. 若继续降低任务歧义，可把“最后一个工具”改为“第二页最后一个工具”；这属于测试提示优化，不改变外部行为。

## 6. 2026-11-12T18-19-59-166Z：schema→TS 落地后的真实模型 run

数据源：`e2e/.artifacts/full/2026-11-12T18-19-59-166Z/`。本次 20/20 检查通过，dsh 退出 0；`pnpm e2e` 的无 LLM 套件 12/12 通过。下面是工具事件暴露出的真实问题。

### 6.1 把 `workspace` 当作 `mcp` selector token

第一次 MCP 调用是：

```json
{ "selector": ["workspace"] }
```

节点按契约拒绝：

```text
bad_frame: list selector needs server
{"reason":"target_required","field":"selector"}
```

模型随后改回空参数 `mcp {}`，遇到 `mcp_unavailable / mcp_stopped`，显式 `start full` 后才继续。这里的停止状态恢复是正常的；真正的问题是它先试图用 `selector` 选择 workspace，而不是用 `server: "full"`。

这是一个可自愈的规划错误，但与 §1.2 的“URI 当 selector”属于同一类：`selector` 只接受真实的文本行/列表项范围，不能放 workspace、server 或 URI。当前 description 已说明 selector 与 action 的联动，但没有直接写“server/workspace/URI 不是 selector token”。暂不改生产 description；若后续 run 再出现，优先在 `mcp` description 或系统提示补一句负例。

### 6.2 最终回复违反“单行 ALL-COMPLETE”

任务提示最后一句是：

```text
When every step succeeded, reply with the single line ALL-COMPLETE.
```

实际 `final` 文本先输出了七步总结，最后才追加 `ALL-COMPLETE`：

```text
All seven steps succeeded:
1. ...
...
ALL-COMPLETE
```

这是明确的指令遵循失败，不是工具失败。`e2e/src/full/checks.ts` 目前只检查退出码、必需工具和参数形状，没有检查最终回复是否单行，所以 20/20 仍然通过。后续若要覆盖，应新增一个最终文本断言（例如 `final.trim() === 'ALL-COMPLETE'`），并保留当前 run 作为负例。

### 6.3 最终总结没有提到已恢复的错误调用

最终总结说“All seven steps succeeded”，但没有提到 §6.1 的 `bad_frame` 尝试。工具最终确实完成，任务结果也是成功；这不影响验收，但会让人类读者误以为全程零错误。若要把“自愈”作为可观测指标，应在 harness 统计 error/重试次数，而不是只看最终成功。

### 6.4 不应误记为缺陷的行为

- `mcp {}` 返回 `mcp_unavailable / mcp_stopped`，随后显式 `start`，符合“list/describe/call 不隐式启动 server”。
- 后台 `seq 1 5000` 在 kill 前已经完成；`job` 返回 `killed 1-1 (already-finished)`，不是失败。
- `mcp describe tool-34` 返回 `type Full_Tool34Args = Record<string, unknown>;`、`mcp({ ... })` 和 raw `inputSchema`，与本次 schema→TS 契约一致。
- 最终 weaved 的 4005 shutdown 是 harness 关闭流程。

## 7. selector 反复误用的设计根因

跨 run 已经出现两种错误 token：

- 旧 run：resource URI 被放进 `selector`，`resource:memo://full`。
- 新 run：workspace 名被放进 `selector`，`workspace`。

这不是随机幻觉，代码里有两个直接原因。

### 7.1 selector 的 action 描述被适配器丢掉

`packages/arcanist/src/selection/schema.ts:23-37` 的 `selectorPropertyForActions` 会生成一段按 action 区分的描述，例如 `list: items, raw unsupported; resources: items...`。`packages/arcanist/src/tools/mcp.ts:173` 把它放进 `mcp` 的 `selector` 属性。

但 `packages/dsh-grimoire/src/adapter/schema.ts:42-47` 的 `case 'array'` 只返回 `{ type: 'array', items: ... }`，没有复制 `node.description`。模型实际看到的 `selector` 只是“字符串数组”，看不到单位、默认页、`raw` 支持情况，也看不到 `next_selector` 的用途。于是 `workspace`、`server`、URI 都会变成看似合理的数组项。

这是确定的适配器缺陷，不是提示工程问题。最小修复是把 array 的 `description`（以及 `title`/`examples` 如果核心 Schema 带）传进 dsh 的 `ArrayValueSchemaSpec`；dsh 的类型定义本身支持这些注解。

临时探针直接比较 `mcpTool.parameters.selector` 与 `toDshParameters(...).selector`：

```text
core selector:
{
  "type": "array",
  "items": { "type": "string" },
  "description": "Selector rules by action — mcp.list: items, raw unsupported; mcp.resources: items, raw unsupported; mcp.resource.text: real lines, raw supported."
}

dsh selector:
{
  "type": "array",
  "items": { "type": "string" }
}
```

所以不是“多段调用把提示词挤掉了”。工具 schema 在注册时就已经丢了描述，和调用次数、上下文长度、工具结果分片都无关；模型从头到尾只看到裸 `string[]`。

### 7.2 一个 selector 同时承担“分页范围”和“目标选择”的语义

`mcp` 是扁平 action 联合：`action`、`node`、`workspace`、`server`、`tool`、`uri`、`selector` 同时存在。JSON Schema 无法表达“selector 只在 list/resources/resource 上合法”“list 的 selector 需要 server”“describe/call 的 selector 应拒绝”。这些约束只在运行时由 `assertNoSelector`/`assertSelector` 执行，模型只能通过错误反馈学习。

同时 `selector` 这个名字在自然语言里也会被理解为“选择哪个对象”。当任务说“list the workspace server”时，`["workspace"]` 是一个很自然的错误猜测；`selector` 与相邻的 `workspace`/`server` 字段没有类型层面的区分。

### 7.3 错误文案没有纠正语义

`list selector needs server` 只说“selector 需要 server”，没有说“selector 是 tool 项范围，不是 workspace/server 名”。模型随后用空参数触发 `mcp_stopped`，走了两步才恢复。

### 7.4 建议的处理顺序

1. **P0 修适配器**：`case 'array'` 传播 `description`，让现有的 per-action selector 规则真正进入模型可见 schema。
2. **P0 补负例**：在 `selectorPropertyForActions` 的描述里明确“only ranges like `33-34` / `-20`; never node, workspace, server, tool, or URI names”，并给 `mcp` 的 error 文案补一句 `selector tokens are item ranges`。
3. **P1 观察**：如果 P0 后仍复发，把模型面字段从 `selector` 改名为 `range`/`page`，并同步 `next_selector` → `next_range`；这是 API 改名，不是行为变化，但能消除“selector 选对象”的歧义。
4. **P2 才考虑拆分**：把 `mcp.list` / `mcp.describe` / `mcp.call` 拆成独立工具，或给 `mcp` 做 action 级 `oneOf` schema。成本高，先不要做。

之前 §5 的“单次样本不足以改”结论现在不再成立：已经跨 run 复发，且根因是确定的信息丢失。先修 P0，再用同一真实模型任务回放。

## 8. 2026-11-17T00-22-25-203Z：P5 后的真实模型 run

本次 `pnpm e2e:full` 全部验收检查通过，`dsh.stderr.log` 为空。实际 MCP list 续读为 `selector: ["33-34"]`，resource 为 `selector: ["301-301"]`，均一次成功。

### 8.1 anchor 后先用了绝对路径，下一步自行恢复

事件流第 4 步在已设置 `anchor { node: "full-node", workspace: "proj" }` 后调用：

```json
{ "tool": "read", "args": { "path": "/tmp/.../node/root/notes.txt" } }
```

节点侧前置形状检查返回 `path_invalid`，`data.reason` 为 `absolute_in_workspace`。模型第 5 步改为 `path: "notes.txt"`，读取成功。后续 write/edit/read 都继续使用相对路径。

这是任务提示中的绝对路径与已设置 workspace 的相对路径规则发生冲突后的一次误调用；错误投影明确，模型立即恢复。单次样本不足以支持改工具或 selector 契约；若后续 run 复发，应先修 full 提示，让它在 anchor 后明确要求相对路径。

### 8.2 不归为 P5 回归的事实

- 本 run 没有 selector 语法错误、MCP URI/server 误用或 continuation 重放失败。
- P5 新增的 grouped resource continuation 由非真实模型 s5 场景逐步重放验证；真实模型 full 场景仍按任务使用显式 `["301-301"]`。
- 上述绝对路径错误发生在任何 P5 分页/图片逻辑之前，且同一步的错误码和恢复路径符合既有寻址契约。

## 9. 2026-11-17T14-19-04-731Z：P10 平铺工具面真实模型 run

`pnpm e2e:full` 在 41 工具平铺面、真实 dsh + 两个真实 weaved node 上全部检查通过，`dsh.stderr.log` 为空。模型实际到达 `node_ls`、`ws_open`、`set_default_target`、`read/write/edit`、`glob/grep`、`shell`、`result_read`、`job_ls`、`job_kill`、`mcp_ls`、`mcp_tool_describe`、`mcp_res`；global 文件 `AGENTS.md` 经 `target:"global"` 写入后读回一致，MCP list 用 `next_selector: ["33-34"]` 一次续读成功，resource 用 `["301-301"]` 一次成功，后台 job 的大输出经 `result_read` 读取尾部。

本次没有新的模型或工具缺陷需要归入本文件。artifact：`e2e/.artifacts/full/2026-11-17T14-19-04-731Z`。真实模型只覆盖任务要求的工具子集；41 个注册名和 grouped 面消失由非真实模型 `s1-fs-cycle` 的 surface 检查证明。

## 10. 2026-11-17T14-35-27-678Z：源码收口后的最终 run

数据源：`e2e/.artifacts/full/2026-11-17T15-41-41-523Z/`。本次 21/21 检查通过，dsh 退出 0；无 LLM 套件 13 个场景、134 项检查通过。工具事件共 20 次调用，`tool_result.isError` 为 0；`dsh.stderr.log` 为空。

调用顺序：

```text
node_ls, ws_open, set_default_target, read, write, edit, read, glob, grep,
shell, shell, result_read, job_ls, job_kill, write, read, mcp_ls, mcp_ls,
mcp_tool_describe, mcp_res
```

- 默认目标：`ws_open` 后立即 `set_default_target`，后续文件和 shell 调用省略 `target`，没有回退到本地层。
- MCP：第一次 `mcp_ls` 拿默认页，第二次复制 `next_selector: ["33-34"]`；`mcp_res` 一次使用 `["301-301"]`。
- 结果通道：后台 `seq 1 5000` 产生 stored result，`result_read` 用 `["-20"]` 读尾部，`job_ls`/`job_kill` 正常。
- 全局层：`write`/`read` 使用 `target: "global"`，路径 `AGENTS.md`，没有混入 node 或 workspace。
- 本次没有出现需要修改生产 description 的新模式；§7 的 grouped `mcp` 分析只保留为历史记录。

## 11. 2026-12-22：轻量 benchmark 与同进程 MCP 热加载

模型 `deepseek-v4.1-flash`，改前为 `59f42cb`，改后为当时工作树。交卷后先冻结成绩和答题用量，再从外部修改 `/work/.mcp.json`，追加独立的 `blame` 复盘。答题时不提供该服务。首轮三题每版本各跑一次，改用常驻进程后仅复测命令行题，不据此判断版本优劣。

### 11.1 已发现工具，却跳过参数查询

同进程命令行复测中，两侧都在 `ws:work` 列出了 `blame`，但都跳过 `mcp_tool_describe`，直接以 `arguments: {}` 调用。`mcp_ls` 显示了用途，未列出三个必填字符串 `issues`、`limitations`、`suggestions`。两次首调的 dsh 状态都是 `completed`，正文却是 `upstream_error`，上游拒绝码为 `-32602`。

- 改前：首次拒绝后复盘以 `max-tokens` 结束，没有有效反馈。不能据此认定重载失败，也不能断言参数错误导致预算耗尽。
- 改后：第二次补齐三个字段，收到 `BLAME_OK`。这次是自愈，不是首调成功。

验收应分开记录答题成绩、重载后工具是否可见、反馈尝试次数和有效回执。仅当目标工作区的 `blame` 服务确实收到 `blame` 调用、三个字段齐全且返回 `BLAME_OK`，才计为反馈成功。不能用普通回复或 `completed` 代替。

### 11.2 原工作区没有丢失；改文件不等于自动加载

首轮 benchmark 六次复盘都拿到了回执，但用 `--session-id` 恢复对话时重新启动了 dsh。模型在复盘中报告需要重新打开工作区。这只能说明跨进程恢复了历史，不能证明运行中的工作区租约失效。

改用常驻 dsh SDK 后，两侧真实命令行复测均保持相同的进程、会话和工作区，轮次从 1 到 2，期间没有 `ws_close` 或第二次 `ws_open`。外部改文件后，首次 `mcp_ls` 仍返回 `No MCP tools.`；仅对 `blame` 执行 `mcp_reload` 后返回 `blame: running`，再列举就能看到工具。两侧都支持显式热加载，未观察到自动发现。这符合 `docs/workspaces.md` 的配置读取契约，不是版本回归。

三题两版的离线校准另行验证了工作区仍为 `open`、持有者为 1，六轮均取得有效回执。桌面题定向重载前后原 `desktop` 服务的进程号未变，且仍能调用 `list_apps`。这是脚本校准，不计入真实模型成功率。

### 11.3 其他误调用和额外开销

- 代码题：改前首次 `shell` 漏传必填 `workdir`，补齐后又因模型自写的测试预期错误而退出 1。修正预期后通过。两版提交均通过独立的 6 个计价用例。
- 命令行题：首轮改前用一次管道完成；改后另做打开工作区、读输入和读回结果，共 4 次调用。结果都正确，额外核验有成本，但不是功能错误。同进程复测明确要求先打开并保留工作区，不能和首轮直接比较调用次数。
- 桌面题：首轮两侧 `list_windows` 均因隔离环境缺少 `wmctrl` 失败，随后通过 AT-SPI 完成选择。改后还查询了诊断和工具详情，多份回执接近 8 KiB。补齐窗口后端后已离线验证可列出 `Dispatch`。提交后唯一窗口关闭，空桌面也可能被报为 `unavailable`，不能据此判定 MCP 已退出。

### 11.4 待验证的改进

1. 在 `mcp_ls` 摘要中只补充必填参数名，完整 schema 仍由 `mcp_tool_describe` 提供。用同一任务比较首次空参率、有效回执率和新增输入 token，避免为少一次查询而膨胀所有列表。
2. 若工作区配置变更，提示对应的 `ws:` 目标和定向重载方式，不自动启动新增的外部进程。复测时同时检查原服务是否仍可调用、是否被重启。

证据位于 `e2e/.artifacts/benchmark/`，工具实参和回执见各目录的 `*-solve.json`、`*-review.json`：

- `live-2026-12-22T13-24-17-283Z/report.txt`：首轮三题对照，答题与复盘分开计量。
- `live-2026-12-22T13-48-51-774Z/reload-audit.json`：同进程命令行原始事件重判。原报告把缺少反馈误记为重载未验证；重判不新增模型调用。
- `smoke-2026-12-22T13-52-20-842Z/report.txt`：最终六轮离线校准，桌面进程与调用证据见两份 `computer-*-review.json`。
