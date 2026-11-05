# 第一步：dsh 远程执行插件 + weaved + sigil

> 2026-10-27 · 状态：v0 设计冻结；协议、认证、路径、搜索、工具面已定（见 §14.1），其余标注 TBD
>
> 本文替代旧版“MCP 聚合/sigil 独立进程”方案。旧文档里的 Weave 四工具、多节点 MCP 聚合、sigil 独立二进制不再适用。
>
> **目标契约修订（2026-10-29）**：以下四条是**目标契约**，不是对当前实现的宣称——(1) 节点地址别名必来自 dsh 配置 `trusted[].name`，`hello.name` 不决定路由；(2) 同一别名换 `node_id` 视为身份替换，必须向存活 Agent 通知；(3) `abs/` 与 `ws/` 双路径都合法，`abs/` 按目标机 canonical 路径关联已 open workspace，文件访问不自动注册 workspace；(4) `res://docs` 是 `read` 的内置只读分支，不依赖节点在线。
>
> 当前实现包括 §13 记载的 M3c 与 M2b：`trusted[].name` 配置别名、离线身份替换通知、workspace open/list/status/reload/close、`ws/` 路径与绝对路径最深 open 根关联、单节点 glob/grep、跨节点 `res search`、内置 `res://docs` 均已完成；M2b 的 LSP diagnostics 与 format-on-write 也已完成。MCP 手动生命周期、tools 目录/详情与调用已完成。§13 的历史验收记录保持原样，不按本修订改写。
>
> **实现参照补充（2026-10-29）**：本轮只细化资源发现、描述有效性、跨节点寻址与 shell 边界这四类契约，同样属于**目标契约**，不改写 §13 的历史验收。工具集合、`res` 的 `action` 判别联合（含 `mcp.*`）、kind-first 地址语法，以及节点 `/meta`（观测 metadata）与 `/status`（真实 ping）的不同含义全部保持不变：不新增 `do`、`describe`、`res read`，不给文件/`bash` 等工具加独立 `node` 参数，也不让 URI 与参数争夺“目标来源”。当前 `res` 注册 `list | status | open | close | reload | mcp.start | mcp.stop | mcp.restart | mcp.list | call`；通用 `list` 同时承担精确 MCP 工具详情。
>
> **dsh 内置工具策略（2026-10-30，目标契约）**：§4 与 §4.0 冻结“逐项 `inherit | replace | disabled | excluded`”的策略、当前的 `replace`/`disabled`/`excluded` 清单、失败与卸载语义，以及 PTC 的临时例外与解锁路线。它属于**目标契约**：`disabled` 一律是带原因与可观测解锁条件的临时状态，`excluded` 则永久排除且继续屏蔽宿主实现；两者都只覆盖 dsh 内置工具，不为第三方插件工具建立 allowlist、默认拒绝或拦截。`read_image` 与三个 `job_*` 工具转入 `replace`，远程 jobs 与图片分片的线协议见 §8.9。§13 仍是最新实现记录，本次不追加验收条目。
>
> **LSP diagnostics 首片目标契约（2026-10-29）**：weaved 的 LSP/MCP 配置与生命周期分别归 `workspace/lsp/`、`workspace/mcp.rs` 专用模块；服务按 node + workspace 共享，不按 Agent 复制。首片只实现 `lsp diagnostics`；内置 `rust-analyzer`、`typescript-language-server`、`eslint` presets，与 workspace `.lsp.json` 按 server、按字段合并，后者覆盖前者；`rootMarkers` 只过滤显式 open 根内的适用性，绝对路径与 `..` 均为配置错误。多个匹配 server 对同一文档版本并行分析，custom server 也可凭显式 `command` 执行。服务默认懒启动：成功的 `write`/`edit` 或显式 diagnostics 查询可启动；写后诊断在 500ms 内附入工具结果，超时后由同一任务 append 给发起修改的 Agent，每个 server/version 只交付一次；显式查询可同步等待。无版本 publish 必须经 250ms settle，不能立即冒充新版本。`open`/`read`/shell 不主动启动或重扫，失败写入不触发。本切片不新增 weaved 全局 LSP 配置或 lazy 开关；其它 LSP action 与 MCP 生命周期不因该切片自动获得实现。

> **第二步取代（2026-11-02，目标契约）**：`step-2-authority-and-context.md` 定义了授权（节点作用域、保护面与审批）、上下文（`AGENTS.md` 与 skills 三级）与工具面收敛（`shell` 取代 `bash`/`pwsh`）三组契约，并修正本文与之直接冲突的冻结条目。**冲突以第二步为准**；本文只做了最小化的指向与改写，未改变任何实现状态。第二步 §0.1 列出了本文仍未完成的部分（LSP 导航、M4、PTC、并发配额、`.agents` 远程语义、`authorize` 钩子）。
>
> **第三步补充（2026-11-03，目标契约）**：`step-3-execution-and-resource-views.md` 细化执行环境与授权、node description、shell 与 direnv、devcontainer provisioning，并定义统一 `res://` read view 与 `res://result/<id>` 结果快照。与本文冲突的条目以第三步为准；本文只做最小指向，不改变任何实现状态。
>
> **保护面审批与 `delete`（2026-11-05，目标契约）**：新增 Grimoire 自有工具 `delete`（§4.1）与线协议 `fs.delete`；保护面不再有 `config.apply` 这样的独立入口——`fs.write` / `fs.edit` / `fs.delete` 增加插件签发的 `approval`，weaved 无法验证人是否批准，授权边界在插件，字段只携带请求 id 供审计，缺失时保护目标一律拒绝。错误码新增 `reason_required` / `approval_pending`（producer 为 dsh plugin）；`protected_config` 仍复用 `path_denied` + `data.reason`，不是独立错误码。细节以第二步 §4 为准。
>
> **图片读取并入 `read`（2026-11-04，目标契约）**：`read_image` 不再是独立工具，宿主内置转 `excluded` 并继续屏蔽；图片读取统一为 `read` 的显式 `:img` 后缀，例如 `res://fs/alpha/ws/web/assets/logo.png:img`。选择只靠显式后缀，不做扩展名或内容嗅探：没有 `:img` 的路径仍按文本读取；`res://docs`、`res://node/...`、`res://ws/...`、`res://result/...` 加 `:img` 是 `path_invalid`。`fs.image` 线协议、8 MiB 上限、256 KiB 分片、attachment 保存与失败分类都不变（§4.8、§8.9）。selector 语法同时补上逗号分隔多区间（`:5-16,960-973`，重叠或相邻区间合并）；`:conflicts`、SQLite/DB、PDF、archive、video 明确不属于 read view，不实现也不预埋。本条取代 §4 表中 `read_image` 的 `replace` 行、2026-10-30 策略注记中“`read_image` 转入 `replace`”的分句，以及 §4.0 末条“只新增 `read_image` 与 `job_*`”的表述；§13 的历史验收记录不改写。

## 0. 命名

| 名字         | 含义                                                                                 | 是否给模型看                     |
| ------------ | ------------------------------------------------------------------------------------ | -------------------------------- |
| **Grimoire** | org / repo / 文档伞名                                                                | 否                               |
| **weaved**   | 每台执行机上的常驻节点代理                                                           | 仅通过 `res://node/...` 间接看到 |
| **sigil**    | dsh 侧的汇聚层；**独立 SDK**（§2.1），插件只是它的 dsh 适配；同时是网络路径 `/sigil` | 否                               |
| **Arcanist** | 模型上下文/提示词适配层，与 sigil 对接；不是 agent 本体                              | 否                               |
| **Weave**    | 内部协议名                                                                           | **否**                           |
| **`res://`** | 模型唯一的资源命名空间                                                               | 是                               |

规则：

- 分层边界是 dsh Agent ↔ Arcanist（模型上下文/提示词适配）↔ sigil（连接/路由/汇聚）↔ weaved（执行）。Arcanist 负责 prompt/context 组装与 append 消息等模型侧适配；连接、路由与聚合归 sigil，本机执行归 weaved。
- Arcanist 不是 dsh mind/agent 本体，不持有连接或执行能力；它也不对应任何模型可见资源、节点名或 LSP server 名。
- `Weave`/`sigil`/`weaved` 不进模型可见的 schema、路径、system prompt。
- 模型只学 `res://` 和固定工具。
- `/sigil` 只出现在网络配置/部署文档里，不出现在工具参数里。

## 1. 目标与非目标

### 1.1 目标

- 一个 dsh agent 同时管理多台机器，不依赖“agent 位于某个 workspace 下”的模型。
- 所有模型发起的执行都走远程 weaved；本机没有 weaved 时，模型操作不能落到本机。
- Node（机器）和 Workspace（项目级 LSP/MCP 生命周期单元）都是 agent 可并列操作的资源。
- 工具面固定，不随 node/workspace/MCP 数量增长。
- 资源细节通过 `res://` 懒加载；变更以 append 消息通知模型，不改 system prompt / tool schema。
- **sigil 是独立 SDK，不是插件内部组件**：连接、认证、握手、注册表与请求生命周期归 SDK；插件只做 dsh 侧的适配。边界与验收见 §2.1。
- 只支持 dsh web profile；不做 TUI/headless。
- 传输反向：weaved 主动连 dsh，只有 dsh 需要可达。
- dsh 只提供 HTTP；HTTPS 由用户反代解决，插件支持反代后的 WebSocket。

### 1.2 非目标（v0）

- 不做多租户/RBAC。
- 不做 fs watch。
- 不做持久 shell。
- 不做 Android 设备能力（intent/UI/通知）的完整实现，只保留扩展位。
- 不做本地 stdio MCP。
- 不做 TUI/headless profile。
- 不做自动下载 LSP/MCP 二进制。
- 不做身份验证式的人类 presence（TOTP / WebAuthn / 生物验证 / append-only 审计门禁）；能力授权走第二步 §4：保护操作本身就是请求（`reason` 必填、人批、留审计、不落盘前不写），决定使用 dsh 的审批缝。
- 不建立全局工具 allowlist/默认拒绝/调用拦截：§4.0 的策略只覆盖 dsh 内置，第三方插件注册的工具不受管理。

## 2. 架构

```mermaid
flowchart LR
  A["dsh Agent<br/>(web profile)"] --> C["Arcanist<br/>prompt / context 适配"]
  C --> P["sigil plugin<br/>/sigil upgrade"]
  W1["weaved @ linux-box"] -->|"ws/wss /sigil"| P
  W2["weaved @ win-box"] -->|"ws/wss /sigil"| P
  W3["weaved @ mac"] -->|"ws/wss /sigil"| P
  W1 --> L1["local fs / shell / LSP / MCP"]
  W2 --> L2["local fs / pwsh / LSP / MCP"]
  W3 --> L3["local fs / shell / LSP / MCP"]
```

- **Arcanist 是模型侧的适配层**：它在 dsh Agent 与 sigil 之间组装 prompt/context、把资源变化作为 append 消息注入模型上下文；它不做连接、路由或执行，也不是 agent 本体。
- **反向连接**：weaved 连 dsh，不要求节点有公网/入站端口。
- **只有一个公网入口**：dsh web server；路径 `/sigil`。
- **插件即 sigil 汇聚层**：维护连接、路由请求、汇聚搜索结果、代理 LSP/MCP。
- **weaved 是节点 owner**：本机 fs、shell、进程、LSP、MCP 生命周期都在 weaved 侧。
- **模型执行不落本机**：除非本机也注册了 weaved。dsh 自身的 session/skills/attachment 属于宿主内部，不走模型工具路径。

### 2.1 sigil 作为独立 SDK（已实现，2026-11-03）

**目标**：`sigil` 从“插件目录里的一组模块”变成**不依赖 dsh 的聚合层 SDK**。帧、认证、握手、连接表、请求生命周期、注册表与资源地址语法都归 SDK；插件只保留把 SDK 接到 dsh 工具面与 Arcanist 的适配。

**为什么**：

1. 聚合层的契约（八种帧、关闭码、错误码、在飞上限、取消与迟到帧语义）是本文冻结得最实的一部分，它值得有自己的版本边界与测试面；
2. 混在插件里时，“协议是否正确”与“插件是否装配正确”无法分开验证，一次失败要同时怀疑两层；
3. weaved 已经是独立进程，dsh 侧却把同一套契约埋在插件目录内，两侧不对称。

**边界**：

| 归 SDK                                                 | 归插件                                                    |
| ------------------------------------------------------ | --------------------------------------------------------- |
| 帧编解码、关闭码、`bad_frame` 判定                     | 工具注册与 `inherit / replace / disabled / excluded` 策略 |
| 握手、nonce 挑战、公钥校验、别名解析                   | dsh 配置读取（`trusted[]` 的来源）                        |
| 连接表、在飞上限、心跳与 pong 超时                     | `res` 的 action 分发                                      |
| 请求生命周期：deadline、取消、迟到帧丢弃、重连 backoff | Arcanist 的 append、提示与模型侧文案                      |
| 注册表（node 名 → 连接、连接代次）                     | 面板、HTTP 路由、attachment 存储                          |
| `res://` 地址语法的解析与规范化                        | 工具结果的展示字段（`presentation`）                      |
| 协议类错误码（`node_*`、`bad_frame`、`overloaded` 等） | 工具层错误映射（`FS_*` 与 `path_invalid` 等）             |

**硬约束**：

- SDK 的 `package.json` **不依赖任何 `@deepseek-ai/*`**。日志用自带的窄接口（`warn / info / debug / error`），插件把 dsh 的 Logger 适配进去；
- SDK 不 import `#src/tools/*`、`#src/arcanist/*`、`#src/index`，也不暴露 Cordis `Context`；
- SDK 的对外面只有四个动作：建连（喂入传输与信任表）、查表（按别名取连接与状态）、发请求（方法 + 载荷 + deadline + 取消信号）、订阅事件（上线、下线、身份替换）。工具语义不进 SDK；
- 地址语法与错误码若在两侧都需要，以 SDK 为唯一来源，插件引用它而不是复制一份。

**实现位置（2026-11-03）**：

- 私有 workspace 包 `packages/sigil` 持有 `src/sigil/{frame,handshake,auth,registry,pending,link,ulid}.ts`、`src/protocol.gen.ts`、`src/resources/res-path.ts` 与协议错误；生产根入口只导出宿主需要的 SDK 面，`pending` 仍是 `SigilLink` 私有关联表；
- SDK 运行时只依赖 `ws`，没有 `@deepseek-ai/*` 源码或包依赖；`SigilLogger` 是窄日志接口，`SigilError` 是普通 `Error`，保留 `code`、`data` 与 `cause`；
- `sigil/testing` 单独导出真实 loopback 传输、密钥与日志测试助手，不进入生产根入口；SDK 测试经 Vitest alias 直接执行源码；
- 插件通过 `sigil` 包引用协议、地址与连接实现，只保留 dsh 配置、工具、Arcanist、attachment 与展示适配；全局 `res` 和 Agent 工具注册边界都把 SDK `SigilError` 转为保留 `code`/`data`/`cause` 的 `HarnessError`，`fail()` 与 `FsError` 不变；
- `crates/sigil-protocol` 的 TypeScript 输出与 drift 测试指向 `packages/sigil/src/protocol.gen.ts`。

**验收（达成判据）**：

1. SDK 能脱离 dsh 构建与测试：该包内 `build` 与 `test` 通过，依赖列表中没有任何 `@deepseek-ai/*`；
2. 用一个 loopback 假 weaved 跑通：认证成功与失败、`fs.read`、`cancel`、deadline 超时、断线重连、`4003` 顶替与 `4007` 撞名；
3. 插件改为适配后，既有测试与 §13 的真实 dsh 验收记录在语义不变的前提下继续通过；
4. `crates/sigil-protocol` 的 TypeScript 生成物与 drift 测试指向 SDK 包，而不是插件包。

**不做**：不把 Arcanist 或工具策略搬进 SDK；不改帧格式与错误码；v0 不引入独立发版流程（同仓同版本即可，拆仓或独立版本号另议）。

## 3. 资源模型

### 3.1 Node

```json
{
  "node_id": "uuid",
  "name": "win-box",
  "machine": "desk-1",
  "os": "windows",
  "arch": "x86_64",
  "status": "online | offline | degraded",
  "sandbox": "none",
  "isolation": "none",
  "capabilities": ["fs", "image", "job", "lsp", "search", "shell", "workspace"],
  "shells": {
    "pwsh": { "available": true, "path": "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    "bash": { "available": false }
  },
  "default_cwd": "C:\\Users\\zero",
  "last_seen": "2026-10-27T00:00:00Z"
}
```

- `node_id` 是节点身份 UUID，稳定，不进入模型主路径；只在 meta 与身份替换通知里出现。
- `name` 是 **dsh 分配的模型可见地址别名**，来源是 dsh 配置中匹配该公钥的 `config.trusted[].name`（§8.2）。它不是 weaved 自报名的镜像，也不是纯展示字段；展示用的信息（os/arch/shells 等）仍在 meta。
- **地址来源**：认证成功后，按公钥在信任数组里定位唯一一项，用它的 `name` 作为 registry 名字与 URI 名字。`hello.name` 继续在握手中携带节点自报名，但不参与路由；自报名与配置别名不一致不算认证失败，也不是 `name_conflict`。
- **改名规则**：weaved 不 watch 配置，`weaved init --name` 只决定自报名和生成信任项示例时的建议别名。模型可见地址由 dsh 配置决定：改了配置里的别名，旧地址不再存在，对 dsh Agent 就是旧节点下线、新别名上线。v0 不引入 `node_renamed`；旧名字调用表现为 `node_unknown` 或 `node_offline`。
- URI 使用 `name`；`node_id` 不进入模型主路径。
- 同一运行期内，别名对应的 `node_id` 变化是**身份替换**，不是普通重连，必须通知（§3.5）。
- **node 是执行环境，不是物理机器**：一台机器可以有多个 node（Windows 原生、每个 WSL 发行版、长期 devcontainer/pod），判定标准与取舍见第二步 §2。`machine` 只用于 meta 与面板归组，不进 URI、不进工具参数、不进替换通知。
- `sandbox` 是 weaved **自己能施加**的强制后端（`bwrap`、`seatbelt`、`mxc`、`none`）；`isolation` 是 node **本来就处在**的隔离环境（`none`、`container`、`vm`）。两者都由 weaved 报告、由 dsh 配置声明；不一致时作为系统问题显示，不静默采信（与 `name` 同一条规则）。

### 3.2 Workspace

Workspace 是**项目级 LSP/MCP 的生命周期单元**，不是 weaved 的项目配置容器。

```text
<project>/
  .agents/
    skills/
    commands/
  .mcp.json
  .lsp.json
```

- weaved 没有项目级配置；只有全局配置。
- skills 当普通文件读，不进入 agent 内部机制。
- commands 具体形态 TBD（文件 / dsh slash command）。
- MCP/LSP 由 workspace 按需启动。
- **显式 open**：不自动发现成 workspace；agent 必须 `res open`。workspace 是服务生命周期单元，**不是强制文件访问边界**。
- 默认不启动任何进程；LSP 懒启动，MCP 手动启动。
- **双路径**：`res://fs/<node>/abs/...` 用于任意文件，`res://fs/<node>/ws/<workspace>/...` 是可选的 workspace-relative 地址。两者都能读写同一批文件，区别只在服务上下文的确定方式。
- **不自动注册**：访问尚未 open 的项目、普通系统文件或任何未注册目录，都不发现项目、不创建 workspace、不读项目配置来推测根目录、不启动进程；普通文件操作按 §4.1 语义直接完成。
- **`abs/` 的隐式关联**：文件解析成功后，由 weaved 把 canonical 目标与已注册 workspace 根**按目标机路径组件**比较，取最深的匹配根；`/work/proj` 不匹配 `/work/proj2`。大小写、盘符、UNC、symlink 全由目标机处理，sigil 不做 lower-case 或字符串前缀判断。相同 canonical 根重注册沿用 `ws_path_taken`。
- **显式 `ws/` 不参与深度选择**：按它命名的那个 workspace 确定服务上下文，即使内部还 open 了嵌套 workspace 也不切换；该 workspace 不存在时返回 `ws_unknown`。最深根规则只用于 `abs/`。
- 关联只影响服务上下文：不改写调用地址（不把 `abs` 改写成 `ws`），不改变 observation key（§13 M1c 的 `[node_id, 请求时的目标机路径]`），也不等于同一个文件的所有 alias 共用 read-before-write 状态。
- **地址身份是 `(node, workspace)`**：`dev/proj` 与 `win-box/proj` 是两个不同 workspace，不表示文件自动同步，也不共享生命周期。每次调用的目标由该次完整 URI 决定：不存在会随 `res list` / `res open` / 前一次调用而改变的隐式 current node 或 current workspace，也没有“切换 Agent 驻地”这回事。`abs/` 与显式 `ws/` 的关联一律按本节上述最深已 open 根算法判定，其他章节引用本节，不复制也不改写该算法。
- **grant 不是 current**（第二步 §3）：Agent 创建时可以绑定一个不可变的 `(node, 路径前缀)` 授权范围，越界返回 `grant_denied`。它与上一段禁止的东西性质相反：grant 出生时定死、运行期无人可改、随 Agent 销毁；不是游标，不因 `open` 或前一次调用而漂移。`res open` 只注册 workspace 与服务上下文，**不扩权**。
- **同一份文件不要同时挂到两个 node**：`C:\work\proj` 与 `/mnt/c/work/proj` 会得到两个地址、两个 observation key、两份 LSP。observation key 是 `[node_id, 请求时的目标机路径]`，因此跨 node 的 read-before-write 保护不成立。`res open` 与面板应如实显示“该路径同时存在于另一个 node 的 workspace”，不阻止，但必须让人看见（第二步 §2.6）。

Workspace 字段（建议）：

```json
{
  "name": "proj",
  "node": "win-box",
  "path": "C:\\work\\proj",
  "status": "stopped | running | degraded",
  "lsp": [{ "server": "tsgo", "status": "stopped" }],
  "mcp": [{ "server": "filesystem", "status": "stopped" }]
}
```

### 3.3 Workspace 命名与冲突

- 同一 node 内 `name` 唯一。
- `res open <path> [--name]`：
  - 不传 name 用目录 basename；
  - 撞名返回 `ws_name_taken`；
  - 给出建议：`<parent>_<basename>`、`<basename>-<short-path-hash>`；
  - **不静默 `_2`**：顺序编号不稳定，会导致路径/通知漂移。
- 不同 node 可以有同名 workspace。
- path 需 canonical/realpath；同一 path 已用别的 name 注册 → `ws_path_taken`，不新建。

### 3.4 `res://` 语法

第一段是 **kind**，不是资源名；资源名永远在 kind 之后，所以 workspace 叫 `fs` 也不会冲突。

```text
res://node/<node>
res://node/<node>/meta
res://node/<node>/status

res://ws/<node>/<workspace>
res://ws/<node>/<workspace>/meta
res://ws/<node>/<workspace>/status

res://fs/<node>/ws/<workspace>/<relative-path>
res://fs/<node>/abs/<posix-or-drive-path>
res://fs/<node>/abs//<unc-server>/<share>/<path>

res://mcp/<node>/<workspace>/<server>
res://mcp/<node>/<workspace>/<server>/<tool>
res://lsp/<node>/<workspace>/<server>

res://global/AGENTS.md
res://global/skills/<name>/SKILL.md

res://docs/...
```

规则：

- 资源名（node / workspace / server / 技能名）限制 `[a-z0-9._-]`；node 段必须等于 §3.1 的配置别名 `trusted[].name`，其余资源的展示信息放 meta。workspace 名还不得是 `.` 或 `..`，避免与路径段混淆。
- MCP 地址的最后一段是工具名，单独做百分号解码；任何非空且不含 NUL 的名字都可逆寻址，包括 `.` 与 `..`。这里的点号只是工具名，不参与文件系统 traversal；node/workspace/server 段仍按普通资源名与路径段规则校验。
- `global` 是 dsh 侧的 agent 状态层：只映射白名单文件（`AGENTS.md` 与 `skills/<name>/SKILL.md`），由插件判定，不经过节点；未知地址 `path_invalid`。node 层与 ws 层的规则与技能就是 `res://fs` 下的普通文件（第二步 §5.3），没有独立的 skill 根。
- `res://cmd/...` 不再声明：commands 是人的入口，不向模型暴露，v0 也不实现远程形态（第二步 §5.9）。
- `fs` 下只有两个 form：`ws/` 和 `abs/`。form 之后是**不透明尾段**，解析器不再拆分，也**不做百分号编码**：中文、空格、`[`、`]`、`#`、`?`、`%` 一律原样。`[ ]` 在 Next.js 路由目录里是常态，绝不能编码。
- `abs/` 之后整体是绝对路径，POSIX 开头的 `/` 省略（`abs/home/zero/x`）；Windows 盘符保留 `C:`、分隔符统一 `/`（`abs/C:/work/proj`）；UNC 用 `abs//nas/share/x`（`abs/` 后紧跟 `//`）。`\\?\` 长路径前缀不支持，报 `path_invalid`。
- `abs` 按目标节点 OS 解释：Windows 上 `C:` 是盘符，Linux 上只是字面目录名。sigil 不区分，weaved 自己判。
- 不做 Unicode 归一化；比较/去重只用 weaved 返回的 canonical 路径。大小写随目标机文件系统，不归一。
- `\0` → `path_invalid`；`ws/` 形式出现 `..` → `path_invalid`（越出 workspace）；`abs/` 里允许，由 weaved canonical 化。
- 目标机非法字符（Windows 的 `< > : " | ? *`、结尾空格/点、`CON` 等保留名）由 weaved 判，报 `path_invalid` 并带原因；sigil 不预判。
- `res://docs/...` 是**插件随版本内置的虚拟文档命名空间**，不对应任何节点路径或宿主文件；不存在 node 段，也不能被映射成磁盘路径。
- `res list` 返回**可直接复制**的规范路径；解析宽松（模型手写裸 `#`/空格/中文也能用）。
- `read` 按 kind 分发：`res://fs/...` 走节点文件 RPC，`res://docs/...` 读内置文本（§4.1）；`res list` 列目录（不适用于 docs）；`res call` 调 MCP/资源动作（不适用于 docs）。
- 根索引必须紧凑：只列 node 名/状态/计数；workspace 按 node 展开；不一次列全部。
- 集合地址与逐级展开见 §3.6：`res://node` 是全部节点的集合，`res://ws/<node>` 只列该节点的 workspace，不跨节点、也不顺带 `open`。`abs/` 与 `ws/` 的关联仍以 §3.2 为准，这里不复制最深根算法。

### 3.5 资源变更通知

- 变更通过 Arcanist 的 append 通道追加到模型上下文，不改 system prompt / tool schema。Arcanist 的静态 prompt/context 组装只在会话组装时确定；运行期资源变化不重写它，两者不冲突。
- 配置示例提示走同一条 append 通道，但不是资源变更通知：它只陈述“当前尚未声明的匹配示例”，由 `lsp.configHints` 控制，按 Agent + node + workspace + group 去重，成功 append 后在 **Agent 生命周期内**生效（close/reopen 不重置；**上下文被压缩后重新生效**，见第二步 §7），不写入文件、不启动服务。
- 不调用 `tools/change` 做资源变化。
- 去抖/合并，只在有意义变化时发：
  - node 稳定上线/下线；
  - **同一别名换 `node_id`（身份替换）**——单列一类，不并入上线；
  - workspace start/stop；
  - LSP/MCP server 状态；
  - `.mcp.json`/`.lsp.json` 显式 reload 后的变化。
- **身份替换通知**：registry 观察到同一别名对应的 `node_id` 从旧值变为新值，向当前具有远程工具面的每个存活 Agent 各 append 一条，内容包括别名、旧/新 `node_id`，并明确要求重新确认节点状态与 workspace 列表。示例（模型可见文本一律英文，见第二步 §1）：`Node win-box replaced: node_id old-id -> new-id. Re-check this node's status and workspace list before continuing.` 同 `node_id` 重新连接不叫替换。
- 真正的身份替换**不得被当作短暂断线而吞掉**；但它不强制 `followup`、不打断当前 turn、不改 tool schema。替换后的记录不继承旧身份的 workspace/cache 认知；不承诺撤回已派发请求，也不自动重放写操作。
- 保持 §11 的全内存边界：通知只陈述本运行期实际掌握的旧/新记录。插件或进程重启后没有旧记录时只报当前上线，不能编造跨重启的替换历史。
- 无 fs watch：文件内容/配置变化不会自动通知；模型需 `read` 或 `res reload`。后台 job 的完成、失败或取消同样不是资源变更通知，不 append、不 followup（§4.7）。
- **目录失效通知**只说必要事实：受影响的完整资源地址、变化类型（例如 `mcp_server_restarted`、`node_replaced`）以及“需重新发现”的提示。不附整棵工具树、不附全量 schema，也不是新的 frame；继续走 append 消息，不改 system prompt / tool schema，不引入 fs watch（§3.6）。
- 空闲 agent 可以等到下一轮；关键变化（目标节点掉线）可考虑 `followup`，TBD。
- **当前实现**：本节只有“同一别名换 `node_id` 的身份替换通知”落地（§13 M1d）。节点上线/下线、workspace start/stop、LSP/MCP 状态、`reload` 后的变化、目录失效通知**均未实现**：模型必须用 `res list` / `res status` 现查。MCP idle 回收的事件通知见第三步。

### 3.6 资源发现与描述

发现分四层，上层不预告下层内容：**索引**（可复制的完整地址与已知状态，只有 workspace/MCP 这类条目才带短摘要）→ **已观测目录**（某个已运行实例的真实工具清单）→ **单工具完整描述** → **执行**。父级不附带子级 schema，目录不预告尚未枚举的工具，描述也不等于调用已获授权。

**实现参照**（只借鉴机制，不构成本项目的概念来源）：

| 参照                 | 借鉴的机制                                                                                                        | 源码                                                                                                                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beycom/onetool-mcp` | 列表摘要与单工具详情分层；只有连接有效时才有实际工具目录                                                          | [`src/ot/meta/_discovery.py`](https://github.com/beycom/onetool-mcp/blob/0445d6ac2f9af6bcbacdc0e86b9050f6647e2d83/src/ot/meta/_discovery.py)、[`src/ot/proxy/manager.py`](https://github.com/beycom/onetool-mcp/blob/0445d6ac2f9af6bcbacdc0e86b9050f6647e2d83/src/ot/proxy/manager.py)       |
| Mirage               | 路径布局说明与命令帮助分别由 registry/spec 生成；它的虚拟 shell 不等于目标机原生 shell                            | [`python/mirage/workspace/documentation/render.py`](https://github.com/strukto-ai/mirage/blob/e81d5d7da22c510cccdf4db73697512bdbf8f7e9/python/mirage/workspace/documentation/render.py)                                                                                                      |
| GNOT                 | 固定入口 `mesh_action(target_node_id, action, params)` 与动态 action/spec 分离；三个 seed primitives 不是全部动作 | [`src/runtime/intent_handler.py`](https://github.com/gnot-io/gnot/blob/ad322a9535ef0b67f185d1abb5a278819a727841/src/runtime/intent_handler.py)、[`src/runtime/action_loader.py`](https://github.com/gnot-io/gnot/blob/ad322a9535ef0b67f185d1abb5a278819a727841/src/runtime/action_loader.py) |

- 这些是阅读源码与测试文本得到的机制，本轮**没有**运行上述项目。GNOT 的“完整能力树写进 system prompt”不采用，工具面仍按 §4 固定。
- [VFS-Bench](https://github.com/agentvfs/vfs-bench/blob/c0a752e460ec2fc646ef76efce5b6b341dcdfc5a/README.md) 测的是 VFS、布局文档、虚拟 CLI、policy 的组合，不能用来证明单一 `do(path)` 更优；本节的地址语法与固定工具面仍以 §3.4、§4 为准。

**发现与描述的分工**（不新增动作，也不重命名已有动作）：

| 入口                                                    | 明确的职责                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `res list` 指向 node/ws/MCP 的资源集合路径              | 读取资源索引或已观测目录的紧凑投影：可复制的完整地址、名字、已知状态，以及 workspace/MCP 这类条目才有的短摘要；节点集合仍按 §3.4 只列名/状态/计数。不递归展开全部后代，不在父级附带所有工具 schema。节点集合由 registry 读取，不用它探测存活；真实 fs 目录列举仍是 `fs.list` 的原样结果，不改成缓存查询。 |
| `res list res://node/<node>/meta`                       | 保持现有单节点 metadata 语义（§4.4）：观测信息，不等同于实时 ping。                                                                                                                                                                                                                                       |
| `res mcp.list`（用现有 `ws` 与 `servers` 选择服务）     | 向**已运行**的目标 MCP server 枚举实际工具并刷新该实例的目录；给模型的默认投影是工具地址、名字和短描述，不是所有工具的完整 schema。                                                                                                                                                                       |
| `res list res://mcp/<node>/<workspace>/<server>/<tool>` | 按准确工具地址读取**本次连接实例**已经发现的单工具完整描述：原始 `name`、`description`（若有）、`inputSchema`，以及上游提供时的 `outputSchema`、annotations。缩写签名不能当完整 schema 用。                                                                                                               |
| `res call` 的准确 MCP 工具地址                          | 执行被寻址的那一个工具，不是列举、不是取帮助。不把工具名按下划线拆成自造的通用动词，不引入参数名前缀匹配或静默改写；`arguments` 为 JSON object，原生参数与结果编码见 §7。                                                                                                                                 |

发现链（全部使用已有语法）：

```json
res { "action": "list",      "path": "res://node" }                            # 索引：节点名/状态/计数
res { "action": "list",      "path": "res://ws/dev" }                           # 该节点的 workspace 集合
res { "action": "mcp.start", "ws": "res://ws/dev/proj", "servers": ["git"] }    # 显式启动
res { "action": "mcp.list",  "ws": "res://ws/dev/proj", "servers": ["git"] }    # 该实例的实际工具目录
res { "action": "list",      "path": "res://mcp/dev/proj/git/status" }          # 单工具完整描述
res { "action": "call",      "path": "res://mcp/dev/proj/git/status", ... }     # 执行，参数编码见 §7
```

- `res://node` 是全部节点的集合地址，`res://ws/<node>` 是**该节点** workspace 的集合地址；对集合的 list 逐级展开，不改变每个 workspace 属于哪个节点，也不顺带 `open` 任何 workspace。
- 不存在的 node / workspace 沿用 `node_unknown` / `ws_unknown`；已知节点没有任何 workspace 是**成功且为空**的集合，不是错误，也不去枚举别的节点。

**三种状态要分开**（配置可发现 / 描述已发现 / 服务可调用）：

- `res open` 只读 workspace 配置。未启动的 MCP server 因此可以列出配置名、地址和 `stopped` 状态，但不能由配置名推测工具清单、参数 schema 或“当前可调用”。配置里没有 server 就是空列表。
- 服务未启动时，`mcp.list`、工具详情和 `call` 一律返回既有 `mcp_unavailable`，并说明需要显式 `res mcp.start`；三者都不隐式 spawn。
- 服务已运行、但当前实例尚未发现目录时，工具详情同样返回 `mcp_unavailable` 并提示 `res mcp.list`，不生成占位 schema。一次成功枚举得到零个工具是**有效的空目录**，与“未启动”和“枚举失败”区分开。
- 当前实例已有目录、但准确工具不存在 → `path_invalid`，不按相似名称改选另一个工具。工具执行时上游自己失败仍沿用 `upstream_error`，不伪装成文件不存在。
- 描述的有效性绑定 node 身份、workspace、server 以及实际服务连接实例：stop/restart、影响该服务的显式 reload、断连、节点身份替换都会作废对应的可用目录；已连接的 MCP 宣告工具列表变化时，把目录标为需要重新枚举。不做跨实例的“新鲜”缓存，也不引入磁盘上的 schema 缓存。
- 节点未知/离线仍由 sigil 先回 `node_unknown` / `node_offline`；保留下来的配置或 offline metadata 不是执行能力的证据。
- 描述是帮助模型构造调用的数据，不是授权凭证：不加“必须先读过描述才可调用”的会话门禁。调用以当前连接和上游实际行为为准，也不因旧描述存在而重放操作或隐式启动服务。

## 4. 工具面

固定工具，不随资源增长。全部模型执行走远程。

Grimoire 只管理 **dsh 内置工具**，逐项维护 `inherit | replace | disabled | excluded` 四种状态；其它插件注册的工具（包括它们自己新增的 `mcp__*` 或本地工具）不在策略范围内——Grimoire 既不隐藏、不默认拒绝，也不拦截。

| 状态       | 行为                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `inherit`  | 沿用宿主内置实现：Grimoire 不注册同名工具，也不屏蔽宿主工具                                                                     |
| `replace`  | 先屏蔽宿主内置，再由 Grimoire 注册同名实现（本节的远程语义）                                                                    |
| `disabled` | 先屏蔽宿主内置，且不注册替代。**临时**状态，每项必须写明开发者可见的原因与可观测的解锁条件                                      |
| `excluded` | 先屏蔽宿主内置，且永久不注册替代。**不是临时状态**：必须有开发者可见的 `reason`，但没有解锁条件，不参与后续升级，也不因卸载重开 |

`disabled` 不是永久非目标：每一项都会在后续按工具逐一升级为 `inherit`（采用适配后的 dsh 实现）或 `replace`（宿主继续被屏蔽，Grimoire 提供同名实现）。`excluded` 相反：这些宿主工具与远程执行模型冲突，或已有等价工具，Grimoire 永久不提供同名实现，但**仍要在每个 Agent 上保持宿主屏蔽**，避免宿主实现重新出现在工具面。策略的执行顺序、失败语义与 PTC 例外见 §4.0。下表给出冻结的**策略值**，不是实现状态；哪些已经落地仍以 §13 的实现记录为准。

| 内置                                                                        | 策略值   | v0 处理 / 原因（`excluded` 无解锁条件）                                                                                                |
| --------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `read`                                                                      | replace  | 按 kind 分发：`res://fs/...` 走远程文件（显式 `:img` 走图片），`res://docs/...` 读内置文档                                             |
| `write`                                                                     | replace  | `file_path` 只接受 `res://fs/...`；docs 不是文件目标                                                                                   |
| `edit`                                                                      | replace  | 同上；保留 literal edit 语义                                                                                                           |
| `glob`                                                                      | replace  | 单节点；`path` 接受 `res://fs/...`                                                                                                     |
| `grep`                                                                      | replace  | 单节点；`path` 接受 `res://fs/...`                                                                                                     |
| `bash` / `pwsh`                                                             | excluded | 由第二步 §6 的 `shell` 取代；宿主的两个同名内置永久屏蔽，不注册替代                                                                    |
| `lsp`                                                                       | replace  | 远程 diagnostics（§4.5）                                                                                                               |
| `read_image`                                                                | excluded | 图片读取并入 `read` 的显式 `:img` 后缀；宿主图片工具使用本地 attachment 语义，与远程执行模型冲突，永久排除且继续屏蔽（§4.8）           |
| `job_output` / `job_list` / `job_kill`                                      | replace  | weaved 进程级 JobManager 的续读、枚举与取消（§4.7、§8.9）；与 `shell` 的 `run_in_background` 配套                                      |
| `working_directory`                                                         | excluded | 远程模型没有全局 cwd，永久排除；宿主实现继续屏蔽。每次调用自带目标（`workdir` / `file_path` / `path`）                                 |
| `str_replace_editor`（宿主存在时）                                          | excluded | 与 `edit` 语义重叠，永久排除；宿主实现继续屏蔽。`edit` 是唯一字面替换入口                                                              |
| `skill`                                                                     | disabled | 解锁条件改写为：原生 `skill` 工具支持 node/workspace 级 scope（第二步 §5.10）；在那之前技能只走数据面（`open` 推索引 + `read` 取正文） |
| `workflow`                                                                  | disabled | 解锁条件：明确该工具的远程执行面，以及其自身状态的归属（node 还是 dsh）                                                                |
| `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete` | disabled | 解锁条件：调度条目归属 node 还是 dsh、以及触发时的运行时语义确定                                                                       |
| `run_code` / PTC                                                            | disabled | 当前对每个 Agent 强制 native；临时例外与解锁路线见 §4.0                                                                                |
| `mcp__*`                                                                    | 不注册   | Grimoire 不注册任何原生 `mcp__*`；MCP 走 `res` 的 `mcp.*` 动作 / `res call`。其它插件注册的 `mcp__*` 不受影响                          |

- 不触达本机执行面的内置（`web_search` / `web_fetch`、`todo` / `goal` / `subagent` / `ask_user` / `present` 等）不在策略表内：Grimoire 既不替换也不屏蔽，保持宿主行为。
- `shell` 取代 `bash`/`pwsh` 后是 **Grimoire 自有工具**，不是 dsh 内置，因此不进上表的“内置”分类，也没有 `inherit` 语义。它的启停属于自有工具的 per-Agent 启用集（第二步 §6.5）；该机制与“主 Agent 只能派发”的暂缓项共用（第二步 §8）。`delete` 同样是 Grimoire 自有工具（§4.1），不在上表内。

### 4.0 内置工具策略

- **先屏蔽再注册**：`replace`、`disabled` 与 `excluded` 都在任何 Grimoire 工具注册之前完成宿主屏蔽；模型不会在一段时间里同时看到宿主实现与 Grimoire 实现。
- **注册失败**：回滚本次已完成的 Grimoire 注册，但保留 replace/disabled/excluded 屏蔽与 PTC native 状态；新 Agent 的创建失败，而不是带着半套工具面继续启动。给已存在 Agent 回填策略失败必须记录明确错误；该 Agent 保持失败关闭状态，其它 Agent 的正常安装不受影响。
- **卸载**：移除 Grimoire 注册的工具并释放 replace 屏蔽，使宿主原有的 `read`/`write`/`bash` 等实现恢复；disabled/excluded 屏蔽与 PTC native 状态保持到该 Agent 被销毁，避免卸载或热重载重新开放尚未适配或已永久排除的执行面。其它插件的工具与注册不受影响。
- **`excluded` 没有解锁路径**：它是冻结的最终状态，必须写明开发者可见的 `reason`，但不写 `unlock`，也不出现在“临时不可用”清单里。`working_directory` 与 `str_replace_editor` 的宿主实现仍被屏蔽；前者与“每次调用自带目标”的远程模型冲突，后者与 `edit` 重叠。需要替换语义时只改 `edit`，不再恢复宿主工具。
- **`disabled` 与 `excluded` 的区别只在生命周期**：两者都先屏蔽宿主、都不注册替代，并且都必须带开发者可见的 `reason`；`disabled` 另有可观测的 `unlock`，`excluded` 没有 `unlock`、永久生效。二者的屏蔽集合都进入 `MASKED`，不会因 Agent 重建、插件卸载或热重载而松开。
- **PTC 的临时例外**：`run_code` 是 dsh 的保留名，即使按 `inherit` 也不能通过公开 register 替换，所以当前只能对每个 Agent 强制 native。这是**临时**状态，解锁路线二选一：
  - A) 证明本地 dsh PTC 不提供宿主 fs / cwd / env，也不暴露任意 Node 内置能力，并用真实的敌意 fs sentinel 验收通过 → 转 `inherit`；
  - B) weaved 提供面向节点的 `code.run`：必须有必需的 `res://fs` workdir、明确的 runtime/env/deadline/cancel/进程回收，且不自动下载运行时 → Grimoire 注册替代实现。
  - 两者要用同名 `run_code` 都需要 dsh 上游提供扩展点；没有扩展点时只能改用新的工具名。
- 本节冻结策略值与执行语义；2026-11-04 的决定把原“只新增 `read_image` 与三个 `job_*` 的远程实现”改为：`read_image` 转 `excluded`，图片统一走 `read ...:img`，三个 `job_*` 仍为 `replace`（§4.7、§4.8）。其它 `disabled` 项仍不获得工具逻辑。

### 4.1 文件工具

- **文件系统分支**的路径统一 `res://fs/<node>/<ws|abs>/...`，规则见 §3.4（尾段不转义、不归一化）。`ws/` 与 `abs/` 都合法，差别只在服务上下文的确定方式（§3.2）。
- `read`/`write`/`edit` 保持 dsh 原生 args（`file_path`、`content`、`old_string` 等），不额外加 node 参数。图片读取不是独立工具：`read` 在 `file_path` 末尾接受显式 `:img`，没有宽高、格式或分片参数；远程取图与 attachment 语义见 §4.8。
- 行区间后缀（`:120-180`、`:50+150`、`:-60`、`:raw`，以及逗号分隔的多区间 `:5-16,960-973`）**按字面优先**解析：整串是真实文件就读它，否则把后缀当行区间。不额外往返——`read` 把 `path` 与 `selectorFallback` 一起下发，weaved 先按字面 `open`，`ENOENT` 再套区间，结果带 `resolved_as: "literal" | "lines"`；两边都不存在 → `path_invalid`，`data` 带两个尝试过的路径。逗号多区间在插件侧合并重叠或相邻区间，返回仍按文件顺序、保留原始行号。
- `:img` 在同一个 selector 拆分阶段被识别，但**不是行区间**：它只对 `res://fs` 生效，把该次读取解析成图片分支（§4.8），不参与字面优先回退，也不回退文本窗口；其它 kind 加 `:img` 是 `path_invalid`。
- 写/编辑仍走 dsh 的 diff、read-before-write、审批逻辑。
- 目标机原子写（临时文件 + rename）、字节保真（不做 CRLF 转换）、跟随 symlink、case sensitivity 由 weaved 负责。
- 没有本地 fallback：模型侧的文件操作永不落本机，本机有没有 weaved 都一样。
- **两套地址各司其职**：模型手里的目标始终是可复制的完整 `res://` 地址；RPC 结果里的 `result.path` 仍是目标机 native/canonical path（§8.5），不反向映射回 `res://`，也不把 `abs/` 自动改写成 `ws/`。展示层的补充说明用 `resource: <本次请求的完整 URI>` 指明对应的资源地址；那是 presentation 说明，不新增或重命名 wire 字段、不改变 observation key，也不让裸 native path 变成另一个可直接传给文件工具的目标。
- **关联只报告，不扩权**：`read` 只读取文件，不启动 LSP/MCP。weaved 在 `fs.read` 结果里用可选 `workspace` 回传关联名（§8.6），`read` 保留该字段，并在本次结果的说明里报告可复制的 workspace 地址（若有）。示例文案：`workspace: res://ws/dev/proj（按文件路径关联；本次读取不启动 LSP）`；不通过 `agent.inject()` 把同一调用结果再发一遍，也不新增跨调用提示去重状态。
- **成功修改才触发服务动作**：`write`/`edit` 成功且目标关联到已 open 的 workspace 时，按 §5/§6 走原有 fileTypes 匹配、LSP 懒启动、didChange/didSave 与诊断；失败的修改不触发。LSP 不可用或诊断等待失败不撤销已成功的写入。
- **新文件的关联**：用 canonical 父目录加目标文件名判断归属；父目录不存在仍返回既有文件错误，不隐式 mkdir、不隐式 `open`。没有匹配 workspace 时正常读写，只是不获得项目服务。
- **docs 分支**：`res://docs/...` 由插件直接返回构建期内嵌的英文 Markdown，不解析 node、不建立连接、不调用 `fs.read`，所以零在线节点也可读，也不产生 `fs/observed`。文件系统特有的 `version` / `resolved_as` 不适用于 docs，不能伪造文件版本去复用 observation。用法：先 `read { "file_path": "res://docs" }` 读索引，再读如 `res://docs/files` 的具体页面（§9.4）。
- `write`/`edit` 接受 `res://fs/...` 与 `res://global/...`（后者的白名单文件由插件落盘并走 `Apply.domain`）。把 docs 路径当文件目标，或读取不存在的内置文档，都由插件返回 `path_invalid` 并说明属于哪一种，绝不转而探测节点或宿主磁盘。
- **`delete` 是 Grimoire 自有工具**，与 `shell` 同一类：不是 dsh 内置，所以不进 §4 的 `inherit | replace | disabled | excluded` 策略表，也不参与宿主屏蔽。参数是 `{ file_path, recursive? }`：
  - `file_path` 接受 `res://fs/...` 与 `res://global/...`；`res://docs/...`、`res://result/...` 等非文件地址由插件返回 `path_invalid`；
  - **符号链接删除链接本身，绝不跟随**（与 `read`/`write` 的跟随语义相反，写在参数说明与 docs 里）；
  - 非空目录必须显式 `recursive: true`，否则 `path_invalid` + `data.reason: not_empty`；
  - **先枚举后变更**：递归成员数受上限约束，超限返回 `path_invalid` + `data.reason: too_many_entries`，不边删边发现；
  - **部分失败逐项报告**：`deleted`（规范化路径、`kind` 为 `file | dir | link`、可选字节数）与 `failed`（路径 + 原因）分开返回，另有 `count` 等于 `deleted.length`（不是枚举规模）；不谎报整体成功；递归成员里出现保护目标时，整次调用在删除任何东西之前被拒，不降级成逐条失败；
  - **没有 `version`，也没有前置条件回读**；目标不存在是 `path_invalid` + `data.reason: not_found`，不是幂等成功；
  - 命中保护面时是**请求**：`reason` 必填（否则 `reason_required`）、人批后才落盘（第二步 §4.3、§4.4）；`approval` 是插件签发的 wire 字段，不在模型参数里（§8.5）。

### 4.2 Shell

```json
shell { "command": "...", "workdir": "res://fs/win-box/ws/proj", "shell": "pwsh", "run_in_background": false }
shell { "command": "...", "workdir": "res://fs/dev/ws/proj", "run_in_background": true }
```

- 工具名与 `shell` 参数见第二步 §6：`bash`/`pwsh` 两个内置已 `excluded`，由单一 `shell` 取代；`shell` 省略时按节点 OS 解析，结果回显本次实际使用的家族。

- `run_in_background` 可选，缺省 `false`。`false` 时沿用下面的前台语义与 `timeout_ms`；`true` 时转 `shell.start`，工具返回 dsh 原生后台形状 `{ "kind": "background", "jobId": "<alias>:<weaved-id>", "cwd": "<canonical-workdir>", "resolved_as": "bash" }`，其中 `resolved_as` 是节点实际使用的家族；不再返回 `exit_code` / stdout / stderr。
- 后台命令**没有命令自身超时**，`ShellStartParams` 也没有 `timeout_ms`；调用里即使带了 `timeout_ms` 也不会下发给 `shell.start`，对后台 job 不生效。`shell.start` 返回的 id 由 weaved 生成（`bash-` 或 `pwsh-` 加 16 位十六进制），`cwd` 是已解析的 canonical workdir，`resolved_as` 是实际 shell 家族。
- 后台输出**不**挂在该 `shell.start` request 的 `event` 流上；`shell.start` 只在 spawn 与注册完成后返回 id。读取输出、查询状态与取消都走 `job_output` / `job_list` / `job_kill`（§4.7），即使这些工具在别的 Agent 上调用也一样。
- `shell.start` 的 RPC deadline/cancel 只覆盖 spawn 与注册，不覆盖后台进程的生命周期；进程组退出、kill 或 weaved 优雅关停都按 §4.2 的进程树规则回收。spawn 与注册之间不得 `await`，避免 `shell.start` 已返回而 job 尚未可见。Windows 的子树回收仍受 M4 的 Job Object 限制。
- `workdir` 必填；解析出 node/workspace/cwd。workspace 根可以写 `res://fs/<node>/ws/<workspace>` 或末尾加 `/`，sigil 将其作为相对路径 `.` 下发；文件工具仍要求非空相对尾段。`workdir` 的绝对形式不要求先 `res open`：按 §3.2 的最深已 open 根判定关联，没有匹配就只是 cwd，不自动注册 workspace，也不自动激活项目环境。
- **只按 `workdir` 路由，`command` 原样下发**。两个对照：
  - `shell { "command": "pwd", "workdir": "res://fs/dev/ws/proj" }` 在 dev 的 `proj` 目录里运行；另一次同名 workspace 的 `win-box` 调用独立路由，不存在“切换 Agent 驻地”，也没有隐藏的 current workspace（§3.2）。
  - `shell { "command": "cat res://fs/win-box/ws/proj/a.txt", "workdir": "res://fs/dev/ws/proj" }` 的 `command` 不被插件改写：这个字符串原样交给 dev 上的原生 shell，不会触发 win-box 的文件 RPC（通常只是找不到同名文件）。要跨机读就用 `read` 的目标参数；不能把 `res://` 地址当成已挂载到所有 shell 的文件路径。
- **不做递归改写**：`command`、文件 `content`，以及上游 MCP 工具自有参数里的任意字符串，都不因为包含 `res://` 就被重写。只有工具契约明确声明为资源目标的参数由 sigil 解析；MCP 参数内部的路径按目标 server 的 schema 与原生语义解释。v0 不引入虚拟 shell、FUSE、跨机文件同步，也不再加第二个 node 选择参数。
- 缺 `workdir` → `target_required`；不默认本机。
- 环境由模型在命令里加载：`pixi exec` / `direnv exec` / `nix develop -c`。
- weaved 只注入基础 env：`HOME` `PATH` `LANG` `TMPDIR` `USER` `SHELL`（Windows 对应 `USERPROFILE` `PATH` `TEMP` `USERNAME`），不自动激活项目环境。
- `shell` 始终存在；请求的家族在目标 node 未配置 → `shell_unavailable`，带 available 列表。
- 默认解析：Windows → `pwsh`，其他 OS（含 Android）→ `bash`；这只是族选择，不限制另一族显式配置。Android 设备能力扩展位另行保留，未配置可用 `bash` 时按 `shell_unavailable` 拒绝。Windows 上的 `bash` 由运维在 `[shells]` 里显式给出（Git Bash / MSYS2 / Cygwin / 任意 POSIX 环境），weaved 不做探测、不做优先级猜测；配置错了由人指挥 Agent 改配置，或直接改节点配置。可用绝对路径覆盖：`bash = "/bin/bash"` / `pwsh = "/path/to/pwsh"`；缺失或不可执行的路径只将该 shell 标为 unavailable，不阻止 weaved 启动。
- Windows 节点的 `bash` 不得实现成 `wsl.exe` 转发（第二步 §2.5）：要用 Linux 环境就显式打 WSL node 的地址。
- **前台** `shell.run` 的 stdout/stderr 分别通过 `event` 流式上报，每流保留最后 1 MiB 作为最终结果 tail；更早输出或非法 UTF-8 字节用 `lost` / `*_lost` 标记，不做无限缓冲。后台 job 的 stdout/stderr 不产生 request event，按 §4.7 的全局序号缓存与续读。
- 进程树回收：Linux `setsid` + `kill(-pgid)`；Windows Job Object（M4）。v0 只做 fresh shell，不做 persistent shell。前台命令自身超时先回收进程树并返回带部分输出的 `timeout`；sigil 的 RPC deadline 额外留 5s 清理宽限。后台命令只在 `job.kill`、自然结束或 weaved 关停时回收进程组。
- 超时默认与上限见 §4.6。

### 4.3 搜索

两层：

| 层     | 入口                   | 职责                                                                                                  |
| ------ | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| 单节点 | `glob`/`grep`          | `path` 是具体 `res://fs/<node>/...`，直接转该 node；出现通配 → `scope_invalid`，提示改用 `res search` |
| 跨节点 | `res search`（action） | 选 scope、fan-out、上限、合并、部分失败、取消                                                         |

scope 语法：只在 `node` 和 `ws` 两个位置允许名字通配（glob，`*` 可出现在任意位置，如 `win*`、`dev-*-01`），尾段路径是字面量。

```text
scope: "res://fs/*/ws/*"          # 所有节点的所有 ws
scope: "res://fs/dev-*/ws/proj"   # 同名 ws 跨机器
scope: "res://fs/win-box/ws/proj"
scope: "res://fs/dev-01/ws/proj/src/api"   # 尾段照抄给每个根
scope: ["res://fs/a/ws/p", "res://fs/b/ws/q"]   # 显式列根
```

- 不再支持裸名单（`["win-box"]`）——要“某台机器的全部”，写 `res://fs/win-box/ws/*`。
- `abs` 根不允许通配（`res://fs/*/abs/...` → `scope_invalid`），必须写完整路径。
- 展开纯在 sigil 的 registry 内存里完成，不碰 weaved；按 `(node, ws, canonical sub)` 去重。
- scope 必须显式；没有默认值。

上限：通配命中数与在线机器数决定预算，超了就报错而不是静默抽样。

| 配置                 | 默认  | 语义                              |
| -------------------- | ----- | --------------------------------- |
| `maxMachines`        | 8     | 本次调用涉及的机器数上限          |
| `fraction`           | 0.5   | 在线机器数的比例上限；`null` 关闭 |
| `maxRootsPerMachine` | 4     | ws 通配在单台机器内的展开上限     |
| `concurrency`        | 4     | 同时在飞的远端请求                |
| `deadlineMs`         | 30000 | 整体截止                          |
| `maxResultsPerRoot`  | 50    | 单根命中上限，weaved 达到即早停   |

```text
limit = fraction 开启
      ? min(maxMachines, max(1, ceil(在线机器数 × fraction)))
      : maxMachines
```

- 计数单位是“涉及的不同机器台数”，通配展开和显式列根一律按此计。
- 单台机器内 ws 展开超过 `maxRootsPerMachine` 同样报 `scope_too_broad`，不静默截断。
- 超出 → 工具调用错误 `scope_too_broad`，`data` 带 `limit` / `matched_machines` / `online_machines` / 提示；不返回部分结果。
- 匹配机器数为 0 → `scope_empty`。
- 结果带 `{node, workspace, path, line, text}`；离线或失败的根记在 `skipped`，整体 `partial: true`。
- 合并按 `(node, ws, path, line)` 稳定排序；`coverage` 回 `limit` / `machines` / `roots` / `skipped` / `truncated`。
- `mode: "count"` 只回每根命中数（payload 极小），用于数百节点下先 triage 再取正文。
- 取消向所有参与的 weaved 广播。
- weaved 侧搜索使用统一的内置遍历/正则实现，不因节点是否安装 `rg` 而改变语义；命中数达到 `max_results` 立即早停，不遍历完再截断。
- 正则语义、大小写、hidden/ignored、CRLF、二进制、排序必须与单节点一致。

### 4.4 `res` 工具

**单个工具**，用 `action` 判别联合，不拆成多个工具（拆开等于工具面随动作数增长）。全部动作：

```text
list     status   open     close    reload
start    stop     restart
search   call
mcp.list mcp.start mcp.stop mcp.restart
```

```json
res { "action": "list",   "path": "res://node/win*" }
res { "action": "open",   "path": "res://fs/win-box/abs/C:/work/proj", "name": "proj" }
res { "action": "search", "scope": "res://fs/dev-*/ws/*", "pattern": "TODO",
      "mode": "count", "limit": 3 }
res { "action": "mcp.start", "ws": "res://ws/win-box/proj", "servers": ["filesystem"] }
```

- `list` 的 registry 名字匹配不受 §4.3 跨节点搜索的机器比例/根数预算约束（纯 registry 只读）；这不授权递归展开全部资源和完整 schema（§3.6）。
- node 的 canonical 资源调用：`res list res://node/<node>/meta` 返回单个 meta；`res status res://node/<node>/status` 返回实时状态并执行 `node.ping`。`res://node` 与 `res://node/<glob>` 仍用于列表，不新增 `meta` action。`/meta` 是观测 metadata，`/status` 才是实时 ping，两者不互相替代。
- `search` 的 scope/上限见 §4.3；`limit` 只能收紧不能突破 `maxMachines`。
- `mcp.*` / `start` / `stop` 不带 `servers` = 全部，带名单 = 指定 server。
- `mcp.list` 只枚举**已运行**实例的实际工具，默认投影是地址 + 名字 + 短描述，不是全量 schema；未启动时回 `mcp_unavailable`，不隐式 spawn。
- `res list res://mcp/<node>/<workspace>/<server>/<tool>` 读该实例已发现的单工具完整描述（`name` / `description` / `inputSchema`，上游提供时还有 `outputSchema` / annotations）。
- `call` 走 `res://mcp/...` 的准确工具地址执行那一个工具；`arguments` 为 JSON object，缺省 `{}`，返回原生 `CallToolResult`，详见 §7。分工与状态见 §3.6。

### 4.5 `lsp` 工具

提供类似 OMP 的 LSP 工具：

```text
lsp diagnostics <file>
lsp definition <file> <line> <symbol>
lsp references <file> <line> <symbol>
lsp hover <file> <line> <symbol>
lsp symbols <file>
lsp rename <file> <line> <symbol> <new_name>
lsp code_actions <file> <line> <symbol>
```

- `<file>` 接受两种 `res://fs/` 地址：`ws/<workspace>/...` 用它命名的 workspace；`abs/...` 按 §3.2 的最深已 open 根确定服务上下文。`abs` 没有匹配到已 open 的 workspace → `ws_unknown` 并提示 `res open`，不隐式注册。
- 首片只开放 `diagnostics`，参数严格为 `{ "action": "diagnostics", "file_path": "res://fs/..." }`。结果含本次请求的完整 `resource`、可复制的 `res://ws/<node>/<workspace>` 地址、统一文档 `version` 和 `servers[]`；每个 server 项保留自己的 LSP `diagnostics` 或结构化 `error`。诊断使用 0-based `range` / `message`，以及可选 `severity` / `code` / `source` / `tags`。空数组只表示该 server 已收到该版本的空诊断，不与“尚未收到”或其它 server 的失败混用。
- 显式 `diagnostics` 可以冷启动所有 enabled、`fileTypes` 匹配且写了 command 的 server；普通 `read` 仍不能启动。weaved 没有内置 server 表：只读 workspace 的 `.lsp.json`/`lsp.json`，`rootMarkers` 只过滤适用性（支持一层 glob，不向父目录搜索、不下探），`command`/`fileTypes` 由用户写，未声明 `languageId` 时按文件扩展名推断。
- 多 server 匹配时 diagnostics 合并；导航类选 primary/type-checker（TBD）。

### 4.6 默认预算

| 调用                                        | 默认 deadline | 说明                                                                                          |
| ------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| `read` / `write` / `edit` / `glob` / `grep` | 30s           | 单次 `read` 默认 2000 行 / 256 KiB，超出提示用行区间                                          |
| `read ...:img`                              | 60s           | 最多 8 MiB、32 个 256 KiB 分片；图片不单列工具，见 §4.8                                       |
| `res search`                                | 30s           | 单根 50 条命中，早停                                                                          |
| `res call`（MCP）                           | 120s          | server 自身可能慢                                                                             |
| `shell`                                     | 120s          | 可传 `timeout_ms`，硬上限 600s；`run_in_background` 只覆盖 `shell.start` 的 spawn+注册（30s） |
| `job_list`                                  | 10s           | 向所有在线节点 fan-out；离线节点跳过，任一在线节点失败则整个 list 失败                        |
| `job_kill`                                  | 15s           | 只发送终止信号                                                                                |
| `job_output`                                | 15s           | `wait: true` 时加 `timeout_ms`（缺省 30000、最大 600000）；超时不杀 job                       |
| `res open` / `start` / `stop`               | 60s           | LSP 初始化可能慢                                                                              |

- deadline 一律是**相对时长**，跨机不传绝对时间戳。
- 超时回 `timeout`；已经产生的输出保留在结果里。

### 4.7 后台任务

`bash`/`pwsh` 的 `run_in_background: true`（§4.2）创建 job；模型侧用三个 `replace` 工具管理它，参数保持 dsh 原生。**模型可见的 job id 是 `<node-alias>:<weaved-job-id>`**，例如 `dev:bash-0123456789abcdef`；`:` 左侧是 §3.1 的节点别名，右侧是 weaved 生成的原始 id。线协议只使用原始 id，前缀由 dsh 在工具边界添加和解析。

```json
job_list   {}
job_output { "job_id": "dev:bash-0123456789abcdef", "wait": true, "timeout_ms": 30000 }
job_kill   { "job_id": "dev:bash-0123456789abcdef", "reason": "no longer needed" }
```

- **状态**：`running | stopping | completed | killed | failed`。自然 `exit 0` 是 `completed`，非零退出或启动/运行异常是 `failed`，经 `job_kill` 结束是 `killed`。`stopping` 表示已请求终止、进程组尚未回收，也用于组长已退出但管道尚未 drain 完的窗口。`detail` 只在需要补充说明时出现，可能是运行进度或结束原因，是自由文本，不参与解析。
- **结果**：`job_list` 返回 dsh 原生 `JobInfo` 数组（camelCase `startedAt` / `finishedAt`），其中 `id` 也是带别名的公共 id；模型侧 `job_list` 聚合并向所有在线节点 fan-out，为每项加上 `<alias>:` 前缀，按 `startedAt`、再按公共 `id` 稳定排序。任一在线节点报错使整个 list 失败；离线节点直接跳过。`job_output` 返回 `{ text, job }`：`text` 先按全局序号写 stdout，再附一个 `[stderr]` 段，丢块时追加 `[some output was dropped by the node before this read]`；`job_kill` 返回 `{ outcome, job }`，`outcome` 为 `cancellation-requested` 或 `already-finished`。
- **游标**：weaved 为每个 job 维护一条覆盖 stdout 与 stderr 的**单一全局序号**，保持两者的到达顺序；插件按 Agent + 公共 job id 保存 `next_seq`，每次 `job_output` 都作为 `from_seq` 下发，只有成功响应才更新。模型不传 `from_seq`，也不应自己拼接两路输出。
- **容量**：每个 job 的输出缓存合计 1 MiB，满时丢最旧的块并令 `lossy: true`；`from_seq` 早于当前队首时从队首返回并置 `lossy`；`from_seq` 超过 `next_seq` 是 `bad_frame` + `data.reason: cursor_ahead`。单次响应最多 256 KiB，内部 pump 的块不超过 16 KiB。
- **等待**：`wait: true` 时最多等待 `timeout_ms`（缺省 30000、最大 600000），等到 job 进入终态或超时即返回；等待超时**不杀 job**。`wait` 缺省 `false`。`job_output` 的 deadline 要覆盖 `timeout_ms`，见 §4.6。
- **归属与生命周期**：job 属于 node 的信任边界，同一节点上的任何 Agent 都可以 list/output/kill，不做 agent 隔离；`agent` / `session` 只用于审计。JobManager 在 NodeBackend 进程内；dsh 断线或进程重启后，公共 id 仍可按 `<alias>:` 解析回节点，无需 dsh 内存路由表。weaved 重启后旧原始 id 消失，查询返回 `gone`（`data.reason: job_unknown`）。
- **容量与通知**：最多保留 64 个 job；新 job 需要容量时淘汰最老的终态 job，若全部是 `running`/`stopping` 则回 `overloaded` + `data.reason: job_capacity`。job 完成、失败或被杀**不是资源变更通知**：不 append、不 followup、不打断当前 turn，模型需要时自己调用 `job_list` / `job_output`。
- **清理**：`job_kill` 对 `running` 发 SIGTERM 并杀进程组，转 `stopping`；对 `stopping` 重复 kill 仍返回 `cancellation-requested`；对终态返回 `already-finished`。自然结束后终态 job 仍可按容量保留供续读，直到被淘汰或 weaved 退出。

### 4.8 图片（`read ...:img`）

2026-11-04 起图片读取并入 `read`：显式 `:img` 后缀是唯一入口，`read_image` 转 `excluded` 并继续屏蔽（§4.0）。参数仍是 dsh 原生 `file_path`，没有宽度、格式、缩放或分片参数：

```json
{ "file_path": "res://fs/alpha/ws/web/assets/logo.png:img" }
```

- **显式选择，不嗅探**：`:img` 在共享 selector 拆分阶段识别，随后由 fs 适配器解析成图片分支；不带 `:img` 的路径始终按文本读取，不因扩展名或魔数改走图片。反过来，带 `:img` 的路径不回退文本窗口，也不参与文件名的字面优先回退。
- **只接受 `res://fs/...`**：`ws/` 与 `abs/` 都合法，解析规则与 `read` 相同；`res://docs/...`、`res://node/...`、`res://ws/...`、`res://result/...` 加 `:img` 是 `path_invalid`，不回退本机，也不把图片当作文本读取。
- **前置检查**：插件在发起 RPC 前确认宿主 attachment service 可用、部署的 image policy 接受该 MIME、当前模型路由声明了 image modality。任一不满足就以 `path_denied` + 稳定 `data.reason`（`attachments_unavailable`、`image_type_not_accepted`、`image_input_unsupported`）明确失败，不发送 `fs.image`；不做本地猜测、不把 base64 直接塞进文本结果。
- **取回**：`fs.image` 把原始文件字节按 256 KiB 分片，每片独立标准 padded base64 作为 `event.stream: "image"` 的 `data`；插件严格校验 `seq` 连续、`chunks` 与实际片数一致、base64 可规范重编码、总字节等于 `bytes`、`lost` 为 false。分片或字节流不合约是 `bad_frame`；response 的路径、媒体类型、版本或计数不合约是 `upstream_error`。任何不一致都不保存 attachment。
- **交付**：校验通过后调用 `attachments.saveImage` 保存为 dsh attachment，成功才 emit `fs/observed`。工具返回 dsh 原生 `ImageReadValue`：`{ path, image: { attachmentId, mediaType, bytes, width, height, name?, originalDimensions? } }`；渲染为一个 text envelope 加一个 image attachment block，`presentationMeta` 为 `{ path }`。模型看到的是 attachment，不是 base64 或单帧原始字符串。
- **格式与上限**：PNG / JPEG / WebP / GIF；`MAX_IMAGE_BYTES` 为 8 MiB，`IMAGE_CHUNK_BYTES` 为 256 KiB，两个常量由协议层导出给 TypeScript。扩展名是 `png`/`jpg`/`jpeg`/`webp`/`gif` 时按声明类型；有其它扩展名直接拒绝；没有扩展名时按魔数判断；声明与内容不匹配也拒绝。`fs.image` 传输原始文件字节；节点不缩放或转码，attachment store 若按部署策略下采样，返回 `originalDimensions` 供坐标换算。
- **失败形状**：沿用 `path_invalid` + `illegal_on_target`，`data.detail` 为 `empty`、`unsupported_image_type`、`not_an_image`、`image_type_mismatch`、`image_too_large` 或 `not_a_regular_file`；缺失、权限、`deny_roots` 与 workspace 错误沿用 §8.6/§10 的既有语义。读取前后各 stat 一次，文件发生变化返回 `upstream_error` + `data.reason: file_changed`。
- **无副作用**：`read ...:img` 不启动 LSP/MCP、不应用文本行区间、不写节点磁盘；deadline 为 60s（§4.6）。

## 5. Workspace 生命周期

```text
res open <path>
  → 注册 ws，读 .lsp.json / .mcp.json
  → 不 spawn 任何进程
  → 返回 ws meta + lsp 摘要 + mcp server 名称 + hint

fs 调用解析到目标机 canonical 路径（abs/ 形式时）
  → 与已 open 的 ws 根按路径组件比较，取最深匹配根
  → 只确定服务上下文；不注册 ws、不改写地址、不改 observation key

edit/write 命中 .lsp.json fileTypes
  → 懒启动对应 LSP server
  → didChange/didSave
  → 收 diagnostics（超时不阻塞写入）

res mcp.start <ws> [...]
  → 显式启动 MCP；默认 open 不启动

res stop <ws>
  → 回收 LSP/MCP
```

- 只有成功的 `write`/`edit` 才触发懒启动与变更通知；`read` 只报告关联，不做任何服务动作。显式 `lsp diagnostics` 是独立的懒启动入口，不改变普通 `read` 的边界。
- LSP/MCP 服务按 node + workspace 共享一套进程与目录状态；Agent 身份只用于请求配额、取消、审计和诊断 append 的收件人，不为每个 Agent 复制 server。
- 没有匹配到已 open 的 ws 时，`abs/` 的文件操作按普通文件语义完成，不做隐式 `open`，也就不产生 LSP/MCP 生命周期。
- `res://docs` 读取不进入此生命周期（§4.1）。
- `open` 只创建懒管理器；`start` 才是 eager。有效 `reload` 先完整解析新配置，再停止旧 server 并替换配置，下一次匹配操作重新懒启动；无效 reload 保留旧配置和旧进程。`close` 删除注册并回收 server；断链/重连不销毁 weaved 进程持有的服务。
- `open` 返回的 MCP 摘要是**配置视图**：只有配置名、地址与 `stopped`，不含工具清单或参数 schema；配置里没有 server 就是空列表（§3.6）。
- 未启动服务上的 `mcp.list`、工具详情和 `call` 一律 `mcp_unavailable` 并提示显式 `res mcp.start`，不隐式 spawn；已运行但尚未枚举的实例按 §3.6 处理。显式 `start` 的 eager 语义不变。
- MCP 默认不启动；`open` 的 tool result 提示可启动的 server，不额外 append。
- 没有 fs watch；配置变化靠 `res reload` 或下次显式读。

## 6. LSP

- weaved 没有内置 preset 表，也不与任何外部表合并：workspace 的 `.lsp.json`/`lsp.json` 就是全部 server 计划，没有配置文件就没有 server。每个条目按书写值生效，`disabled` 关闭它。`rootMarkers` 只过滤适用性：marker 只看显式 open 根自身，不向父目录搜索、不下探；支持一层 glob（`*.cabal`、`*.sln`），空数组或缺省表示不过滤。要启动的条目需写 `command` 与 `fileTypes`；`languageId` 缺省按文件扩展名推断。command 不经过 shell，bare 名从 PATH 解析，相对 executable 以 workspace 根为基准；fileTypes 按目标文件名后缀匹配。
- **不自动下载**：目标机有二进制才启动；显式查询遇到缺失的 command 报该 server 的结构化 `lsp_unavailable`，写后同步跳过该项，模型自己装。Arcanist 的配置示例提示不代表已安装、也不会安装任何东西。LSP 启动、初始化或诊断失败不能撤销或改写已经成功的文件结果。
- 多个 LSP 同时匹配同一文件是正常路径（例如 typescript + eslint + oxlint）：每个匹配 server 有独立 actor/进程，同一文档版本 fan-out 到全部匹配项；diagnostics 按 server 分组返回，一个 server 的错误只写自己的 `error`，不抹掉其它 server 的结果。导航选 primary/type-checker 的规则仍是 TBD。
- `.lsp.json`/`lsp.json` 采用 OMP 风格 JSON schema：`servers` map 内的 `command`/`args`/`fileTypes`/`rootMarkers`/`languageId`/`disabled`，以及可选对象 `settings`/`initOptions`。`initOptions` 原样进入 initialize；`settings` 在 initialized 后通过 `workspace/didChangeConfiguration` 推送，并作为 `workspace/configuration` 请求的统一答案。两个 workspace 文件同时存在时只读 `.lsp.json`，二者不互相合并；只有它不存在时才读 `lsp.json`，且该文件就是完整配置，不与任何表合并。2026-10-30 起 OMP `defaults.json` 只作为 dsh 插件 Arcanist 的示例知识库（`packages/dsh-grimoire/src/arcanist/defaults.json`），在 open 与成功写入后 append 一次 `LSP CONFIG EXAMPLE — NOT APPLIED` 提示，由 `lsp.configHints`（默认 true）控制；weaved 从不读取它，见 §13 该日补充。提示的去重寿命按第二步 §7：`close`/`reopen` 不重置，但上下文被压缩后重新生效。
- LSP server 跑在 weaved；sigil 只代理。
- 服务上下文的来源：显式 `ws/<workspace>/...` 用该 workspace；`abs/...` 用 §3.2 的最深已 open 根；两者都没有就不存在 LSP 上下文（显式 `lsp` 调用报 `ws_unknown`，文件操作照常完成）。
- `read` 不触发 LSP，也不触发 didChange。
- `edit`/`write` 成功后按落盘顺序把同一文档版本 fan-out 到全部匹配 server，发送全量 didOpen/didChange 与 didSave；结果附 `lsp: [{ server, version }]` 回执数组。sigil 对每个回执最多内联等待 500ms，已到达的分组诊断直接附入文件结果；较慢的结果由同一任务后台等待并 append 给发起修改的 Agent。每个 server/version 只经一个通道交付一次；新版本排入后，旧等待以 `gone` + `data.reason: stale_lsp_version` 结束，旧 publishDiagnostics 不覆盖新快照。
- 显式 diagnostics 默认 `wait_ms: 1000`，等待指定或最新版本的所有匹配 server；结果按 server 分组，单 server 启动/等待失败只产生该项的结构化 `error`。空 diagnostics 是有效终态。文件工具的内联等待不超过 500ms，后台等待或 append 不继续阻塞文件工具，也不强制 followup。
- 插件配置 `lsp.formatOnWrite: true` 时，成功的 write/edit 在同一次文件变更临界区内执行一轮 formatting：先写入并同步原始版本，只询问声明顺序中第一个匹配且 advertised `documentFormattingProvider` 的 server；有合法 edits 就再次落盘并同步最终版本。`after` 与 LSP 回执始终对应最终版本；formatting 失败、超时或 edits 非法只报告 `format.status: failed`，保留已成功写入的内容，不把文件操作改判为失败。
- shell 命令改文件不经过 write/edit；v0 不做 Grimoire 主动重扫。运行中的 server 自身可能 watch 文件，这不等于 Grimoire 增加 fs watch。

## 7. MCP

- **weaved 维护所有本机 MCP**；本机（dsh 宿主、Arcanist 适配层与 sigil 插件）不允许 stdio MCP，也不允许配置。
- 启动时 disable 所有 `dsh-mcp-client-*` 行；检测到本地 MCP 配置时警告并忽略（TBD 是否直接报错）。
- workspace 配置认 `.mcp.json` / `mcp.json`；同时存在 → 报错，不合并；只有一个时读取该文件。每项必须有非空 `command`，`args` 默认为空数组，`env` 默认为空对象；不经 shell，子进程 cwd 为 workspace 根。
- 默认 open 不启动；`res mcp.start` 手动启动并完成 initialize，但不枚举工具；`res mcp.stop` / `mcp.restart` 显式停止或替换实例。健康实例上的重复 start、已停止实例上的 stop 都是幂等操作；restart 总是产生新实例。
- 不隐式 spawn：未启动服务上的 `mcp.list`、工具详情与 `call` 一律 `mcp_unavailable`，并提示先 `res mcp.start`；三种状态（配置可发现 / 描述已发现 / 服务可调用）与目录失效规则见 §3.6。idle 回收 TBD。
- `mcp.list` 枚举当前实例的全部 tools 分页；空目录是成功结果。`notifications/tools/list_changed` 把当前实例目录标为需要重新枚举；目录由 weaved 持有并绑定真实连接实例，sigil 不维护第二份 schema 缓存。
- 内部 `mcp.describe` 返回单个原生 Tool JSON，供通用 `res list <精确工具地址>` 使用；它不是新模型动作。当前实例未枚举或目录已失效时返回 `mcp_unavailable`，已枚举但精确名称不存在时返回 `path_invalid`。
- `res call <精确工具地址>` 的 `arguments` 是 JSON object，缺省为 `{}`；dsh 参数 schema 对其他类型返回既有 `INVALID_ARGS`，绕过模型 schema 的 wire 非 object 由 weaved 返回 `bad_frame`。RPC 与 `res` 数据结果直接保留上游 `CallToolResult` 的 `content`、`structuredContent`、`isError`、`_meta` 等字段，不包一层 `{ action, path, result }`；上游工具用 `isError: true` 报告执行失败仍是成功的 MCP 响应，协议、传输与进程失败才映射为 Grimoire 错误。调用不要求先读描述。
- 只支持 tools；resources/prompts TBD。
- MCP server 的 env/secret：只读节点本机环境；配置里的 env value 允许 `${VAR}` 展开，缺失变量使该 server 启动失败；command、args 不做变量展开，配置值不跨机传 secret。
- 客户端协议、stdio 传输与 tools 分页复用官方 Rust SDK `rmcp`；仓库只实现配置、workspace 生命周期、目录状态与 sigil/res 适配，不另写一套 MCP JSON-RPC client。

## 8. 传输与协议

### 8.1 入口

- 复用 dsh `ctx.webServer`：
  - `registerUpgrade({ path: '/sigil', handler })`；
  - 同进程、同端口、同 TLS 配置；
  - 注册返回 disposer，reload 时卸载。
- dsh 只提供 HTTP；HTTPS 用户自行反代。插件不管理证书。
- 只支持 web profile；没有 `ctx.webServer` 的 TUI/headless 不承诺。
- 反代必须支持 WebSocket upgrade：HTTP/1.1、`Upgrade`/`Connection`、长超时、关闭 buffering。

### 8.2 认证与握手

机器身份就是公钥；信任根是 dsh 配置里的信任数组，全程没有人类在场环节。

```yaml
- id: dsh-grimoire
  name: dsh-grimoire
  config:
    trusted:
      - name: win-box # 必填；模型可见地址别名，全局唯一，不参与签名但决定路由
        key: 'ed25519:<64 位小写十六进制公钥>' # weaved init 打印的完整公钥
```

- 每个 `config.trusted` 项就是 `{ name, key }` 两项，没有第三种形态：`name` 必填、非空、符合 §3.4 的资源名字符集，且**别名与公钥各自唯一**。
- 缺 `name`、空名、非法名、重复别名、重复公钥都是**插件配置错误**：在开始监听连接之前就拒绝，不选第一项、不自动补名字、不按数组顺序消歧。空 `trusted` 数组仍合法，只是没有任何节点能连上。
- 认证成功后，用匹配公钥那一项的 `name` 作为 registry 名字与 URI 名字（§3.1）。`hello.name` 只是节点自报名：与配置别名不同不构成认证失败，也不能改变路由。nonce、签名输入、wire 字段、协议版本都不变，**不新增 alias 字段**。
- 一个别名绑定哪把公钥由 dsh 配置单方面决定：另一个已受信任的 key 不能凭 `hello.name` 接管这个地址。
- 实际宿主配置使用 Cordis patch 的 `config.trusted`，不是独立的 TOML 文件。
- 公钥和私钥的文本形式都是 `ed25519:` + 64 位小写十六进制（32 字节）；信任数组保存完整公钥，不是截断的指纹。
- nonce 与签名使用标准 padded base64；签名输入是原始字节 `nonce || utf8(node_id) || utf8(protocol_version)`，没有分隔符或长度前缀。

```mermaid
sequenceDiagram
  participant W as weaved
  participant S as sigil
  W->>S: hello{protocol_version,node_id,name,pubkey,os,arch,shells,capabilities,agents_root}
  alt 公钥不在 trusted
    S-->>W: close 4001（日志打完整指纹）
  else 可信
    S-->>W: challenge{nonce}
    W->>S: auth{signature = sign(nonce || node_id || protocol_version)}
    S-->>W: welcome{node_id, protocol_version, heartbeat}
  end
```

- `hello.agents_root` 是节点上 agent 状态根的**绝对路径**，由平台定义（Unix `~/.agents`、Android 应用数据目录、iOS container、Windows `%USERPROFILE%\.agents`）；可选字段，缺席表示该平台没有可写文件系统，node 层规则与技能不存在。它不参与认证与路由，只用于寻址与保护面（`agents_root` 前缀加入节点的保护清单）。
- 私钥与 `node_id` 由 `weaved init` 生成，config 0600；重装 = 新密钥 = 新节点。
- 公钥不在数组 → 直接关闭；日志打出完整指纹，用户复制进配置即可（新增机器唯一的人工步骤）。
- 挑战签名只为证明持有私钥，成本一次往返。
- `hello.name` 只作节点自报名写进 meta 与日志；模型可见地址来自匹配公钥的 `trusted[].name`。上图除该语义外没有其他变化：帧外形、挑战与签名输入都保持现状。
- 同名保护与顶替：同一 `node_id` 再连 → 顶替旧连接（`4003`），这不算换机器，也不发身份替换通知。不同 `node_id` 试图占用一个**在线**别名 → 拒绝（`4007 name_conflict`），不静默改名；registry 层保留这条判定作为防御，不因配置层别名/公钥各自唯一而移除。
- **身份替换**：同一别名从旧 `node_id` 变为新 `node_id`（旧记录已知离线、新连接又通过该别名配置公钥的认证）时，按 §3.5 通知存活 Agent，并丢弃旧身份的 workspace/cache 认知；不承诺撤回已派发请求、不自动重放写操作。
- 连接状态 v0 只有 `trusted`；以后加人工/生物审计时增加 `pending`（建连但不接收任何 `request`），帧格式不变。
- 保留的风险：已控制的节点上，agent 可以部署 weaved 到未知机器并尝试连入，但公钥不在数组就进不来；用户若把该机器公钥加进数组，等于把它交给 agent 支配。

### 8.3 帧

| type                    | 方向           | 作用                    |
| ----------------------- | -------------- | ----------------------- |
| `hello` / `auth`        | weaved → sigil | 建连与认证              |
| `challenge` / `welcome` | sigil → weaved | 认证挑战与接受          |
| `request`               | sigil → weaved | 一次调用                |
| `response`              | weaved → sigil | 终态，成功或失败        |
| `event`                 | weaved → sigil | 同一 request 的流式分片 |
| `cancel`                | sigil → weaved | 取消，可重复收到        |

```json
{ "type": "request", "id": "01JB...", "method": "fs.read",
  "params": { "path": "/home/dev/proj/src/a.ts", "offset": 1, "limit": 200 },
  "agent": "agent-7f3", "session": "sess-2a1", "deadline_ms": 30000 }

{ "type": "event", "id": "01JB...", "stream": "stdout", "seq": 12, "data": "pnpm build\n" }

{ "type": "response", "id": "01JB...", "ok": true, "result": {} }
{ "type": "response", "id": "01JB...", "ok": false,
  "error": { "code": "path_invalid", "message": "...", "data": {} } }

{ "type": "cancel", "id": "01JB...", "reason": "cancelled" }
```

- `id` 由 sigil 生成（ULID），连接内唯一；weaved 不得自造。
- `deadline_ms` 是相对时长，不是绝对时间戳。
- `agent` / `session` 只作审计标签，weaved 不据此改变行为。
- `seq` 对普通 request 流是 `(id, stream)` 内单调递增。`fs.image` 固定 `stream: "image"`，`seq` 从 0 连续到 `chunks - 1`，恰好 `chunks` 条后跟一个 `response`，`lost` 缺省或为 false。`job.output` 不使用 request event：它的 `chunks[].seq` 是 job 内跨 stdout/stderr 的单一全局序号，用于 `from_seq` 续读（§8.9）。
- 文本流按 UTF-8，无法解码的字节替换并置 `lost: true`；二进制图片不经 UTF-8 解码，每个 `fs.image` event 的 `data` 是该片原始字节的标准 padded base64。
- `shell.start` 只返回 job id、workdir 与实际 shell 的 `resolved_as`，不在该 request id 上发送任何输出 `event`；后台输出只能通过 `job.output` 获取。
- 每个 request 只有一个 `response`；`cancel` 之后必须补一条 `cancelled` 的 response，不能静默。
- `cancel.reason` 是自由文本，本切片 sigil 只发 `timeout` 与 `cancelled`；重复或未知 `id` 的 `cancel` 不产生额外 response，也不关连接。
- 事件是同一 request 的非终态分片：sigil 本地已结算（超时/取消/断线）后到达的 `event` 与 `response` 一律丢弃，不做第二次结算。
- 未知 `type` 或坏 JSON → `4006 bad_frame` 并关连接，不做恢复尝试。
- 每连接在飞 request 上限 64，超出回 `overloaded`；事件发送队列有上限，weaved 合并 stdout 分片而不是无限堆。
- 心跳用 WebSocket ping：sigil 每 20s 主动 ping，weaved 自动 pong；45s 无 pong 视为掉线，未完成 request 以 `node_offline` 失败。两个数值可配。
- weaved 遇到传输错误、异常断开或服务端关停（`4005`）时自动重连；backoff 从 1s 增至最多 30s，带 jitter，认证进入 ready 后重置。`4001` / `4002` / `4003` / `4006` / `4007` 是终止性关闭，退出进程；尤其 `4003` 不得重连抢回顶替者。任何 request 都不排队重放。
- 关闭码：`4001` 未认证、`4002` 版本不兼容、`4003` 被顶替、`4004` 过载、`4005` 服务端关停、`4006` 帧非法、`4007` 名字冲突。
- 断线：未完成 request 直接失败（`node_offline`），不排队重放；write/edit 自动重试一律不做。
- 当前 `protocol_version` 为字符串 `"1"`，只在 hello 出现；路径 `/sigil` 精确匹配。`"1"` 相对 `"0"` 只增加 `request.grant_roots`；`"0"` 节点在握手即 `4002` 拒绝，不允许静默忽略调用方的授权范围。

### 8.4 weaved RPC 方法（v0）

```text
node.info  node.ping
fs.stat  fs.read  fs.readRange  fs.list  fs.write  fs.edit  fs.delete  fs.glob  fs.grep
fs.image
shell.run  shell.start
job.list  job.get  job.output  job.kill
workspace.open  workspace.close  workspace.reload  workspace.status  workspace.list
mcp.list  mcp.start  mcp.stop  mcp.restart  mcp.describe  mcp.call
lsp.start  lsp.stop  lsp.request
# 后期：device.*
```

- 用 `workspace.*` 而不是 `ws.*`，避免与 WebSocket 混读；URI 里仍是 `ws`。
- v0 实现 fs / shell / workspace / MCP；`lsp.*` 与 `device.*` 按里程碑推进。`fs.image`、`shell.start`、`job.*` 属于本轮目标契约，载荷见 §8.9。
- `job.*` 与 `fs.image` 是节点侧能力，也是模型侧 `replace` 工具的实现后端（§4.7、§4.8）；节点 RPC 存在仍不代表任意旧模型工具可用。
- 技能与规则没有专用方法：node/ws 两层就是 `fs.*` 与 `search.*`；global 层由插件走 storage domain，不产生 RPC（第二步 §5.12）。

### 8.5 M1 RPC 形状（契约已冻结，M1c 已实现）

方法名与载荷形状定义在 `crates/sigil-protocol/src/rpc.rs`，TypeScript 接口由生成器产出，两侧共享同一批 fixtures。下面只写 `request.params` 与 `response.result` 的载荷，帧外形见 §8.3。`fs.stat` / `fs.read` / `fs.write` / `fs.edit` / `shell.run` 均已完成端到端实现；§8.4 的其余方法仍不能凭接口或方法名存在推断节点支持。

通用约束：

- 除下面标注的两处外，字段一律 snake_case。
- M1 请求里的 `path` 是目标机绝对路径（端到端用 `abs/` 形态）；M2a 的 workspace-relative 扩展见 §8.6。结果里的 `path` 始终是 weaved 解析后的规范绝对路径，不做反向 `res://` 映射。
- 模型可见的目标始终是可复制的完整 `res://` 地址；展示层可以用 `resource: <本次请求的完整 URI>` 说明对应的资源地址，但那是 presentation 补充，不是 wire 字段，也不改变 observation key（§4.1）。
- `version` 是不透明字符串，只用于前置条件回传；sigil 不解析、不比较、不排序。
- `deadline_ms` 是相对时长；sigil 到期即本地以 `timeout` 结算并发送一次 `cancel`，weaved 独立执行同一期限。
- 每个 request 只有一个终态帧；本地已结算后的 `event`/`response` 丢弃。
- `event.seq` 在 `(id, stream)` 内单调递增；`lost: true` 表示该流有被丢弃或无法解码的字节。`fs.image` 的 `stream` 固定为 `image` 且 `lost` 恒为 false；`job.output` 的序号不是 request event，见 §8.9。
- `job.output` 的 `chunks[].seq` 是 job 内跨 stdout/stderr 的单一全局序号；`next_seq` 是下一次续读的游标，空窗口时等于本次 `from_seq`（被队首截断时以队首为准）。
- 请求可携带 `grant_root`：该请求被判定时使用的 canonical 根，由 weaved 在注册 workspace 时给出。它只供 weaved 做包含性复核，不改变 `path` 的语义，也不让 sigil 拿它做路径判定（第二步 §3.4）。
- 保护面（`.mcp.json`、`.lsp.json`、weaved 节点配置、dsh 信任数组、`AGENTS.md`、`.agents/**`）上的 `fs.write` / `fs.edit` / `fs.delete` 是**请求**：插件生成预览与承诺、走 dsh 审批缝，只有 `allowed-once` 之后才落盘，申请方不重放（第二步 §4.3、§4.4）。`approval` 是插件签发的可选字段，只携带请求 id：weaved 无法验证人是否批准，**授权边界在插件**；它只跳过保护面拒绝，grant roots 与 `deny_roots` 仍要复核；缺失时保护目标一律拒绝（`path_denied` + `data.reason: "protected_config"`）；空串、超过 128 字符或含 NUL 的非法值是 `path_invalid` + `data.reason: illegal_on_target`；结果用 `approved_by` 原样回显请求 id，未携带时该字段缺席。

`fs.stat`

```json
params { "path": "/home/dev/proj/src/a.ts" }
result { "path": "/home/dev/proj/src/a.ts", "kind": "file", "size": 42,
         "version": "v1", "mtime_ms": 1761800000000 }
```

`kind` 是 `file | directory | other`；`size` 是非负整数，目录为 0；`mtime_ms` 可省略。

`fs.read`

```json
params { "path": "/home/dev/proj/src/a.ts", "selectorFallback": ":10-20", "offset": 10, "limit": 11 }
result { "path": "/home/dev/proj/src/a.ts", "offset": 10,
         "lines": [{ "number": 10, "text": "const answer = 42" }],
         "totalLines": 120, "version": "v1", "resolved_as": "lines" }
```

`offset` 从 1 开始且 ≥ 1；`limit` 为正整数。`selectorFallback` 只携带原始 `:...` 尾段：weaved 先按字面路径解析，仅在字面路径 ENOENT 时才用尾段回退，因此 `resolved_as` 是 `literal | lines`。请求里的 `offset` / `limit` 始终是调用方原始窗口，sigil 不用 selector 改写；只有 fallback 成立时，weaved 才应用 selector 自身的窗口。这两个字段的 camelCase（`selectorFallback`、`totalLines`）是刻意保留 dsh 原生 read 的拼写。

`fs.write`

```json
params { "path": "/tmp/new.txt", "content": "hello\n",
         "precondition": { "kind": "version", "version": "v1" } }
result { "path": "/tmp/new.txt", "operation": "created", "version": "v1",
         "before": null, "after": "hello\n" }
```

`precondition` 可省略，或 `{ "kind": "absent" }`、`{ "kind": "version", "version": "v1" }`。条件不满足时返回失败 response 且不写入：`absent` 遇到已存在目标是 `precondition_failed` + `data.reason: already_exists`；version 不匹配或目标已消失是 `precondition_failed` + `stale_version`。写入是整文件替换（不是追加），`content` 必填。`operation` 是 `created | updated`；`before` 在创建文件时是 JSON `null`，不是省略字段。

写与编辑在 weaved 内串行执行“解析 → 检查 precondition → 同目录临时文件 → 再检查 → atomic rename”，跟随 symlink 并保留被替换文件 mode；内容不做 CRLF/末尾换行转换。目标不是 UTF-8 时拒绝写入，避免返回有损 `before`。原子性保证读者看到旧文件或新文件；外部进程不受 weaved 锁约束，version recheck 不是跨系统 compare-and-swap。

`fs.edit`

```json
params { "path": "/home/dev/proj/src/a.ts", "old_string": "42", "new_string": "43",
         "replace_all": false, "precondition": { "kind": "version", "version": "v1" } }
result { "path": "/home/dev/proj/src/a.ts", "version": "v2", "replacements": 1,
         "before": "42", "after": "43" }
```

`before` / `after` 是整文件内容，不是差异；`replace_all: false` 时 `old_string` 必须唯一命中。零命中是 `edit_no_match`，多处命中但未指定 `replace_all: true` 是 `edit_ambiguous`；空 `old_string` 或新旧字符串相同是 `bad_frame`。所有匹配均为字面、字节保真，不做换行归一化。

`fs.delete`（2026-11-05 新增，不属于 M1c 已实现集合）

```json
params { "path": "/home/dev/proj/build", "recursive": true }
result { "path": "/home/dev/proj/build",
         "deleted": [{ "path": "/home/dev/proj/build/out.o", "kind": "file", "bytes": 42 }],
         "count": 1, "failed": [] }
```

`kind` 是 `file | dir | link`；**符号链接删除链接本身，绝不跟随**。非空目录未带 `recursive: true` 是 `path_invalid` + `data.reason: not_empty`；目标不存在是 `not_found`；递归成员超过节点上限是 `too_many_entries`。删除前先枚举，`count` 是实际删除条目数（等于 `deleted.length`），不是枚举规模；`failed[]` 是 `{ path, reason }`，`reason` 是该条目或 OS 步骤的自由文本，与 `deleted[]` 同时如实返回，部分失败不谎报整体成功。递归成员里出现保护目标时，整次调用在删除任何东西之前被拒，不降级成逐条失败。删除没有 `version`、没有前置条件，也不产生 observation 版本。M2a 之后与其它 fs 方法一样接受可选 `workspace`；可选 `approval` 见上。

`shell.run`

```json
params { "command": "pnpm build",
         "workdir": "/home/dev/proj", "timeout_ms": 120000 }
result { "exit_code": 0, "stdout": "done\n", "stderr": "",
         "stdout_lost": false, "stderr_lost": false, "resolved_as": "bash" }
```

`shell` 是可选的 `bash | pwsh`；省略时节点按 OS 解析（Windows → `pwsh`，其余 → `bash`），显式值优先。解析后的家族必须在 `hello.shells` 中 `available`，否则 `shell_unavailable`；`resolved_as` 回传实际家族。`workdir` 必填，不默认继承；`timeout_ms` 是命令自身预算；`exit_code` 为 `null` 时由 `signal` 说明结束信号；`*_lost` 表示该流有缓冲被丢弃。

路径与 workspace：M1 端到端只用 `abs/`；`ws/` 形态要求目标 workspace 已注册，`workspace.open` 仍在 M2，所以本切片不解析 `ws/`，也不假设节点上存在 workspace。§3.2 的双路径与 `abs/` 最深根关联属于 M2 目标契约，不在 M1 的实现范围内。

### 8.6 M2a workspace RPC（已实现）

M2a 给 `fs.stat` / `fs.read` / `fs.write` / `fs.edit` 参数和 `shell.run` 参数增加可选 `workspace`。字段缺省时，M1 payload 逐字不变；字段存在时，`path` / `workdir` 是该 workspace 根下的目标机相对路径，不再按绝对路径解释：

```json
params { "path": "src/a.ts", "workspace": "proj", "offset": 1, "limit": 20 }
result { "path": "/home/dev/proj/src/a.ts", "offset": 1,
         "lines": [], "totalLines": 0, "version": "v1",
         "resolved_as": "literal", "workspace": "proj" }
```

- sigil 与 weaved 都拒绝空路径、NUL、绝对路径头和任何 `..` 段；weaved 把相对路径 join 到已注册根后，沿用原有 canonicalize、`deny_roots` 与文件/shell 检查。
- `fs.stat` / `fs.read` / `fs.write` / `fs.edit` 的 result 增加可选 `workspace`：显式 `ws/` 调用回传该名称；`abs/` 调用按 §3.2 的最深已 open 根关联。`result.path` 始终是 native 绝对路径。`shell.run` result 形状不变。
- 关联不自动注册 workspace，不改写 observation key，也不把显式 `ws/` 切换成更深的嵌套 workspace。weaved 用与 result 相同的 display-path 表示做关联比较，避免 Windows canonical verbatim 前缀使比较失效。

Workspace 载荷：

```json
WorkspaceService { "server": "tsgo", "status": "stopped" }
WorkspaceInfo {
  "name": "proj", "path": "/home/dev/proj", "status": "stopped",
  "lsp": [WorkspaceService], "mcp": [WorkspaceService]
}

workspace.open
params { "path": "/home/dev/proj", "name": "proj" }
result WorkspaceInfo

workspace.close | workspace.reload | workspace.status
params { "name": "proj" }
result WorkspaceInfo

workspace.list
params {}
result { "workspaces": [WorkspaceInfo] }
```

- `open.name` 可省略，默认 canonical 根的 basename；workspace 名复用资源名字母表，但不得是 `.` / `..`。同名校验 `ws_name_taken`，同一 canonical 根再次注册是 `ws_path_taken`，不是幂等描述；冲突 data 带现有项和两个稳定建议名。
- 注册表只在 weaved 进程内：连接断开/重连保留，进程重启清空。`close` 删除名称与根注册，之后的显式 `ws/` 调用报 `ws_unknown`；同一文件的 `abs/` 访问仍可继续。
- `open` / `reload` 只读取配置并列出 server 名称，绝不执行配置中的 `command`、连接 `url` 或启动 LSP/MCP；M2a 的 workspace/service 状态因此都是 `stopped`。`hello.capabilities` 增加 `workspace`。
- LSP 配置按 `.lsp.json` → `lsp.json` 取第一个存在的文件；MCP 认 `.mcp.json` / `mcp.json`，同时存在报 `upstream_error` + `data.reason: config_invalid`。配置非法时 open 不留下注册，reload 保留旧配置。
- reload 先完整解析新配置再替换，并用注册代际防止 close/reopen（即使同根）后的旧 reload 覆盖新 workspace。list 按名称排序，空集合是成功结果。

### 8.7 M3a 单节点搜索 RPC

`hello.capabilities` 增加 `search`。单节点工具直接调用以下两个方法；跨节点 `res search` 复用同一 payload，但不在 M3a 范围内。

```json
search.glob
params { "path": "src", "pattern": "**/*.ts", "workspace": "proj",
         "max_results": 50 }
result { "path": "/home/dev/proj/src",
         "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
         "truncated": false, "workspace": "proj" }

search.grep
params { "path": "src", "pattern": "TODO|FIXME", "include": "**/*.ts",
         "workspace": "proj", "max_results": 50, "ignore_case": true }
result { "path": "/home/dev/proj/src",
         "matches": [{ "path": "/home/dev/proj/src/a.ts", "line": 8,
                       "text": "// TODO: tighten this" }],
         "truncated": false, "workspace": "proj" }
```

- `path` / `workspace` 与 M2a 相同；glob 根必须是目录，grep 根可以是文件或目录。result.path 是 canonical 根或文件，match.path 是目标机绝对路径。
- glob pattern 匹配 root-relative `/` 路径，支持 `**`；不含 `/` 时匹配任意深度 basename（`*.rs` 等价 `**/*.rs`）。拒绝空 pattern、绝对 pattern、NUL 与 `..` 段。grep 使用逐行正则，可选 `include` 按同一相对 glob 规则过滤文件，`ignore_case` 缺省 false；非法 glob/regex/include 与不在 `1..=1000` 的 `max_results` 都是 `bad_frame`。
- 两种搜索默认跳过 hidden/ignored，不跟随 symlink；canonical 根下被 `deny_roots` 排除的子树也跳过。grep 跳过 NUL 或非 UTF-8 二进制，CRLF 的返回 text 不含 CR。
- 结果按 path、line 稳定排序。达到 `max_results` 立即早停并令 `truncated: true`，不遍历完后才截断；取消传播到遍历，deadline 与既有请求语义相同。
- `read`/搜索都不自动注册 workspace，也不启动 LSP/MCP。远程 `glob` / `grep` 在每 Agent scope 先遮蔽宿主同名工具再注册；安装失败仍保持遮蔽，不得回退宿主。单节点 `path` 含通配时返回 `scope_invalid`，提示使用后续 `res search`。

### 8.8 M2b LSP diagnostics 与 format-on-write RPC

`hello.capabilities` 增加 `lsp`。显式 `lsp` 工具只新增 diagnostics action，不把所有未来 LSP action 提前暴露成线协议；format-on-write 复用 `fs.write` / `fs.edit` 的可选字段。

```json
lsp.diagnostics
params { "path": "src/main.rs", "workspace": "proj",
         "server": "rust-analyzer", "version": 3, "wait_ms": 1000 }
result { "workspace": "proj", "path": "/home/dev/proj/src/main.rs",
         "version": 3,
         "servers": [{ "server": "rust-analyzer",
                       "diagnostics": [{ "range": { "start": { "line": 4, "character": 2 },
                                                    "end": { "line": 4, "character": 8 } },
                                         "severity": 1, "message": "..." }] }] }
```

- `path` / `workspace` 与 `fs.write` 相同：显式 workspace 时 path 相对，否则 path 是目标机绝对路径并由 weaved 关联最深 open 根；result 回解析后的 workspace 名和绝对路径。未关联是 `ws_unknown`，没有任何匹配 server 是顶层 `lsp_unavailable`。
- `server` / `version` 可省略：显式工具查询省略 server 时 fan-out 到全部匹配项，并等待同一最新文档版本；write/edit 后的后台查询携带回执中的精确 server/version。`wait_ms` 缺省 1000，只限制诊断等待，不替代 request 自身的相对 deadline。
- 每个 `servers[]` 项的 `diagnostics` 原样保留该 server 的 `publishDiagnostics` 对象数组，不把 LSP 的 0-based 行列换成文件工具的行号。单 server 启动、退出或等待失败时，该项 `diagnostics: []` 并携带现有 `{ code, message, data? }` 形状的 `error`；其它 server 的成功项不受影响。
- 成功的 `fs.write` / `fs.edit` 把同一版本排入所有匹配 server 后增加可选 `lsp: [{ "server": "rust-analyzer", "version": 3 }]`；没有匹配或未排入则省略。该回执不是文件 precondition version，也不是诊断已经到达的保证。
- 文档 version 按 workspace + path 单调递增，同一版本 fan-out 到该次所有匹配 server。新同步使旧等待以 `gone` + `data.reason: stale_lsp_version` 结束；server 异常退出只写该 server 项的 `error`，后续匹配操作可重新懒启动。空 diagnostics 必须正常返回，不能以超时代替。
- `fs.write` / `fs.edit` 参数另有可选 `format: true`，由插件配置 `lsp.formatOnWrite` 控制；缺省不格式化。weaved 在同一次文件变更临界区内先写入并同步原始版本，再选择声明顺序中第一个匹配且支持 formatting 的 server；其 edits 改变内容时再次落盘并同步，结果的 `after`、文件 `version` 与 `lsp` 回执都对应最终版本。
- 请求过 formatting 且选中 server 时，write/edit result 增加 `format: { server, status, error? }`，其中 `status` 为 `formatted | unchanged | failed`。没有可用 formatter 时省略 `format`；server 错误、超时、重叠/反向/越界 edits 或 snippet edit 都保留已成功写入的内容并报告 `failed`，不撤销文件操作。FormattingOptions 依次取 workspace 内最近的 `.editorconfig`、文件已有缩进、默认 2 spaces；`trimTrailingWhitespace` / `insertFinalNewline` / `trimFinalNewlines` 固定为 true。

### 8.9 后台任务与图片 RPC

`hello.capabilities` 增加 `image` 与 `job`：前者表示 `fs.image` 的字节流，后者表示 `shell.start` 与 `job.*` 的 job table。方法名与载荷定义在 `crates/sigil-protocol/src/rpc.rs`，TypeScript 只从生成器导入，不手写镜像类型。方法串为 `shell.start` / `job.list` / `job.get` / `job.output` / `job.kill` / `fs.image`。

```json
shell.start
params { "command": "pnpm dev", "workdir": "/home/dev/proj",
         "workspace": "proj" }
result { "job_id": "bash-0123456789abcdef", "workdir": "/home/dev/proj",
         "resolved_as": "bash" }

JobInfo {
  "id": "bash-0123456789abcdef", "kind": "bash", "label": "pnpm dev",
  "status": "running",
  "started_at": 1761800000000
}

job.list
params {}
result { "jobs": [JobInfo] }

job.get
params { "job_id": "bash-0123456789abcdef" }
result JobInfo

job.output
params { "job_id": "bash-0123456789abcdef", "from_seq": 42,
         "limit_bytes": 65536, "wait_ms": 30000 }
result { "job": JobInfo,
         "chunks": [{ "seq": 42, "channel": "stdout", "text": "ready\n" }],
         "next_seq": 43, "lossy": false }

job.kill
params { "job_id": "bash-0123456789abcdef", "reason": "no longer needed" }
result { "outcome": "cancellation-requested", "job": JobInfo }
```

- **线协议一律使用原始 id**：`shell.start.result.job_id`、`JobInfo.id`、`job.get/output/kill.params.job_id` 都是 `bash-`/`pwsh-` 加 16 位小写十六进制。模型工具层把 `JobInfo.id` 映射为 `<node-alias>:<id>` 公共形式，并在调用 RPC 前剥掉别名；`shell.start` 的工具结果同理返回 `jobId: "<alias>:<id>"`。别名来自 §3.1 的 `trusted[].name`，不是 `node_id`。
- `ShellStartParams` 只有可选 `shell`、`command`、`workdir` 与可选 `workspace`；没有 `timeout_ms`。`shell` 省略时按节点 OS 解析，解析后的家族必须在 `hello.shells` 中 `available`；`workdir` / `workspace` 解析与 `shell.run` 相同。`job_id` 由 weaved 生成，形如 `bash-` 或 `pwsh-` 加 16 位小写十六进制；`result.workdir` 是 canonical 绝对路径，`result.resolved_as` 是实际 shell 家族。
- `JobInfo.kind` 是 `bash | pwsh`；`label` 是调用方给出的命令文本，weaved 不重写它，也不参与查询、匹配或取消；`detail` 可省略或为 `null`，可能是运行进度或结束原因，是自由文本。`started_at` / `finished_at` 是 Unix epoch 毫秒，未结束时可省略 `finished_at`；TypeScript 工具把它映射为 dsh 原生的 `startedAt` / `finishedAt`。两者来自 wall clock，系统时钟回拨后允许 `finished_at < started_at`；接收端分别校验整数域并原样保留，不把时间先后关系当作协议不变量。
- 状态取值固定为 `running | stopping | completed | killed | failed`。自然 `exit 0` → `completed`；非零退出、spawn 失败或运行异常 → `failed`；`job.kill` 请求后先 `stopping`，进程组回收完成才进入 `killed`。组长已退出但管道尚未 drain 完也保持 `stopping`。
- `job.list` 在单节点上按 `started_at` 升序返回原始 id 快照。模型工具 `job_list` 只向当前在线节点 fan-out，为每项加上 `<alias>:` 并输出公共 id，按 `startedAt`、再按公共 `id` 稳定排序；离线节点直接跳过，任一在线节点报错则整个 `job_list` 失败，不做部分成功聚合。`job_list` 是每个在线节点上的完整快照，不提供增量游标。
- 含 `JobInfo` 的成功响应在 WebSocket 上的序列化大小不得超过 `MAX_FRAME_BYTES = 2 * 1024 * 1024 + 64 * 1024`（2 MiB + 64 KiB；另需容纳 shell 两路各 1 MiB tail 与 envelope）。weaved 在发送前检查；超限时丢弃原成功响应，改发同一 request id 的 `overloaded`，`data.reason: response_too_large`、`data.max_bytes: 2162688`，连接保持可用。不得为通过限制而截断 `label` / `detail`，也不把 `job.list` 偷换成分页或部分快照；`job.get` / `job.output` / `job.kill` 同样受此保护。
- 模型工具 `job_output` / `job_kill`（内部可调用 `job.get` 等 RPC）先解析公共 id 的 `<alias>:` 前缀：缺前缀、空别名或空原始 id 是 `bad_frame`；别名未注册是 `node_unknown`；别名当前离线是 `node_offline`；别名在线但 weaved 不持有该原始 id 是 `gone` + `data.reason: job_unknown`。dsh 进程重启不影响这套解析，也不需要内存路由表。身份替换后别名指向新 `node_id`，旧 job 原始 id 属于旧进程，会得到 `gone`。
- `job.output` 的 `from_seq` 缺省 0；`limit_bytes` 缺省 65536，允许 16384..262144，越界是 `bad_frame`；`wait_ms` 缺省 0（不等待），允许 0..600000，超过上限是 `bad_frame`（模型工具层会把更大的 `timeout_ms` 夹到 600000 再下发）。等待语义是“最多等 job 进入终态，超时返回当前已保留的输出”，超时**不杀 job**。常量名为 `JOB_OUTPUT_MIN_BYTES` / `JOB_OUTPUT_DEFAULT_BYTES` / `JOB_OUTPUT_MAX_BYTES` / `JOB_OUTPUT_MAX_WAIT_MS` / `JOB_OUTPUT_CACHE_BYTES` / `MAX_RETAINED_JOBS`。
- 输出缓存每 job 合计 1 MiB，超出时丢最旧块并令 `lossy: true`；该标记一旦置位就保持，之后即使追平也仍报告 true。`from_seq` 早于当前队首时从队首返回并置 `lossy: true`；`from_seq` 超过 `next_seq` 是 `bad_frame` + `data.reason: cursor_ahead`。单次 `result` 最多 256 KiB，内部 pump 的块不超过 16 KiB；`limit_bytes` 限制本次返回的 UTF-8 text 字节总量，放不下的块留到下一次。
- 所有 chunk 共用一条跨 stdout/stderr 的全局序号，`channel` 只标记来源；`seq` 按到达顺序递增，不按字节偏移。非法 UTF-8 用替换字符呈现并令 `lossy: true`。`next_seq` 指向下一个未返回块；空窗口且无丢块时等于本次 `from_seq`。
- `job.kill` 对 `running` 杀进程组并返回 `cancellation-requested`；对 `stopping` 重复 kill 仍是 `cancellation-requested`；对 `completed | killed | failed` 返回 `already-finished`。`reason` 是自由文本，只用于日志/审计。返回的 `job` 是调用到达时的快照，可能仍是 `stopping`；`killed` 与 `detail`（`killed: <reason>` 或 `killed by request`）在下一次 `job.get` / `job.list` / `job.output` 中可见。
- 容量与生命周期：NodeBackend 进程内最多保留 64 个 job；新 job 需要容量时淘汰最老的终态 job，若全部是 `running`/`stopping` 则回 `overloaded` + `data.reason: job_capacity`。dsh 断线或进程重启不结束 job；公共 id 的 `<alias>:` 前缀让新进程仍能解析到节点，不依赖内存路由表。weaved 重启后旧原始 id 消失，查询返回 `gone` + `data.reason: job_unknown`。job 完成不产生 append、followup 或任何 resource 通知。
- `fs.image`：

```json
params { "path": "/home/dev/proj/assets/logo.png", "workspace": "proj" }
result { "path": "/home/dev/proj/assets/logo.png", "media_type": "image/png",
         "bytes": 532480, "chunks": 3, "version": "v7", "workspace": "proj" }

event  { "type": "event", "id": "01JB...", "stream": "image",
         "seq": 0, "lost": false, "data": "<padded base64 of first 262144 bytes>" }
```

- `media_type` 只能是 `image/png | image/jpeg | image/webp | image/gif`；`MAX_IMAGE_BYTES = 8 * 1024 * 1024`，`IMAGE_CHUNK_BYTES = 256 * 1024`，`chunks = ceil(bytes / IMAGE_CHUNK_BYTES)`，两个常量由协议层导出给 TypeScript。节点读取本身也以 `MAX_IMAGE_BYTES + 1` 为硬上限：多读的一字节只用于识别超限，绝不进入响应；不能在初次 stat 后无界读到 EOF。
- 扩展名策略严格复刻 dsh：`png`/`jpg`/`jpeg`/`webp`/`gif` 按扩展名声明并校验内容；存在其它扩展名直接拒绝；无扩展名按魔数判断；声明与内容不匹配也拒绝。`fs.image` 原样传输整文件字节，节点不缩放、不转码；attachment store 可以按部署的尺寸/像素上限下采样，并通过 `originalDimensions` 报告原尺寸。`bytes` 必须等于实际文件长度，`version` 沿用 `fs.stat` 的不透明版本。
- 每片是该片原始字节独立的标准 padded base64；`stream` 恒为 `image`，`seq` 从 0 连续，恰好 `chunks` 条后发送成功 `response`，每条 event 的 `lost` 缺省或为 false。非最后一片必须恰好 `IMAGE_CHUNK_BYTES`，最后一片必须是余数；客户端同时验证 `chunks = ceil(bytes / IMAGE_CHUNK_BYTES)`，不得接受任意微型分片。若读取失败，已发出的分片作废，最终仍只有一个失败 `response`；客户端丢弃已累积的分片。
- 插件的交付上限是 `min(MAX_IMAGE_BYTES, maxImageBytes, maxMessageImageBytes)`（部署未声明的后两项不收紧）。超过该有效上限时停止累积图片字节，最终不保存 attachment、不 emit `fs/observed`，以 `path_invalid` + `illegal_on_target` / `image_too_large` 拒绝；节点违反 8 MiB 协议上限仍按线协议错误处理。
- 读前、读后各 stat 一次；文件变化返回 `upstream_error` + `data.reason: file_changed`。路径缺失、权限、`deny_roots`、workspace 解析错误沿用 `fs.read` 的既有语义。
- 图片类型/大小失败复用 `path_invalid` + `data.reason: illegal_on_target`，`data.detail` 取值：`empty`、`unsupported_image_type`、`not_an_image`、`image_type_mismatch`、`image_too_large`、`not_a_regular_file`。不新增图片专用错误码。
- `fs.image` 是普通 `fs` 家族方法：不启动 LSP/MCP、不触发文本 selector、不写节点磁盘。

## 9. weaved

### 9.1 配置路径

| 身份                       | 默认                                                                         |
| -------------------------- | ---------------------------------------------------------------------------- |
| 普通用户 Linux/macOS       | `$XDG_CONFIG_HOME/weaved/config.toml`（默认 `~/.config/weaved/config.toml`） |
| root Linux                 | `/etc/weaved/config.toml`                                                    |
| Windows 用户/Administrator | `%APPDATA%\weaved\config.toml`                                               |
| Windows 服务（SYSTEM 等）  | `%ProgramData%\weaved\config.toml`                                           |
| systemd system unit        | `--config /etc/weaved/config.toml`                                           |
| systemd user unit          | 默认                                                                         |

优先级：

```text
--config > WEAVED_CONFIG > 平台默认
```

### 9.1.1 配置、身份与状态（目标契约）

配置是可被只读挂载的**声明**；身份与运行期状态是 weaved 自己写的东西。两者分开，容器部署才成立（ConfigMap 只读，Secret 不可写）。

| 内容                                                                                                  | 位置                                   | 谁写                     |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------ |
| 配置（`name`、`sigil`、`deny_roots`、`[sandbox]`、`[shells]`、`[environment]`、`[mcp]`、`[protect]`） | `weaved.toml`，按 §9.1 解析            | operator                 |
| 身份（`node_id`、公私钥）                                                                             | `<state-dir>/identity.toml`，权限 0600 | `weaved init` / 首次运行 |
| 运行期状态                                                                                            | `<state-dir>/`                         | weaved                   |

`<state-dir>` 解析：`--state-dir` > `WEAVED_STATE_DIR` > 平台默认（Linux/macOS `$XDG_STATE_HOME/weaved` 或 `~/.local/state/weaved`；Windows `%LOCALAPPDATA%\weaved`）。容器推荐显式挂载 volume/PVC；`emptyDir` 每次重启换身份，必须由部署者显式接受。

规则：

- 配置只读也必须能启动；配置里不再写私钥。
- 旧配置里的 `private_key` / `node_id` 作为兼容输入读取，首次启动迁移到 state dir 并输出一次性告警；不静默复制、不覆盖已有 identity。
- 保护面（第三步 §2）必须同时覆盖 `<state-dir>`：私钥可写等于身份可换。该保护与清单其余各项同属一个开关：节点配置 `[protect] enforce = false` 一并关掉它（第二步 §4.7）。
- `weaved init` 只写 state dir，不写 `weaved.toml`；在不可写的配置路径上必须报错，而不是部分成功。

### 9.2 init

```sh
weaved init --sigil wss://dsh.example.com/sigil --name win-box
weaved init --config /etc/weaved/config.toml --sigil ... --name ...
```

- 生成 Ed25519 密钥对与 `node_id`，写入 config（0600）；私钥不出本机。
- 结束时打印完整公钥（`ed25519:` + 64 位小写十六进制），并给出可直接合并进 dsh Cordis patch 的 `config.trusted` YAML 项。`name` 是节点自报名，只用于日志、meta 和生成信任项时的**建议别名**；dsh 用户可以在配置里改成别的别名，模型可见地址以配置为准（§3.1、§8.2）。
- 创建父目录；默认不覆盖，`--force` 覆盖——覆盖即换密钥，等于新节点。
- 不传 `--name` 用 hostname。
- `weaved status` 本地查看连接状态与自身指纹。

### 9.3 服务

- v0 文档给 systemd unit 模板；Windows 只给 `sc.exe` 示例，不做 `weaved service install`。
- 配置变更后需要重启（无 watch）。

### 9.4 内置 Agent 文档

- `res://docs` 由插件随版本内置，是 `read` 的内置只读分支（§4.1）；不依赖节点在线，也不映射宿主磁盘路径。内容面向 Agent：各功能如何使用、常见操作的工具调用示例、错误与限制，不是人类部署手册。
- 只做英文：读者是模型，不做多语言，路径里没有语言段（**不是** `res://docs/zh/...`）。版本与 sigil 同版本，不单独加版本路径。
- 维护源是仓库根 `docs/**/*.md`，设计/计划文档放在 `plan/`，不作为资源发布。构建时由 TypeScript 宏递归发现 Markdown，经 `unplugin-macros` + esbuild 内联为 JS 字符串；运行时没有文档清单注册表，也不读取 `fs`。新增页面只需新增 Markdown。
- 相对路径去掉 `.md` 后映射为 `res://docs/<path>`；根 `index.md` 同时映射为 `res://docs` 与 `res://docs/index`。根索引列出当前页面和推荐阅读顺序，因此发现不依赖 `res list`。首批页面为：

```text
res://docs/nodes
res://docs/workspaces
res://docs/files
res://docs/shell
res://docs/jobs
res://docs/search
```

- 根索引分开列出**永久排除**的宿主内置（`bash`、`pwsh`、`working_directory`、`str_replace_editor`、`read_image`）与当前临时不可用的宿主内置及各自替代做法（§4.0 的状态表是唯一来源）；`bash`/`pwsh` 的替代是单一 `shell` 工具的可选家族参数，`read_image` 的替代是 `read ...:img`。图片不再有独立工具，因此 `read_image` 不出现在“不可用”清单，只在工具面与 `res://docs/files` 中按 `read ...:img` 说明；已转 `replace` 的 `job_*` 只在 `res://docs/shell` / `res://docs/jobs` 中说明。策略状态变化只改索引页，不新增页面。
- `read` 对 docs 复用 `file_path` / `offset` / `limit` 与行号窗口；返回路径是请求的 `res://docs` URI，不携带文件系统特有的 `version` / `resolved_as` / `workspace`，也不使用文件 selector。
- 读取不解析 node、不建立连接、不调用 `fs.read`，所以零在线节点也可读，且不产生 `fs/observed`；不新增 `res read` 动作，也不改 `res` 的动作枚举，`res list` / `res status` / `res call` 都不适用于 docs。
- 未知文档项、或把 docs 当 `write`/`edit`/`delete`/`read ...:img` 目标，都由插件返回 `path_invalid`（§10）。面向 Agent 的文档全部命令化；不要“点下一步”。

## 10. 错误模型（v0 冻结）

`code` 是稳定标识，永不复用；加码向后兼容，`message` 允许改、不允许被解析。

| 产生方         | code                  | 语义                                                                                                                                                                           |
| -------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| sigil          | `node_unknown`        | 名称/UUID 从未出现                                                                                                                                                             |
| sigil          | `node_offline`        | 已知节点当前未连接                                                                                                                                                             |
| sigil          | `node_degraded`       | 已连接但能力不完整                                                                                                                                                             |
| sigil          | `unauthorized`        | 公钥不在信任数组，或签名不通过                                                                                                                                                 |
| sigil          | `name_conflict`       | 不同 `node_id` 占用在线节点已用的 name                                                                                                                                         |
| weaved         | `ws_unknown`          | workspace 不存在                                                                                                                                                               |
| weaved         | `ws_name_taken`       | 同 node 下重名                                                                                                                                                                 |
| weaved         | `ws_path_taken`       | 同一 path 已用别的 name 注册                                                                                                                                                   |
| sigil          | `target_required`     | shell 缺 workdir                                                                                                                                                               |
| sigil          | `scope_invalid`       | scope 语法非法（通配位置不对、`abs` 通配）                                                                                                                                     |
| sigil          | `scope_too_broad`     | 展开超出机器数预算                                                                                                                                                             |
| sigil          | `scope_empty`         | scope 匹配不到任何根                                                                                                                                                           |
| sigil          | `grant_denied`        | 目标不在调用方 grant 内；`data` 带被拒的 node/路径前缀与 grant 摘要。与 `path_denied` 同时命中时先报本码；与 `scope_*`（`res search` 的名字 glob，见 §4.3）无关（第二步 §3.6） |
| sigil          | `timeout`             | 调用超时                                                                                                                                                                       |
| sigil          | `cancelled`           | 客户端取消                                                                                                                                                                     |
| sigil          | `version_mismatch`    | 协议版本不兼容                                                                                                                                                                 |
| sigil / weaved | `bad_frame`           | 帧非法，或 `from_seq` 超过 `next_seq`（`data.reason: cursor_ahead`）                                                                                                           |
| sigil / weaved | `overloaded`          | 在飞请求超限；或 64 个 retained job 全为 `running`/`stopping`，无法再接纳新 job                                                                                                |
| weaved         | `ws_not_started`      | workspace 未 start                                                                                                                                                             |
| weaved         | `path_invalid`        | 路径非法/越界/不存在；`data.reason` 区分 `not_found`、`escapes_workspace`、`illegal_on_target`，以及 `fs.delete` 的 `not_empty`、`too_many_entries`                            |
| weaved         | `path_denied`         | 命中 `deny_roots`，或保护目标缺少插件签发的 `approval`（`data.reason: "protected_config"`，沿用既有 message/hint，不是独立错误码）                                             |
| dsh plugin     | `reason_required`     | 保护面目标缺少 `reason`；不产生预览、不进审批、不落盘。保护面判定来自节点返回的 `protected_config`，插件不保留清单副本                                                         |
| dsh plugin     | `approval_pending`    | 保护面请求已进入审批队列；`data` 带幂等请求 id，操作尚未执行（`allowed-once` 之后由队列落地，申请方不重放）                                                                    |
| weaved         | `precondition_failed` | 写入前置条件失败；`data.reason` 为 `already_exists` 或 `stale_version`                                                                                                         |
| weaved         | `edit_no_match`       | `old_string` 零命中                                                                                                                                                            |
| weaved         | `edit_ambiguous`      | 未指定 `replace_all` 时多处命中；`data.matches` 为命中数                                                                                                                       |
| weaved         | `shell_unavailable`   | 目标 node 未配置对应 shell；`data.available`                                                                                                                                   |
| weaved         | `lsp_unavailable`     | 无匹配 server 或二进制缺失                                                                                                                                                     |
| weaved         | `mcp_unavailable`     | server 未配置或启动失败                                                                                                                                                        |
| weaved         | `gone`                | job/workspace 等已随 weaved 重启消失；job 查询的 `data.reason` 为 `job_unknown`                                                                                                |
| weaved         | `upstream_error`      | 上游 MCP/LSP/命令自身错误，或 `fs.image` 读前读后文件变化（`data.reason: file_changed`）；原始 errno 放 `data`                                                                 |

- 插件补充的 `data.reason`（不新增错误码）：`path_invalid` 带 `not_your_request`（`approvals` 处理不属于自己的请求）；`path_denied` 带 `approval_rejected` / `approval_cancelled` / `approval_unavailable` / `approval_expired` / `subagent_cannot_approve`；`upstream_error` 带 `commitment_unbound`（申请前无法绑定版本或规划摘要）。
- `error.data` 只放结构化补充（可用 shell、limit、尝试过的路径等）。程序仍按 code 路由，不解析 message；dsh 适配层同时把 data 以额外 text block 投影给模型，默认 JSON 缩进编码，超过 16 KiB 显式截断，无法编码时保留原错误内容而不制造新失败。
- `fs.image` 的分片序列、base64、字节数或 `lost` 校验失败是 `bad_frame`；response 元数据不合约是 `upstream_error`。类型/大小失败不新增错误码：复用 `path_invalid` + `data.reason: illegal_on_target`，`data.detail` ∈ `empty | unsupported_image_type | not_an_image | image_type_mismatch | image_too_large | not_a_regular_file`。
- 分工：`node_*` 与 `grant_denied` 由 sigil 在路由前判；`ws_*` / `path_*` / 能力类由 weaved 判，sigil 不重复校验。`reason_required` 与 `approval_pending` 由 dsh 插件产生，但保护面的**判定**来自节点：插件不保留清单副本，先看节点返回的 `path_denied` + `data.reason: "protected_config"`，再决定报 `reason_required`（缺 `reason`）还是进审批队列（`approval_pending`）；两侧同形、不复用第二个 code。本地资源有两类例外：`res://docs/...` 的内置文档不存在、或把 docs 当作 `write`/`edit`/`delete`/`read ...:img` 目标，由 sigil 在本地判 `path_invalid`，`message` 说明属于哪一种，不复用 weaved 的 `data.reason` 取值；`res://global/...` 的目标不存在时由 dsh 插件判 `path_invalid` + `data.reason: not_found`，不需要任何节点在线。远程文件的存在性始终由 weaved 判，sigil 不探测节点也不探测宿主磁盘。

## 11. 状态与持久化

- v0 全内存：node 连接表、workspace 最近观测状态、MCP/LSP 状态、pending 请求，都不落盘。
- workspace 的真实生命周期在 weaved；sigil 不持久化，M2a 的 list/status 每次实时 RPC，不维护影子注册表。同一 weaved 进程断线/重连保留注册，进程重启后注册清空，显式 `ws/` 调用报 `ws_unknown`。
- 重启：pending request 直接失败；job 由 weaved 进程内的 JobManager 持有，dsh 断线/重连或进程重启后仍可用 `<alias>:<weaved-job-id>` 公共 id 解析到节点，不依赖 dsh 内存路由表。weaved 重启后旧原始 id 一律 `gone`（`data.reason: job_unknown`），不做跨进程续读。
- 信任数组来自 dsh 配置，不进数据库。
- 全局 skills（第二步 §5.3）属于 dsh storage domain：v0 可先在插件内保存，后期按同一 domain 迁入数据库。workspace 级与节点级技能仍留在各自机器的文件里，因为它们随仓库与工具链走。
- 以后确实需要持久化再用 dsh storage domain，不引第三方存储。

## 12. 安全与审批

v0 的安全边界只做“机器身份”，不做人类在场验证。

- 入站认证：Ed25519 公钥必须在 dsh 配置的信任数组里，并通过 nonce 挑战（见 §8.2）。
- 执行审批：v0 只对**保护面**（`.mcp.json`、`.lsp.json`、weaved 节点配置、dsh 信任数组、`AGENTS.md`、`.agents/**`）设门，其余对已信任节点的操作仍不弹审批、不二次确认。保护操作**本身就是请求**：`write` / `edit` / `delete` 命中保护面时，由 dsh 插件生成按操作类型的预览并把决定交给 dsh 的审批缝（结果封闭为 `allowed-once | rejected | cancelled | unavailable`），`reason` 必填，只有 `allowed-once` 之后才落盘。wire 上保护目标的 `fs.write` / `fs.edit` / `fs.delete` 携带插件签发的 `approval`（请求 id，只用于审计）；weaved 无法验证人是否批准，**授权边界在插件**，字段缺失时一律拒绝（`path_denied` + `data.reason: "protected_config"`）。审批是**能力授权**，不是身份验证，两者不互相替代；Grimoire 不自己实现审批界面或答题器，只消费 dsh 的审批缝（第二步 §4.3、§4.4）。
- 传输：dsh 只提供 HTTP；至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。
- 配置写入口：dsh 不把自己注册成 node，也不向节点开放 SSH 入站；节点到 dsh 只需出站访问 `/sigil`。这样节点上的 agent 没有路径改 dsh 配置，信任数组只有用户能改。
- 预留缝隙：
  - 单一执行入口：所有模型执行都过 `res://` → sigil；
  - request 对象固定 `{node, ws, op, args_hash, agent}`；
  - 连接状态留 `pending`（见 §8.2），以后接审计/生物验证不改帧；
  - `authorize(request) -> allow` 钩子，v0 恒真；第二步起承载 scope 与保护面判定（第二步 §3.6、§4）。
- 明确保留的风险：被控制的节点可以 ssh 到未知机器并部署 weaved，它连不上是因为公钥不在数组；用户若手工把该公钥加进数组，等于把那台机器交给 agent 支配。
- 后续方向：审计门禁（连上但不下发指令）、TOTP/WebAuthn/YubiKey、append-only 审计、高危操作人类 presence。
- weaved 侧 v0 不做 allowlist/destructive 策略；配置里留 `deny_roots`（默认空）与策略字段位。
- **策略的覆盖面**：§4.0 的继承/替换/禁用策略只管理 dsh 内置工具，它既不是对任意第三方插件工具的 allowlist，也不是 deny 或拦截装置。Grimoire 不隐藏、不默认拒绝、不代理其它插件注册的工具；这些工具是否可用由用户与对应插件自己决定。因此上面“模型执行不落本机”的保证覆盖 Grimoire 管理的 dsh 内置工具，不覆盖第三方工具自带的本机执行能力。

## 13. 里程碑（建议）

### 当前实现：技能与规则作为文件、global 层与上下文推送（2026-11-05）

- **三层，同一套文件布局**：global `res://global/AGENTS.md`、`res://global/skills/<name>/SKILL.md`；node `res://fs/<node>/abs/<agents_root>/...`；ws `res://fs/<node>/ws/<ws>/AGENTS.md`、`<ws>/.agents/skills/<name>/SKILL.md`。没有 `res://skill` 根，也没有 skill 专用动词；读写删就是普通文件操作。
- **`hello.agents_root`**：节点上报的绝对路径，平台定义（Unix `~/.agents`、Android 应用数据目录、iOS container、Windows `%USERPROFILE%\.agents`）；可选，缺席表示没有 node 层。该前缀加入节点保护清单，与配置目录、state dir 同级。
- **global 层**：`grimoire_files`（key = 相对路径，`single` layout，值 `{body, updatedAt}`，body ≤ 64 KiB）与 `grimoire_audit`（append-only，只记 domain/op/key hash/outcome）。域在 `ctx.inject(['storageDomain'], …)` 里打开并在服务消失时关闭；没有域时 `res://global` 返回 `path_invalid` + `storage_unavailable`，不回退本机或内存。
- **写入**：`write`/`edit`/`delete` 接受 `res://global/...`；global 目标始终是保护面请求（`reason`、当前值→新值预览、版本），批准后由 `Apply.domain` 落盘，版本冲突返回 `precondition_failed` + `stale_version` 并需重新申请；一次一个文件；删除整个技能一次审批（≤32 个 key，部分失败逐条报告）。node/ws 技能仍走节点 fs 的既有保护面。
- **`res open` 推送**：node 规则、ws 规则与嵌套路径（只列路径）、ws/node 两处技能索引、global 技能索引；宽到窄，正文 8 KiB 截断，每根 ≤32 条，描述 ≤200 字符，来源包装；按 agent × node identity × workspace × 渲染内容 hash 去重，首次 open、内容变化、该 agent `compaction/end` 后各一次；任何来源失败只写 `[push notes]`，`open` 仍成功；整次推送 10s 上限，全部请求携带 open 的 grant roots。
- **真实 E2E（dsh `0.2.1-rc.2` headless + 真实 weaved + 回环 provider + answerer）**：7 组通过——推送内容与不重复、改规则后一次新推送、global 技能正文、global 写入四态（缺 reason/拒绝/批准/版本冲突后重试）、整技能删除、无 `agents_root` 时跳过 node 层、失败变 notes。E2E 发现并修复三个真实缺陷：域名的点号不合法（改为 `grimoire_files`/`grimoire_audit`）、存储服务异步提供（改用 `ctx.inject`）、`per-record` 布局不接受含 `/` 的 key（改为 `single`）。
- **未实现/不主张**：bundle 发布与持久路径授权、`search.glob` 无法发现的隐藏/忽略目录下的嵌套规则、无文件系统平台上的 node 层；宿主项目链由插件的 bundle patch 默认关闭（用户全局链保留）；要恢复它，部署方用 `samples/dsh/host-project-rules.patch.yml` 显式覆盖 `agent-instructions` 行。
- 门禁：Rust 715 项（protocol 110 + weaved 605）、Node 796 项（SDK 140 + 插件 656）；`cargo fmt`、严格 clippy、`pnpm check` 全部通过。

### 当前实现：判定收口、存储拆分与 MCP 回收（2026-11-05）

- **判定收口**：新增 `crates/weaved/src/authorize.rs`，27 个 `METHOD_*` 各有一行 `MethodPolicy`（`capability`/`paths`/`workspace`/`mutation`/`streaming`）。`execute` 与流式入口各自只判定一次：capability 先于路径，缺少 `grant_roots` 是空 grant；未登记方法按 `method_unknown` 拒绝，不再落到 `None`。`shell.rs`/LSP/MCP 里重复的 capability 检查删除；`sigil-protocol::METHODS` 与策略表由 drift test 保证完全相等。插件侧新增 `authorizeCall`，是唯一组合“节点解析 + grant roots + capability”的地方，所有工具不再各自拼。
- **配置/身份/状态拆分**：配置只读、可 ConfigMap 挂载；`<state-dir>/identity.toml`（0600，目录 0700）持有 `node_id` 与密钥。`<state-dir>` 解析为 `--state-dir` > `WEAVED_STATE_DIR` > 平台默认（`$XDG_STATE_HOME/weaved` 或 `~/.local/state/weaved`；Windows `%LOCALAPPDATA%\weaved`）。旧配置里的身份字段仍可读，首次启动迁移一次并告警，之后永不覆盖；`weaved init` 只写 state dir，配置骨架走 stdout，配置路径不可写时只报告不失败。保护面覆盖 `<state-dir>`（私钥可写等于身份可换）。
- **MCP idle 回收**：节点配置 `[mcp] idle_ms`（默认 0，上限 24h）。`mcp.list`/`describe`/`call`/`start`/`restart` 刷新使用时间，在飞调用持有 claim、不会被中途回收；回收走既有 stop 路径，之后 `mcp.list`/`call` 返回 `mcp_unavailable` + `data.reason: idle_stopped`。
- **新增非请求帧**：`WeavedToSigil::Notify { type: "notify", kind, data }`，没有 `id`，不会被误读为响应；`kind = "mcp_idle_stopped"`，载荷 `{workspace, server, idle_ms}`。插件按 grant 过滤后注入带标签消息 `[mcp idle stopped] …`，不 `followup`、不唤醒空闲 Agent；与审批通知共用同一个注入出口。
- **真实 E2E（dsh `0.2.1-rc.2` headless + 真实 weaved + 回环 OpenAI-completions stub + 组合的 answerer）**：8 组场景通过——`res list`/`status` 在线；远程读/写/回读字节一致；保护写缺 `reason` → `reason_required` 且磁盘未变；带 `reason` 无 answerer → `approval_unavailable`，`policy: never` → `approval_rejected`；`allowed-once` 恰好落盘一次，且 answerer 在提问后改写文件会让重试以 `stale_version` 失败（外部修改保留）；`delete` 递归删除 4 项、受保护目标拒绝、受保护树整体拒绝、批准后恰好一次；shell 仅失败时带 `protected_write_hint`；MCP idle 回收后注入通知且后续调用 `idle_stopped`。附带的 authorize 漏斗验证：grant 外写入/读取与 `res open` 均 `grant_denied`。
- **E2E 暴露的两条使用约束（非产品缺陷）**：节点配置文件的**整个父目录**受保护，测试 fixture 不能放在配置同目录；`dsh --patch` 必须放在应用参数之前。另：`protected_config` 是节点与插件之间的判别字段，**永不进入模型可见结果**（模型看到的是 `reason_required` 与 `approval_*`）。
- 门禁：Rust 710 项（protocol 86+3+19+1 + weaved 601，含生成物 drift）、Node 719 项（SDK 138 + 插件 581）；`cargo fmt`、严格 clippy、`pnpm check` 全部通过。

### 当前实现：保护面、`delete` 与保护变更申请（2026-11-05）

- 保护清单在 weaved：任意深度 `.weaved.toml`/`.mcp.json`/`.lsp.json`/`AGENTS.md`、任意 `.agents` 路径段、节点配置目录、direnv 的 allow/config 目录。节点配置目录按启动时**实际解析**的 `--config`/`WEAVED_CONFIG`/平台默认路径记录（`OnceLock`），不再固定为平台默认值。判定同时检查请求拼写与 canonical 目标；Windows 与 macOS 按 ASCII 大小写折叠，其余 Unix 精确匹配。
- `fs.write`/`fs.edit`/`fs.delete` 新增 `approval`（不透明请求 id，1..=128 字符、无 NUL，非法值 `path_invalid` + `illegal_on_target`）；它**只**跳过保护面拒绝，grant roots 与 `deny_roots` 仍复核；结果在携带时回显 `approved_by`。`ensure_mutable` 本身不接受批准，节点明确不验证人类决定，授权边界在插件。
- 新增 `fs.delete`：`{path, recursive?, workspace?, approval?, expected?}` → `{path, deleted[], count, failed[], workspace?, approved_by?}`。目标符号链接按链接删除、从不跟随；非空目录需 `recursive`（否则 `not_empty`）；先完整规划后变更，超过 10000 条整体不删（`too_many_entries`）；删除前逐条复核 kind 与父链 canonical，变化记 `changed` 并跳过；`expected` 是已批准规划摘要，不匹配返回 `precondition_failed` + `stale_preview` 且不删任何条目；部分失败逐条报告；目标本身被删除时插件记录 `fs/observed {kind:'absent'}`。
- bwrap：writable root 内已存在的保护项以只读 bind 覆盖（每个 root 最多走 4096 项、不进入符号链接目录），根级 `.mcp.json`/`.lsp.json`/`.weaved.toml` 缺失时以 `/dev/null` 阻断创建；direnv 与节点配置目录以 tmpfs 隐藏。`backend = "none"` 不主张任何 shell 侧覆盖。
- 插件把保护面的 `write`/`edit`/`delete` 当申请：`reason` 必填（`reason_required` 时不产生预览、不进队列、不落盘）；root Agent 直接走 dsh approval seam，只有 `allowed-once` 才用同一份参数落盘；subagent 幂等排队并返回 `approval_pending`，主 Agent 的 `approvals` 只有 `list`/`reject`/`forward`，且只能处理 `mainAgentId` 等于自己的记录；批准后由队列以存储的 grant 与**请求者**归属执行，申请方不重放。四类结果映射为 `path_denied` + `data.reason`（`approval_rejected`/`approval_cancelled`/`approval_unavailable`/`approval_expired`）；`unavailable` 不消费记录；提示等待默认 120000ms、上限 300000ms，超时只结束本次提示，队列另有 24h 兜底。
- 承诺绑定：`write`/`edit` 在申请前用 `fs.stat` 取得版本（不存在则 `absent`），作为前置条件随批准调用发送，root 与队列两条路径都绑定；`delete` 以已批准规划摘要作为 `expected`。绑定失败返回 `upstream_error`，不询问、不排队。
- 预览按操作分型（write 内容摘要 + sha、edit 逐对 old/new、delete 成员集合）并渲染进 seam 的 `displayReason`（每条模型文本 800 字符、20 个成员、总计 4000 字符，可截断）；审计理由只含系统语句与 canonical 目标，不含内容。
- shell：失败且输出命中保护名或 `Read-only file system` 时追加 `protected_write_hint` 与一行固定提示，退出码、信号、输出不变。
- 危险开关：节点 `weaved.toml` 的 `[protect] enforce`（默认 `true`；缺表或缺字段即开启，非布尔值或未知键是配置错误，只有节点配置能写）。开关在读取配置后、开始服务前记录一次，关闭后清单本身不变（`is_protected` 仍为真），但 `ensure_mutable` 对任何目标返回成功、bwrap 不再产出保护面只读覆盖/`/dev/null` 占位/direnv 与节点配置目录的 `tmpfs`，因此保护目标上的 `write`/`edit`/`delete` 是普通写入：没有拒绝，也就没有 `reason`、预览与审批请求。`<state-dir>` 保护随之一起关闭。插件侧不改：`protected_write_hint` 仍是对失败命令输出的文本匹配，不由该开关决定。
- 未实现/不主张：独立 `config.apply` 入口、`backend = "none"` 下的 shell 写入、任意深度新建 `AGENTS.md`、结果审计落盘。真实 dsh 端到端见本节上方的 2026-11-05「判定收口、存储拆分与 MCP 回收」条目；pinned dsh `0.2.1-rc.2` 的开发依赖不含 approval 服务，E2E 组合了一个回环 answerer，运行时是否提供取决于部署。
- 门禁：Rust 661 项（protocol 106 + weaved 555，含生成物 drift 测试）、Node 698 项（SDK 134 + 插件 564）；`cargo fmt`、严格 clippy、`pnpm check` 全部通过。

### 当前实现：执行环境、sandbox、进程 grant 与 direnv（2026-11-04）

- 节点配置新增 `machine`、`isolation`、`[sandbox]`（`backend`、`network`、`global_shell`、`read`、`write`、静态 `workspaces`）以及 `[environment]`（`direnv`、`direnv_bin`、`direnv_timeout_ms`）。`[shells]` 扩到 `bash`/`sh`/`zsh`/`fish`/`pwsh`/`cmd`；协议 `ShellKind` 同步扩展。
- workspace 只读隐藏 `.weaved.toml`（`version = 1`）：相对路径按 root 解析，`$HOME`/`${NAME}` 由节点展开，缺失变量报错；`read`/`write`/`network`/`shell`/`environment` 只能在节点 ceiling 内收窄。越界在注册前返回 `ws_config_denied`，workspace 不进入 registry。
- Linux `backend = "bwrap"` 把 shell/LSP/MCP 子进程放入只读/可写 bind 集合，`network = false` 时 `--unshare-net`，并隐藏 direnv allow/config 目录；workspace 环境用 `--setenv` 在命名空间内设置，不加载到 bwrap 宿主进程；写挂载覆盖的 `.weaved.toml` 以只读 bind 回挂，启动前重新核对 mount 目标，避免符号链接替换逃逸。`seatbelt`/`mxc` 在未实现的平台 fail closed。`backend = "none"` 保留策略声明但不做内核强制。
- shell 在 workspace 内默认关闭，只有 `.weaved.toml` 声明 `shell` 才启用；workspace 外需要 `global_shell = true`。shell/LSP/MCP 都使用 effective workspace policy；`shell=true` 取节点平台默认家族，列表只收窄家族集合。
- `Request` 增加 `grant_capabilities`（`shell`/`lsp`/`mcp`），路径 roots 不再隐含起进程权限。`shell.run`/`shell.start`、`lsp.diagnostics`、`mcp.start`/`mcp.restart`/`mcp.call` 缺 capability 返回 `grant_denied`/`process_not_granted`；`write`/`edit` 没有 `lsp` capability 时仍落盘但不启动/排队语言服务器。dsh 侧 grant 表新增可选 `capabilities`，subagent 收窄同样取交集。
- direnv：`open` 阻塞执行 `direnv export json`，默认 30s、节点上限 300000ms，且不超过调用 deadline 减 2s；成功环境注入 shell/LSP/MCP，MCP 显式 `env` 覆盖；空输出和 null（unset）条目视为合法，失败返回 `environment_unsupported`/`environment_timeout`/`environment_untrusted`/`environment_invalid`，不注入旧环境。超时会杀整个 direnv 进程组，避免后代持有管道让请求永久阻塞。`open.direnv=false` 进入 repair 模式；workspace `direnv=false` 是永久 opt-out。`write`/`edit` 拒绝 direnv allow/config 和 `.weaved.toml`，bwrap 子进程看不到这些目录，且 `.weaved.toml` 不能是符号链接。
- `workspace.open` 新增 `direnv`、`timeout_ms`；`WorkspaceInfo` 新增 `environment: { direnv, status }`。插件 `res open`、`workspace-format` 已同步。
- 测试：Rust **612 项**（sigil 82 + protocol 集成 3/17/1 + weaved 509）、Node **628 项**（sigil 134 + 插件 494）通过；`cargo clippy --workspace --all-targets -- -D warnings`、`pnpm check`、`pnpm test` 通过。新增 bwrap argv/env/mount、workspace policy/atomic open、shell 家族/global gate、fs-only process denial、direnv timeout/untrusted/null/empty/opt-out、shell env 注入、protected config 与 MCP call capability 测试。
- 真实 dsh **0.2.1-rc.2** + standard Agent + LitellM `deepseek-v4.1-flash` + 真实 weaved E2E 通过：`res list` 看到 online 节点；`shell` 返回 `e2e-ok`；grant 外 workdir 返回 `grant_denied`；5000 行输出生成 `res://result/<id>`，`read :4701-5001` 返回尾部 301 行；只有 `lsp` capability 的 grant 对 shell 返回 `grant_denied/process_not_granted`；direnv 环境使 `$GRIMOIRE_E2E_ENV` 为 `direnv-ok` 且 open 报 `environment.resolved`；bwrap 下 `/home/zerozawa/code` 不可见，`/proc/net/dev` 只有 `lo` 与表头。NixOS 的 `/bin/bash` 在 bwrap 内按 canonical store path 执行；dev shell 已加入 `bubblewrap`。隔离 profile、weaved 配置与临时 key 已删除。
- 未实现：真实 macOS Seatbelt / Windows mxc、`res://skill`、devcontainer provisioning、跨重启 environment 状态。

### 当前实现：结果快照 `res://result/<id>`（2026-11-04）

- 新增 dsh 侧 `ResultStore`：每个 Agent 独立，id 为 18 字节随机 base64url；只保存完整文本投影，不保存 typed JSON 或二进制。TTL 默认 1 小时、每次 read 滑动；每 Agent 默认 64 MiB，超限按 LRU 淘汰；单条超过预算抛 `result_too_large`，不截断保存。
- `read res://result/<id>` 使用统一 text/plain window 与 selector；缺失、过期、跨 Agent 均为 `path_invalid`，不猜测内容。Agent dispose 清空该 Agent，插件卸载清空全部。
- foreground `shell` 与 `mcp.call` 在模型投影超过 300 行或 64 KiB 时保存完整文本，render 返回 preview + `Read more`；系统 typed value 不变。`res` 的 `mcp.call` 保留原生 `CallToolResult`。超长行按 UTF-8 边界包装到 8 KiB，保证每个字节可由普通行 selector 读取。
- 配置新增 `results.ttlMs` / `results.maxBytesPerAgent`；默认值同上。
- 未实现：后台 job 结果（继续用 `job_output` cursor）、跨重启/跨节点持久化、result 内容日志。
- 测试：Node **624 项**（sigil 134 + 插件 490）通过；`pnpm check`、`pnpm test` 通过。新增 store TTL/LRU/隔离/dispose、result adapter selector/跨 Agent、shell/`mcp.call` 超限产出、preview 边界与长行包装测试。

### 当前实现：Agent grant 与 fs/search 强制执行（2026-11-04）

- 插件配置新增可选 `grants` 表：键可为 `default`、Agent preset 或 Agent id；值按 node 名给出 `roots`。未匹配 keyed entry 的 root Agent 只拿 `default`，没有 `default` 就没有 grant；subagent（`session.header.origin: subagent` 或 `delegationDepth`）通过 `parentSession` 与 `ctx.agents.get` 解析父 Agent，取自己的 entry（或继承父 grant）后与父 grant 收窄，不能扩宽；父不可解析时 fail closed。`res list` 只看到授权节点，直接访问未授权节点在 dsh 侧返回 `grant_denied`，不落到 weaved。
- `Request` 增加 `grant_roots`，`protocol_version` 升为 `"1"`；dsh 发送当前 Agent 的节点 roots。插件拒绝相对路径和含 `..` 的 root；weaved 对 root 与目标做 canonical 化，先判 grant、再判配置的 `deny_roots`，越界即拒绝。路径类请求缺少 `grant_roots` 按空 grant 处理，不回退到节点默认策略。
- fs 的 `read`/`write`/`edit`（含 `:img`）、`res search`、`shell` 的 workdir、`lsp.diagnostics` 的 file path、`job_output`/`job_kill`/`job_list`、MCP node 成员检查、Arcanist 的 workspace 根探测均使用 grant；`workspace.reload` 也携带 grant roots；`workspace.list`/`open`、`read res://node`、`read res://node/<name>/...`、`read res://ws/<node>` 与 `res://node` 集合只暴露已授权节点。`shell` 内的命令仍可越出 grant roots，process 授权门见下方“未实现”。
- 新增 `grant_denied` 错误码；协议 TypeScript 生成物与共享 fixtures 已更新。既有 fixture 的 `protocol_version` 全部升为 `"1"`，旧 `"0"` 会被 weaved 拒绝。
- 测试：Rust **576 项**、Node **606 项**（sigil 134 + 插件 472）全部通过；`cargo fmt`、`cargo clippy`、`pnpm check` 通过。本切片未新增真实 dsh 端到端；grant 本身由 dsh 侧执行，weaved 侧用 Rust 单元/集成测试覆盖。
- 未实现：process grant、sandbox、非 fs 工具策略；这些仍按 step-3 后续里程碑处理。（2026-11-04 后续切片已实现 process grant、sandbox 与 direnv，见本节上方记录。）

### 当前实现补充：`read :img` 与多段 selector（2026-11-04）

- `read_image` 独立工具已删除；宿主原生 `read_image` 在 `BUILT_IN_TOOL_POLICY` 中为 `excluded`，继续进入 `MASKED_TOOL_NAMES`，Agent 工具面只保留 `read`。测试显式断言 `read_image` 不可见、全局定义未被改写。
- `read` 的 `res://fs` 分支新增显式 `:img`：只有带该后缀的路径进入 `fs.image`；无后缀仍走文本读取，不按扩展名或内容嗅探。图片分支保留 attachment store 预检、模型 image modality 预检、8 MiB/256 KiB 分片校验、`fs/observed` 和既有失败码。
- selector 支持逗号分隔多区间（`:5-16,960-973`），单段、开放段、`+count`、tail 仍保持原语义；多区间按行号合并、允许输出不连续行号，footer 用 `a-b,c-d` 表达。`:img` 不是行 selector：非 `res://fs` 资源带 `:img` 为 `path_invalid`。
- `:conflicts`、SQLite/DB、PDF、archive、video 明确不在 read view 内，不实现也不预埋分支。
- 完整 Node 门禁通过：**568 项**（sigil 133 + 插件 435），`pnpm check` 通过；本切片未新增真实 dsh 端到端。
- 文档与计划已同步：`docs/index.md`、`docs/files.md`、`docs/nodes.md`、`docs/shell.md`，以及 step-1/step-2/step-3 的相关条目。

### 当前实现：统一 read view（2026-11-03）

- `read` 改为按资源根路由的适配器结构：`packages/dsh-grimoire/src/tools/read/` 下每个 `res://` 根一个 `ReadResource`，`tool.ts` 只做根查表、参数校验与渲染；新增资源不再扩 `execute` 的分支。共享的 selector、行窗口、字节上限、canonical JSON 与 native envelope 在 `window.ts`。
- 已接入：`res://fs`（原 fs 行为不变，含 selectorFallback、observation、cap）、`res://docs`（新增直接 selector）、`res://node/<name>/description`、`res://node/<name>/meta`、`res://node` 集合、`res://ws/<node>` 集合、`res://ws/<node>/<workspace>/meta`。文本资源返回 `content_type`（`text/plain` 或 `application/json`）；JSON 使用键排序后的 canonical pretty JSON，JSON 元数据不伪造 fs 的 `version` / `resolved_as` / `workspace`。
- `res://result/<id>` 已识别地址并保留 per-plan selector，但 store 未实现：读取明确 `path_invalid`，不返回臆造内容。`res://skill` 与 MCP descriptor 的 read view 仍留到后续切片。
- node/description 与 node/meta/collection 只读 registry，不联系节点，离线仍可读；workspace 集合/meta 每次 `workspace.list` 向节点现查，不维护第二份缓存；fs 仍无本地 fallback。
- 新增 45 项适配器/行为测试（docs+result 9、node 13、workspace 11、fs 8、tool 集成 4），完整 Node 门禁 558 项通过（sigil 130 + 插件 428），`pnpm check` 通过。未新增真实 dsh 端到端；本切片是 `read` 内部分发与本地/远端资源读取，已有 fs/workspace 真实路径继续由既有测试覆盖。
- 文档 `docs/index.md`、`docs/nodes.md`、`docs/workspaces.md` 已补充 read view 地址、本地/远端差异与 result 占位说明。

### 当前实现补充：隐藏配置唯一性（2026-11-03）

- weaved 的 LSP/MCP 配置发现只读 `.lsp.json` / `.mcp.json`；可见 `lsp.json` / `mcp.json` 永不读取，也不再有多文件名优先级或双文件冲突。Arcanist 的配置提示只探测 `.lsp.json`。
- 文档已改为 hidden-only；可见文件被当作普通项目文件，不会注册服务、不会导致 open 失败。

### 当前实现：第二步统一 Shell 工具面（2026-11-03）

- `ShellRunParams` / `ShellStartParams` 的 `shell` 改为可选；缺省值不进入线协议，由 weaved 按节点 OS 解析为 Windows `pwsh`、其他平台 `bash`。`ShellRunResult` / `ShellStartResult` 均必须返回 `resolved_as`，TypeScript 协议由 Rust 生成器同步生成。
- weaved 在工作目录检查与 spawn 前解析 shell；请求或默认解析出的 shell 不在 `hello.shells.available` 时以 `shell_unavailable` 拒绝。前台与后台路径使用同一解析结果，后台 job 协议保持不变。
- dsh 每个 Agent 只暴露一个 `shell` 工具，取代并永久排除内置 `bash` / `pwsh`；省略参数不会经插件补默认值，真实节点结果中的 `resolved_as` 会保留到 canonical value 与 presentation metadata，前台和后台的模型可见文本也回显 `[shell: ...]`。`res list` 的节点行通过 `shells` 元数据帮助选择，内置 Agent 文档同步更新。
- 后台启动响应缺少必需字段时仍报 `upstream_error`；若响应已带可识别的 `job_id`，插件先以 30 秒 deadline 发 `job.kill` 补偿，清理失败会在错误中显式说明，不静默遗留进程。
- 自动门禁通过：Rust 554 项、Node 489 项（SDK 119 项、插件 370 项），`cargo fmt --check`、严格 clippy 与 `pnpm check` 均通过。真实 Linux dsh `0.2.1-rc.2` + standard Agent + weaved 验收包含 15 项断言、6 次受控模型请求与 5 次工具调用：模型只看到 `shell`，省略/显式 `bash` 的前台执行、省略 shell 的后台执行与 `job_output`、模型可见的 `[shell: bash]`，以及 Linux 请求 `pwsh` 的 `shell_unavailable` 拒绝均通过。
- 本切片不改变 workspace、LSP/MCP 或 jobs 生命周期；真实 Windows 的默认 `pwsh` 路径未在此次 Linux 验收中运行。

### 当前实现：M0b（2026-10-29）

- 开发环境以 `rust-toolchain.toml` 的 `channel` 作为唯一 nightly 版本 pin，并在该文件声明 `rust-src`；`.envrc` watch 此文件。VSCode rust-analyzer 依赖 sysroot 源码解析标准库与发散宏。
- `crates/sigil-protocol` 拥有 Rust 线协议类型、认证编码、共享 JSON fixtures 和 TypeScript 生成器；重新生成：`cargo run -p sigil-protocol --bin export-protocol-ts`。Rust 与 TypeScript 均消费共享 fixtures，另有生成文件 drift 测试。
- `crates/weaved` 支持 `init` 和默认运行：生成/读取 0600 TOML 配置，完成认证握手，处理 WebSocket ping/pong，应答 `node.ping`；传输丢失与 `4005` 自动重连，终止性关闭退出，`4003` 不会重连抢回。
- `packages/dsh-grimoire` 注册真实 `/sigil` upgrade 和 `res` 工具；支持主动 ping/pong 超时、同 `node_id` 顶替与连接代次隔离、64 在飞上限。canonical 调用为 `res list res://node/<node>/meta` 与 `res status res://node/<node>/status`；断线保留 offline metadata，插件卸载同时注销路由并关闭已接受 socket。
- 已在真实 dsh `0.2.1-rc.2` + 两个真实 weaved 上验证：双节点 list/meta/status、`4005` 后自动重连、无 pong 离线及恢复、不同 ID 撞名 `4007`、同 ID 顶替后旧进程 `4003` 退出且新连接保持 online。
- fs/shell/workspace/LSP/MCP 不在此切片。

### 当前实现：M1a 远程读取（2026-10-29）

- 帧契约新增 `event`（weaved → sigil）与 `cancel`（sigil → weaved）。Rust 与 TypeScript 的运行时解码器同时接受它们；方向错误、字段缺失或类型非法仍按 `4006` 拒帧。共享 fixtures 增加合法 `event`/`cancel`（含 `lost` 分片）与畸形用例，两侧用同一张表。
- `sigil-protocol` 冻结 M1 方法名与载荷形状（§8.5），并由生成器产出 TypeScript 接口。link 用统一 `request(method, params, options)` 承载 RPC：64 在飞上限、相对 deadline、调用方取消都在本地立即结算；超时/取消各发送一次 `cancel`，迟到的 `event`/`response` 不再二次结算；节点错误码原样透出。
- weaved 以异步 dispatcher 执行 `fs.stat` / `fs.read`，支持取消、deadline、恰好一个终态响应、canonical path、`deny_roots`、精确行数与 2000 行 / 256 KiB 上限。路径遵循字面文件优先，selector 只在字面路径 ENOENT 后生效。
- `packages/dsh-grimoire` 在每个真实 Agent 的 scope 内拒绝继承的本机 `read` 并注册远程实现；`res://fs/<node>/abs/...` 以外的路径直接 `path_invalid`，没有本机 fallback。结果保留原生展示字段，并携带冻结的 `version` / `resolved_as`。
- 已在真实 dsh `0.2.1-rc.2`、真实 standard Agent 与 weaved 上验证普通窗口、UTF-8、selector fallback、带冒号的字面文件名、未知/离线节点及本机路径拒绝。
- 未实现：`fs.write` / `fs.edit` / `shell.run`，workspace 注册与 `ws/` 解析（M2），`res://docs` 内容（M3）。

### 当前实现：M1b 远程 Shell（2026-10-29）

- weaved 实现 `shell.run`：fresh `bash -c` / `pwsh -Command`，目标机 canonical `workdir`，基础 env 白名单，stdout/stderr 增量 UTF-8 解码与有序事件，每流 1 MiB tail。`hello.capabilities` 发布高层能力 `fs` / `shell`，`hello.shells` 发布实际 shell 可用性。
- 命令 timeout、调用方 cancel、传输 deadline 与断链都会回收 Unix 进程组；每个 request 仍恰好一个终态。命令 timeout 的错误 `data` 保留部分输出；非零 exit 是成功结果，signal 用 `exit_code: null` 表示。Windows Job Object 仍属于 M4。
- dsh 的 Agent-scoped installer 统一替换 `read` / `bash` / `pwsh`，先屏蔽继承的本机工具再注册远程实现；创建失败回滚，Agent/plugin 卸载时释放。shell 的 `workdir` 是 `res://fs/<node>/abs/...`，不添加 node 参数，也没有本机 fallback。
- 已在真实 dsh `0.2.1-rc.2`、真实 standard Agent 与 weaved 上验证 stdout/stderr/exit 7、cwd、宿主秘密不泄露、unavailable pwsh、缺失/本机/未知 workdir、命令 timeout 的部分输出，以及 timeout 和 caller abort 后的子进程回收；远程 read 同步回归通过。
- 未实现：`fs.write` / `fs.edit`，workspace 注册与 `ws/` 解析（M2），`res://docs` 内容（M3）。

### 当前实现：M1c 远程写入（2026-10-29）

- weaved 实现 `fs.write` / `fs.edit`：同目录 `create_new` 临时文件、完整写入与 `sync_all`、保留替换目标 mode、atomic rename 和失败清理；weaved 内所有变更串行化，precondition 在写入前后各检查一次。路径 canonicalize 并跟随 symlink（含 dangling symlink 的有界解析），`deny_roots` 在临时文件创建前生效。
- dsh 侧复用原生 `fs/write-intent` / `fs/edit-intent` waterfall 与 `fs/observed`：未读已存在文件由 `createIfAbsent` 防覆盖，读后写携带 version，write/edit 成功后记录新 version，因此可以不重读继续 edit。缺失目标的 confirmed-absent read 允许受保护创建；timeout、offline、denied 不记录 absent。
- observation key 为 `[node_id, 请求时的目标机路径]`，不做额外 canonicalization。同一文件的不同 alias 是独立 observation：未读 alias 只能保守拒绝，不能继承另一 alias 的写权限。
- Agent-scoped installer 统一替换 `read` / `write` / `edit` / `bash` / `pwsh`，没有本机 fallback。模型结果保持 dsh 原生字段；wire `version` 只进入 observation，`replacements` 不进入 edit value，diff presentation 与原生 create/update/edit 一致。`already_exists` / `stale_version` / edit 匹配错误分别映射为原生 `FS_NOT_OBSERVED` / `FS_STALE_VERSION` / `FS_EDIT_NOT_FOUND` / `FS_AMBIGUOUS_EDIT`。
- 已在真实 dsh `0.2.1-rc.2`、真实 standard Agent + `dsh-fs-observation-policy` 与 weaved 上验证：未读拒写/拒编辑、读后写、写后直接编辑、外部修改 stale、confirmed-absent 后的创建竞态、唯一/多处匹配、create/update、原生 diff、CRLF 字节、symlink 目标写入和本机路径拒绝。
- 未实现：workspace 注册与 `ws/` 解析（M2），`res://docs` 内容（M3）。

### 当前实现：M1d 配置别名与身份替换通知（2026-10-29）

- `config.trusted` 在注册路由与工具前完成启动校验：每行必须有合法且唯一的 `name`，公钥也不能重复；缺名、空名、非法名或重复项均直接拒绝插件启动。`weaved init` 输出的 Cordis YAML 同步说明该别名是建议的模型路由地址，在 dsh 侧必填但不参与认证。
- `evaluateHello` 只采用匹配信任项的 `entry.name` 作为模型可见地址，`hello.name` 不再参与路由；`res://node` 的 list/meta/status、shell 与文件地址因此都使用 dsh 配置别名。
- 同 `node_id` 在线重连仍关闭旧连接 `4003`，不发送身份替换通知；在线别名被不同 `node_id` 占用仍拒绝新连接 `4007`。旧节点已离线后，同一配置别名由新 `node_id` 接管才产生一次替换事实；插件重启后的空 registry 不编造历史。
- 替换发生时，插件对 `ctx.agents.list()` 返回的每个存活 Agent 分别 `inject()` 一条 `source.kind=user` 消息，包含配置别名和新旧 `node_id`，提示重新确认节点状态与 workspace；不调用 `followup`，不主动唤醒 Agent。单个 Agent 注入失败只记日志，不影响其他 Agent 或新节点上线。
- 已在真实 dsh `0.2.1-rc.2`、两个真实 standard Agent 与 weaved 上验证：在线同 ID 顶替为 `4003` 且无通知，在线异 ID 撞名为 `4007`，离线异 ID 接管后两个 Agent 各收到一次含 `workstation` 与新 ID 的 `next-step` 排队消息，且没有新增 outbound 请求或 running 事件。
- 未实现：workspace 注册与 `ws/` 解析（M2），`res://docs` 内容（M3）。

### 当前实现：M2a Workspace 与 `ws/` 路径（2026-10-29）

- weaved 持有真实 workspace 注册表：`open` canonicalize 并注册绝对根；同根可改名 reopen，异根同名报 `ws_path_taken` 或 `ws_name_taken`，并返回 `parent_basename` / `basename_hash` 建议。`list` 每次实时返回排序集合，`status` 读取单workspace，`reload` 先完整解析新配置再替换，`close` 删除注册。
- `.lsp.json` / `.mcp.json` 只解析并报告 server 名称；M2a 的所有 workspace/service 状态均为 `stopped`，配置中的 command/URL 从不执行。非法 open 不留注册，非法 reload 保留旧配置。
- `res://fs/<node>/ws/<workspace>/<tail>` 已贯通 read/write/edit/bash/pwsh；`abs/` 文件与 workdir 按 weaved 当前 canonical 注册表选择最深 open 根，仅附已注册 workspace 名，不自动注册。workspace 根作为 workdir 时 wire 使用 `.`；文件路径仍拒绝空尾段。close 后显式 `ws/` 报 `ws_unknown`，进程重启后注册清空，同进程重连保留。
- dsh `res` 已实现 `open/list/status/reload/close` 五个 workspace 动作及 `res://ws` 发现/list/status；open 预算 60 秒，其余动作 10 秒，远程结构化错误 data/cause 保留到工具边界。
- Rust 测试、插件 265 项测试及 `pnpm check` 全部通过；真实 dsh `0.2.1-rc.2` + standard Agent + weaved 端到端验收通过 67 项断言、19 次工具调用，覆盖 workspace 五动作、ws 读写编辑与 bash、最深 abs 关联、未 open 路径不关联/不注册、close 后 `ws_unknown`，以及配置命令 marker 从未执行。
- 未实现：LSP/MCP 进程生命周期、搜索与 `res://docs` 内容；它们不属于 M2a 的 stopped 状态边界。

### 当前实现：M3c 内置 Agent 文档（2026-10-29）

- 仓库根 `docs/**/*.md` 是唯一文档源，页面面向 Agent，包含固定工具面、节点/workspace、文件、shell、跨节点搜索与发现方式；TypeScript `unplugin-macros` 在构建期递归读取并内联到 `lib/docs-content.js`，运行时不再访问文档目录。
- `read` 支持 `res://docs` 根索引、`res://docs/index` 别名及具体 `.md` 页面，复用 `file_path` / `offset` / `limit` 与 dsh 行号窗口；未知页或目录返回 `path_invalid`。该分支不解析 node、不发起 RPC、不产生 `fs/observed`，也不接受文件 selector。
- `write` / `edit` 对 `res://docs` 明确返回 `path_invalid`；`res list/status/call` 不暴露 docs。宏测试覆盖动态发现、嵌套 URI、索引别名与缺失源目录错误；输出 schema 回归确保 fs 必须携带 `version` / `resolved_as`，docs 不含这些字段；打包探针从解包后的 `lib` 验证根索引别名在内共 7 个资源地址。真实 dsh standard Agent 验收通过 22 项断言、6 次工具调用：两个 trusted 节点均离线时读取索引、分页和具体页，并验证未知页与写入拒绝。

### 当前实现：M2b LSP diagnostics 与 format-on-write（2026-10-29）

- weaved 的 `workspace/lsp/` 分为配置、进程、RPC、server、文档版本、manager 与 formatting；MCP 仍只有配置解析，没有进程生命周期。内置 rust-analyzer、typescript-language-server、eslint presets，workspace `.lsp.json` 按 server/字段覆盖并支持自定义 server、`initOptions`、`settings`；server 按 node + workspace 共享，open/read/shell 不启动，diagnostics 与成功 write/edit 才懒启动或同步。
- 独立 `lsp diagnostics` 支持显式 workspace 或最深 open 根关联、多 server fan-out 与逐项错误。文档版本按 workspace + path 递增；写后诊断 500ms 内并入工具结果，超时由同一后台任务 append 给发起修改的 Agent，较新版本使旧通知失效。无版本 publish 经 250ms settle，且不会回答更新版本；显式查询、后台任务与初始化中的 close/stop 都遵守 deadline/cancel。
- 插件配置 `lsp.formatOnWrite` 缺省 false；启用后 write/edit 在同一文件变更临界区内执行一次 formatting，最终 `after`、文件 version 与 LSP 回执都对应格式化后的字节。FormattingOptions 采用 workspace 内最近的 `.editorconfig`，其次文件缩进，最后 2 spaces；formatter 错误、超时或非法 edits 保留已经成功写入的内容并报告 `failed`，不把文件操作改判失败。
- Agent 文档 `docs/lsp.md` 与 `docs/index.md` 已覆盖配置、调用、双通道诊断、格式化、生命周期和限制。Rust 409 项测试通过；真实 dsh `0.2.1-rc.2` + standard Agent + weaved 端到端验收通过 93 项断言、84 次工具调用，其中真实 rust-analyzer 5 项，受控双 server 覆盖迟到诊断、版本 supersede、formatting、settings/initOptions、`.editorconfig` 与进程回收。
- 未实现：definition/references/hover/rename/code actions 等其它 LSP action，以及 MCP start/stop/restart/call；它们不属于本切片。

### 当前实现补充：LSP 示例知识与 Arcanist 提示（2026-10-30）

- **weaved 不再有内置 server 表**：删除 Rust `defaults.json`、`include_str!`、presets 常量、TypeScript 二进制探测与二选一、SwiftLint 特判、`$PID` 替换。weaved 只读 workspace `.lsp.json`/`lsp.json`，没有配置文件就是空列表；显式写入的条目不再被隐藏裁剪或改写。通用行为保留：`rootMarkers` 只过滤适用性（一层 glob、不向上、不下探，越界 marker 仍 `config_invalid`）、`fileTypes` 匹配、command 缺失时显式查询报 `lsp_unavailable`、不下载不安装。
- **示例知识归 Arcanist**：上游 `packages/coding-agent/src/lsp/defaults.json` 的 55 条 entry 放在 `packages/dsh-grimoire/src/arcanist/defaults.json`，由 TS 以 `with { type: "json" }` 导入、esbuild 在构建期内联；`hostInfo` 改为 `grimoire`。数据可带 Arcanist-only metadata（`alternativeGroup`、`suggest: false`）与 OMP-only 字段，但生成示例时按白名单剥掉，不冒充 server 能力。`swiftlint` 以 `suggest: false` 排除，不做 weaved 特判；`omnisharp` 的 `--hostPID $PID` 从示例数据中删除，weaved 不做任何替换。
- **不做运行时选择**：同组 alternatives 只以统一的显式 `OR` 文案呈现，由 Agent 根据节点实际安装情况自行判断；renderer 不按组名特判、不附加任何工具链说明（未来若要给工具链提示，应放 preset/group 元数据），插件也不探测二进制、不排序、不预选。
- **`lsp.configHints`（默认 true）**：成功 `res open` 与成功 `write`/`edit` 都会经现有 `workspace.status` / `search.glob` / `fs.stat` / `fs.read` 检测，且每次都重新扫描 marker 与配置（write 新建的 `go.mod`、open 后改动的配置都必须反映）。配置通过 `fs.stat` + `fs.read` 实际读取（`.lsp.json` 优先于 `lsp.json`）：stat.size 超过 256 KiB、totalLines 超过 256、未返回全部行、读取失败或 JSON parse 失败都不提示。配置 shape 严格对齐 node：server entry 必须是 object；`disabled` 只 boolean；`command`/`languageId` 只非空 string；`args`/`fileTypes`/`rootMarkers` 只非空 string array（数组可空）；`initOptions`/`settings` 只 object；rootMarker 必须留在根内（拒绝空、绝对、盘符、UNC 与 `..`）；未知字段忽略；任何不合法即放弃本次提示。读取到的 `servers` 决定三种形态：无文件 → create-file（完整 `{"servers": {...}}` 文档）；文件存在但无 `servers` key → add-servers（给完整 `servers` object，说明保留其它 top-level 字段）；`servers` object 已存在 → append-entries（只给缺失成员片段，多个片段用逗号分隔，不含外层 `servers`）；alternatives 一律用统一 OR 文案，renderer 不按组名特判。候选选择只看当前 declarations + 当前 markers/fileName，declaration 即用户意图（`disabled` 也算）：open 时同组任一 member 已声明、或某 declaration 的 fileTypes 与候选组有交集，则抑制该组；mutation 时任何 declaration 的 fileTypes 覆盖当前文件，则整次不提示（否则 declared 同名成员跳过、其它未声明 alternative 仍可建议）。因此 `my-rs` 声明 `.rs` 会抑制 `rust-analyzer`，不保留“custom 不抑制”的语义。因已配置而抑制不消耗投递机会：之后删除该声明，下一次触发仍可提示一次。rootMarker 只是证据：只有 `.git` 命中时不提示（初始黑名单仅 `.git`，不做 server 级黑名单，也不过滤 Makefile/package.json）；mutation 的 fileTypes 是直接语言证据，不受该黑名单阻断。提示以 `LSP CONFIG EXAMPLE — NOT APPLIED` 开头；提示只读：不写文件、不启动服务、不新增 wire RPC。
- **提示投递与去重（按 group）**：作用域为 `agentId × nodeId × workspace × (alternativeGroup ?? serverName)`，`open` 与 `write`/`edit` 共用同一 group key。每个 scope/group 最多成功 append 一次；一次 append 含多个 group 时，把实际包含的全部 group 记为 delivered。是否采纳无关：首次成功 append 后即使 agent 不写配置，后续任何 open/write/edit 都不再提示该 group；编辑成功或失败不重置；`close` + 重新 `open` 不清 delivered，只有 `forgetAgent`、`forgetNode` 清理对应状态。实现为“先探测得到候选，再原子 claim 尚未 delivered/pending 的 group”：pending record 可共享多个 key，append 成功才把其全部 key 转为 delivered（保留记录），append false、探测失败、非法配置、close/reopen 造成的 stale probe 只释放 pending，不消耗、可重试。stale probe 不得投递、不得标 delivered、不得删除新 claim：scope 用 `Map<nodeId, Map<workspace, Symbol>>`（open 与 close 都换新 Symbol，旧 probe 失配），agent 用 `Map<agentId, Symbol>`（`forgetAgent` 换新 Symbol），`forgetNode` 直接删除 node 的 scope map；claim key 用 `JSON.stringify([agentId, nodeId, workspace, group])`，pending/delivered record 携带 agent/node/workspace/group 字段，全部按字段判断，不切分 key。`configHints: false` 时连检测 I/O 都不做，且与 `formatOnWrite` 独立。
- 测试改为：weaved 侧覆盖无配置即空、条目原样、glob marker 一层语义、越界 marker、fileTypes 过滤；插件侧覆盖表规模与 `grimoire` 身份、metadata/OMP-only 字段剥离、alternatives 统一 OR、swiftlint 不出现、仅 `.git` 的 open 不提示而 mutation 仍提示、创建为完整可解析文档 / `{}` 走 add-servers / 已有 `servers` 只给片段、open 后新建 `go.mod` 的 mutation 可见、open 后改动配置只反映当前 declarations、严格 shape（entry/fileTypes/disabled/settings/rootMarkers 非法即不提示）、disabled/custom declaration 抑制对应语言、配置抑制后删除仍可提示一次、open→mutation 与 mutation→open 同组不重复、同组不同 workspace 各一次、不同 agent 独立、alternative group 总共一次、一次多 group append 全部去重、未采纳仍不重复、close/reopen 不重复、append 失败与在飞 close 后可重试、Agent dispose/含 NUL 的 nodeId `forgetNode` 清理状态且旧 probe 不投递、`configHints: false` 零请求。§13 以上的历史验收记录保持原样。

### 当前实现：M1e dsh 内置工具策略与 PTC 临时强制 native（2026-10-30）

- `BUILT_IN_TOOL_POLICY` 只管理 dsh 内置工具，每项同时声明 `inherit | replace | disabled`、`reason` 与具体 `unlock`；`disabled` 都是带解锁条件的临时状态。其它插件及未涉及工具不隐藏、不默认拒绝。PTC 的 `run_code` 通过 `dropRunCode` 从运行时工具集删除，不假定上游开放同名注册扩展点。
- Grimoire 在安装远程工具前取得既有工具集并按策略隐藏，再注册 replace；注册失败只回滚本次 Grimoire 注册，保留宿主屏蔽与宿主原生工具，让新 Agent 创建显式失败。卸载保留屏蔽到 Agent 销毁；PTC 的额外 `run_code` 屏蔽也按同一 Agent 生命周期释放。其它插件已注册的工具不受影响。
- Node 255 项测试通过，覆盖逐项策略/理由/解锁条件、屏蔽先于注册、注册失败回滚、卸载延迟恢复、全宿主工具组合、其它插件工具不受影响与 PTC 解锁矩阵；Rust 测试、clippy、TypeScript、lint、build 与打包探针通过。
- 真实 dsh `0.2.1-rc.2` + standard Agent + loopback provider + weaved 在 `tools.mode=ptc` 下通过 90 项断言、19 次工具调用：最终 provider 请求包含远程 `read/write/edit/bash/glob/grep/lsp/res` 以及未接管的 `web_search/web_fetch/todo_write/subagent` 等，不包含 `run_code` 或 12 个 disabled 名称，既有 workspace/文件/shell/search 行为保持通过。真实 profile 未组合的工具不以 absence 冒充屏蔽差分；完整屏蔽与失败/卸载分支由上述全组合行为测试证明。

### 当前实现补充：压缩后的 LSP 示例去重寿命（2026-11-03）

- 新增 `LspConfigHints.compacted(agentId)` 窄门：只删除该 Agent 的 delivered group；Agent token、live scope、node identity 与 pending probe 全部保留，失败探测也不会被主动重试。`forgetAgent` / `forgetNode` 的既有清理语义不变。
- Arcanist 在每个既有或新建 Agent 的作用域内监听 `session/event`，只过滤 `compaction/end` 并调用上述窄门；`compaction/start` / `prune` / `summary` 不清理。未配置独立压缩子系统时该事件缺省不发出，既不提供虚假重置，也不影响其它 append 点。
- 行为测试覆盖：压缩结束后再次成功触发会重发同组、`compaction/prune` 不重置、既有 Agent 回填订阅、在飞探测不被取消、只清目标 Agent 的历史，以及 close/reopen、dispose、node identity replacement 的既有规则不变。完整门禁通过：Rust fmt/clippy 与 453 项测试，`pnpm check`，以及 Node 35 个测试文件的 460 项测试。
- 真实 dsh `0.2.1-rc.2` + standard Agent + weaved + 受控 loopback Anthropic provider 验收 15/15：实际 `/compact` 产生 start/summary/end，旧示例从 surface 压缩后，同组示例重新投递；单独真实 `compaction/prune` 不重发。内存 session、模型请求与持久化 JSONL 的记录一致；验收未使用手工 Cordis emit。

### 当前实现：sigil 独立 SDK（2026-11-03）

- §2.1 的独立 SDK 边界已落地为 `packages/sigil`；协议生成物、认证、握手、连接与请求生命周期、注册表、资源地址和协议错误均迁出插件。dsh 专属的 `fail()`、工具策略、Arcanist 与 attachment 仍归 `packages/dsh-grimoire`。
- 全局 `res` 与 Agent 工具注册都会把 SDK 的普通 `SigilError` 适配为 dsh `HarnessError`，保留既有 code、message、结构化 data 与诊断 cause；原生 `HarnessError`/`FsError` 不变。
- 删除两侧 `lib` 后的干净构建通过；Rust fmt/clippy 与 453 项测试、`pnpm check`、Node 35 个测试文件的 460 项测试通过，其中 SDK 8 个文件 114 项、插件 27 个文件 346 项。Rust TypeScript 生成物 drift 测试已指向 SDK 包。
- 真实 dsh `0.2.1-rc.2`（dsh-headless 标准 agent-loop）+ 真实 weaved + 受控 loopback provider 验收 19/19、8 次模型发起的工具调用：`res list/status` 与远程 `read` 成功，全局 `res` 和 Agent `glob` 的 `ws_unknown` 都经 `HarnessError` 保留 code；停掉 weaved 后远程 `read` 返回 `node_unknown`，没有读取同路径本机文件。dsh 该版本的失败 envelope 只序列化 `name`/`code`，结构化 `data` 仍保留在内部错误对象，不把该宿主限制记作 SDK 数据丢失。

### 当前实现补充：SigilError.data 模型投影（2026-11-03）

- 新增共享 `SigilToolErrorBoundary`，全局 `res` 与 Agent installer 注入同一实例；`SigilError → HarnessError` 的 code/message/data/cause 适配不变，成功结果的 `output.render`、LSP 诊断和 UI presentation 路径不变。
- `execute` 只在 `data !== undefined` 时按 dsh `exec.token` 保存 `{code,message,data}` 窄快照。`finalizeContent` 核对最终失败的 code/message 后追加一个 text block；模型看到编码后的详情，而不是依赖 dsh 内部 `error.info`。默认编码器输出缩进 JSON 并在 16 KiB 处显式标记截断，也可通过 `SigilFailureContentEncoder` 注入其它投影。
- 捕获只消费一次；`tools/result` 对跳过 finalizer 的路径兜底按 token 删除，插件卸载 `clearAll()`。渲染完成后局部详情引用置为 `undefined`，Map 不保存 Error/cause。编码或既有 finalizer 失败时保留 dsh 原错误内容，不用投影异常替换工具失败。
- 行为测试覆盖 data 文本可见、take-once、主动清理、并发异序完成、插件卸载批量清理、替换错误不串数据、自定义编码器、超长截断、循环数据降级，以及全局 `res` 和 Agent `glob` 的真实 socket 路径；定向 4 个测试文件 54 项测试通过。
- 完整门禁通过：Rust fmt/clippy 与 453 项测试，`pnpm check`，以及 Node 36 个测试文件的 470 项测试，其中 SDK 8 个文件 114 项、插件 28 个文件 356 项。
- 真实 dsh `0.2.1-rc.2` + standard Agent + 真实 weaved + 受控 loopback provider 验收 21/21：5 次 provider 请求、4 次模型工具调用；全局 `res` 的 `ws_path_taken` 带出 existing/name/path/reason/suggestions，Agent `glob` 的 `ws_unknown` 带出节点实际 known/name/reason。两次成功的 `res list/open` 不附加详情，失败会话均保留普通错误与详情两个 text block，无本机 fallback。

### 当前实现：MCP 手动生命周期与 tools 调用（2026-11-03）

- weaved 使用官方 Rust `rmcp 3.8.0` client 执行协议握手、请求、分页与取消；transport 外层的被动 tap 按 request id 找回 SDK 已接受的原始响应帧，不改变协议决策。保留上限与 rmcp 同为 16 MiB/frame，连接内最多保留 64 MiB；所需原帧被淘汰时显式返回 `mcp_frame_unavailable`，不回退成有损类型。workspace `.mcp.json`/`mcp.json` 仍同时存在即报错、缺失即空配置；每个 server 声明 `command`、可选 `args`/`env`/`cwd`/`disabled`，不经过 shell，环境变量只展开节点环境。open 只注册 stopped 配置，只有 `mcp.start` 拉起真实 stdio 子进程；stop/restart/close/reload 与自发断链都会取消客户端并回收子进程。
- workspace registration 同时持有 LSP 与 MCP 生命周期，身份沿用既有 `(node_id, workspace)` 路径、配置与停止代际；`RunningService` 持有启动实例、工具目录与连接取消句柄。stop、restart、restart 配置变化、client/server `notifications/tools/list_changed` 和成功 reload 都使目录失效；`mcp.list` 不启动进程，只枚举 running 实例并刷新目录，未运行、目录失效或初始化失败按相应 reason 返回 `mcp_unavailable`。
- `res mcp.start/mcp.stop/mcp.restart/mcp.list` 复用 `res` 的 `ws`/`servers` 选择器；精确工具地址复用通用 `list` 读取原生完整 Tool，`call` 接收 object `arguments`（缺省 `{}`）并透传原生 `CallToolResult`，包括 `content`、`structuredContent`、`isError`、annotations 与下游元数据；`isError` 是工具结果，不是 transport 失败。resources、prompts、MRTR follow-ups 与 tasks 未暴露。
- 协议导出、Rust/TypeScript 共源 fixture 与解析测试同步覆盖六个 MCP 方法。完整门禁通过：workspace clippy 零错误、Rust 536 项（协议 92 + weaved 444）、`pnpm check`、Node 37 个文件 486 项（sigil SDK 8 文件 119 项 + 插件 29 文件 367 项）。
- 真实验收使用 dsh `0.2.1-rc.2` standard Agent、真实 weaved WebSocket、受控 loopback model provider，以及官方 TypeScript `@modelcontextprotocol/sdk 1.32.2` 的直接 `node server.mjs` stdio 子进程。最终 114/114 assertions、40 次模型发起的工具调用；覆盖未启动三类失败、显式 start、目录/完整详情、原生 success/isError、未知 Tool/CallToolResult 扩展字段、缺失 `content`、点号工具、restart 后重新枚举、stop、close、reload、handshake 中停止与断链无本机 fallback。5 个 probe 与 2 个 slow MCP 子进程均在对应生命周期边界退出，临时 harness 与进程已清理。

- 生命周期复审后，shell guard 持有子进程直到自然退出结果已确定；显式停止仍杀整棵树，但正常退出的后台命令不再误杀其独立后代。Unix 在 wait 前发组信号，Windows 在显式停止时先杀 Job Object 再等待；LSP format 超时关闭持有未决请求的服务会话；MCP Unix 使用 `waitid(WNOWAIT)` 证明 leader 已退出且仍归本连接所有后才发组信号，再执行回收，Windows 后代也在 leader 等待前回收。协议生成器同时移除 `ts-rs` 产生的行尾空格，drift 测试继续保证 Rust/TypeScript 共源。
- 最终门禁通过：workspace clippy 零错误、Rust 549 项（协议 97 + weaved 452）、`pnpm check`、Node 37 个文件 486 项（sigil SDK 8 文件 119 项 + 插件 29 文件 367 项），`git diff --check` 无错误。修复后的真实 sigil/weaved 验收 8/8，覆盖真实 shell、rust-analyzer E0308、Node MCP 原生工具目录与调用及 workspace 停止回收。

### 当前实现补充：协议 DTO 与进程/LSP 基础设施重写（2026-11-03）

- `sigil-protocol` 的线协议 DTO 统一由 `ts-rs 12.0.1` 从 Rust 类型导出；`export-protocol-ts` 只保留方法常量、协议常量、末尾 union 与既有单文件头尾，不再维护第二套逐字段 TypeScript 接口模型。`packages/sigil/src/protocol.gen.ts` 仍是唯一 TypeScript 生成物，Rust/TypeScript 共源 fixtures 与生成物 drift 检查保留。
- shell、LSP 与 MCP 的子进程统一经 `process-wrap 10.0.1` 创建和回收：Unix 使用独立进程组，Windows 配置 Job Object；既有 stdout/stderr 流序、有界 tail、timeout/cancel、LSP 懒启动与 MCP stop/restart/close 语义保持不变。MCP 的 `rmcp` 协议边界与原始响应投影不变，只替换其 stdio child/process 所有权。
- LSP 通用 client/session 改由 `async-lsp 0.2.4` 驱动，删除本地手写 JSON-RPC dispatcher；保留 Content-Length frame 编解码、文档版本、publishDiagnostics settle、format-on-write 和多 server 隔离。受控 peer 与真实进程共用同一 client/session 路径，测试 peer 不再依赖生产 RPC 实现。
- 完整门禁通过：Rust fmt、workspace clippy 零警告、540 项 Rust 测试（协议 91 + weaved 449）；`pnpm check` 与 Node 37 个文件 486 项测试（sigil SDK 8 文件 119 项 + 插件 29 文件 367 项）。
- 真实验收通过 8 组断言：实际 sigil WebSocket 与 weaved 握手/ping、workspace 配置发现、真实 bash 输出、写后 LSP 文档版本、真实 rust-analyzer E0308 诊断、真实 Node MCP stdio 启动与原生 Tool 枚举、CallToolResult 扩展字段透传，以及 stop/workspace.close 回收。该验收直接驱动真实 sigil/weaved RPC，未把它记作 dsh UI 验收；临时 harness 与进程均已清理。

### 当前风险与平台边界（2026-11-03）

- **Windows 后台 kill 是已知功能缺口，不是已验收能力**：运行中的后台任务在 `Tree` 中没有保留可发信号的 Windows Job Object/group 状态；`ChildGuard` 只在 supervision 完成或 abandoned 清理时取得该 Job Object，因此 `job.kill` 不能可靠停止仍在运行的 Windows 后台进程树。M4 的 Windows 项在修正 `Tree`/`ChildGuard` 的所有权共享、让 kill 路径取得活动 Job Object，并通过后代进程实测前不得标记完成。
- **Windows 进程路径尚未运行验收**：本轮真实 sigil/weaved、bash、rust-analyzer 与 Node MCP 验收均在 Linux 上执行；Windows Job Object、pwsh 前台 timeout/cancel、后台 kill，以及 LSP/MCP stop/restart/close 只有代码与单元覆盖，没有真实 Windows 结果。不得把 Linux 门禁通过表述为 Windows 已验收。
- **Unix MCP 的保守回收可能遗留后代**：`waitid(..., WNOWAIT)` 不受支持、leader 没有可证明的 id，或连接已失去 leader 所有权时，清理会跳过数值进程组信号，避免误杀复用 PGID 的无关进程；leader 的后续 wait 仍有界，但后代可能存活。需要支持这些环境时，应补充可证明所有权的平台句柄/进程组机制与故障注入验收，不能退回盲目 `killpg`。

### M0：通道与资源

- dsh plugin 注册 `/sigil` upgrade；
- weaved init 生成密钥、公钥信任数组、nonce 挑战；
- hello/心跳/重连；同 `node_id` 顶替与名字冲突；
- `res://node` 列表/meta/status；
- 无本地执行。

### M1：文件与 shell

- `read`/`write`/`edit` 走 `res://fs`；
- `bash`/`pwsh` 走 `workdir`；
- 无本地 fallback；
- dsh 内置工具逐项 `inherit | replace | disabled`；PTC 临时强制 native，其它插件及未涉及工具不屏蔽；
- 错误码、取消、超时。

### M2：workspace

- `res open/start/stop/status`；
- `.agents` skills 文件读；
- LSP 预置表 + 懒启动 + `lsp` 工具；
- MCP 手动 start/stop/restart。

### M3：搜索与通知

- 单节点 glob/grep；
- `res search` fan-out；
- append 变更通知；
- `res://docs`。

### M4：Windows/Android 与细节

- Windows Job Object、pwsh 默认；
- Android 设备能力扩展位；
- 反代文档、服务模板；
- 性能/并发压测。

## 14. 已定与未决

### 14.1 已定（v0 冻结，改动需回到本文）

| 主题       | 结论                                                                                                                                                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 实现路线   | 替换 dsh 的工具实现，不替换 `ctx.fs`/`ctx.shell`/`ctx.jobs` 能力后端                                                                                                                                                                                                                                                                                              |
| sigil 形态 | **独立 SDK**（§2.1）：帧、认证、注册表、请求生命周期与 `res://` 地址语法归 SDK，不依赖任何 `@deepseek-ai/*`；插件只做 dsh 侧适配。实现位于 `packages/sigil`，插件只保留 dsh 适配                                                                                                                                                                                  |
| 本机执行   | 模型侧 fs/shell/skill/MCP 一律不走本机；dsh 内置按 §4.0 逐项 `inherit \| replace \| disabled \| excluded`，`disabled` 是带解锁条件的临时状态，`excluded` 是永久排除且继续屏蔽宿主（有 reason、无 unlock）                                                                                                                                                         |
| 内置策略   | 只管理 dsh 内置；`replace`/`disabled`/`excluded` 先屏蔽宿主再注册；disabled 与 excluded 都带开发者可见 reason，只有 disabled 带 unlock；注册失败回滚 Grimoire 注册、保留宿主屏蔽与原生工具，新 Agent 创建失败；回填失败显式报错；卸载保留 disabled/excluded 屏蔽到 Agent 销毁；其它插件工具不隐藏、不默认拒绝、不拦截（§4.0）                                     |
| PTC        | `run_code` 是 dsh 保留名，当前对每个 Agent 强制 native（临时）；解锁路线 A（本地 PTC 无宿主 fs/cwd/env 与任意 Node 内置能力，真实敌意 fs sentinel 验收）或 B（weaved `code.run`：必需 `res://fs` workdir、runtime/env/deadline/cancel/进程回收、不自动下载）；同名替换需 dsh 上游扩展点，否则改用新工具名（§4.0）                                                 |
| 文件工具   | dsh 原生 args；路径尾段不转义、不归一化；行区间按“字面文件优先”判；selector 另含逗号多区间（`:5-16,960-973`）与显式 `:img`                                                                                                                                                                                                                                        |
| 图片       | 图片读取并入 `read ...:img`（2026-11-04），`read_image` 转 `excluded`；`:img` 只收 `res://fs`，显式后缀、无内容嗅探；`fs.image` 每 256 KiB 一片 padded base64，上限 8 MiB；插件校验后存 attachment，base64 不进入模型上下文；无 attachment/MIME/modality 时发 RPC 前失败；失败复用 `path_invalid` + `illegal_on_target`（§4.8、§8.9）                             |
| shell      | 单一 `shell` 工具取代 `bash`/`pwsh`（两个内置转 `excluded`）；`workdir` 必填且是唯一路由输入，`command` 原样下发；`shell` 参数可选、省略时按节点 OS 解析并回显实际家族；fresh shell；基础 env 六项；`run_in_background` 转 `shell.start`，后台无命令超时（§4.2、第二步 §6）                                                                                       |
| 后台任务   | weaved 进程级 JobManager；dsh 断线/重启后 job 继续；weaved 重启后旧 id `gone`；单一全局 seq 跨 stdout/stderr；每 job 1 MiB 缓存、单响应 256 KiB、pump ≤16 KiB；最多 64 个 job；同节点 Agent 共享；无完成通知（§4.7、§8.9）                                                                                                                                        |
| 搜索       | scope 用名字 glob（node/ws 两段）；`maxMachines` + `fraction` 双上限，超限报错；`mode: count`                                                                                                                                                                                                                                                                     |
| `res` 工具 | 单工具 + `action` 判别联合；发现/描述分层见 §3.6，不加 `do`/`describe`/`res read`                                                                                                                                                                                                                                                                                 |
| MCP        | 只走 `res call` 两跳，不注册原生 `mcp__*` 工具；`.mcp.json` 冲突报错；显式 `mcp.start` 后 `mcp.list` 才有目录（§3.6）                                                                                                                                                                                                                                             |
| 认证       | 公钥信任数组 + nonce 挑战；无人类在场环节；地址别名必填、唯一，来自 `trusted[].name`                                                                                                                                                                                                                                                                              |
| 帧与错误码 | 八种帧、关闭码、错误码表冻结                                                                                                                                                                                                                                                                                                                                      |
| 连接       | 同 `node_id` 顶替、名字冲突拒绝、心跳 20/45s、在飞 64；同别名换 `node_id` = 身份替换，必须通知                                                                                                                                                                                                                                                                    |
| 路径       | `abs/` 三形态（posix / 盘符 / UNC）；`\\?\` 不支持；`..` 按 form 处理；模型地址是 `res://`，wire `path` 是目标机路径（§4.1）                                                                                                                                                                                                                                      |
| 文件关联   | `ws/` 与 `abs/` 都合法；`abs/` 按目标机 canonical 路径取最深已 open 根；文件访问不自动注册 ws                                                                                                                                                                                                                                                                     |
| LSP        | node + workspace 共享服务；weaved 只读 workspace `.lsp.json`/`lsp.json`（无内置表、不合并）；多匹配 server 独立进程、同版本 fan-out、按 server 聚合；默认懒启动 diagnostics，写后 500ms 内联/后台 append；可选 formatOnWrite；dsh 侧 `lsp.configHints`（默认 true）在 open 与写入后 append 一次配置示例，不写文件、不自动选择；shell 不主动重扫（§4.5、§6、§8.8） |
| 状态       | v0 全内存；workspace 与 job 随 weaved 重启销毁；dsh 断线/重启不结束 weaved 进程内的 job，公共 job id 由 `<alias>:<weaved-id>` 组成，可跨 dsh 进程解析，不依赖内存路由表                                                                                                                                                                                           |
| 文档       | `docs/**/*.md` 编译期内嵌；`read res://docs` 返回根索引；只读英文、不依赖节点；不加 `res read` 动作；索引分开列出永久排除与临时不可用的内置（§9.4）                                                                                                                                                                                                               |
| 命名       | URI 用配置别名 `name`，`node_id` 只在 meta 与替换通知；撞名报错不静默 `_2`；job 公共 id 为 `<alias>:<weaved-id>`，wire 只传 raw id                                                                                                                                                                                                                                |
| 第二步取代 | 授权、上下文与工具面以 `step-2-authority-and-context.md` 为准：node 是执行环境（一台机器可有多个 node）、grant 不是游标、保护面是 `write`/`edit`/`delete` 请求加 dsh 审批缝（wire 上为 `approval`）、`AGENTS.md` 与 skills 三级并在 `res open` 时推送、`shell` 取代 `bash`/`pwsh`、去重状态寿命不得超过消息寿命。本文中与之冲突的条目以第二步为准                 |
| 第三步补充 | 执行环境、node description、shell/direnv、devcontainer provisioning、统一 `res://` read view 与 `res://result/<id>` 结果快照以 `step-3-execution-and-resource-views.md` 为准；本文中与之冲突的条目以第三步为准                                                                                                                                                    |

### 14.2 未决

1. weaved 侧策略：`deny_roots` 之外要不要 allowlist / destructive 判定，与审计门禁一起做。
2. 人工/生物审计的形状：`pending` 状态怎么被放行。
3. LSP：多 server 的 navigation primary 判据；navigation / symbols / rename / code_actions 的参数、结果及文件修改语义。
4. MCP：idle 回收、resources/prompts（未启动服务的 `mcp.list`/详情/`call` 不隐式 spawn，见 §3.6、§7；`res call` 参数与原生结果编码已定）。
5. PTC：解锁路线 A/B 未选；同名 `run_code` 需要 dsh 上游扩展点（§4.0）。
6. 每 agent 的并发配额与公平性。
7. 首个节点怎么装（人类安装 vs 通过已有节点部署）。
8. 资源变更通知的 followup 策略。（`.agents` skills/commands 的结构已由第二步 §5 确定：skills 三级、`open` 时推送、commands 不给模型；`skill` 的解锁条件改写为“原生 skill 支持 node/workspace 级 scope”。）
9. 其余 `disabled` 项（`workflow`、`schedule_*`）的解锁判据以 §4.0 表格为准，具体实现形状待定；`working_directory` 与 `str_replace_editor` 是 `excluded`，不再列为未决。
10. 宿主侧自动加载的 `AGENTS.md` 一类上下文文件在远程 profile 下如何处置（第二步 §5.11）：目前它是策略管不到的注入面。
11. **已关闭**：~~`config.apply` 的 UI 形态~~。保护面的决定使用 dsh 的审批缝，界面与答题器由 dsh 与部署方提供，Grimoire 不自行组合答题器，也不提供“总是允许”（第二步 §4.4）。
12. Windows 后台 `job.kill` 的 Job Object 所有权修正与真实 Windows 验收，见 §13“当前风险与平台边界”；完成前 M4 Windows 项不得标记完成。

## 15. 术语速查

- **node**：一个执行环境（一组合法路径 + 一套工具链 + 一个进程命名空间），不是一台物理机器；同一台机器可以有多个 node（第二步 §2）。
- **别名（alias）**：dsh 配置 `trusted[].name` 决定的模型可见节点地址；`node_id` 只是身份。
- **workspace**：node 上的一个项目目录，承载 LSP/MCP 生命周期；显式 open。
- **sigil**：dsh 侧汇聚层/插件；网络路径 `/sigil`。
- **weaved**：节点代理。
- **`res://`**：模型可见资源命名空间。
- **`res://fs`**：文件路径命名空间（`ws/` 与 `abs/` 两种 form）。
- **`res://docs`**：插件内置的英文 Agent 功能说明与操作用例；`read` 的只读分支。
