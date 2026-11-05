# 第三步：执行环境、资源视图与结果快照

> 2026-11-03 · 状态：目标契约。本文是设计要求，不是对当前实现的宣称；哪些已经落地仍以第一步 §13 的实现记录为唯一事实来源。
>
> **2026-11-04 决定**：`read_image` 并入 `read`，用显式 `:img` 后缀选择图片（`res://fs/<node>/...:img`），不做扩展名或内容嗅探；`read_image` 内置转 `excluded`。selector 语法增补逗号分隔多区间（`:5-16,960-973`）。`:conflicts`、SQLite/DB、PDF、archive、video 明确不属于 read view。
>
> 本文把后续需求收敛为两组：
>
> 1. **执行环境与授权**：node/workspace 配置、node description、shell、direnv、devcontainer provisioning。
> 2. **统一资源读取与结果快照**：所有可读 `res://` 资源共用 read view 与 `:selector`；不可重放的大输出落到 `res://result/<id>`。
>
> `node description` 是第二组 read view 的一个小切片，不单独扩展成第三种资源体系。

---

## 0. 与第一步、第二步的关系

| 类别     | 处理方式                                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 被补充   | 第二步 §2 的 node 字段、§3 的 grant 与判定位置、§6 的 shell；第一步 §3.1 的 node 字段、§3.2 的 workspace、§3.4 的 `res://` 语法、§4.2 的 shell、§4.4 的 `res`、§8.5 的请求载荷、§10 的错误码、§14.1 的相关冻结行 |
| 被细化   | 第二步 §3 的 `allowed` 计算、workspace 只收窄、`open` 不扩权；第二步 §6 的 shell 家族与 workdir；第一步 §4.5 的 read 窗口与 selector                                                                             |
| 新增     | node description、`direnv` 环境解析、隐藏配置文件的唯一性、统一 `res://` read view、`res://result/<id>` 快照、`res://node/<name>/description`                                                                    |
| 保持不变 | 反向连接与认证、八种帧与关闭码、固定工具面、无本地 fallback、weaved 是节点 owner、`res://docs` 内置只读、全内存状态边界、`abs/` 三形态、保护面是 `write`/`edit`/`delete` 请求加人批（第二步 §4）                 |

本文不重述已经冻结的细节。与第一步、第二步冲突的条目，以本文为准；本文只对旧文档做最小化指向与改写。

### 0.1 仍未完成的前置项

本文不改变第一步、第二步的完成状态。以下项目仍未实现或仍未决：

| 项目                                                                                 | 当前状态                                                                                        |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| LSP 导航 action（definition / references / hover / symbols / rename / code_actions） | 只有 `diagnostics` 与 format-on-write                                                           |
| Windows Job Object、Android 设备扩展位                                               | 未开始                                                                                          |
| PTC 解锁路线 A / B                                                                   | 未选，继续强制 native                                                                           |
| 每 Agent 并发配额与公平性                                                            | 未决                                                                                            |
| `.agents/skills` 的远程语义与 `skill` 工具                                           | 只当普通文件读；`skill` 仍 disabled                                                             |
| `authorize(request)` 钩子                                                            | 恒真                                                                                            |
| weaved 侧 `deny_roots` 之外的策略                                                    | 本文件新增目标，尚未实现                                                                        |
| 全局 `AGENTS.md` 注入面                                                              | 未解决                                                                                          |
| 保护面审批界面                                                                       | 已定：用 dsh 审批缝与部署方答题器，Grimoire 不自行组合（第二步 §4.4）；队列实现状态见第一步 §13 |
| Windows 后台 `job.kill` 的 Job Object 所有权                                         | 未修复                                                                                          |

### 0.2 当前实现缺口

| 目标                                         | 当前代码                                                                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| node `description`                           | 已实现；registry 文本与 `read res://node/<name>/description`                                                                                                           |
| node `[sandbox]` / `machine` / `isolation`   | 已实现节点配置；Linux bwrap 执行，macOS/Windows backend 为 fail-closed stub                                                                                            |
| workspace `.weaved.toml`                     | 已实现：只读隐藏文件、相对路径/环境变量展开、节点 ceiling 检查、原子 open                                                                                              |
| shell 默认 ws 级、`global_shell`、ws `shell` | 已实现；workspace 内默认无 shell，ws 外需 `global_shell`，家族选择覆盖六种协议 shell                                                                                   |
| direnv                                       | 已实现 Linux：open 阻塞解析、超时/未信任/非法输出、环境注入、allow/config 保护；其它平台 fail closed                                                                   |
| process grant                                | 已实现：`grant_capabilities` 独立于 roots；shell/LSP/MCP 起进程前复核                                                                                                  |
| 隐藏配置文件唯一性                           | 已实现；可见 `lsp.json` / `mcp.json` 被忽略                                                                                                                            |
| 统一 `:selector`                             | 已实现 `read` 的 fs/docs/node description/node meta/ws meta/result；含 `:raw`、单行、区间、`:A+count`、开区间、tail、逗号多区间与 `:img`；`skill`、MCP descriptor 未接 |
| `read ...:img`                               | 已实现；`read_image` 宿主内置转 `excluded`，图片只经显式后缀读取、无嗅探                                                                                               |
| `:conflicts`、SQLite/DB、PDF、archive、video | 明确不在 read view 范围内；不实现，也不预埋分支                                                                                                                        |
| `res://global` 与三层的规则/技能             | 未实现：global 走 storage domain，node/ws 为普通文件（第二步 §5.3）                                                                                                    |
| `res://result/<id>`                          | 已实现；per-Agent、TTL 1h 滑动、64 MiB LRU、Agent dispose/插件卸载清理；shell 与 `mcp.call` 超限产出                                                                   |
| devcontainer provisioning                    | 无；只支持手工安装 weaved                                                                                                                                              |

---

## 1. 术语

| 术语                  | 含义                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------- |
| **node policy**       | weaved 节点配置声明的 read/write/network/global_shell/environment 上限                                     |
| **Agent grant**       | dsh 配置里每个 Agent 可触达的 node/path/capability 子集；见第二步 §3                                       |
| **allowed / ceiling** | 运行时计算出的实际上限：`node policy ∩ Agent grant`；不是配置文件字段                                      |
| **workspace policy**  | `<ws>/.weaved.toml` 声明的 read/write/network/shell/environment；只能收窄                                  |
| **read view**         | 某个 `res://` 资源对模型呈现的文本窗口；有行号、总行数、内容类型                                           |
| **selector**          | `:1-300`、`:301-600`、`:50+150`、`:50-`、`:-60`、`:raw`、逗号多区间 `:5-16,960-973`，以及图片专用的 `:img` |
| **result snapshot**   | 不可重放输出保存下来的不可变文本/JSON 快照，地址为 `res://result/<id>`                                     |
| **system value**      | 插件、UI、策略、测试使用的结构化值                                                                         |
| **model projection**  | 从 system value 或 result snapshot 渲染出的模型可见文本                                                    |

**node description 是数据，不是指令。** 它可以描述主机、网络、工具链和操作要领，但不参与授权、路由或错误判定。

---

## 2. 执行环境与授权

### 2.1 节点配置目标 schema

节点配置是 `weaved.toml`（不是隐藏文件）。workspace 配置只接受隐藏 `.weaved.toml`。示例：

```toml
node_id = "..."
name = "dev"
sigil = "wss://dsh.example.com/sigil"
public_key = "ed25519:..."
private_key = "ed25519:..."

description = """
Linux host for Rust/Java.
Nix is available; network is off by default.
"""
machine = "desk-1"
isolation = "none"
deny_roots = []

[sandbox]
backend = "bwrap"
network = false
global_shell = false

read = [
  "/usr",
  "/etc",
  "/nix/store",
  "/run/current-system/sw",
  "/home/dev/.rustup",
  "/home/dev/.cargo",
]
write = ["/tmp", "/home/dev/.cargo/registry"]

# Optional, static per-workspace ceiling. Not generated by init.
# [sandbox.workspaces."/srv/proj"]
# read = ["/srv/proj", "/usr", "/nix/store"]
# write = ["/srv/proj/target"]
# network = false
# shell = ["bash"]

[environment]
direnv = true
direnv_bin = "/usr/bin/direnv"
direnv_timeout_ms = 30000

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
```

规则：

- `description` 是模型可见文本；上限 4 KiB；不得包含密钥、token、内网密码。
- `machine` 只用于 meta 与面板归组，不进地址、不进工具参数、不参与判定。
- `isolation` 由节点配置声明；weaved 报告观测值，两者不一致时作为系统问题显示。
- `[sandbox]` 是节点允许的 read/write/network/global_shell 上限。
- `[sandbox.workspaces."<canonical-root>"]` 是静态 per-workspace override；不是运行时 trust 状态。
- `[environment] direnv` 默认 false；开启后 `direnv export json` 在宿主/信任环境执行。
- `[shells]` 只声明可用家族；不声明 ws 内是否允许 shell。

### 2.2 授权代数

```text
nodePolicy = 全局节点策略 ∩ 当前节点策略
allowed    = nodePolicy ∩ Agent grant
workspacePolicy 必须 ⊆ allowed；否则拒绝 open
没有 .weaved.toml -> effective = allowed
```

规则：

- `res open` 只注册 workspace 与服务上下文，不扩权。
- `.weaved.toml` 不能授权，只能收窄或声明需求。
- 没有 trusted/untrusted 运行时状态；所有 workspace 一视同仁。
- 某个 workspace 需要更高上限时，只能修改节点/Agent 的静态配置，不能用运行时 trust 按钮。
- `open` 校验失败时不注册 workspace、不写 catalog、不返回 start hint；`abs/` 仍可用于检查与修复。
- 如果 `.weaved.toml` 声明了能力但 `allowed` 不满足，`open` 失败并返回 `ws_config_denied`，不静默降级。

### 2.3 Shell

规则：

- ws 外默认没有 shell；只有节点 `global_shell = true` 且 Agent grant 含 shell 时，`abs/` workdir 才可执行。
- ws 内默认没有 shell；只有 `.weaved.toml` 的 `shell` 显式开启。
- `shell = true` 表示节点默认家族，不是所有家族。
- `shell = "bash"` 表示单个家族；`shell = ["bash", "sh"]` 表示允许集合。
- 允许的家族必须在节点 `[shells]` 中存在且可执行；否则 `shell_unavailable`。
- `.weaved.toml` 不能写 shell 绝对路径；自定义 shell 先写进节点 `[shells]`，workspace 只引用名字。
- `workdir` 在 open ws 内时使用该 ws 的 effective policy；在 ws 外时使用 node shell 能力与节点策略。
- 后台 job 与前台使用同一家族解析和同一 sandbox policy。

### 2.4 Direnv

规则：

- `[environment] direnv = true` 表示节点允许 direnv；默认 false。
- `.weaved.toml` 的 `[environment] direnv = true` 表示该项目声明需要 direnv；false 表示永不激活，即使 `.envrc` 已 allow。
- workspace 未声明 `direnv` 时继承节点开关；显式 false 是唯一 opt-out。
- 节点关闭 direnv 而 workspace 声明 true 时，默认 open 失败 `environment_unsupported`；`open.direnv=false` 可进入修复模式。
- `res open` 参数 `direnv` 默认 true；传 false 只对本次 open 生效，用于检查/修复，不修改持久配置。
- `effective = node.direnv && workspace.direnv && open.direnv`。
- `direnv = true` 时 open 阻塞解析；超时、未 allow、非法 JSON、direnv 失败都让 open 失败，不注入上一版环境。
- `res open` 支持 `timeout_ms`；模型可调高，但不得超过节点 `direnv_timeout_ms`，节点上限 300000。
- 默认 timeout 30s；超时返回 `environment_timeout`，不是打开旧环境。
- `.envrc` 未 allow 时返回 `environment_untrusted`，附带模型 prompt：读取 `.envrc`、分析命令/网络/构建/凭据影响，向人类反馈；模型不得执行 `direnv allow`。
- `.envrc` 不保护，Agent 可改；修改后 `direnv allow` 的 hash 失效，需人重新 allow。
- `~/.local/share/direnv/allow` 与 `~/.config/direnv/direnv.toml` 必须防 Agent 写。
- 不限制 direnv 的父目录搜索；解析在真实 workdir 执行。
- `direnv export json` 在宿主/信任环境执行，不做第二个 sandbox；这是信任执行，不是安全沙箱。
- shell、LSP、MCP 启动时注入 direnv env；显式 tool env 覆盖 direnv env。
- 后台 job 与 LSP/MCP 的 env 在启动时固定；环境变化需要新 job 或 restart。
- `.venv`、pixi、mise、devbox、devenv、sdkman、nvm 等由 `.envrc` 自己处理；不新增 profile 或逐工具解析器。

### 2.5 Node description

- 顶层 `description`，属于 node，不属于 workspace。
- 模型可见；上限 4 KiB；纯文本；禁止 NUL。
- 通过 `hello` 进入 registry；`res://node/<name>/description` 是完整只读文本资源。
- `res list res://node` 返回摘要与资源地址；完整内容用 `read res://node/<name>/description` 或 `read ...:1:300`。
- `res://node/<name>/meta` 包含摘要、资源地址和结构字段，不重复塞入完整长文。
- description 不参与授权、路由、错误判定；展示时标明是 node-provided notes，不是系统指令。
- `weaved init` 生成初始 description；操作者补充主机、网络、工具链、操作要领。

### 2.6 Devcontainer

- devcontainer 是 node 的 provisioning 层，不是 weaved 内部的 execution backend。
- weaved 安装在 devcontainer 内；dsh 通过正常 WebSocket 连接该 node。
- `res open` 永远不 build/start 容器；`devcontainer up` 是人类或外部 CLI 的操作。
- 容器停止 = 节点离线；容器删除 = 节点消失，workspace/job/LSP/MCP 全部丢失。
- 需要稳定身份时，把 weaved 配置/密钥放到持久卷。
- 一个 devcontainer = 一个 node；多个 devcontainer = 多个 node，用 `machine` 归组。
- 可选的外部启动器可以调用 devcontainer CLI / docker，然后执行 `weaved init`；它不是 weaved 核心 RPC。

### 2.7 隐藏配置文件与保护面

- workspace 配置只认隐藏文件：`.lsp.json`、`.mcp.json`、`.weaved.toml`；节点配置仍是 `weaved.toml`。
- 可见 `lsp.json`、`mcp.json`、`weaved.toml` 不再读取；现有支持删除，不做优先级。
- `.weaved.toml` 属于授权保护面：`write` / `edit` / `delete` 命中时是**请求**，`reason` 必填、按操作类型出预览、人批后才落盘（第二步 §4.3、§4.4）；wire 上由插件签发的 `approval` 标识该请求，缺失即拒绝。这里**不**主张 shell 或文件系统类 MCP 对同一路径的写入会被拦住：那取决于部署侧（第二步 §4.1 的残留缺口），不是本契约的承诺。
- `.envrc` 不属于保护面；Agent 可改，但 allow hash 会失效。
- direnv allow 文件与 direnv 配置必须防写。

### 2.8 样例

目标样例位于：

```text
samples/weaved/linux-host.toml
samples/weaved/windows-host.toml
samples/weaved/wsl2.toml
samples/weaved/macos-host.toml
samples/weaved/linux-container.toml
samples/workspace/rust.toml
samples/workspace/java.toml
```

这些是目标 schema 样例，不是当前 weaved 可直接加载的生产配置；Android 暂不提供。

---

## 3. 统一 `res://` 读取视图

### 3.1 可读资源

所有可读资源共用 read view：

```text
res://fs/<node>/...
res://docs/...
res://node/...
res://node/<name>/description
res://ws/...
res://global/...
res://mcp/...
res://result/<id>
```

`read` 接受上述地址；`res` 的 `list` / `status` / `open` / `mcp.*` 保持 action 语义，不新增 `res read`。

图片不是另一种资源根，而是 `res://fs` 的显式子形态：`read res://fs/...:img` 返回 image attachment，而不是文本窗口；`read_image` 不再注册，宿主内置永久屏蔽。非 fs 资源加 `:img` 是 `path_invalid`，不回退文本或本机。

以下读取形态明确不在本视图内，也不预埋：`:conflicts`、SQLite/DB 查询、PDF 抽取、archive 枚举、video 帧/字幕。它们既没有 `res://` 地址，也不由 `read` 按扩展名或魔数自动分派；需要时用节点上的工具处理，`read` 保持“文本窗口 + 显式图片”。

### 3.2 Selector 语法

统一使用现有形式：

```text
:raw
:
:N
:A-B
:A-B,C-D
:A+count
:A-
:-count
:img
```

规则：

- fs 保留 literal-first：字面文件存在时读字面文件；不存在才应用 selector。
- 非 fs 资源直接应用 selector；它们没有字面文件可竞争。
- 逗号多区间按文件顺序返回，保留原始行号；重叠或相邻区间合并，footer 用 `5-16, 960-973` 这种 `a-b, c-d` 形式标注实际覆盖范围。
- `:img` 不是行区间：它只对 `res://fs` 生效，把该次读取解析成图片分支并返回 attachment；不带 `:img` 的路径始终按文本读取，不因扩展名或魔数改走图片。`res://docs`、`res://node/...`、`res://ws/...`、`res://result/...` 加 `:img` 是 `path_invalid`。
- selector 只匹配末尾、不含 `/`；Windows 盘符冒号后跟 `/`，不会被误判。
- MCP 工具名中的冒号必须 percent-encoded；不能与 selector 竞争。
- 非法 selector 不自动猜测，保持字面路径或报 `path_invalid`。
- 不在语法内：`:conflicts`、SQLite/DB、PDF、archive、video 专用 selector。未识别的后缀留在路径里，不会被解释成隐式读取模式。

### 3.3 文本投影与内容类型

- 普通 JSON 文件是文本，例如 `package.json`；系统不解析 workspace 依赖。
- 工具结果的 system value 是 typed JSON；模型看到的是 canonical text projection。
- 结构化资源需要稳定序列化：推荐 canonical pretty JSON，键排序；同一 snapshot 内行号稳定。
- 模型侧可以截断文本；system JSON 不能被截断成非法 JSON。
- 二进制/图片不强行文本化：图片只能经 `read ...:img` 作为 attachment 返回；没有 `:img` 时一律按文本读取，不做扩展名或魔数嗅探。
- 不在文本投影范围内：`:conflicts`、SQLite/DB、PDF、archive、video。`read` 不解析这些格式，也不把它们伪装成 `text/plain` 或 `application/json`。
- MCP 原生 `content[]` 中的 image/resource 不折叠成 base64 文本；保留链接/附件语义。

### 3.4 `read` 返回

统一窗口：

```json
{
  "path": "res://node",
  "offset": 1,
  "lines": [{ "number": 1, "text": "..." }],
  "totalLines": 1200,
  "resolved_as": "lines",
  "content_type": "text/plain"
}
```

fs 继续返回 `version`、`workspace`、`resolved_as`；其它资源不伪造这些字段。

图片读取（`read ...:img`）返回 `{ path, image }`，`image` 是 attachment 引用（`attachmentId`、`mediaType`、`bytes`、宽高，可选 `originalDimensions`），不套文本窗口字段，也不返回 base64。

### 3.5 静态资源

- node description、node/ws list/meta、`res://global` 白名单文件、MCP descriptor、docs：可重读。技能与规则是普通文件，不是静态资源。
- list 只返回摘要与资源地址；完整内容按需 `read`。
- 不因为输出大就自动创建 result；静态资源直接读原地址。

### 3.6 Job

- background job 继续使用 `job_output` 的 `from_seq` / `limit_bytes` cursor。
- 本阶段不把 job 输出强行映射成 `:1-300`；cursor 与行 selector 是两种语义。
- 后续可选增加 `res://job/<id>` 只读视图，但必须解决“输出持续增长”和“保留窗口被淘汰”的快照语义。

### 3.7 `write` / `edit` / `delete` 排除

- `write` / `edit` / `delete` 是操作，不是可读资源；`delete` 是本轮加入的第三个操作。
- **selector 平面只属于 `read`**：`write` / `edit` / `delete` 一律不解析尾段 `:`，冒号是字面路径字符，不是读取模式（第一步 §4.1）。
- 保持结构化、语义化结果，按操作区分：
  - `write`：创建/更新、版本、诊断/格式化结果；
  - `edit`：替换次数、命中、版本、诊断/格式化结果；
  - `delete`：规范化目标路径、实际删除的条目（`deleted`，带 `kind` 与可选字节数）、`count`（等于 `deleted.length`，不是枚举规模）、逐条失败（`failed`，带路径与原因）；删除没有 `version`，也没有前置条件回读。
- 部分失败如实报告：已删条目与失败条目分开列出，不谎报整体成功；递归成员里出现保护目标时，整次调用在删除任何东西之前被拒，不降级成逐条失败。
- system value 与 model projection 分开：`edit` 的结构化 value 可以保留 `before` / `after` 供 UI/policy/observation；模型实际看到的是 `output.render` 文本。当前 render 只是确认句，不包含完整文件。
- OMP-like diff-first projection 是后续增强：模型看到有界 diff 与必要上下文，而不是完整 `before` / `after`；不导入 OMP `EditTool` 包。
- 不进入 result store。

---

## 4. 结果快照

### 4.1 `res://result/<id>`

- 只读、不可变快照；只存模型文本投影与 metadata，不存 typed JSON/二进制。
- 按调用方 Agent 作用域解析；不能跨 Agent 读取；Agent dispose 清空该 Agent 的全部 result。
- `id` 不可预测。
- 支持与其它资源相同的 read view 与 selector。
- 固定在 dsh 插件侧；node 侧不在 v1。
- TTL 1 小时，每次 read 刷新；每 Agent 64 MiB；超过上限按 LRU 淘汰最旧结果，TTL 不清除。
- 单个结果超过 64 MiB：拒绝 `result_too_large`，不截断保存；fs 日志等可重读源直接读源，不走 result。
- dsh 重启后默认丢失；需要跨重启时再设计持久化。

### 4.2 生产者

| 来源                                 | 处理                                                                |
| ------------------------------------ | ------------------------------------------------------------------- |
| foreground shell                     | 完整 tail 保存为 result；模型看 preview + `res://result/<id>`       |
| `mcp.call`                           | 完整 `CallToolResult` 或文本投影保存为 result；系统保留 typed value |
| background job                       | 继续 `job_output` cursor，不重复造 result                           |
| fs/docs/node/ws/skill/MCP descriptor | 可重读，不使用 result                                               |
| `write` / `edit` / `delete`          | 不进入 result                                                       |

### 4.3 System value 与 model projection

- producer 先产生完整 system value；
- 若 system value 超过 wire/内存上限，producer 必须拒绝或返回 `result_too_large`，不能截断成非法 JSON；
- 模型 projection 超限时，保存完整 projection 为 result，返回 preview + result URI；
- 系统仍使用 typed value，不以截断文本替代。

### 4.4 footer

```text
Output truncated: showing lines 1-300 of 1200.
Read more: res://result/<id>:301-600
```

静态资源则指向原资源：

```text
Output truncated: showing lines 1-300 of 1200.
Read more: res://node:301-600
```

### 4.5 生命周期与安全

- TTL、LRU、每 Agent 上限必须显式配置。
- result 不跨 Agent 共享；ID 不进入其它 Agent 的可见结果。
- 不记录 result 内容到普通日志；可能含秘密。
- result 清理必须覆盖 Agent dispose、插件卸载、TTL 到期。
- 需要跨重启/跨节点时，单独设计 node 侧结果存储；不要偷偷落到本地磁盘。

---

## 5. 实现顺序

1. **统一 read view 与 node description 小切片**：`read` 支持 node/description、node/ws/meta、docs、result 占位；selector 解析统一；description list 摘要 + text resource。
2. **隐藏配置与执行环境授权**：只认隐藏文件；节点 `[sandbox]`、`machine`、`isolation`、`description`、`global_shell`；workspace `.weaved.toml`；`allowed` 计算；open 原子失败。
3. **Shell 收敛**：ws 内默认无 shell；`shell` 家族选择；`global_shell`；workdir 策略；错误码。
4. **Direnv**：host/trusted 解析；阻塞 open；timeout；prompt；`direnv=false` 修复；shell/LSP/MCP env 注入；allow 文件保护。
5. **Result store**：先 foreground shell 与 `mcp.call`；`read res://result/<id>`；TTL/LRU/per-agent。
6. **静态资源补齐**：skill、MCP descriptor、docs 的 read view；job 视图另行决定。

每一步都必须先更新第一步 §13 的实现记录，再改变完成状态。

---

## 6. 已否决与暂缓

| 项                                                        | 结论 | 理由                                                                                           |
| --------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------- |
| 可见 `lsp.json` / `mcp.json` / `weaved.toml`              | 否决 | 两个名字带来优先级与隐藏文件误导；只保留隐藏名                                                 |
| named profiles（rust / rust-strict 等）                   | 否决 | 多一层命名与信任语义；节点 allowlist + workspace 直接声明更简单                                |
| trusted/untrusted 运行时状态                              | 否决 | 所有 workspace 一视同仁；提高权限只靠静态配置                                                  |
| direnv 第二个 sandbox                                     | 否决 | 工具链太多（nix/pixi/mise/devbox/devenv/sdkman/nvm）；选择宿主/信任执行                        |
| direnv 失败回退旧环境                                     | 否决 | 版本差距会造成难以理解的开发状态；失败即 open 失败                                             |
| 全局 JSON 字节截断                                        | 否决 | 破坏结构化值/JSON/schema；只截模型 projection                                                  |
| 所有结果都另建 virtual path                               | 否决 | 静态资源直接读原地址；只有不可重放输出落 result                                                |
| result 覆盖 `write`/`edit`                                | 否决 | 操作结果语义强，压缩会破坏理解                                                                 |
| devcontainer 作为 weaved backend                          | 否决 | 容器生命周期/构建/端口应属 provisioning，不属执行节点                                          |
| ws 任意 shell 绝对路径                                    | 否决 | 节点必须控制可执行文件；ws 只引用 `[shells]` 名                                                |
| 直接导入 OMP `EditTool` 包                                | 否决 | 依赖 `pi-natives`、agent-core、本地 fs、LSP、approval 与 OMP session；与 weaved 远程执行不兼容 |
| OMP-like 多模式 edit（patch/hashline/apply_patch/sloppy） | 暂缓 | 先保持 exact replace；未来作为独立契约实现，不混入本次                                         |
| Android 本次范围                                          | 暂缓 | 先不做样例与实现                                                                               |

---

## 7. 待定

| 项                                           | 状态                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| result store 放 dsh 侧还是 node 侧           | 已定：dsh 插件侧；node 侧不在 v1                                                      |
| result TTL、每 Agent 大小上限、LRU 策略      | 已定：1h 滑动；64 MiB/Agent；超限 LRU                                                 |
| 单个 result 超过 64 MiB                      | 已定：拒绝；可重读源直接读源                                                          |
| OMP-like edit 的 diff projection / 多模式    | 暂缓：先保持 exact replace；未来用现有 `diff` 包实现有界 diff，不导入 OMP 包          |
| 结构化 JSON 的稳定投影                       | 待定：canonical pretty JSON 还是 JSONPath                                             |
| `res://job/<id>` 是否提供                    | 先保留 `job_output` cursor；后续再定                                                  |
| direnv env 是否过滤 `DIRENV_*`               | shell 保留；LSP/MCP 是否过滤待定                                                      |
| MCP image/resource content 的统一表示        | 待定；不能折叠成 base64 文本                                                          |
| `:conflicts`、DB/SQLite、PDF、archive、video | 已定：不属于 read view；不实现也不预埋（2026-11-04）                                  |
| 图片读取入口                                 | 已定：并入 `read ...:img`；`read_image` 转 `excluded`；显式后缀、无嗅探（2026-11-04） |
| Windows/macOS sandbox 后端                   | 目标契约已写；实现与真实验收未开始                                                    |
| `.agents/skills` 的远程语义                  | 沿用第二步 §5；本次不扩展                                                             |
| description 的 list 摘要长度                 | 建议 256~512 bytes；meta/resource 完整                                                |
| hidden config 删除的迁移提示                 | 待定；不做可见文件优先级                                                              |

---

## 8. 对旧文档的具体修订

| 位置                     | 修改                                                                         |
| ------------------------ | ---------------------------------------------------------------------------- |
| 第一步文件头             | 增加 step-3 的补充/取代声明                                                  |
| 第一步 §3.1              | node 增加 `description`；`machine`/`isolation`/`sandbox` 由 step-3 细化      |
| 第一步 §3.2              | workspace `.weaved.toml`、只收窄、open 原子失败                              |
| 第一步 §3.4              | `res://node/<name>/description`、`res://result/<id>`、统一 selector          |
| 第一步 §4.2              | shell 默认 ws 级、`global_shell`、ws `shell`、无任意路径                     |
| 第一步 §4.4              | `res` 不新增 read action；统一 read 走 `read`                                |
| 第一步 §4.5              | read 支持所有可读 `res://` kind；selector 统一                               |
| 第一步 §4 / §4.8 / §14.1 | `read_image` 转 `excluded`，图片并入 `read ...:img`；selector 增补逗号多区间 |
| 第一步 §8.5              | `direnv`、`result` 与 shell env 注入相关载荷                                 |
| 第一步 §10               | 增加 `ws_config_denied`、`environment_*`、result 相关错误                    |
| 第一步 §14.1             | 增加 step-3 指向行；受影响行以 step-3 为准                                   |
| 第二步 §2                | node description、`machine`、`isolation`、`sandbox` 的配置与报告             |
| 第二步 §3                | node policy + workspace policy + Agent grant 的交集；open 失败语义           |
| 第二步 §6                | shell 默认关闭、global_shell、ws shell、家族选择                             |
| 第二步 §9                | 增加 step-3 的修订行                                                         |

---

## 9. 验收

### 9.1 Node description

- list 返回摘要与资源地址，不返回完整长文。
- `read res://node/<name>/description` 返回全文；`:1-300` 可用。
- description 超过 4 KiB / 含 NUL / 含秘密时按配置错误或截断策略处理。
- description 不参与授权、路由、错误判定；模型可见文本标注来源。

### 9.2 执行环境与授权

- 可见配置文件不再读取；只认 `.lsp.json`、`.mcp.json`、`.weaved.toml`。
- `allowed = node policy ∩ Agent grant`；workspace 超出时 open 失败且不注册。
- 没有 `.weaved.toml` 时 effective = allowed；shell 仍默认关闭。
- per-workspace override 静态生效，不是 trust 状态。
- shell：`shell=true` 用默认家族；family/list 限定；不可用家族 `shell_unavailable`；ws 外需 `global_shell`。
- `.weaved.toml` 不能写 shell 绝对路径。

### 9.3 Direnv

- `direnv=true` 阻塞 open；超时/失败/未 allow 即 open 失败，不注入旧环境。
- `open.direnv=false` 注册 workspace、`environment=skipped`、base env。
- `.weaved.toml direnv=false` 即使 `.envrc` 已 allow 也不激活。
- `.envrc` 修改后 allow hash 失效；allow 文件不可由 Agent 写。
- shell/LSP/MCP 注入 env；显式 tool env 覆盖。
- 默认 timeout 30s；节点上限 300000；模型不可超过。

### 9.4 Devcontainer

- `res open` 不 build/start 容器。
- 容器停止 = node offline；重启 = 新 node，除非配置/密钥持久化。
- 外部 launcher 可以启动容器并执行 `weaved init`；不进入核心 RPC。

### 9.5 统一 read view

- `read` 支持 fs/global/docs/node/ws/mcp/result；selector 统一，含 `:raw`、单行、区间、`:A+count`、开区间、tail、逗号多区间与 `:img`。
- 三层的规则与技能都是普通文件（`res://fs/...` 或 `res://global/...`），没有独立的 skill 资源根；`write`/`edit`/`delete` 对它们与普通文件同一语义，保护面按目标判定。
- fs literal-first 保留；非 fs 直接应用；逗号多区间合并重叠/相邻区间并按文件顺序返回。
- 图片只经显式 `read ...:img` 读取；`read_image` 转 `excluded` 且不注册；路径不带 `:img` 时不做扩展名或内容嗅探。
- `:conflicts`、SQLite/DB、PDF、archive、video 不在 read view 内，不实现也不预埋。
- JSON 文件按文本读；工具结果 system value 与 model projection 分离。
- 二进制/图片不强行文本化；图片返回 attachment，不返回 base64。
- `write`/`edit`/`delete` 不支持 selector，不进入 result。
- selector 平面只属于 `read`：`write`/`edit`/`delete` 不解析尾段 `:`，冒号按字面路径字符处理。

### 9.6 Result

- foreground shell 与 `mcp.call` 超限时返回 preview + `res://result/<id>`。
- result 只读、per-agent、TTL/LRU、大小上限；不可跨 Agent。
- TTL 1h 每次 read 刷新；64 MiB/Agent；超限 LRU 淘汰最旧，TTL 不清除；Agent dispose 清空。
- 单结果超过 64 MiB 拒绝 `result_too_large`；fs 日志等可重读源直接读源，不落 result。
- `read res://result/<id>:1-300` 可用。
- 不把结构化 JSON 砍成非法 JSON；不把 result 内容写入普通日志。
- job 继续用 `job_output` cursor；不重复造 result。
