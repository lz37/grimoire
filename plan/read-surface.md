# 虚拟阅读面 Markdown 契约（提案）

> 状态：**proposed target contract**，2026-11-18。等待用户评审；**未授权实现**。
>
> 本文不宣称任何条目已经落地，也不改写 P0-P10 完成记录或历史验收。`plan/plan.md` 保留已落地记录，`conformance/tools/*.pkl` 是当前机器契约；本文给出行为提案，实施流程与代码样例统一放在 `plan/target.md`。旧 target 的引用固定指向 Git 的 `5307ff7:plan/target.md`，不指向已重写的新文件；代码行号同样以 `5307ff7` 为基线。

## 1. 目标与关系

一句话：**所有虚拟阅读面呈现为 Markdown；`read` 读取实际文件时保持原文。两者共用行核心，读预算只按折叠行计量；带 selector 的静态读取与列表只用 `next_selector`、不分配 result；源数据存储、真实行号与 observation 身份不变。**

41 个工具名、target、权限、workspace 生命周期、图片能力与 timeout 边界不变。当前实现是 23 个 `next_selectable`、2 个 `resultable`、1 个 `interruptible`；这是基线事实，**不是不可变要求**——§3.4 与 §6 有一个待用户确认的元数据提案。

| 位置                                              | 关系 | 说明                                                                                                                                            |
| ------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan/plan.md` §22.1 呈现列                       | 保持 | fs 保留文件原文、result 保留捕获正文，虚拟阅读面使用 Markdown；内容格式分流、行处理共用                                                         |
| `plan/plan.md` §22.2 / §22.3                      | 保持 | selector、240 grapheme、`N:`、`↳`、精确切折行、`raw` 规则保留；profile 收敛见 §3                                                                |
| `plan/plan.md` §22.4 / §22.5 / §22.6              | 保持 | 闭区间续读、merge、`raw` 只去编号、`raw` + `folded:` 报错                                                                                       |
| `plan/plan.md` §22.7 / §23                        | 补充 | 虚拟文档仍是确定性 Markdown；复用现有 schema-ts describe 产出，不复制布局                                                                       |
| `plan/plan.md` §22.8 / §22.13 / §28               | 替换 | 删除 `Y_lines` / `Y_bytes` 页/保留上限与 head-drop；机器上限按 §3.5 各自作用域                                                                  |
| `plan/plan.md` §22.10 / §22.11 / §22.17           | 保持 | 真实续读、单 Rust 核心 native/WASM、无 cursor、item 退休                                                                                        |
| 旧 `plan/target.md`（`5307ff7`）§1.2.1 / §8.1     | 替换 | `logical / item / real-line / image` 收敛为一个行 profile；item 退休，real-line 并入 logical                                                    |
| 旧 `plan/target.md`（`5307ff7`）§8.2 / §8.3 / §15 | 补充 | 新增 `vfs-render` 负责虚拟视图；验收覆盖原文保留、虚拟 Markdown、折叠行与 native/WASM 一致                                                      |
| `conformance/tools/*.pkl`                         | 实现 | 未来交付物：13 个 item、2 个 real-line helper 改用 `Tool.selector`；不新增工具；`lsp_capabilities` / `lsp_stat` 的既有 selector 参数提案见 §3.4 |
| `docs/*.md`                                       | 实现 | 未来交付物：按通过后的契约改写读面、路径与预算描述                                                                                              |

历史验收不属于本提案的改写范围：旧 `plan/target.md`（`5307ff7`）§18-§20 保留 P4-P6 的阶段记录，P10 收口见 `plan/plan.md` §21 与 `docs/mode-acceptance.md`。新 `plan/target.md` 只写本轮实施流程，不重新抄录或解释这些历史数字。

### 1.1 当前与提案

| 维度        | 当前                                                                                  | 提案                                                                            |
| ----------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 呈现        | fs/result 保留原文；多数虚拟列表是 ad-hoc 行；`mcp_tool_describe` 已是结构化 Markdown | 保留原文读取；所有虚拟阅读面使用 Markdown，与文件读取共用行核心                 |
| 预算        | 折叠行、字节页预算、按 surface 的条目默认值并存                                       | 只有折叠行决定页；隐藏字节页预算删除                                            |
| profile     | `logical` / `item` / `real-line` / `image`                                            | 一个行 profile（logical + folded）；`img` 仅作 read 的互斥模式                  |
| 列表默认    | 300 / 64 / 32 / 1000 条目                                                             | `folded:1-2000`                                                                 |
| 静态续读    | 部分面 item/real-line，部分面 logical                                                 | 同一坐标，闭区间 `next_selector`                                                |
| 静态 result | 已声明静态只分页，实现仍按 item/字节先选页                                            | 带 selector 的静态读面/列表不分配 result；一次性协议调用见 §3.4                 |
| 文档布局    | `schema-ts` 已产出 describe Markdown；其它虚拟视图各自拼文本                          | 复用既有 describe 文档；`vfs-render` 统一其余虚拟视图布局，已有正文直接进入核心 |
| 路径        | node/ws 返回绝对路径                                                                  | global 虚拟路径 / node 平台绝对路径 / ws 根相对路径                             |

## 2. 证据

- **selector 两套冻结说法**：`plan/plan.md` §22.3 与 §22.17 宣布“项范围退休”，旧 `plan/target.md`（`5307ff7`）§1.2.1 与 §8.1 仍冻结 `item` / `real-line`；当前实现沿用后者，13 个 Pkl 工具用 `itemSelector`，2 个用 `realLineSelector`（清单见 §5）。
- **字节页预算仍在**：`crates/result-core/src/read.rs:33` 的 256 KiB、`crates/weaved/src/fs/read/mod.rs:92-105`、`packages/arcanist/src/selection/lines.ts:25` 的 host 64 KiB、`crates/vfs-core/src/lines.rs:324-345` 的 clip/停止。它们会在显式 selector 之下再切一刀。
- **条目先于渲染选页**：`packages/arcanist/src/operations/job.ts:250`、`packages/arcanist/src/sources/workspace.ts:140,185` 先 `readItems` 再渲染行；`packages/arcanist/src/sources/fs.ts:257,277` 固定 `max_results: 1000`，`grep mode:"count"` 只基于返回子集聚合。条目渲染高度事先未知，预算因此不是模型可见的那一个。
- **既有核心与缺失布局**：`crates/vfs-core` native/WASM 已存在并工作；`mcp_tool_describe` 已使用 Markdown + logical/folded；`vfs-render` 只在 `plan/plan.md` §22.11 被列出，尚不存在。`familiar/crates/schema-ts/src/lib.rs:94-96` 的 `render_mcp_describe` 是现有唯一 describe Markdown 生产者。
- **模型可见缺陷**：`ws_open` 返回启动前摘要（`packages/arcanist/src/operations/workspace.ts:65-103`）；正文与 advisory 粘连（`packages/dsh-grimoire/src/adapter/result.ts:31-45`，实际观测为 `mcp [full]full: running`）；`job_kill` 对 `already-finished` 仍说 killed（`packages/arcanist/src/sources/job.ts:62-67`）。

### 2.1 OMP 参照与本项目边界

以下代码证据来自本地 `../oh-my-pi` 的 `1a339f4`（18.12.6）；当前安装版为 18.20.3，不把本地源码版本写成安装版。

- 普通文本文件：`packages/coding-agent/src/tools/read.ts:1652` 的 raw 分支及后续行格式化使用选中的源文本，只增加读取注解，不把源码或日志转换成 Markdown。
- 虚拟文档：`internal-urls/local-protocol.ts:189` 生成 Markdown 目录，`tools/xdev.ts:113` 生成工具说明与 Schema 文档；这些路径均在 OMP 的 `packages/coding-agent/src/` 下。内容由生产端组织，`tools/read.ts:2915` 再通过 `buildInMemorySelectorResult` 选择范围。
- 文件承载的内部地址：`internal-urls/router.ts:296` 区分 backing file 与生成 resource；`internal-urls/artifact-protocol.ts:188` 读取已捕获正文。内部 URI 不意味着必须重新生成 Markdown。
- `tools/read-format.ts:656` 的 `read.renderMarkdown` 只给现成 Markdown 标注 TUI 呈现类型，不负责转换文件内容。OMP 各协议自行声明 contentType；Grimoire 的“全部虚拟阅读面使用 Markdown”是本项目要求。

借鉴点是按内容来源分流、共享读取规则。OMP 的专用格式适配器、hashline、参数语法和预算值不因此进入本轮范围。

## 3. 契约

### 3.1 内容来源与呈现

`read` 是读取入口；是否生成 Markdown 由实际内容来源决定，不能只看工具名或 target。两类入口如下：

- **已有正文（实际文件 / result / global 既有文本）**：原样供给行核心；已有 Markdown 文档也直接使用。provider 侧存储字节、现有 CRLF / 行尾归一化保持不变；不新增转义、围栏、装饰性标题或 frame，不改行、不重排。result 读回的是捕获时的正文格式。
- **生成的虚拟阅读面（目录 / search / mcp / lsp / workspace / job / node / MCP 文档）**：结构化事实由确定性 Markdown renderer 生成文档，采用稳定排序与字段顺序；已有 describe Markdown 直接复用。目录虽在磁盘上，目录列表仍是生成视图，与文件正文读取分开处理。

两类内容共用同一个行 profile、fold 与分页器；共享的是读取机制，实际文件仍是原文。图片保持 attachment 行为：`img` 与行模式互斥，文本旁注与其它读面同一风格，不引入第二套图片协议。

### 3.2 一个行 profile

- 只有一种行坐标语义：**逻辑行**，外加 **folded** 叠层。item 退休；real-line 并入 logical（result 的逻辑行本来就是真实捕获行）。
- 240 grapheme 数的是**注解之前的文档内容**；`N:` 与 `↳` 是既有注解，不计入宽度。这是复用现有 fold，不重设 gutter。
- 注解由核心在折叠后一次性加上；稳定顺序，折行编号在整份文档上全局连续。
- 页是文档片段：生成结构可跨页；编号/范围视图不承诺独立可解析，不合成平衡围栏。
- `raw` 只去掉 `N:`，不切换到 JSON 或另一种文本协议。

### 3.3 selector 与续读

```text
逻辑行：A-B、A-、-N、A+C、A
折行：  folded:A-B、folded:A-、folded:-N、folded:A+C、folded:A
```

- 不传 selector = `["folded:1-2000"]`；一次调用只能一种坐标，混用报 `bad_frame` + `selector_unsupported`（`mixed_units`）；`raw` + `folded:` 报 `raw_folded`。
- 多段用数组，不引入逗号；显式范围全部服务；越过 EOF 是空页并带 `total_lines`，不是错误。
- `["raw"]` = 逻辑行 `1-2000`；`["raw", "1-100"]` = 逻辑行 1-100 不带编号。
- 旧的 item 数字范围没有独立语法：同一个 `1-100` 按新坐标解释为逻辑行 1-100。不保留别名、双接受或迁移 shim。
- `next_selector` 是同坐标闭区间；起点 = 实际服务最右端 + 1；宽度 = merge 后并集总单位；末尾截到 EOF。无 cursor、无 `render_id`、无隐式偏移。

### 3.4 静态读面、待确认投影与执行输出

- 带 selector 的静态读面与列表：只用 `next_selector`，不分配 result id，也不进入 `result_ls`。默认 `folded` 不是 result 触发器。
- **当前缺口（待用户确认的元数据提案，未实现；本轮不改 Pkl/代码）**：`lsp_capabilities` 与 `lsp_stat` 今天是无分页的单文档，`lsp_request` 是一次性协议调用。拟议收口：
  - `lsp_capabilities`、`lsp_stat` 增加**可选** `selector`，复用既有语法、默认 `folded:1-2000` 与 `next_selector`；这是给两个既有工具增加既有 selector 参数，不是新工具、第二坐标、预算或 cursor 字段。目标计数 `next_selectable` 25（当前 23）。
  - `lsp_request` **只执行一次 RPC**；`value` 保留结构化结果语义（不承诺原始 wire 空白），模型文本中 object/array/scalar 用确定性 Markdown fenced JSON，文本 payload 保持源忠实。成功且超过既有内联阈值时，复用现有 resultable 捕获/预览路径，生成**封存、不可变**的 result；`result_read` 后续可多页读取同一文档，**绝不为翻页重放 RPC**。result 绑定既有 target+agent；无 job、无 phantom running 流；TTL/不可用显式报错且不重放；协议 error 仍是 error，不转成功。目标计数 `resultable` 3（当前 2）。
  - 静态 `lsp_capabilities` / `lsp_stat` 的页是当前 live 状态，可随源变化；`lsp_request` 的 result 封存后不可变。两者都不是“无分页例外”。
  - 精确措辞与计数等待用户确认，本文不实施；41 个工具名、target、权限、timeout/lifecycle 不变。
- 动态执行输出（`shell`、`mcp_tool_call`）保持现有 result 策略；`shell` 前台 200 折行内联仍属执行结果策略。
- `subagent` / `wait` 的输出是消息/完成结果，不是文件，不纳入折叠分页。
- 当前 23/2/1 仅作基线；若上述提案获批，声明计数随之变化，但工具名、target、权限与 timeout 边界不变。

### 3.5 页上限与机器上限

- **页上限**：折叠行，只决定是否给 `next_selector`。
- **机器上限各自独立**：既有 16 MiB raw **执行输出**硬上限保持原作用域；result 存储保留、TTL/quota、sigil 压缩/分块/解压、global 存储（64 KiB body、一次 32 个 skill key）各自按原边界生效。不新增通用“每页 16 MiB”上限、不新增错误 DTO 字段。
- **响应/传输上限**不作用于静态文件总大小：远大于响应上限的静态文件仍可读 `folded:1-200` 或末尾小范围；provider 惰性定位，只生成所需内容。既有 per-domain 存储上限（如 global 单文件 64 KiB body）仍按原作用域生效，不被本契约取消。小切片读取、尾页与 open-ended selector 都合法；`-N` / `A-` 允许扫描计数。
- 触发适用上限时必须是显式错误，不得返回部分成功、静默截断或丢头，也不得伪装成 EOF。
- 删除隐藏的 host 64 KiB 与 result 256 KiB 页预算；global 64 KiB body 是存储上限，不是页预算。

## 4. 架构与归属

### 4.1 两类内容，共用行核心

- 实际文件与已有正文：provider → `vfs-core` → 信封。
- 生成的虚拟视图：provider 取得事实并投影路径 → `vfs-render` 逐行生成 Markdown → `vfs-core` → 信封。
- schema-ts 等已经生成的 Markdown 直接进入 `vfs-core`。完整数据流见 `plan/target.md` §2.1。

- 虚拟视图的 renderer 与 core 相邻且都是纯 Rust；实际文件不经过 Markdown 布局。两条路径都由 `vfs-core` 折叠内容后只加一次 `N:` / `↳`，分页后不再按资源改写文本。
- 工具生成的路径字段在 Markdown 与 fold/page 之前投影：由 provider 用平台感知 path port 决定模型路径。文件正文及已存文本中的路径字面量保持原样；信封只格式化已解析的 target/next 元数据。
- 信封只负责 `first_line` / `last_line` / `total_lines` / `truncated` / `next_selector` 与提示文本，不重新解释内容。

### 4.2 `vfs-render`

- 新增 `crates/vfs-render`，纯 Rust，只处理虚拟阅读面的具体 DTO 与 Markdown 布局，以普通函数逐行供给内容；实际文件、result 正文与已有文档直接供给 `vfs-core`。封闭内容模型不等于通用 `Document`/`Block` AST；不引入 Visitor、插件/渲染器注册表，也不接受 provider 自定义渲染回调。实施样例见 `plan/target.md` §5。
- 确定性：稳定排序（Unicode code point，不按 locale）、稳定字段顺序、无时间戳、无随机 id。转义只作用于生成结构（表格 `|`、条目换行），不触碰源文本。
- 逐行迭代，只保留被选中的输出；不物化或缓存整份大文档；扫描计数允许，但扫描不等于缓存全文。
- 同一 crate 编译 native 与 `wasm32-unknown-unknown` + wasm-bindgen；两种产物部署在数据所有者一侧，复用既有 WASM entry/加载边界，不新造 ABI 或节点→宿主纯计算 RPC。

### 4.3 `vfs-core`

继续独占 selector、fold、merge、编号、续读与页信封。删除 item 模式、按 surface 的默认条目数（300/64/32/1000）与页字节预算参数/停止逻辑；不恢复 `Y_lines` / `Y_bytes`、head-drop 或 `partial_last_line`。

### 4.4 `schema-ts` 职责不变

现有 `schema-ts` 的 describe 生产者已经输出 Markdown，直接供给 `vfs-core`，统一折叠/分页一次。`vfs-render` 负责其余虚拟布局，不复制 describe，也不分页；schema→TS、code-mode/SDK 与 export 语义仍归 `schema-ts`。

### 4.5 native 与 host 归属

| 数据                                      | 所有者 | 渲染与分页                                                    |
| ----------------------------------------- | ------ | ------------------------------------------------------------- |
| fs 文件正文、节点 result 正文             | 节点   | 既有 `FileLines` / `ResultLines` → native `vfs-core`          |
| 目录、search、单节点 job、MCP/LSP/ws 状态 | 节点   | native `vfs-render` + `vfs-core`；已有 Markdown 直接进入 core |
| global 已有正文                           | 宿主   | WASM `vfs-core`                                               |
| global 目录、node 注册表、workspace 列表  | 宿主   | WASM `vfs-render` + `vfs-core`                                |
| 跨 node/ws 聚合的 `job_ls`                | 宿主   | 宿主稳定 merge 后 WASM renderer/core 一次成页                 |
| 宿主 global result 正文                   | 宿主   | WASM `result-core` + `vfs-core`；result 列表按虚拟视图渲染    |
| global `mcp_tool_describe`                | 宿主   | WASM `schema-ts` + `vfs-core`                                 |

- 节点单源视图由节点 native 渲染；跨 target 聚合是宿主拥有的另一种数据：节点返回完整/可续的中立 job facts，不返回预先按预算裁好的模型页；宿主按稳定顺序 merge 后生成一份文档、一个全局坐标与一个 `next_selector`。不得拼接已分页的 Markdown，也不得把纯计算转发给节点。
- 同一输入在 native 与 WASM 上逐字节相同；这是同一 crate 的两种产物。

## 5. 当前 23 个带 selector 的读面

| 当前 profile  | 工具                                                                                                                                                           | 提案                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| logical (7)   | `lsp_code_actions`、`lsp_definition`、`lsp_diagnostics`、`lsp_hover`、`lsp_implementation`、`mcp_tool_describe`、`node_info`                                   | 同一行 profile；默认 `folded:1-2000` |
| item (13)     | `glob`、`grep`、`job_ls`、`lsp_ls`、`lsp_references`、`lsp_symbols`、`lsp_type_definition`、`mcp_ls`、`mcp_res_ls`、`node_ls`、`result_ls`、`ws_ls`、`ws_stat` | 同一行 profile；item 语义删除        |
| real-line (2) | `mcp_res`、`result_read`                                                                                                                                       | 并入 logical                         |
| image (1)     | `read`                                                                                                                                                         | 同一行 profile；`img` 仍为互斥模式   |

这 23 个在**目标契约**中默认 `folded:1-2000`；当前并非全部已实现该默认（§2），本文不把目标写成现状。目标契约中它们都是静态读面，只用 `next_selector`、不分配 result；`raw` 只在文本模式允许（只去编号），多段用数组，`raw` + `folded:` 报错。`read` 的 `img` / `img:rect` / `img:scale` 保持独占，不与行范围、`raw`、`folded:` 组合。若 §3.4 提案获批，`lsp_capabilities` / `lsp_stat` 进入同一 selector 面，目标计数 25。

Pkl 迁移：删除 `Tool.itemSelector` 与 `Tool.realLineSelector`；上述 13 + 2 个工具改用 `Tool.selector`；`profile` 枚举收敛为一个行 profile 与 `image`。上述迁移不新增工具或预算字段；`lsp_capabilities` / `lsp_stat` 的既有 selector 参数是待确认提案（§3.4），不是新字段类型；41 个工具名与 target/权限/timeout 边界不变。

## 6. 当前 18 个非 selector 工具

| 工具                                                                                                                                                                | 类别                      | 处理                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lsp_capabilities`、`lsp_stat`                                                                                                                                      | 静态投影，当前无 selector | `value` 保留结果原样；模型文本由确定性 Markdown 生成；拟议增加**可选** selector（复用既有语法/默认/next），使其不成为“无分页例外”（§3.4，待确认，未实现）                                                                                           |
| `lsp_request`                                                                                                                                                       | 一次性协议调用            | `value` 保留结构化结果语义（不承诺原始 wire 空白）；object/array/scalar 用确定性 Markdown fenced JSON，文本 payload 保持源忠实；只执行一次，不能为 `next` 重放；溢出时按现有 result 捕获/预览封存，`result_read` 可多页续读（§3.4，待确认，未实现） |
| `shell`、`mcp_tool_call`                                                                                                                                            | 执行输出                  | 保持现有 result 策略；`result_read` 读取同一份已捕获正文，保留生产端的内容格式                                                                                                                                                                      |
| `delete`、`edit`、`job_kill`、`lsp_reload`、`lsp_rename`、`lsp_rename_file`、`mcp_reload`、`set_default_target`、`write`、`ws_close`、`ws_open`、`subagent`、`wait` | 回执/生命周期             | 保持现有文本形状；不新增分页；§8 的措辞修复与 advisory 分隔适用                                                                                                                                                                                     |

## 7. 路径投影

工具生成的路径字段在 Markdown/fold/page 之前确定；生成视图、可复制字段与 `next` 提示使用同一形态。实际文件和已存正文中的路径文字保持原样。

| 数据来源  | 模型路径                                               | 例子                                              |
| --------- | ------------------------------------------------------ | ------------------------------------------------- |
| global    | 虚拟路径                                               | `AGENTS.md`、`skills/review/SKILL.md`             |
| node      | 目标平台原生绝对路径（分隔符、盘符、大小写按远端平台） | `/srv/api/src/main.ts`、`C:\work\api\src\main.ts` |
| workspace | 相对 **workspace 根**，不是当前搜索子目录              | `src/main.ts`、`src/lib/util.ts`                  |

- 转换由平台感知 path port 用节点报告的根与实际组件计算；禁止 host POSIX 前缀切割、字符串替换分隔符、大小写归一或 `..` 拼接。
- 当前 node/ws 返回绝对路径；“相对搜索子目录”是已否决的实现陷阱，不是现状。提案把 ws 统一为根相对，使复制回 `read` / `edit` 命中同一文件。
- 内部 canonical 绝对路径、observation 身份、版本前置条件与 RPC 参数不变；跨 target 聚合的每一项按自己的 target 形态投影。

## 8. 已接受的修复

1. **`ws_open`**：顺序固定为 open 成功 → 启动配置的 MCP server → 读取**现有** `workspace.status` 的 `decorate` 投影 → 返回。不新增 RPC、不在 host 从部分 MCP 响应重算、不新增 status 枚举或字段。单 server 启动失败仍是 advisory 事实，open 保持成功。观察失败时明确“open 已成功、当前状态未取得”，不标 pre-start 快照为 current、不撤销/重复 open、不虚构 `running` 或 `degraded`；正文与 `mcp_startup` 各自说明观察时刻，不声称无竞态快照。
2. **正文与 advisory 分隔**：adapter 在非空正文与每个 advisory 块之间插入 Markdown 空行分隔，保留正文原始字节、附件顺序与 identity；不做 per-advisory 前缀，也不把正文裁成恰好一个空行。当前实际粘连为 `mcp [full]full: running`。
3. **路径**：见 §7；内部身份不变。
4. **`job_kill`**：按 outcome 措辞——`cancellation requested for job-7` / `job-7 had already finished; nothing was signalled`。只有观察到终态 killed 才说 killed；`value` 的 `outcome` / `job` 不变。
5. **撤回项**：比较 `job_ls.bytes` 与 stdout 字节数不作为缺陷或修复项；改 `bytes` 名字不是修复。
6. **不提提示词**：不改系统提示或用提示词补偿输出。

## 9. 实现与验收

### 9.1 顺序与交付物（未来；本轮不做）

实施顺序、文件落点、完整工具覆盖表与样例代码统一见 `plan/target.md` §2-§6，本文不再维护第二套施工清单。模型参数、producer 与消费者同批迁移，不公开半套模式、不保留兼容 shim。

§3.4 / §6 的元数据调整仍是待评审提案：两个静态工具增加既有 selector 参数，`lsp_request` 复用 result 捕获/预览。新 target 按该方案写出实施路径，不表示已批准或已落地；目标计数 25/3/1，当前仍是 23/2/1。

### 9.2 验收（窄，模型可见）

1. **折行**：长单行含 emoji ZWJ、组合字符与 CJK，折在 240 个注解前内容 grapheme 边界；`N:` / `↳` 不计宽；续段同号。
2. **长 description 列表**：条目折成多折行时分页仍按折行计量，不按“一项”整块塞入。
3. **越过旧上限**：超过 1000 匹配、300 条目、旧 host 64 KiB / result 256 KiB 页预算的请求，按 selector 完整服务；`grep count` 对完整集合聚合。
4. **同一状态同一页**：同状态同请求两次，正文、坐标与 `next_selector` 逐字节相同。
5. **native / WASM 相等**：同一原文或同一组虚拟事实产生逐字节相同的正文、折行、页与 `next_selector`。
6. **显式范围不被暗中封顶**：`folded:4001-5000` 完整返回，不被字节预算截断。
7. **静态页不落 result**：任意默认页、长文档或连续 `next_selector` 都不产生 result id，也不出现在 `result_ls`；`shell` 200 折行内联仍按执行输出策略。
8. **上限错误与分页可区分**：触发适用机器上限时显式失败，不部分成功；越过 EOF 返回空页与 `total_lines`。
9. **大文件小切片**：远大于任何上限的静态文件可读 `folded:1-200` 与末尾小范围，不因源大小被拒。
10. **路径复制**：global 虚拟、node 平台绝对、ws 根相对在正文/字段/`next` 一致；原样传回 `read` / `edit` 命中同一文件；跨 target 聚合逐项用自身形态。
11. **`ws_open` 如实**：返回启动后的 `decorate` 状态；单 server 失败仍有成功 open 与逐 server advisory；观察失败不否认 open；未观察状态不显示具体运行态。
12. **advisory 分隔与附件**：不再出现 `mcp [full]full: running` 式粘连；正文原字节保留；附件顺序与 identity 不变。
13. **已结束的 kill**：`already-finished` 说明未发信号，不出现 killed。
14. **语法回归**：`raw` 只去编号；`raw` + `folded:` 报错；无 cursor / `render_id` / `offset` / `limit` / `max_lines` / `max_bytes`；41 个工具名与 target/权限/timeout 不变；当前 23/2/1 仅作基线，若 §3.4 提案获批按 25/3/1；不新增工具、预算字段或 cursor，§3.4 仅给两个既有工具增加既有 selector 参数。
15. **生成结构**：表格 `|`、条目换行稳定转义；排序按 code point；转义不改源文本。
16. **一次性 RPC 与新增静态分页**：`lsp_request` 只执行一次；溢出后 `result_read` 可多页读取同一封存文档，调用计数不增加；TTL/不可用显式报错且不重发。`lsp_capabilities` / `lsp_stat` 的 selector 只分页、不产生 result id，页对应当前 live 状态。
17. **原文与生成视图分流**：实际文件含代码、JSON、Markdown 特殊字符时，`raw` 读取按既有行尾规则保留原文，不新增标题、围栏或转义；global 已有正文与 result 捕获正文同样保留。目录、列表和状态生成 Markdown，再按文档行分页。

回归范围：现有 `pnpm e2e`（mode）与 `pnpm e2e:full` 只作回归；不新增 benchmark，不扩大真实模型覆盖。

## 10. 已否决

- 每个 provider 各自渲染，或 TS/Rust 第二套 parser、renderer、fold 或分页。
- 字节页预算、`max_bytes`、64 KiB / 256 KiB 隐藏页限、按字节 `clip` 或提前停止；条目选页与 300/64/32/1000 默认条目数。
- `cursor` / `render_id` / `offset` / `limit`，以及新增 `max_lines` / `max_bytes` 字段。
- item / real-line 兼容层、别名、双接受或迁移 shim；按内容格式分叉 selector/分页算法；`raw` + `folded:`；`raw` 切换 JSON/文本协议。
- 恢复 `Y_lines` / `Y_bytes`、head-drop、`partial_last_line`。
- 新增通用“每页 16 MiB”上限或错误 DTO 字段；把执行输出上限施加到整个静态文件。
- 给源文本加装饰性标题、frame、围栏或转义；把 `N:` / `↳` 计入 240；合成平衡围栏。
- 把静态读面的默认 `folded` 当 result 触发器；给静态读页分配 result（一次性协议调用的 result 溢出见 §3.4 待确认提案）。
- host 从部分 MCP 响应重算 ws 状态、新增 status 枚举，或把聚合渲染成节点半页再拼接。
- 通用插件/渲染器注册表；用提示词补偿输出；benchmark 扩张；改 `bytes` 名字当修复；新增工具、预算字段或 cursor。§3.4 的既有 selector/result 复用是待确认提案，不是新机制。
