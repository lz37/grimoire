# 虚拟阅读面实施流程与代码样例

> 2026-11-18。虚拟阅读面的 Markdown 呈现与共享行处理实施计划。
>
> 行为契约见 `plan/read-surface.md`。P0-P10 已完成，旧计划与验收见 `5307ff7:plan/target.md`、`plan/plan.md` §21 和 `docs/mode-acceptance.md`。
>
> 状态：R1–R6 已实施并通过验收。§5 样例与 §7 决策保留为实施依据；行为检查和最终 E2E 证据见 `docs/mode-acceptance.md` 的 R6 记录。

## 1. 起点与完成目标

在现有 41 个平铺工具、Pkl 契约和 native/WASM 核心上，将虚拟阅读面统一为 Markdown，并与文件读取共用行处理核心。

**所有虚拟阅读面都呈现为 Markdown；`read` 读取实际文件时保持原文。两者共用折行、选择、编号和续读。**

阅读规则：

- 按内容来源分流：实际文件、global 已有文本和 result 已捕获正文直接进入行核心；目录、列表、状态、搜索等生成视图先排成 Markdown。`read` 是读取入口，不能仅凭工具名决定内容格式。
- 文本使用 logical 行坐标及其 folded 叠层，默认 `folded:1-2000`。每折行 240 个内容 grapheme，随后添加 `N:` / `↳` 注解；页可以切在逻辑行中间。
- `raw` 去掉编号，与 `folded:` 互斥。显式范围完整服务，续读使用同坐标的闭区间 `next_selector`。
- 静态阅读用 `next_selector`；一次性执行结果超出内联窗口后，复用 result 存储和续读。
- global 返回虚拟路径，node 返回目标平台绝对路径，ws 返回 workspace 根相对路径；内部身份与版本沿用现有语义。
- 沿用现有 41 个工具的 target、权限、图片能力和 timeout 契约。

已实施的接口调整：`lsp_capabilities` / `lsp_stat` 增加 selector，`lsp_request` 增加 resultable，见 `plan/read-surface.md` §3.4。R4 给出对应实施步骤。

各项安排的实际问题、备选做法和取舍见 §7：阅读规则在 §7.1，代码复用在 §7.2，工具差异在 §7.3，实施顺序在 §7.4。

## 2. 结构与复用

### 2.1 固定管线

```mermaid
flowchart LR
  S["实际文件 / 已有正文"] --> C["vfs-core: fold / selector / merge / 编号 / next"]
  V["虚拟状态 / 列表事实"] --> P["按 target 投影路径"]
  P --> R["vfs-render: 逐行 Markdown"]
  R --> C
  M["schema-ts 等已有 Markdown"] --> C
  C --> A["adapter: facts / next / advisory / 附件"]
```

生成视图的路径与布局在分页前确定，其标题、表头、空行和正文共用一份行坐标与预算。实际文件和已存正文直接供给核心，保留内容及其逻辑行；adapter 封装核心返回的页面。

### 2.2 现有代码与落点

| 位置                                                                         | 做法                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `crates/vfs-core/src/lines.rs`、`text.rs`、`fold.rs`                         | 保留 `LineSource`、`read_lines`、`read_text_page` 和 fold；去掉字节页预算，统一行语义 |
| `crates/vfs-render`（新增）                                                  | 按具体 DTO 逐行生成虚拟阅读面的 Markdown；实际文件与已有正文直接使用行核心            |
| `crates/vfs-core-wasm`、`packages/vfs-core-wasm`                             | 复用现有构建、加载和 JSON 边界，调用同一 Rust renderer/core                           |
| `familiar/crates/schema-ts`、`packages/schema-ts`                            | 复用现有 describe Markdown 产出，直接接入行核心                                       |
| `crates/result-core`、`crates/result-core-wasm`、`packages/result-core-wasm` | 迁移读页和列表；复用存储、捕获、封存、TTL 与 JSONL                                    |
| `packages/arcanist/src/selection/`                                           | 保留薄 WASM 调用和 `READ_CAPABILITIES`；删除 TS item 分页、旧 profile 和隐藏页限      |
| `packages/arcanist/src/operations/`、`sources/`                              | 业务调用、事实合并与结果封装                                                          |
| `packages/dsh-grimoire/src/adapter/result.ts`                                | 在正文与 advisory 块之间添加空行，保留附件与 value                                    |

### 2.3 职责分工

- **Pipeline**：取数后按内容来源分流；已有正文直接读取，虚拟状态经过路径投影与 Markdown 布局，再共用分页。
- **Ports & Adapters**：provider 负责 I/O，Rust core 负责计算，沿用 native/WASM 入口。
- **组合**：具体 DTO 经布局函数生成行，通过现有 `LineSource` 接入核心；转义、行供给、fold 和分页各自复用。

renderer 按 `jobs`、`workspace`、`mcp`、`lsp`、`search` 等消费者分模块。各模块保留自己的字段映射，共享实际相同的处理。

## 3. 实施顺序

以下六步在同一开发批次完成。每个工具的 Pkl、producer、消费者和行为用例一起迁移，收尾统一切换。

### R1：先打通文件读取 + 一个列表

从现有 `read` 和 `job_ls` 入手：文件原文直接进入行核心，job 事实先生成 Markdown。用这两类内容走完 native 与 host 路径。

1. 保留 `FileLines` 的原文供给、扫描、流式 `read_folded` 与版本观察，直接接入行核心。删除 `read_lines` / `read_text_page` 的 `byte_budget` 参数及 clip/提前停止分支，同步调用者。
2. 同步 `selection/core.ts`、`lines.ts` 和 WASM 入参，删除 host 64 KiB 与 result 256 KiB 页限。存储、执行输出和传输限制保持各自作用域。
3. 建立 `vfs-render` 的 job 列表布局，逐行生成 Markdown，经 `LineSource` 交给核心。
4. `operations/job.ts` 保留 target 解析与事实合并，将 `readItems -> renderJobRow` 替换为合并事实后的统一渲染、分页。
5. `job_ls.pkl` 改用 `Tool.selector`，同步 `job.list` 能力项。

完成后，文件仍返回原文，job 列表返回生成的 Markdown；文件长行与 job description 都按 240 grapheme 折行、跨页。跨 target job 列表使用一个全局坐标和一个 `next_selector`。

### R2：迁完节点单源阅读

按数据所有者迁移：

- `crates/weaved/src/fs/`：文件沿用原文读取；目录、glob、grep 的生成视图接入 Markdown renderer。移除搜索的固定 1000 条截断，`grep count` 统计完整匹配集合。
- `crates/result-core/src/read.rs` 与列表入口：逻辑行对应真实捕获行，已有折行段按原序供给核心，保留捕获行号和 JSONL。
- `crates/weaved/src/workspace/mcp/`：迁移列表、resource 列表、describe、resource；多段文本组成一个文档，附件保持原顺序与身份。
- `crates/weaved/src/workspace/` 与 LSP：迁移 workspace 状态、服务列表、位置、诊断、hover、symbols、code actions；完整模型正文参与分页。
- 单节点 job 调用同一 renderer；host 聚合接口返回完整事实。

源文本和 schema-ts 已生成的 Markdown 直接进入核心。节点完成分页后，host 封装返回页面。

### R3：迁完宿主阅读与聚合

- `packages/arcanist/src/sources/global.ts`：文本 read 复用 `readLines`，目录/list 调用 WASM renderer。
- node 注册表、workspace 列表、跨 target job 列表：按现有规则获取和过滤事实，由 Rust 稳定排序、生成 Markdown、分页。
- `packages/dsh-grimoire/src/result/provider.ts`、`result/selection.ts`：result 正文按已捕获内容接入行核心，result 列表由事实生成 Markdown 后分页；删除 `selectResultItems`。
- global MCP：复用现有 port 和 `schema-ts` WASM，在宿主完成渲染与分页。

Rust 按 Unicode code point 排序一次：job 用 target + job id，其它集合用实际身份键。内存中保留合并所需的事实，Markdown 逐行供给；`next_selector` 对应合并文档。

### R4：收齐无 selector 的阅读缺口

按 §1 已实施的方案：

1. `lsp_capabilities`、`lsp_stat` 增加可选 selector 和 `next_selectable = true`，读取 live 状态后走统一分页。
2. `lsp_request` 增加 `resultable = true`。RPC 执行一次，成功响应中的文本原样供给，JSON 值渲染为确定性 fenced JSON，保留 `null` 与 absent 的区别。
3. 同一文档进入既有捕获/预览链：小结果内联，溢出封存 result，`result_read` 从存储续读。协议与 TTL 错误沿现有错误通道返回。

复用 result writer 的 feed/finish、内联阈值和所有者绑定。完成后为 41 个工具、25 个 next_selectable、3 个 resultable、1 个 interruptible。

### R5：路径与已认可的回执修复

路径投影随各读面迁移，在 renderer 之前完成；本步收齐可复制出口和回执。

- global 使用虚拟路径，node 使用远端平台原生绝对路径，ws 以 workspace 根为基准。
- 使用数据所有者的平台路径解析，保留分隔符、盘符和大小写。正文、可复制字段与 next 参数共用模型路径；内部 canonical identity、observation 与版本保持原语义。
- `ws_open`：open 成功 -> 启动 MCP -> 读取现有 `workspace.status` 的 `decorate` 投影 -> 返回。观察失败时，正文说明 open 已成功、当前状态未取得。
- advisory：正文与每个 advisory 块之间添加 Markdown 空行，保留正文原字节和附件顺序、identity。
- `job_kill`：`cancellation-requested` 显示请求取消；`already-finished` 显示已结束、未发信号。

### R6：一次性删除旧面并同步文档

全部消费者迁完后：

1. 删除 `Tool.itemSelector`、`Tool.realLineSelector` 与旧 profile 声明；文本统一 `logical`，`read` 保留互斥 image 模式。
2. 删除 Rust item 分页、`CapabilityUnit` 及旧 Item/RealLine 分支、`default_items` 和对应 WASM 导出，使用统一的行默认值。
3. 删除 TS `selection/items.ts`、`selectResultItems`、旧布局、二次分页和兼容 re-export，收敛到现有 `READ_CAPABILITIES`。
4. 更新变化的行为用例，删除绑定旧措辞和内部布局的断言。
5. 同步 `docs/` 与 `plan/plan.md` 的目标段落，保留历史验收记录和 `e2e/.artifacts/`。

## 4. 迁移覆盖表

全部 41 个工具按以下归属迁移：

| 组                        | 工具                                                                                                                                                                | 本轮动作                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 现有 logical（7）         | `lsp_code_actions`、`lsp_definition`、`lsp_diagnostics`、`lsp_hover`、`lsp_implementation`、`mcp_tool_describe`、`node_info`                                        | 保留语法，统一完整文档的布局与分页                                                    |
| 现有 item（13）           | `glob`、`grep`、`job_ls`、`lsp_ls`、`lsp_references`、`lsp_symbols`、`lsp_type_definition`、`mcp_ls`、`mcp_res_ls`、`node_ls`、`result_ls`、`ws_ls`、`ws_stat`      | facts -> Markdown -> logical/folded                                                   |
| 现有 real-line（2）       | `mcp_res`、`result_read`                                                                                                                                            | 并入 logical，支持同一 folded 默认页                                                  |
| 文本 / 图片（1）          | `read`                                                                                                                                                              | 实际文件保持原文；目录等生成视图使用 Markdown；文本共用行核心，img 附件与互斥语法不变 |
| 静态状态补分页（2，提案） | `lsp_capabilities`、`lsp_stat`                                                                                                                                      | 增加 selector，使用 next 续读                                                         |
| 一次性调用（1，提案）     | `lsp_request`                                                                                                                                                       | 一次执行，Markdown 投影，溢出复用 result                                              |
| 已有执行输出（2）         | `shell`、`mcp_tool_call`                                                                                                                                            | 保留执行与捕获策略，统一 result 读回                                                  |
| 回执 / 消息（13）         | `delete`、`edit`、`job_kill`、`lsp_reload`、`lsp_rename`、`lsp_rename_file`、`mcp_reload`、`set_default_target`、`write`、`ws_close`、`ws_open`、`subagent`、`wait` | 保留回执与消息形态，按 R5 修正路径、指定回执和 advisory                               |

## 5. 代码样例

以下展示目标代码形态，沿用现有 DTO、import 和错误类型。新增部分为具体 renderer、行视图与薄 WASM 入口。

### 5.1 Pkl：统一 selector helper

已有 item/real-line 工具的对应参数统一改成：

```pkl
parameters {
  ["selector"] = Tool.selector
}
```

`lsp_stat` 的拟议工具块如下；`lsp_capabilities` 同样增加可选 selector，保留自己的 path 参数。

```pkl
tool = new Tool.Tool {
  name = "lsp_stat"
  description = "Report language-server lifecycle and indexing status for the selected workspace."
  adapter = "lsp.status"
  next_selectable = true

  parameters {
    ["target"] = Tool.workspaceTarget
    ["selector"] = Tool.selector
    ["timeout"] = Tool.boundedInteger("Request timeout in seconds, between 5 and 300", 5, 300)
  }

  required {
    "timeout"
  }
}
```

`lsp_request` 增加 `resultable = true`，续读交给 `result_read`。声明与对应运行时消费者一起落地。

### 5.2 Rust：具体布局 + 一个可复用的 cell writer

这个例子显示目标、任务 ID、状态和描述。`JobRow` 中的 `&str` 直接引用已有字符串，省掉复制；完整列表按现有工具字段补齐。具体取舍见 §7.2 的 D17。

```rust
pub struct JobRow<'a> {
    pub target: &'a str,
    pub id: &'a str,
    pub status: &'a str,
    pub description: &'a str,
}

fn push_cell(out: &mut String, value: &str) {
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '|' => out.push_str("&#124;"),
            '`' => out.push_str("&#96;"),
            '\\' => out.push_str("&#92;"),
            '*' => out.push_str("&#42;"),
            '_' => out.push_str("&#95;"),
            '[' => out.push_str("&#91;"),
            ']' => out.push_str("&#93;"),
            '\r' => out.push_str("&#13;"),
            '\n' => out.push_str("<br>"),
            _ => out.push(ch),
        }
    }
}

pub fn visit_jobs(rows: &[JobRow<'_>], sink: &mut impl FnMut(&str) -> bool) {
    for header in [
        "| Target | Job | Status | Description |",
        "| --- | --- | --- | --- |",
    ] {
        if !sink(header) {
            return;
        }
    }

    let mut line = String::new();
    for row in rows {
        line.clear();
        line.push('|');
        for cell in [row.target, row.id, row.status, row.description] {
            line.push(' ');
            push_cell(&mut line, cell);
            line.push_str(" |");
        }
        if !sink(&line) {
            return;
        }
    }
}
```

`push_cell` 处理生成结构的转义，源文本直接供给核心，结构化字段保留原值。renderer 复用一块行缓冲；sink 返回 false 时结束本次行供给。

`JobLines` 将供给接到 `LineSource::read_range`。表头占两行，每个 job 占一条逻辑行，长 description 由核心折成多段；其它布局按实际内容计算行数。

```rust
// Shared driver after removing the byte-budget parameter.
let mut source = JobLines::new(&rows);
let page = read_lines(&mut source, tokens, JOB_LIST)?;
```

`JobLines` 是惰性行视图，native/WASM 共用。核心负责 selector、编号和页预算；总行数通过计数取得。

### 5.3 源文本：直接复用已有行入口

宿主已有的小文本直接读取；已有 Markdown 文档也直接使用正文，无需重新排版：

```ts
const page = readLines(body, selector, READ_CAPABILITIES['global.read'])
```

`readLines -> selectLines -> WASM read_lines` 全链删除 `maxBytes`，WASM 内部复用 `read_text_page`。

节点文件保留 `FileLines` 的原文、`total_folded_lines` 和流式 `read_folded`；result 保留 `ResultLines`、捕获正文和 checkpoints。两者按范围直接供给核心，不经过 Markdown 布局函数。

### 5.4 宿主：合并事实后分页

拟新增的 `readJobPage` 薄包装调用 Rust job 布局和 `read_lines`：

```ts
// rows come from the existing target resolution and job-fact merge.
const page = readJobPage(rows, selector)

// Keep the existing envelope; there is only one continuation for this document.
const nextSelector = page.nextSelector
```

沿用 `selection/core.ts` 的包装方式、`vfs-core-wasm` 加载器和类型解码。Rust 按 target + id 排序一次，再建立 `JobLines`。

下一页仍调用 `job_ls`，保留最初的 targets 过滤条件：

```json
{ "targets": ["node:build", "ws:api"], "selector": ["folded:1-2000"] }
```

合并文档若有 2003 折行，续读为 `next_selector: ["folded:2001-2003"]`。每次调用读取当前 live 状态。

### 5.5 一次性结果：捕获与续读

调用关系：

```text
lsp_request
  -> existing exchange: execute once
  -> successful reply -> source text / deterministic JSON Markdown
  -> existing result writer: feed, finish
  -> inline preview OR preview + sealed result id

result_read(target, id, selector)
  -> existing result store -> ResultLines -> read_lines
```

预览与封存来自同一份文档，`value` 保留结构化响应。exchange 执行一次，后续 `result_read` 访问已封存的存储。

### 5.6 回执：直接按既有 outcome 分支

`job_kill` 在正文投影处按 outcome 返回措辞，保留原 `value`：

```ts
switch (result.outcome) {
  case 'cancellation-requested':
    return `cancellation requested for ${result.job}`
  case 'already-finished':
    return `${result.job} had already finished; nothing was signalled`
}
```

## 6. 验收

更新现有行为用例，为新增的消费者可见行为补充回归测试。

| 场景                           | 必须看到的行为                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 文件原文与虚拟文档分流         | 源码、JSON、日志按既有行尾规则保留内容；`raw` 不新增标题、围栏或转义。目录、状态和列表生成 Markdown，再按文档行选页 |
| 文件长行 + 长 description 列表 | CJK、组合字符、emoji 按 240 grapheme 折行；跨页内容连续，续段保留逻辑行号                                           |
| 显式范围越过旧页限             | 请求范围超过旧 host 64 KiB / result 256 KiB 仍完整返回；搜索和 count 包含 1000 条之后的匹配                         |
| 大文件小切片                   | 流式读取 `folded:1-200` 和末尾小范围                                                                                |
| native / WASM 同输入           | 对应原文或生成 Markdown、页正文、facts、next 逐字节一致；两端来自同一核心                                           |
| 静态续读与真实 EOF             | next 续读，越界为空页，适用机器上限通过错误返回                                                                     |
| 路径复制                       | global/node/ws 返回路径原样传给相应 `read` / `edit` 命中同一文件；ws 搜子目录也返回根相对路径                       |
| 新 LSP 补口                    | capabilities/stat 使用 next；request 调用一次，result 支持多页读取                                                  |
| 可见回执与附件                 | ws_open 返回启动后状态；advisory 有空行分隔；附件保留身份/顺序；已完成 job 显示实际 outcome                         |

`raw`、多范围、默认页、next、图片互斥和错误路径复用现有回归语料。布局用例直接调用 renderer/core。

收尾运行受影响的 Rust/TS/WASM 检查和现有 mode/full E2E。完成条件：覆盖表中的文件原文和虚拟文档按各自入口接入同一行核心，旧分页与重复布局删除，实际工具输出符合契约。

## 7. 决策依据与取舍

这里说明前面每项安排为什么这样做。标记含义：**需求**是用户明确要求，**沿用**是已有契约或实现，**方案**是本计划采用的实现选择，**待评审**是尚待确定的接口调整。备选项按当前需求、行为和实现成本比较；已观察到的问题给出证据来源。

### 7.1 阅读规则

#### D01 虚拟阅读面用 Markdown，实际文件读原文（需求 + 沿用 + 方案）

- **实际问题**：虚拟列表各自拼文本、先按条目分页，模型看到的文档行与预算不一致。实际文件保持原文是既有设计；本轮草稿把“所有虚拟阅读面”扩大成“所有 read/list 内容转 Markdown”，混淆了内容格式与共同读取机制。原边界见 `plan/plan.md` §22.1、§22.6。
- **选择与原因**：实际文件、已写入的 global 文本和已捕获的 result 正文直接供给行核心；目录、列表、状态、搜索等生成视图排成 Markdown；schema-ts 已生成的文档直接复用。两类内容共用 selector、fold 与分页，代码、日志和用户文档保留内容及行号。OMP 也按源内容与生成资源分流，具体证据见 `plan/read-surface.md` §2.1。
- **备选与取舍**：按工具名统一转换会误改 `read` 的实际文件；所有内容外包标题和围栏会增加源文件不存在的行；给文件和虚拟文档分别实现分页，又会重复算法。选择两个内容入口、一个行核心，需要迁移虚拟布局与分页消费者，同时沿用文件原文读取。

#### D02 用逻辑行定位，用 folded 行控制阅读长度（需求 + 沿用）

- **实际问题**：grep 和编辑定位使用文件原始行号；一行压缩代码可能展开成很多行，一个列表条目也可能有很长的描述。按原始行数或条目数计页，无法反映实际返回的文本量。
- **选择与原因**：保留 logical 坐标定位内容，使用 folded 坐标选择折行后的范围。文件的 logical 行就是原始行；列表的 logical 行是生成 Markdown 后的行。item 退休，real-line 并入同一语义。
- **备选与取舍**：只保留原始行，容易定位但长行大小失控；只保留 folded 行，grep 报出的原始行号就需要额外换算；继续保留 item，列表依然需要另一套阅读规则。两个坐标各有明确用途，调用时选择其中一个。依据：`plan/read-surface.md` §3.2、§5。

#### D03 沿用 240 grapheme 折行、默认 2000 折行（沿用）

- **实际问题**：UTF-8 字节数与人看到的字符数量不同；组合字符和 emoji 可能由多个码点组成。现有 `vfs-core` 已有 240-grapheme 折行，logical 读面也已有 `folded:1-2000` 默认值。
- **选择与原因**：复用这组既有规则，扩展到全部文本读面。240 计算正文内容，行号随后添加。2000 是省略 selector 时的默认请求宽度，显式范围按其自身宽度读取。
- **备选与取舍**：按字节或码点切分更直接，但可能拆开完整字符；按模型 token 计量需要引入分词器和模型相关规则；重新选一组宽度会增加行为变更，当前缺口也不是这两个数值造成的。这里选择的是延续已有契约，没有把 240/2000 当作本轮测出的最优值。依据：`plan/read-surface.md` §3.2、§3.3。

#### D04 页可以停在逻辑行、表格或代码围栏中间（沿用）

- **实际问题**：一条逻辑行可能超过整页预算。如果为保持完整行而继续输出，页长会失去意义；如果直接跳过，用户会读不到内容。
- **选择与原因**：在 folded 边界精确切页，下一页继续同一逻辑行，用原行号和 `↳` 标明续段。表头、空行和正文都属于原文档的坐标；页面保留实际选中的片段。
- **备选与取舍**：展开到完整逻辑行会突破请求范围；每页补表头或配平围栏能让单页更适合独立渲染，却会插入额外文本并扰动坐标；把行号宽度算进 240，会让内容在跨到更多位数的行号时改变折行位置。采用精确片段的代价是单页 Markdown 可能呈现为不完整结构。依据：`plan/read-surface.md` §3.2。

#### D05 selector 同时承担定位和续读（沿用）

- **实际问题**：引入另一种续读地址后，需要同时维护用户请求的范围和内部游标。多段、重叠范围及折行中间的停点会让两者更难保持一致。
- **选择与原因**：多范围继续用数组，先归并重叠和相邻范围，再按实际服务的最右端加一计算 next；下一页宽度取归并后的并集大小，末页截到 EOF。`raw` 只去编号，单独使用时读取逻辑行 `1-2000`；混合坐标或 raw/folded 冲突由现有解析器处理。
- **备选与取舍**：opaque cursor 适合服务端持有查询状态的系统，但这里会增加第二套地址和生命周期；offset/limit 能定位，却与现有范围语法重复；保留旧 item 解释则让同一个 `1-100` 有两种含义。选闭区间后，模型可以直接看到并复用下一段范围，越界也能明确返回空页。依据：`plan/read-surface.md` §3.3。

#### D06 删除页面字节裁剪，保留各领域自身的上限（需求 + 方案）

- **实际问题**：host 64 KiB、result 256 KiB 等隐藏页限会在 selector 选完之后再次裁剪。同样的行数，中文和 ASCII 可能得到不同的服务范围。具体位置见 `plan/read-surface.md` §2。
- **选择与原因**：阅读长度由 selector/folded 决定；执行输出、传输和存储限制各自保留原作用域。适用上限被触发时返回明确错误，源文件总大小与本次读取的小切片分开处理。
- **备选与取舍**：增大字节阈值或传 `usize::MAX` 改动少，却仍留下第二套页预算；把执行输出的 16 MiB 套到整个静态文件，会连小切片也拒绝；保留部分成功的裁剪容易被当成正常 EOF。选择完整服务意味着较大的显式请求可能返回更多内容，其真实传输错误按现有通道报告。依据：`plan/read-surface.md` §3.5。

#### D07 可重读内容用 next，一次执行的内容用 result（需求 + 沿用）

- **实际问题**：文件和状态列表有现成来源，命令或协议调用的结果则可能只产生一次。两者需要的续读方式不同。
- **选择与原因**：静态阅读继续调用原工具和 `next_selector`；一次性执行超出内联窗口后，保存结果供 `result_read` 读取。静态列表每次反映当前状态，执行结果封存后保持不变。
- **备选与取舍**：所有阅读都保存快照可以固定翻页期间的内容，但会给普通 read/list 增加存储、ID 和过期处理；所有内容都通过重新调用获取，则可能重复执行命令或产生不同结果。当前选择的代价是 live 列表在源变化时页面也会变化；同状态同请求的确定性由 D15 保证。依据：`plan/read-surface.md` §3.4。

#### D08 保留图片、消息、回执各自的用途（沿用 + 方案）

- **实际问题**：41 个工具中，部分返回可分页文档，部分返回图片、执行回执或 Agent 消息。阅读统一需要覆盖所有文档内容，也需要保留这些用途的区别。
- **选择与原因**：`read` 的 img 继续使用附件和现有互斥语法；write、reload 等保留回执；subagent/wait 保留消息与完成结果。shell 的前台 200 折行内联窗口继续属于执行策略。工具名、target、权限与 timeout 沿用现有契约。
- **备选与取舍**：把所有响应改成可分页文件，接口形式更统一，却需要给操作回执和消息增加读取步骤；把图片转成文本记录，会改变附件消费方式。保留这些形式让本轮集中处理文本阅读，图片旁注及附带正文仍采用一致的呈现。工具分类见 §4 和 `plan/read-surface.md` §6。

### 7.2 代码复用与数据归属

#### D09 复用一个 Rust 核心，编译给 native 和 WASM（沿用）

- **实际问题**：节点和宿主都需要同样的 selector、fold、行号和 next。两套算法即使使用同一批测试，也要同时修复每个边界问题。
- **选择与原因**：复用 `read_lines`、`read_text_page` 和已有 native/WASM 接入。实际需要修改的是参数和消费者，函数名、错误类型和能力表继续沿用。
- **备选与取舍**：宿主另写 TS 版本便于直接操作 JS 数据，但会恢复双实现；重写一个新分页器可以重新设计 API，却要迁移已有消费者并重新证明旧行为；只改函数名不会改善阅读功能。沿用现有核心的成本是继续维护 WASM 产物和边界包装，这条构建链已经具备。

#### D10 把 Markdown 布局放进相邻的 `vfs-render`（方案）

- **实际问题**：vfs-core 已经负责行处理，但多数列表仍在业务代码中临时拼文本。布局和分页分散后，容易出现先按条目选页、再决定输出有多少行的顺序问题。
- **选择与原因**：新增纯 Rust `vfs-render`，负责虚拟阅读面的 Markdown 行；实际文件与已有正文直接进入 `vfs-core`。核心继续处理通用行规则，生成视图先确定布局，再按实际文档行分页。
- **备选与取舍**：把所有布局塞进 vfs-core 可以少一个 crate，但核心会逐渐依赖 job、MCP、LSP 等业务字段；每个 provider 自行拼文本改起来近，却容易在 node/host 重复布局。独立 renderer 增加一个小 crate，换来清晰的复用位置。依据：`plan/read-surface.md` §2、§4。

#### D11 用具体 DTO 和普通函数组织布局（方案）

- **实际问题**：各类文档的字段不同，真正共同的部分是行供给、转义、折行和分页。把字段差异也抽成一套配置，需要额外解释配置如何映射到业务。
- **选择与原因**：每类读面保留自己的布局函数，通过现有 `LineSource` 接入核心；取数到返回的顺序直接写在调用中。少量字段映射留在各自模块，排查一个输出时可以直接找到生成它的函数。
- **备选与取舍**：通用 Document/Block AST 适合多种输出介质或用户自定义模板，但当前只有固定 Markdown 读面；注册表和自定义回调适合运行时扩展，但这里的消费者已经确定；动态管线便于任意换步骤，却增加执行顺序的排查成本。普通函数的代价是新增读面时要写具体布局，这也正是实际变化的部分。

#### D12 在数据所在的一侧渲染，复用现有 WASM 包（沿用 + 方案）

- **实际问题**：节点拥有文件和服务，宿主拥有 global 内容及跨节点目录。渲染放错位置，会先搬运整份数据，或者让已有本地数据依赖另一台机器才能读取。
- **选择与原因**：节点单源数据走 native；宿主数据走已有 `vfs-core-wasm` 包和加载器。生成视图的薄入口调用 renderer/core，原文入口直接调用 core；两者沿用已有 JSON 边界与类型解码。
- **备选与取舍**：统一在 host 渲染，结构看似集中，但大文件原文需要先传到 host；统一在 node 渲染，global 数据又要反向传输；新建独立 renderer WASM 包可以单独发布，却多一套构建、加载和版本配对。当前选择继续使用已有两个运行入口，计算逻辑共享。

#### D13 复用 schema-ts 的说明文档，合并 MCP 文本后统一分页（沿用 + 方案）

- **实际问题**：`render_mcp_describe` 已经生成 Markdown 和 TypeScript 参数说明。MCP resource 又可能包含多个文本段和附件，若分段各自分页，模型会面对多套行号和下一页位置。
- **选择与原因**：直接使用 schema-ts 的文档产出；resource 文本按原顺序组成一份逻辑文档再分页，附件保留原身份和顺序。schema→TS、SDK/code-mode/export 继续由现有模块负责。
- **备选与取舍**：在 vfs-render 重写 describe 可以统一代码位置，但需要同步维护类型说明的两份布局；迁走 schema-ts 会扩大本轮范围；每段 resource 单独分页处理简单，却把分段结构暴露成额外阅读操作。采用整份文档后，分页可能停在段落或围栏中间，按 D04 处理。

#### D14 改 result 的阅读方式，复用存储和捕获（沿用 + 方案）

- **实际问题**：result 已有 JSONL、真实捕获行号、折行段、checkpoints、封存和 TTL。为了统一阅读重新存一份 Markdown，会出现两份内容及其生命周期需要同步的问题。
- **选择与原因**：保留 `result-core` 的捕获和存储；`ResultLines` 按既有记录供给内容，统一 logical/folded 阅读。一次性结果沿用 target/agent 归属，续读使用同一封存内容。
- **备选与取舍**：另外建 Markdown result store 能独立设计格式，但要重做保存、索引、清理及错误处理；读取时重新编号或把已有续段再次折行会改变地址；过期后重新执行只能得到另一次执行结果。复用存储意味着读取器要正确理解已有记录，TTL/不可用仍按现有错误返回。

#### D15 跨目标列表先合并事实，按稳定键排序后分页（方案）

- **实际问题**：先从每个节点各取一页再拼接，会产生多个局部预算；长描述也会让“每个节点相同条目数”变成不同的文本长度。返回顺序若随网络完成顺序变化，同一个 selector 也会读到不同内容。
- **选择与原因**：host 取得完整或按已有接口续取得到的事实后合并，由 Rust 按 Unicode code point 排序一次；job 使用 target + id，其它集合使用实际身份键。最终得到一个全局坐标和一个 next。渲染过程使用源数据中的真实字段，不额外插入每次变化的时间或随机值。
- **备选与取舍**：拼节点页可以少传部分元数据，却需要额外处理全局页和各节点续读；按到达顺序或 locale 排序写起来方便，但顺序会依赖网络或运行环境；给列表建快照能固定多次调用，却增加快照管理。当前选择需要收集聚合事实，只保证相同源状态和相同请求得到相同页面；live 源变化时页面随之变化。

#### D16 逐行生成，按需扫描计数（方案）

- **实际问题**：完整列表或大文件可能很长，但一次只读其中一段。先拼完整列表文档、复制文件全文或收集 `Vec<String>`，会为未请求的内容分配内存。
- **选择与原因**：已有小文本走 `read_text_page`；大文件复用 `FileLines` 的流式折行；result 复用 `ResultLines` 和 checkpoints；生成列表通过行视图供给。需要总行数时扫描计数，已有计数和索引可以直接使用。
- **备选与取舍**：完整字符串最容易实现，适合本来就在内存中的小文本，但会扩大大文档读取成本；永久缓存渲染文档能省重复计算，却需要处理状态变化和失效；新建持久索引同样增加更新工作。逐行处理的代价是部分范围、尾页和 open-ended 请求需要扫描，扫描时内存仍可保持流式。

#### D17 JobRow、行缓冲和表格分别解决什么（方案）

- **实际问题**：任务事实已经含有显示所需字段；为了排一行文本再复制整份任务没有收益。字段中的竖线和换行又可能改变 Markdown 表格的结构。
- **选择与原因**：样例的 `JobRow` 用 `&str` 引用已有字段，原数据及确需新生成的字符串由调用方持有，借用持续到本次读取结束。布局复用一个 `String` 行缓冲，把生成结构中的特殊字符交给 `push_cell`。`JobLines` 统计两行表头和任务行，通过 `read_range` 供给；描述的实际 folded 高度由核心计算。
- **备选与取舍**：owned String 让行对象可独立保存或跨异步边界，但同步布局通常用不到这份所有权；收集所有文本行更容易随机访问，却要保存整份渲染结果；对源文件也做 Markdown 转义会改变文件内容。表格适合样例中的短字段对照，长段正文可以使用段落或列表。四列是说明数据流的样例，实际迁移保留原工具应展示的字段；转义也只影响 Markdown 排版，结构化字段仍保存原值。

### 7.3 各工具的具体取舍

#### D18 搜索统计完整匹配集合（方案）

- **实际问题**：当前搜索在阅读前固定取最多 1000 条，`grep count` 据返回的子集统计，会把截断结果当作完整数量。位置见 `plan/read-surface.md` §2。
- **选择与原因**：搜索提供完整匹配集合的计数与内容，再由统一核心选择页面。已有底层 API 如按批返回数据，内部继续按其接口取数；模型仍使用文档的 selector。
- **备选与取舍**：把 1000 改成更大的数可以推迟问题，但仍会给更大的结果集报错数量；只扫描到当前页就停能更快返回，却不能同时声称掌握完整 count/EOF。完整统计的代价是扫描完整集合，文本仍可逐行供给，避免再保存整份排版结果。

#### D19 路径按调用目标输出，并在分页前确定（需求 + 方案）

- **实际问题**：当前 node/ws 都会返回绝对路径，ws 的调用输入却按工作区相对路径使用，复制结果回下一次调用会产生冲突。用户已明确 global 虚拟、node 绝对、ws 根相对。
- **选择与原因**：由数据所有者按远端平台处理路径，正文、可复制字段和 next 参数使用同一写法；排版前完成转换，使折行与行号对应最终文本。内部 canonical identity、observation 和版本保留，继续定位原来的文件。
- **备选与取舍**：全部返回绝对路径便于调试，但不匹配 ws 输入；全部相对路径缺少裸 node 的统一根；相对搜索子目录会让 `src/lib/util.ts` 变成 `util.ts`，再调用时落到不同位置；host 字符串切割无法可靠处理远端盘符、分隔符和大小写；分页后替换路径会改变已计算的行长。需要修改的是各个输出出口，原有文件身份继续复用。

#### D20 给 capabilities/stat 增加可选 selector（已实施）

- **实际问题**：`lsp_capabilities` 和 `lsp_stat` 原本没有 selector。保持原样会留下两处不受统一阅读长度控制的状态文档。
- **选择与原因**：给两个既有工具增加可选 selector 和 next，复用相同默认页与 Markdown 规则，每次查询当前 live 状态。已实施，`next_selectable` 从 23 变为 25。
- **备选与取舍**：继续一次性返回所有内容，调用简单但长度取决于 server 数量和内容；转成 result 可以固定快照，但会让普通状态查询承担存储和 TTL；新增两个分页工具会增加模型工具面。该提案只扩展现有参数，next_selectable 从 23 变为 25。来源：`plan/read-surface.md` §3.4。

#### D21 lsp_request 执行一次，超长响应通过 result 读（已实施）

- **实际问题**：原始 LSP 请求可能有副作用，也可能得到很长的响应。给“下一页”重新发一次 RPC，会改变执行次数及结果含义。
- **选择与原因**：在一次成功响应后生成文档：文本沿用内容，JSON 值用确定性 fenced JSON；`value` 保留结构化语义和 null/absent 区别。预览与封存共用该文档，复用已有 writer、内联阈值和归属。已实施，`resultable` 从 2 变为 3。
- **备选与取舍**：给请求加 selector 后重复执行，容易实现但会重放调用；截掉长响应会丢掉已执行的结果；另外建 LSP 专用结果缓存又要维护过期和读取。复用 result 会多一次保存及后续读取，换来读取同一次响应的能力；序列化保留 JSON 含义，原始 wire 的空白排列不作为结果身份。来源：`plan/read-surface.md` §3.4。

#### D22 ws_open 返回启动后的实际观察（已认可修复）

- **实际问题**：实际输出里，正文仍显示 open 时的 stopped，后面的 MCP advisory 已显示 running。两个时刻的状态挤在同一回执里。证据见 `plan/read-surface.md` §2、§8。
- **选择与原因**：open 成功、MCP 启动尝试完成后，调用现有 `workspace.status`，返回其 `decorate` 状态。单个 server 启动失败由 advisory 说明；状态观察失败时保留“open 已成功”这一事实，并说明当前状态未取得。
- **备选与取舍**：正文直接改成 running 最省事，但忽略部分启动失败和其它服务；host 从 MCP 列表拼整体状态会复制节点已有规则；新增组合 RPC 可以收敛调用次数，但会扩展协议。当前选择多一次已有状态查询，得到较新的真实观察；正文和 advisory 仍各自对应实际观察时刻。

#### D23 在 adapter 统一分隔正文与 advisory（已认可修复）

- **实际问题**：实际出现过 `mcp [full]full: running`，两个独立文本块直接粘连。连接位置在 `packages/dsh-grimoire/src/adapter/result.ts`。
- **选择与原因**：在这个共同出口添加 Markdown 空行。正文原字节、advisory 顺序、附件顺序和 identity 继续保留，结构化 value 沿用原结果。
- **备选与取舍**：要求每个 producer 自己补空行，短期改动分散且以后新增 producer 仍可能遗漏；对所有块 trim 后再 join，能得到整齐间距，却会改动正文原有空白；只修 MCP 这一处输出会留下相同连接方式的其它工具。统一连接允许已有尾部换行继续存在，换来正文原样保留。

#### D24 job_kill 按 outcome 写回执（已认可修复）

- **实际问题**：当前 `already-finished` 也被写成 killed，会让模型以为刚刚终止了任务。
- **选择与原因**：直接使用已有 outcome：请求已接受就说 cancellation requested；任务已结束就说 already finished、nothing was signalled。保留已有 job/outcome 字段和任务生命周期。
- **备选与取舍**：所有成功调用统一说 killed，文案短但含义不实；为了说“已经杀掉”而等待最终状态，会把原来的取消请求变成一个等待操作，并带来新的超时语义。准确描述当前 outcome 已能解决观察到的问题。依据：`plan/read-surface.md` §8。

#### D25 撤回 bytes 误诊，修实际输出问题（用户纠正 + 方案）

- **实际问题**：之前把 `job_ls.bytes` 当作命令 stdout 字节数来比较，这个诊断已被用户纠正。存储/传输量与命令原文大小不同，本身不能证明输出丢失。
- **选择与原因**：保留该字段的现有语义，把工作放回 Markdown、folded 预算、路径和真实回执。模型 CoT 没有表现出需要靠提示词纠正的这类错误。
- **备选与取舍**：重命名 bytes 或另外算一个原始输出大小，可以做独立产品改动，却解决不了本轮阅读缺口；添加提示让模型自行修路径、猜状态，会把工具本可直接给出的信息转成模型负担。本轮优先修 producer 和共同输出出口。来源：本轮用户纠正、`plan/read-surface.md` §8。

### 7.4 实施、验证与文档

#### D26 先做 read + job_ls，再按数据所有者迁移（方案）

- **实际问题**：只先搭通用组件，要等全部工具迁完才知道真实调用是否接得上；同时改全部工具，又难以分辨问题来自新核心还是某个消费者。
- **选择与原因**：R1 用文件读取覆盖原文和 native 路径，用 job_ls 覆盖生成 Markdown、host WASM 和跨目标聚合。获得这两条完整路径后，R2/R3 按节点、宿主逐类迁移，R4 补口，R5 收齐输出修复，R6 清理。
- **备选与取舍**：先写全套框架再迁移，前期接口比较整齐，但会更晚得到真实工具反馈；一次铺开全部消费者可以并行，却放大共享接口改动的返工；每步单独对外发布，则会让用户经历混合的阅读语义。当前顺序允许在开发批次内逐步验证，完整迁移后统一切换。

#### D27 Pkl、producer、消费者与用例一起变更（沿用 + 方案）

- **实际问题**：旧 target 冻结 item/real-line，较早主计划却说它们已退休，最终实现沿用了旧 target。只有文档统一，运行中的参数和行为仍可能分叉。
- **选择与原因**：每个工具同时修改 Pkl helper/profile、生产代码、能力项和现有行为用例；继续由现有生成和检查链处理参数结构。内部传递已解析的数据，renderer 专注布局。41 工具覆盖表用于逐项确认迁移范围，23/2/1 与拟议 25/3/1 表示不同阶段的元数据。
- **备选与取舍**：先改 schema 再补运行时，会短暂暴露实现未支持的参数；只在 TS 写另一份声明，会产生新的同步点；在每层重新按描述文本推断参数，增加重复逻辑。配对修改需要同时看接口两端，换来声明和实际调用一致。依据：`plan/read-surface.md` §2、§5。

#### D28 全部接齐后删除旧分页和兼容入口（方案）

- **实际问题**：旧 item 和新 logical 都使用 `1-100` 这样的参数，靠字符串无法判断调用者想读条目还是文档行。保留两条分支会长期留下解释差异。
- **选择与原因**：开发中先迁完消费者，随后删除旧 helper/profile、item 算法、WASM 导出、重复布局和兼容 re-export。现有能力表收敛到目标规则，统一部署这轮变更。
- **备选与取舍**：永久保留 alias 有利于兼容明确不同的旧名字，但这里同一语法的含义已经改变；增加版本或模式参数能区分两套行为，却要让所有调用者持续选择。采用直接切换需要成套更新 Pkl 和消费者，后续维护只面对一套含义。

#### D29 验证可见行为，复用现有测试与 E2E（需求 + 方案）

- **实际问题**：格式或源码结构检查无法证明模型真的读到了正确页面。现有真实模型 E2E 也只执行了一部分工具，不能替代完整工具覆盖表。
- **选择与原因**：先验证文件保持原文、虚拟视图生成 Markdown，再验证长行、跨页、搜索完整计数、路径复制、一次执行多页读取及回执；native/WASM 对相同输入比较输出，验证同一 Rust 核心的两种产物。已有语法、图片和错误用例继续使用，受影响的 Rust/TS/WASM 检查与 mode/full 在收尾集中运行。
- **备选与取舍**：只看模型最终说“成功”，可能漏掉工具输出问题；用源码字符串断言布局，容易绑定实现细节；每改一个函数跑全仓，反馈慢且重复；立即扩成 benchmark，会把本轮变成另一个评测项目。新增测试集中在尚未覆盖的行为边界，benchmark 和扩大真实模型覆盖按用户要求留给后续工作。

#### D30 契约、实施理由与历史记录各有位置（用户要求 + 方案）

- **实际问题**：执行者只有“做什么”的清单，就可能在不了解实际问题时选择另一条实现；如果历史验收和新目标混在一起，又容易把目标当作已经实现。
- **选择与原因**：`read-surface.md` 保存行为规则和证据，`target.md` 保存施工步骤、样例和本节的取舍；旧计划引用固定到 `5307ff7`，已完成的验收保留在原记录及 artifacts。接口待评审项单独标记，已有代码与本计划新增选择分别说明。
- **备选与取舍**：两份文档各抄一套完整步骤，阅读方便但容易改一处漏一处；覆盖历史验收让文件更短，却会丢掉判断回归的依据；只列禁令会说明“不能做什么”，却留下选择理由的空白。当前分工让执行者既能找到操作步骤，也能追到这一步要解决的问题。
