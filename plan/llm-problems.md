# 真实 LLM 全流程问题记录

> 2026-11-12。数据源是 `e2e/.artifacts/full/` 的 dsh JSON 事件、工具结果和 summary，不把模型的 thinking 自述当作工具事实。

## 结论

- 最新真实模型验收通过：`2026-11-12T18-19-59-166Z`，20/20 检查通过，dsh 正常退出，墙钟 46.54 秒；无 LLM 套件 12/12。
- 前两次 run 都完成了全部业务步骤；最新 run 也能从工具错误中恢复，但最终回复不是单行 `ALL-COMPLETE`，见 §6.2。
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
