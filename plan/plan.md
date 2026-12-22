# Grimoire 计划

> 2026-11-05 · 单一事实来源。合并自 step-1..4，按语义重写。
>
> **2026-11-05 决定**：
>
> - 沙盒、保护面、审批与 per-Agent 授权（`grants`）整体移除。所有写入都是普通写入；所有已连接节点对所有 Agent 可见；`trusted` 仅用于握手认证。
> - **模型不构造地址**。所有目标由字段给出（`node`、`workspace`、`path`），列表返回字段，模型复制字段；不引入 `res://` 或任何虚拟调用路径。
> - `node` 是注册别名；`workspace` 是节点内目录的**别名**，由 `workspace open` 绑定到真实路径；`path` 才是真实路径。
> - 新增 `anchor`：把当前 node/workspace 钉成默认值，供后续调用省略字段。
>
> **2026-11-17 决定（P10）**：`anchor`、grouped 工具和旧 `node`/`workspace` 双字段调用已删除。当前模型面恰好 41 个 flat 工具，每个只接受一个 `target`；默认目标由 `set_default_target` 管，权限固定在 Agent 创建时。§1–§21 的早期描述只保留历史理由，冲突时以 §22–§29 为准。
>
> **2026-11-18/19 读面修订**：行为契约见 `plan/read-surface.md`，实施流程与代码样例见 `plan/target.md`。虚拟阅读面统一 Markdown，实际文件与已存正文保持原文，两者共用折叠行预算；item / real-line profile 已退休，`lsp_stat` / `lsp_capabilities` 增加既有 selector，`lsp_request` 执行一次并以 `result_read` 续读封存结果。R1–R6 已验收；最终脚本与真实模型证据见 `docs/mode-acceptance.md` 的 R6 记录。
>
> **2026-12-21 目标与租约修订**：§31 补充 §25–§26。发现结果与后台任务通知应给出可直接使用的授权目标；宿主重启后继续处理已登记的工作区释放请求。
>
> **信任公理（历史）**：模型被当作完全可信——不会犯错、不会主动越权、不会被提示词注入。除节点握手认证外，不考虑任何与模型执行相关的安全问题。P4 的 target permissions 与子 Agent 权限子集是行为契约和防误用边界，不把该公理改写为对外部攻击者的安全模型。

---

## 1. 目标与非目标

### 1.1 目标

- 把模型的执行面搬到远程：文件、shell、搜索、LSP、MCP、后台任务都发生在节点上，不在 dsh 宿主本机。
- 一个 Agent 可以同时操作多台机器；节点是执行环境，不是物理机器（一台机器可以有多个 node）。
- 工具按资源族拆分，参数显式；模型不拼路径、不解析地址。
- 小型任务用 `set_default_target` 设定当前 Agent 的默认目标,后续调用只传业务字段;跨节点时显式 `target` 覆盖。
- 节点侧自描述:`hello` 上报名称、版本、能力、`agents_root`;`node_info` 提供主机说明。
- dsh 只负责模型、上下文、会话与 UI；Grimoire 只替换工具实现，不替换 `ctx.fs` / `ctx.shell` / `ctx.jobs` 能力后端。

### 1.2 非目标（v0）

- 不做人类在场验证、审批、保护面、沙盒、per-Agent 授权。
- 不做虚拟寻址：没有 `res://`，没有 `dev://`，没有需要用字符串拼接的资源路径。
- 不做本地回退：任何远程资源失败都不会悄悄读写 dsh 本机。
- `run_code` 暂不开放；PTC 路线未选。

---

## 2. 架构

```text
dsh 进程
  ├─ arcanist（core，不依赖 dsh）
  │    └─ domain / ports / sources / tools / render
  └─ dsh-grimoire 插件（adapter）
       ├─ 工具适配:41 个 flat 契约(read/write/edit/delete/shell/glob/grep/
       │            node_*/ws_*/result_*/mcp_*/lsp_*/job_*/wait/set_default_target)
       ├─ 上下文:workspace open 推送、技能索引、去重
       └─ 存储：ctx.storageDomain（global 层）
            │  WebSocket /sigil（sigil SDK）
            ▼
        weaved（Rust，每节点一个）
            ├─ fs / shell / job / search
            ├─ workspace（LSP、MCP 进程与服务生命周期）
            └─ 节点身份与 state dir
```

- **sigil 是独立 SDK**：帧、认证、注册表、请求生命周期归 `packages/sigil`，不依赖任何 `@deepseek-ai/*`；插件只做 dsh 侧适配。
- **weaved 是节点 owner**：workspace、LSP/MCP 进程、job 都是节点全局状态；dsh 断线不结束节点上的 job。
- **传输**：WebSocket；dsh 只提供 HTTP，至少 localhost/内网/VPN 或用户反代。节点只出站访问 `/sigil`。
- **认证**：Ed25519 公钥必须在 `trusted` 数组里，并通过 nonce 挑战；别名唯一，撞名报错。
- **不做 interop**：不实现第二套协议。

---

## 3. 连接与协议

### 3.1 帧

| type                    | 方向           | 作用                    |
| ----------------------- | -------------- | ----------------------- |
| `hello` / `auth`        | weaved → sigil | 建连与认证              |
| `challenge` / `welcome` | sigil → weaved | 认证挑战与接受          |
| `request`               | sigil → weaved | 一次调用                |
| `response`              | weaved → sigil | 终态，成功或失败        |
| `event`                 | weaved → sigil | 同一 request 的流式分片 |
| `cancel`                | sigil → weaved | 取消，可重复收到        |
| `notify`                | weaved → sigil | 非请求通知，无 `id`     |

- `id` 由 sigil 生成（ULID），连接内唯一。
- `deadline_ms` 是相对时长。
- `agent` / `session` 只作日志标签。
- 每个 request 只有一个 `response`；`cancel` 后补一条 `cancelled` 的 response。
- 未知 `type` 或坏 JSON → `4006 bad_frame` 并关连接。
- 每连接在飞 request 上限 64，超出 `overloaded`。
- 心跳：20s ping / 45s 无 pong 视为掉线；未完成 request 以 `node_offline` 失败。
- 关闭码：`4001` 未认证、`4002` 版本不兼容、`4003` 被顶替、`4004` 过载、`4005` 服务端关停、`4006` 帧非法、`4007` 名字冲突。
- 自动重连：`4001/4002/4003/4006/4007` 终止；其余 backoff 1s→30s；request 不排队重放。
- `protocol_version` 为 `"3"`；`"2"` 在握手阶段被拒。

### 3.2 方法

```text
node.info  node.ping
fs.stat  fs.read  fs.readRange  fs.list  fs.write  fs.edit  fs.delete  fs.glob  fs.grep  fs.image
shell.run  shell.start
job.list  job.get  job.wait  job.kill
workspace.open  workspace.close  workspace.reload  workspace.status  workspace.list
mcp.list  mcp.start  mcp.stop  mcp.restart  mcp.describe  mcp.call
lsp.start  lsp.stop  lsp.request
```

- 用 `workspace.*` 而不是 `ws.*`，避免与 WebSocket 混读。
- 技能与规则没有专用方法：node/ws 两层就是 `fs.*` 与 `search.*`；global 层由插件走 storage domain。

### 3.3 通知

`notify` 的 `kind` 是开放字符串，消费方忽略不认识的 kind。当前：

| kind               | 载荷                                             | 语义                                  |
| ------------------ | ------------------------------------------------ | ------------------------------------- |
| `mcp_idle_stopped` | `{workspace, server, idle_ms}`                   | 节点回收了闲置的 workspace MCP server |
| `job_finished`     | `{agent?, id, status, exit_code?, bytes, lines}` | 后台 job 已进入终态，result 已封存    |

普通节点通知默认只注入为带标签消息，不 `followup`、不唤醒空闲 Agent；`job_finished` 是完成 advisory，按 §26 在 Agent 空闲时必须唤醒。

---

## 4. 节点

### 4.1 配置

节点配置是 `weaved.toml`：

```toml
node_id = "..."
name = "dev"
sigil = "wss://dsh.example.com/sigil"
description = """Linux host for Rust/Java."""

machine = "desk-1"

[mcp]
idle_ms = 900000

[environment]
direnv = true
direnv_bin = "/usr/bin/direnv"
direnv_timeout_ms = 30000

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
```

- 配置只读，可 ConfigMap 挂载；身份与密钥在 `<state-dir>/identity.toml`（0600，目录 0700）。
- `<state-dir>` 解析：`--state-dir` > `WEAVED_STATE_DIR` > 平台默认。
- 旧配置里的身份字段仍可读，首次启动迁移一次并告警。
- `weaved init` 只写 state dir，配置骨架走 stdout。
- `machine` 只用于展示归组；`description` 是模型可见文本，上限 4 KiB。
- `global_shell` 是执行策略：`false` 时 workdir 必须在某个 open workspace 内。
- `[shells]` 声明可用家族与绝对路径。
- **不存在** `[sandbox]`、`[protect]`、`deny_roots`、`isolation`；节点不包装子进程。
- `.weaved.toml`（workspace 策略）不再读取。

### 4.2 服务生命周期

- 一个 weaved 绑定一个节点身份；同一 `node_id` 重连顶替旧连接；不同 `node_id` 占用在线别名报 `4007`。
- 节点重启后 workspace、LSP/MCP 进程、job 全部消失；旧 job id 返回 `gone`。
- 心跳与重连见 §3.1。

### 4.3 Devcontainer

- devcontainer 是 provisioning 层，不是 weaved 内部 backend；weaved 安装在容器内。
- `workspace open` 永不 build/start 容器；`devcontainer up` 是人类或外部 CLI 的操作。
- 容器停止 = 节点离线；容器删除 = 节点消失。
- 需要稳定身份时，把配置/密钥放到持久卷。
- 一个 devcontainer = 一个 node；多个 devcontainer = 多个 node，用 `machine` 归组。

### 4.4 平台边界

- Windows：`job.kill` 的 Job Object 所有权修正与真实 Windows 验收未完成。
- macOS：Seatbelt 相关实现随沙盒删除。
- Android / iOS：`agents_root` 由平台定义；没有可写文件系统时 node 层不存在（fail soft）。

---

## 5. Workspace

`workspace` 是**别名**，不是路径：

```text
(node, name) ──绑定──▶ 真实绝对路径
```

### 5.1 绑定

```json
workspace { "action": "open", "node": "dev", "path": "/home/dev/proj" }
→ { "node": "dev", "name": "proj", "path": "/home/dev/proj",
    "services": { "mcp": ["files"], "lsp": ["pyright"] } }
```

- `name` 省略时由目录 basename 推导；推导出的名字与该节点已有绑定冲突时**拒绝**（`ws_name_taken`，`error.data` 给候选名），不自动加后缀——显式命名是调用方的事（`docs/workspaces.md:63`，实现与文档一致）。
- 绑定后，`workspace` 就是后续调用的句柄；真实路径只作为数据返回。
- `workspace list {node?}` 返回 `{node, name, path, services}`。
- `workspace status {node, name}` 返回实时状态。
- `workspace close {node, name}` 解除绑定；`reload` 重读 `.mcp.json` / `.lsp.json`。
- `open` 同名 `ws_name_taken`；同路径不同名 `ws_path_taken`；根不存在原子失败。
- 文件访问不会自动注册 workspace。

### 5.2 地址里的角色

- `node` = 节点别名；
- `workspace` = 目录别名；
- `path` = 真实路径：有 workspace 时相对，无 workspace 时绝对。

三者不重叠；`workspace` 不能当路径用，`path` 不能当别名用。

---

## 6. 寻址：一个 `target` 字段

### 6.1 规则

- 每个需要目标的工具只有一个可选 `target` 字符串：`global`、`node:<name>` 或 `ws:<name>`。
- `path`、`server`、`tool`、`uri`、`id` 等仍是独立字段；模型复制列表返回的字段，不拼接地址。
- 显式 `target` 整组替换当前 Agent 的默认目标，不做 node/workspace 合并。
- 所有读取动作共用一个 `selector`：文本按真实行或 folded 段，列表按项；`raw` 只在声明允许的 profile 可用。
- 每个分页结果带 `next_selector`；调用方原样传回，不自己算下一页。
- 图片是 `read` 的一个 image selector token，不是独立的 `mode` 参数。

### 6.2 `set_default_target`

```json
{ "target": "ws:proj" }
```

- 提供 `target` 时替换当前 Agent 的默认目标；省略时清空并返回 `{ "target": null }`。
- 显式 `target` 整组覆盖默认值：`node:dev` 不继承默认 workspace，`ws:proj` 也不继承默认 node。
- 子 Agent 不继承父 Agent 的默认目标；创建时可用 `default_target` 指定，之后只能在自己的权限内调用 `set_default_target`。
- 默认目标只是省略参数的人机便利，不是权限边界；每次调用仍按 `target` 做授权。
- `ws_ls` 省略 `target` 时列出所有可见 workspace，不回退到默认 node。

### 6.3 解析顺序

```text
显式 target  >  当前 Agent 的默认 target  >  target_invalid (reason: target_missing)
```

- `target` 在离开宿主前解析：空 name、`.` 段、非法字符是 `target_invalid`（`malformed_target`）。
- 每个工具声明允许的 target kind；kind 不符是 `target_invalid`（`kind_not_allowed`），例如十五个 `lsp_*` 只接受 `ws:`。
- `ws:<name>` 经宿主 workspace catalog 解析：唯一命中则使用；没有是 `workspace_unknown`，多个是 `workspace_ambiguous` 并带候选 node。
- 授权先于存在性：`target_denied` 不泄露目标是否存在。
- `path` 和 `workdir` 对 `ws:` 相对、对 `node:` 绝对；`global` 使用 global 虚拟层的相对路径。

---

## 7. 文件、搜索与删除

### 7.1 `read`

```json
{ "node": "dev", "workspace": "proj", "path": "src/a.ts", "selector": ["1-200"] }
```

- `target` 可省略（使用当前 Agent 默认目标）。
- 有 workspace：`path` 相对；无 workspace：`path` 绝对。
- 节点 `stat` 决定结果：文件 → 文本页；目录 → entries。
- 读前读后各 stat 一次；变化返回 `file_changed`。
- 文件默认 `1-300` 行，目录默认 `1-2000` 项；`max_bytes` 只限制本次页面，`total_lines` 是资源总行数。
- 页面停在真实行/项边界并返回 `next_selector`；目录超过 2000 条源上限时 `truncated: true`，不伪造续读。
- `mode: "img"` 只对文件；返回 attachment，不返回 base64，且拒绝 selector。

### 7.2 `write` / `edit`

```json
{ "node": "dev", "workspace": "proj", "path": "src/a.ts", "content": "..." }
```

- `write`：创建或整文件替换，UTF-8，字节原样；同目录临时文件 + `sync_all` + atomic rename。
- `edit`：字面替换；零命中 `edit_no_match`，多处命中未 `replace_all` 报 `edit_ambiguous`。
- 读后写与 stale 检测保留；版本是观察值，不是模型参数。
- 观察表在**节点**（`crates/weaved/src/observe.rs`）：每条 link 一份，`path → {version, at}`，`WATCH_TTL` 10 分钟（当前是常量，不是节点配置），上限 4096 条，过期条目按需清理；重连从空开始。
- `fs.read`（文本与图片）记录返回的版本；`fs.write`/`fs.edit` 记录自己产出的版本。
- 前置条件：目标不存在 → 创建；目标存在但本 link 未读过 → `not_observed`；读过但已过期 → `watch_expired`；显式给版本 → 先比版本，再要求存在同名版本的观察。
- 观察按 **link** 共享：共用同一 link 的多个 Agent 看到彼此的读取；写入成功后刷新该条目（写链不强制重读）。
- 不使用 `fs/observed` 事件；插件只保留 `path → version` 映射给版本命名，不再 stat 目标、不执行 TTL。
- 没有 `reason`、预览、审批、`approval` 字段。

### 7.3 `delete`

```json
{ "node": "dev", "workspace": "proj", "path": "src/old", "recursive": true }
```

- 符号链接删链接本身，不跟随。
- 非空目录未带 `recursive` 是 `path_invalid` + `not_empty`。
- 先完整规划后变更；递归超过 10000 条整体不删（`too_many_entries`）。
- 部分失败逐条报告；删除没有 version 与前置条件。

### 7.4 搜索

- `glob` / `grep` 单节点；`target` 可省略（使用默认目标）。
- `grep` 支持 `mode: count`；默认跳过 hidden/ignored，不跟随 symlink。
- 二进制非 UTF-8 跳过；CRLF 返回文本不含 CR。
- 多节点 fan-out 由插件负责，结果按节点分组。

---

## 8. Shell 与后台任务

### 8.1 `shell`

```json
{ "node": "dev", "workspace": "proj", "workdir": "src", "command": "pnpm test", "shell": "bash" }
```

- `target` 可省略（使用默认目标）；`workdir` 必填。
- 有 workspace：`workdir` 相对；无 workspace：绝对。
- 单一 `shell` 工具取代 `bash` / `pwsh`；省略 `shell` 按节点 OS 解析，结果回显实际家族。
- 每次 fresh shell；基础 env 六项；`run_in_background` 转 `shell.start`。
- 没有沙盒、没有用于隔离的进程包装；`process_wrap` 只承担进程树所有权（SIGTERM→SIGKILL、drop 时清理），不是 confinement。Windows Job Object 的 ownership 修正仍未完成（§15.1）。

### 8.2 Job

- weaved 进程级 JobManager；dsh 断线/重启后 job 继续；weaved 重启后旧 id `gone`。
- 单一全局 seq 跨 stdout/stderr，只用于结果内部的真实行编号；job 输出通过 `result { node, id, selector }` 阅读，没有 `job_output` 游标。
- 每 job 1 MiB 缓存、单响应 256 KiB、pump ≤16 KiB；最多 64 个 job；同节点 Agent 共享。
- `job_ls { targets?: string[] }`：省略 `targets` 时列出所有可见 target 的 job；给数组时跨一个或多个 target 过滤，空数组报错。它不退回默认目标，避免模型必须逐 target 查找。
- 宿主 fan-out 节点 `job.list` 后统一聚合：每项带 `target`、`id`、`status` 和 label；同一节点经 node/ws 别名看到的同一 job 按 `(node, id)` 去重。按 target、job 顺序稳定排序，selector 与 `next_selector` 作用于合并列表；单 target 失败显式列入错误，不能静默当成空列表。
- 运行中的 job 无论是否有输出、是否重定向 stdout/stderr，都必须出现在 `job_ls`；完成 advisory 只负责终态提醒，不承担发现职责。
- 完成时 node 写 `end` 并发 `job_finished`；宿主把完成 advisory 投递给启动它的 Agent：忙时注入下一步，空闲时 follow-up 唤醒。
- 统一 `wait` 可同时等待多个 job 与 subagent，支持 `all` / `any`；任意消息或 advisory 到达即打断并返回 pending；完成 advisory 归生产者，带 result id 或完整最终结果。完整契约见 §26。

---

## 9. 上下文与技能

### 9.1 三层

| 层     | 规则文件                                            | 技能                                                        |
| ------ | --------------------------------------------------- | ----------------------------------------------------------- |
| global | `global` 工具的 `AGENTS.md`                         | `global` 工具的 `skills/<name>/SKILL.md`                    |
| node   | `read` 的 `{node, path: "<agents_root>/AGENTS.md"}` | `{node, path: "<agents_root>/skills/<name>/SKILL.md"}`      |
| ws     | `read` 的 `{node, workspace, path: "AGENTS.md"}`    | `{node, workspace, path: ".agents/skills/<name>/SKILL.md"}` |

- `agents_root` 是节点上报的绝对路径，平台定义；缺席表示 node 层不存在。
- 技能没有专用动词：`read` / `write` / `edit` / `delete` 就是文件动词。
- 同名不合并、不静默覆盖。

### 9.2 `workspace open` 推送

推送条目是字段，不是地址：

```json
{ "tier": "ws", "kind": "rule", "node": "dev", "workspace": "proj",
  "path": "AGENTS.md" }
{ "tier": "node", "kind": "skill", "node": "dev",
  "path": "/home/dev/.agents/skills/report/SKILL.md", "name": "report" }
{ "tier": "global", "kind": "skill", "name": "report",
  "path": "skills/report/SKILL.md" }
```

- node 规则、ws 规则与嵌套路径（只列路径）、ws/node 技能索引、global 技能索引。
- 宽到窄；正文 8 KiB 截断；每根 ≤32 条；描述 ≤200 字符；来源包装。
- 去重：agent × node identity × workspace × 渲染内容 hash；首次 open、内容变化、该 agent `compaction/end` 后各一次。
- 任何来源失败只写 `[push notes]`，`open` 仍成功；整次推送 10s 上限。

### 9.3 宿主注入

- 用户全局链（`$DSH_HOME/AGENTS.md`、`<agentsHome>/AGENTS.md`）保留，是会话基线。
- 宿主项目链关闭：bundle patch 置空两个候选列表。
- 需要恢复时用 `samples/dsh/host-project-rules.patch.yml`。

### 9.4 global 存储

- `grimoire_files`：key = 相对路径，`{body, updatedAt}`，body ≤ 64 KiB，`single` layout。
- `grimoire_audit`：append-only，只记 domain / op / key hash / outcome。
- 域在 `ctx.inject(['storageDomain'], …)` 里打开；没有域时 global 工具返回 `storage_unavailable`。
- 写入直接 `Apply.domain`；没有 `reason`、预览或审批。
- 删除整个技能一次删除（≤32 个 key，部分失败逐条报告）。
- 域里不得出现秘密。

---

## 10. 工具面

当前模型面由 `conformance/tools/*.pkl` 固定为恰好 41 个 flat 工具；每个工具的参数、target kind、selector profile、timeout 和 advisory 以 Pkl 为准，人类可读表与逐工具说明见 `docs/index.md`。分组如下：

| 组               | 工具                                                                                                                                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 节点与 workspace | `node_ls`、`node_info`、`ws_open`、`ws_close`、`ws_ls`、`ws_stat`                                                                                                                                                                                          |
| 默认目标         | `set_default_target`                                                                                                                                                                                                                                       |
| 文件与搜索       | `read`、`write`、`edit`、`delete`、`glob`、`grep`                                                                                                                                                                                                          |
| 执行             | `shell`、`job_ls`、`job_kill`、`wait`、`subagent`                                                                                                                                                                                                          |
| 结果             | `result_ls`、`result_read`                                                                                                                                                                                                                                 |
| MCP              | `mcp_ls`、`mcp_tool_describe`、`mcp_tool_call`、`mcp_res_ls`、`mcp_res`、`mcp_reload`                                                                                                                                                                      |
| LSP              | `lsp_ls`、`lsp_stat`、`lsp_capabilities`、`lsp_diagnostics`、`lsp_definition`、`lsp_implementation`、`lsp_type_definition`、`lsp_references`、`lsp_hover`、`lsp_symbols`、`lsp_code_actions`、`lsp_rename`、`lsp_rename_file`、`lsp_request`、`lsp_reload` |

跨工具流程由 `grimoire-workflow` system section 承载：先 `node_ls`/`ws_open`/`set_default_target`，再按 target 调用；列表返回字段并原样复制；任何 `next_selector` 原样传回；MCP 与 LSP 都先列 server，再按各自工具调用。

### 10.1 发现与调用

- `mcp_ls` 列 server/tool summary；`mcp_tool_describe` 返回唯一完整 Tool；`mcp_res_ls`/`mcp_res` 读写资源；`mcp_tool_call` 执行；`mcp_reload` reconcile 配置。
- 十五个 `lsp_*` 工具全部 workspace-only，`timeout` 以秒计且必填；`lsp_reload` 是唯一 LSP 生命周期工具。
- 不注册 `docs` 工具；错误 message 直接给出下一步。
- 所有静态资源读取只用字段 + selector 续读，不把静态资源转成 stored result。

### 10.2 结果形状

结果形状以当前 operation 投影为准，文档逐工具列出；通用规则是：

- 分页读取带 `text`/`entries` 或列表字段，以及 `next_selector?`、`truncated`、`total`。
- 文件读取带 `version`；写/编辑带新 `version` 与 `before`/`after`。
- 超预算执行与 MCP 动态调用返回 stored result id，由 `result_read`/`result_ls` 读取。
- 失败统一为 `error.code` + `message` + `data`；目标与权限错误在离开宿主前判定。

### 10.3 预算

- 每个 selector profile 的默认页由 Pkl/`READ_CAPABILITIES` 固定：列表 300 或 64/32，logical 2000 folded units，real-line 300，image 单 token。
- MCP schema 只在 `mcp_tool_describe` 显式请求时返回。
- 超出预算的动态结果进入 stored result；静态读取只返回 `next_selector`，不转 result。

---

## 11. 存储

- 插件与 Grimoire 的持久状态只走 `ctx.storageDomain`（`defineDomain` / `domainTable` / `open`）。
- provider 是部署选择：JSON（默认）、官方 SQLite、第三方 PG；Grimoire 不实现自己的 PG 适配器。
- 域：`grimoire_files`（v1）与 `grimoire_audit`（v1）。
- `ctx.storageDomain` 不可用：`global` 工具返回 `storage_unavailable`；写入 fail closed。
- 后端失败不更新内存、不静默重试；版本不兼容拒绝打开；缓存损坏只影响性能。
- 不放进域：result 内容（在节点 `streams` 目录）、credentials、trust、节点身份。

---

## 12. 安全

安全面限定为两项：**节点握手认证**与 §25 的**子 Agent 目标权限**。

- 入站认证：Ed25519 公钥必须在 `trusted` 数组里，并通过 nonce 挑战。
- 传输：至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。
- 地址别名必填、唯一；不同 `node_id` 占用在线别名报 `4007`；`global` 另为保留虚拟节点名。
- 根 Agent 的目标权限由部署决定；子 Agent 只能获得父 Agent 权限的子集，所有目标调用按 §25.3 检查。

除此之外不增加安全流程：

- 不做审批、沙盒、路径保护、注入防护或人类在场验证。
- 不为了“防模型”记录审计、不做危险操作确认、不做限时免提醒。

被删除的审批、保护面、沙盒等设计备份在 `plan/security-deferred.md`；§25 的目标权限是委派边界，不恢复那套通用审批/授权系统。

---

## 13. 错误模型

`code` 是稳定标识，永不复用；`message` 允许改、不允许被解析。

| 产生方         | code                                                | 语义                                                                                                                                         |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| sigil          | `node_unknown`                                      | 节点不存在                                                                                                                                   |
| sigil          | `node_offline`                                      | 已知节点当前未连接                                                                                                                           |
| sigil          | `node_degraded`                                     | 已连接但能力不完整                                                                                                                           |
| sigil          | `target_required`                                   | 调用缺少 target，且当前 Agent 没有默认目标                                                                                                   |
| sigil          | `unauthorized`                                      | 公钥不在 trusted，或签名不通过                                                                                                               |
| sigil          | `name_conflict`                                     | 不同 `node_id` 占用在线别名                                                                                                                  |
| sigil          | `ws_unknown`                                        | workspace 别名不存在                                                                                                                         |
| sigil          | `ws_ambiguous`                                      | 只给了 workspace，多个节点同名                                                                                                               |
| sigil          | `target_required`                                   | shell 缺 workdir                                                                                                                             |
| sigil          | `target_invalid`                                    | 目标字段组合非法，如 global 同带 workspace、workspace 没有 node                                                                              |
| sigil          | `target_denied`                                     | 解析后的 node/workspace/global 不在当前 Agent 权限内；先于目标存在性与 RPC 路由                                                              |
| sigil          | `scope_invalid` / `scope_too_broad` / `scope_empty` | 搜索 scope 语法/预算/空匹配                                                                                                                  |
| sigil          | `timeout` / `cancelled`                             | 超时/取消                                                                                                                                    |
| sigil          | `version_mismatch`                                  | 协议版本不兼容                                                                                                                               |
| sigil / weaved | `bad_frame`                                         | 帧非法，或 selector 参数不在协议允许的形状                                                                                                   |
| sigil / weaved | `overloaded`                                        | 在飞请求或 retained job 超限                                                                                                                 |
| weaved         | `ws_name_taken` / `ws_path_taken`                   | workspace 重名/路径占用                                                                                                                      |
| weaved         | `ws_not_started`                                    | workspace 未 start                                                                                                                           |
| weaved         | `path_invalid`                                      | 相对/绝对形态不合法、越界、不存在；`data.reason` 区分 `not_found`、`escapes_workspace`、`illegal_on_target`、`not_empty`、`too_many_entries` |
| weaved         | `precondition_failed`                               | `already_exists`、`stale_version`，或 `ws_in_use`（其他 Agent 仍持有 workspace，close 未改变状态）                                           |
| weaved         | `edit_no_match` / `edit_ambiguous`                  | 字面替换零命中/多处命中                                                                                                                      |
| weaved         | `shell_unavailable`                                 | 节点未配置对应 shell                                                                                                                         |
| weaved         | `lsp_unavailable` / `mcp_unavailable`               | 服务不可用                                                                                                                                   |
| weaved         | `gone`                                              | job/workspace 随重启消失                                                                                                                     |
| weaved         | `upstream_error`                                    | 上游错误，或读前读后文件变化                                                                                                                 |

- 字段校验失败是 schema 错误，不是 `path_invalid`。
- `error.data` 只放结构化补充；程序按 code 路由，不解析 message。
- 图片失败复用 `path_invalid` + `data.reason: illegal_on_target`。
- 分工：`node_*` / `ws_*` 由 sigil 在路由前判；`path_*` / 能力类由 weaved 判。
- 握手只接受 `"3"`；`"2"` 在握手阶段直接被拒，所以没有跨版本 selector 兼容路径。

---

## 14. 实现状态与门禁

- Rust：`cargo fmt`、严格 clippy、`cargo test` 通过；测试计数见测试输出。
- Node：`pnpm check`、`pnpm test` 通过；测试计数见各包 `pnpm test` 输出。
- 已实现：P10 平铺 41 工具面（`node_ls`/`node_info`、`ws_*`、`set_default_target`、`read`/`write`/`edit`/`delete`、`glob`/`grep`、`shell`、`job_ls`/`job_kill`、`result_ls`/`result_read`、六个 `mcp_*`、十五个 `lsp_*`、`wait`、`subagent`），每个目标工具只接受一个 `target`；默认目标整组替换；权限与子 Agent 权限子集；`grimoire-workflow` system section。
- 已实现（Rust §17）：`fs.list`、`machine`、LSP UTF-16 navigation、MCP resources/templates、`lsp_exited`/`mcp_catalog_changed`、协议 `"3"`。
- 已移除：沙盒、保护面、审批、grants、`res://` 工具面、旧 `docs` 工具、grouped `node`/`workspace`/`anchor`/`global`/`result`/`mcp`/`lsp`/`job` 注册及其 action 分支；`docs/` 保留给人。
- 真实 dsh + weaved E2E：13 个场景 134 项检查通过（standard 基线、默认目标、文件循环、页/目录、global、MCP、LSP、shell/job、错误码、协议版本、图片、stored result、wait）；真实模型全量 E2E 21/21 通过，证据见 `plan/llm-problems.md` §10。
- 未实现：Windows Job Object、PTC、MCP prompts、每 Agent 并发配额、`WATCH_TTL` 节点配置、macOS/Android/iOS 特定工作；macOS Seatbelt 随沙盒删除。
- 已实现（§27–§29）：共享 `result-core` native/WASM、宿主 result provider、global result/MCP 后端；Pkl `execution`/`advisories` 的运行时消费、单一 wait 账本、空闲唤醒和完成 advisory 去重。
- 2026-11-10 归并：原 `plan/pending.md` 的实现差异已并入 §5.1 / §7.2 / §8.1 / §10.1 / §13 / §16.3 / §19，未完成项进了 §15.1；该文件随后删除。

---

## 15. 未决与已否决

### 15.1 未决

| 项                 | 状态                                                                      |
| ------------------ | ------------------------------------------------------------------------- |
| MCP prompts        | 后续候选，见 §24.2；resources 已实现                                      |
| 资源变更通知       | `mcp_catalog_changed` / `lsp_exited` 已发；没有通用 resource changed kind |
| PTC 路线 A/B       | 未选                                                                      |
| 每 Agent 并发配额  | 未决                                                                      |
| Windows Job Object | 未修正                                                                    |
| observe TTL 是常量 | `WATCH_TTL = 10 min`，未做成节点配置                                      |

### 15.2 已否决

| 项                                                | 结论                         |
| ------------------------------------------------- | ---------------------------- |
| 虚拟寻址（`res://` / `dev://` / `kind@scope://`） | 否决；字段寻址，模型不拼地址 |
| 人类在场验证/审批/保护面                          | 否决                         |
| 沙盒/文件系统隔离/网络隔离                        | 否决                         |
| per-Agent grant/收窄                              | 否决                         |
| 原生 `mcp__*` 动态工具                            | 否决                         |
| 一个 `read` 带 `kind` 判别                        | 否决；按资源族拆工具         |
| 限时免提醒（自动 yolo）                           | 否决                         |
| 一个 weaved 管多环境                              | 否决                         |
| 逐 shell 增加工具名                               | 否决                         |
| 信任数组进数据库                                  | 否决                         |

---

## 16. TypeScript 结构：arcanist + adapter

> 历史设计（2026-11-10）。本节保留包边界与领域划分的理由，但其中的 `anchor` 工具、grouped pseudocode 和 `resolveScope(args, anchor, …)` 签名已被 P10 平铺面取代；当前契约以 §22–§29 与 `packages/arcanist/src/tools/registry.ts` 为准。

目标：**领域逻辑放一个不依赖 dsh 的 `arcanist` 包；dsh 侧只做接入与转换。**

### 16.1 包边界

```text
packages/sigil          协议 SDK：帧、认证、注册表、RPC 类型（已不依赖 dsh）
packages/arcanist       领域核心：scope/anchor/path/sources/tools/render（不依赖 dsh）
packages/dsh-grimoire   dsh 适配：注册工具、系统提示、事件、存储域、运行时端口
```

依赖方向：

```text
dsh-grimoire ──▶ arcanist ──▶ sigil
      └──────────────▶ sigil
```

- `arcanist` 的 `package.json` **不得**出现 `@deepseek-ai/*` 或 `dsh-*`。
- `arcanist` 不 import `cordis`、`@deepseek-ai/dsh-*`、dsh 的 `defineTool`、`Context`、`HarnessError`。
- 用 oxlint `no-restricted-imports` 在 `arcanist` 里禁止 `@deepseek-ai/*`；CI 单独构建 `arcanist` 验证无 dsh 依赖。

旧的 `packages/dsh-grimoire/src/arcanist/`（LSP 预设/hints/runtime）**语义作废**，不迁移、不沿用其目录或名字。新 `arcanist` 是 core 包；LSP 相关能力由 core 的 `sources/lsp.ts` 重新实现，预设数据若仍需要，作为 core 的数据重新引入，而不是把旧模块搬进新包。

### 16.2 core 内部

```text
packages/arcanist/src/
  domain/     scope.ts anchor.ts path.ts errors.ts
  ports/      rpc.ts bindings.ts storage.ts results.ts clock.ts
  sources/    node.ts workspace.ts fs.ts mcp.ts lsp.ts global.ts result.ts job.ts shell.ts
  tools/      spec.ts node.ts workspace.ts read.ts write.ts ... （每工具一个 spec）
  render/     read.ts write.ts mcp.ts lsp.ts （model 文本投影）
  index.ts
```

- **domain**：纯函数。`resolveScope`、anchor 整组替换、相对/绝对路径规则、错误类型。
- **ports**：能力接口。`RpcPort`、`BindingPort`、`GlobalStorePort`、`ImagePort`、`Clock`。
- **sources**：端口实现，只依赖 ports；不依赖 dsh。
- **tools**：中立的 `ToolSpec`；类型与签名见 §16.2.1。
- **render**：`value → content` 的纯投影；可单测。

### 16.2.1 规范伪代码

下面的签名是规范；实现必须同形。任何偏离先改本节。

#### 类型

```ts
type NodeName = string
type WorkspaceName = string
type Json = JsonValue

interface Anchor {
  readonly node?: NodeName
  readonly workspace?: WorkspaceName
}

interface Scope {
  readonly node: NodeName
  readonly workspace?: WorkspaceName
  readonly root?: string // workspace 绑定的真实根
}

interface Window {
  readonly selector?: readonly string[]
  readonly maxBytes?: number
  readonly mode: 'text' | 'img'
}

interface CallContext {
  readonly agentId: string
  readonly signal: AbortSignal
  readonly deadlineMs?: number
  readonly log: Logger
}

interface ToolOutcome {
  readonly value: Json
  readonly content: ContentPart[]
  readonly isError?: boolean
}

interface ToolSpec<A extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject
  execute(args: A, ctx: ToolContext): Promise<ToolOutcome>
}

interface ToolContext extends CallContext {
  readonly anchor: Anchor
  readonly bindings: BindingPort
  readonly anchors: AnchorStore
  readonly fs: FsSource
  readonly mcp: McpSource
  readonly lsp: LspSource
  readonly global: GlobalSource
  readonly results: ResultSource
  readonly node: NodeSource
  readonly workspace: WorkspaceSource
  readonly shell: ShellSource
  readonly job: JobSource
  readonly wait: WaitSource
  readonly metrics: Metrics
}
```

#### ports

```ts
interface BindingPort {
  nodesFor(workspace: WorkspaceName): NodeName[]
  root(node: NodeName, workspace: WorkspaceName): string
  list(node?: NodeName): Promise<WorkspaceSummary[]>
  bind(node: NodeName, path: string, name?: WorkspaceName): Promise<WorkspaceSummary>
  unbind(node: NodeName, name: WorkspaceName): Promise<void>
}

interface AnchorStore {
  get(agentId: string): Anchor
  replace(agentId: string, anchor: Anchor): Anchor
}

interface Metrics {
  observe(tool: string, milliseconds: number, agentId: string): void
}

interface ShellSource {
  run(scope: Scope, input: ShellInput): Promise<ToolOutcome>
}

interface JobSource {
  list(scope: Scope, selector?: readonly string[]): Promise<ToolOutcome>
  kill(input: JobKillInput): Promise<ToolOutcome>
}

/** Host-side composition over node job waits and subagent activation results. */
interface WaitSource {
  wait(input: WaitInput): Promise<ToolOutcome>
}
```

#### resolveScope

```ts
function resolveScope(
  input: { node?: NodeName; workspace?: WorkspaceName },
  anchor: Anchor,
  bindings: BindingPort,
): Scope {
  const node = input.node ?? anchor.node
  const workspace = input.workspace ?? anchor.workspace

  if (!node && !workspace) {
    throw new CoreError('node_required', 'pass node or set anchor')
  }

  if (!node) {
    const candidates = bindings.nodesFor(workspace!)
    if (candidates.length === 0) throw new CoreError('ws_unknown', workspace!)
    if (candidates.length > 1) {
      throw new CoreError('ws_ambiguous', workspace!, { candidates })
    }
    return {
      node: candidates[0],
      workspace,
      root: bindings.root(candidates[0], workspace!),
    }
  }

  return {
    node,
    workspace,
    root: workspace ? bindings.root(node, workspace) : undefined,
  }
}
```

#### sources

```ts
interface FsSource {
  read(scope: Scope, path: string, win: Window): Promise<ToolOutcome>
  write(scope: Scope, path: string, content: string): Promise<ToolOutcome>
  edit(scope: Scope, path: string, op: EditOp): Promise<ToolOutcome>
  delete(scope: Scope, path: string, recursive: boolean): Promise<ToolOutcome>
  glob(scope: Scope, path: string, pattern: string): Promise<ToolOutcome>
  grep(scope: Scope, path: string, pattern: string, opt: GrepOpts): Promise<ToolOutcome>
}

interface McpSource {
  list(scope: Scope, server?: string): Promise<ToolOutcome>
  call(scope: Scope, server: string, tool: string, args: Json): Promise<ToolOutcome>
  resource(scope: Scope, server: string, uri: string): Promise<ToolOutcome>
  control(scope: Scope, op: 'start' | 'stop' | 'restart', server?: string): Promise<ToolOutcome>
}

interface LspSource {
  list(scope: Scope): Promise<ToolOutcome>
  query(scope: Scope, op: LspOp, input: LspInput): Promise<ToolOutcome>
}

interface GlobalSource {
  list(): Promise<ToolOutcome>
  read(file: string): Promise<ToolOutcome>
  write(file: string, body: string): Promise<ToolOutcome>
  edit(file: string, op: EditOp): Promise<ToolOutcome>
  delete(file: string): Promise<ToolOutcome>
}

interface ResultSource {
  list(agentId: string): Promise<ToolOutcome>
  read(agentId: string, id: string, win: Window): Promise<ToolOutcome>
}

interface NodeSource {
  list(): Promise<ToolOutcome>
  info(node: NodeName): Promise<ToolOutcome>
}

interface WorkspaceSource {
  list(node?: NodeName): Promise<ToolOutcome>
  open(node: NodeName, path: string, name?: WorkspaceName): Promise<ToolOutcome>
  close(node: NodeName, name: WorkspaceName): Promise<ToolOutcome>
  reload(node: NodeName, name: WorkspaceName): Promise<ToolOutcome>
  status(node: NodeName, name: WorkspaceName): Promise<ToolOutcome>
}
```

#### 工具 spec

```ts
const read: ToolSpec = {
  name: 'read',
  description:
    'Read a file or list a directory on a node. node/workspace may be omitted when anchor is set.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      path: { type: 'string' },
      selector: { type: 'array', items: { type: 'string' } },
      max_bytes: { type: 'integer', minimum: 1 },
      mode: { type: 'string', enum: ['text', 'img'] },
    },
    required: ['path'],
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    return ctx.fs.read(scope, args.path, {
      selector: args.selector,
      maxBytes: args.max_bytes,
      mode: args.mode ?? 'text',
    })
  },
}

const anchorTool: ToolSpec = {
  name: 'anchor',
  description:
    'Replace the default node/workspace for this agent. Omitted fields become undefined; explicit call fields always win.',
  parameters: {
    type: 'object',
    properties: {
      node: { type: 'string' },
      workspace: { type: 'string' },
      agent: { type: 'string' },
    },
  },
  async execute(args, ctx) {
    return ctx.anchors.replace(ctx.agentId, {
      node: args.node,
      workspace: args.workspace,
    })
  },
}

const mcp: ToolSpec = {
  name: 'mcp',
  description:
    'List tool summaries, describe one tool, list/read resources, call one tool, or control a server.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'describe', 'resources', 'resource', 'call', 'start', 'stop', 'restart'],
      },
      node: { type: 'string' },
      workspace: { type: 'string' },
      server: { type: 'string' },
      tool: { type: 'string' },
      arguments: { type: 'object' },
      uri: { type: 'string' },
      selector: { type: 'array', items: { type: 'string' } },
    },
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    switch (args.action ?? 'list') {
      case 'list':
        return ctx.mcp.list(scope, args.server, args.selector)
      case 'describe':
        return ctx.mcp.describe(scope, args.server!, args.tool!)
      case 'resources':
        return ctx.mcp.resources(scope, args.server!, args.selector)
      case 'resource':
        return ctx.mcp.resource(scope, args.server!, args.uri!, args.selector)
      case 'call':
        return ctx.mcp.call(scope, args.server!, args.tool!, args.arguments ?? {})
      default:
        return ctx.mcp.control(scope, args.action, args.server)
    }
  },
}

const lsp: ToolSpec = {
  name: 'lsp',
  description: 'List language servers or run diagnostics/navigation. Navigation needs line/column.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'diagnostics', 'definition', 'references', 'hover'],
      },
      node: { type: 'string' },
      workspace: { type: 'string' },
      server: { type: 'string' },
      path: { type: 'string' },
      line: { type: 'integer', minimum: 1 },
      column: { type: 'integer', minimum: 1 },
      include_declaration: { type: 'boolean' },
    },
  },
  async execute(args, ctx) {
    const scope = resolveScope(args, ctx.anchor, ctx.bindings)
    if ((args.action ?? 'list') === 'list') return ctx.lsp.list(scope)
    return ctx.lsp.query(scope, args.action!, args)
  },
}
```

其余工具同形：`node`、`workspace`、`write`、`edit`、`delete`、`global`、`global_write`、`global_edit`、`global_delete`、`result`、`shell`、`glob`、`grep`、`job_*`。

#### 组合根

```ts
function createTools(rt: Runtime) {
  return [
    nodeTool(rt.node),
    workspaceTool(rt.workspace),
    anchorTool(rt.anchors),
    readTool(rt.fs),
    writeTool(rt.fs),
    editTool(rt.fs),
    deleteTool(rt.fs),
    globalTool(rt.global),
    globalWriteTool(rt.global),
    globalEditTool(rt.global),
    globalDeleteTool(rt.global),
    resultTool(rt.results),
    mcpTool(rt.mcp),
    lspTool(rt.lsp),
    shellTool(rt.shell),
    globTool(rt.fs),
    grepTool(rt.fs),
    jobOutputTool(rt.job),
    jobListTool(rt.job),
    jobKillTool(rt.job),
  ]
}
```

#### 中间件

```ts
function withTool(spec: ToolSpec): ToolSpec {
  return {
    ...spec,
    async execute(raw, ctx) {
      const args = validate(spec.parameters, raw) // 同一份 JSON Schema
      const started = performance.now()
      try {
        return await spec.execute(args, ctx)
      } catch (e) {
        throw toCoreError(spec.name, e)
      } finally {
        ctx.metrics.observe(spec.name, performance.now() - started, ctx.agentId)
      }
    },
  }
}
```

### 16.2.2 防偏移

- 本节代码是**规范**；实现签名、字段名、错误码必须一致。
- 每个代码块对应一组测试：`resolveScope` 表驱动、source 请求形状、tool 参数/错误、adapter 转换。
- 改签名或字段先改本节与测试，再改实现；review 以本节为对照。
- `arcanist` 的 `index.ts` 只导出本节列出的类型与工厂，不导出内部实现细节。

### 16.3 dsh adapter

```text
packages/dsh-grimoire/src/adapter/
  tool.ts      toDshTool(spec): ToolDefinition
  schema.ts    toDshParameters(jsonSchema): ParameterSchemaSpec
  context.ts   toCallContext(exec): CallContext
  errors.ts    toDshError(CoreError): HarnessError/SigilError
  result.ts    toToolResult(outcome): ToolResult
  runtime.ts   buildRuntime(ctx): Runtime（links、registry、storage、results）
```

转换函数：

```ts
export function toDshTool(spec: ToolSpec): ToolDefinition {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: toDshParameters(spec.parameters),
    async execute(args, exec) {
      const outcome = await spec.execute(args, toCallContext(exec))
      return toToolResult(outcome)
    },
  })
}

export function toCallContext(exec: ToolRunContext): CallContext {
  return {
    agentId: exec.agent.id,
    signal: exec.signal,
    deadlineMs: exec.deadlineMs,
    log: exec.log,
  }
}
```

- `toDshParameters` 只接受 core 支持的 JSON Schema 子集（type/object/properties/required/enum/description/items）；不支持的 keyword 在注册时直接失败，不静默降级。
- dsh 的参数 DSL 没有 `minimum`/`maximum`：arcanist 的数值边界被并进属性 `description`，否则注册时抛 `JsonSchemaError`。其余不支持的 keyword 仍按上一条失败。
- core 自己用一个同子集的校验器做参数校验；dsh 侧再校验一次；两边用同一份 JSON Schema，避免漂移。
- `toDshError` 只映射 `CoreError { code, message, data }`；arcanist 不感知 `HarnessError` / `SigilError`。
- 图片：core 返回 attachment 描述（`mediaType`、`bytes`、宽高、数据句柄）；adapter 负责落到 dsh attachment store。

### 16.4 运行时端口

```ts
interface Runtime {
  rpc: RpcPort // 按 node 发 request；由 sigil link 实现
  bindings: BindingPort // workspace 别名 → (node, path)
  anchors: AnchorStore // per-agent；子 Agent 创建时复制
  global: GlobalStorePort // storageDomain
  clock: Clock
}
```

- adapter 在 `apply` 时构建 Runtime；
- core 的所有 source 只拿 Runtime，不拿 dsh `Context`；
- 事件（`tools/change`、compaction、dispose）留在 adapter，通过 core 的 store 方法驱动。

### 16.5 测试

| 层      | 方式                                                           |
| ------- | -------------------------------------------------------------- |
| domain  | 表驱动纯函数测试；无 I/O                                       |
| sources | fake ports；断言请求形状与错误映射                             |
| tools   | fake sources；断言参数、anchor、错误码、投影                   |
| adapter | dsh 测试支持 + fake link；断言 schema 转换、错误映射、结果形状 |
| E2E     | 真实 dsh + weaved；列表字段 → 调用字段的复制路径               |

- `pnpm --filter arcanist test` 不加载任何 dsh 包；
- 契约测试：每个 `ToolSpec` 都有 adapter 注册；schema 往返一致。

### 16.6 迁移

1. 把 `resolveScope` / anchor / path / errors / 结果投影从 `dsh-grimoire` 抽到 arcanist；纯移动，行为不变。
2. 逐族抽 `ToolSpec`（fs → node/workspace → global → result → mcp → lsp → shell/job），adapter 包装，保持旧工具直到对等。
3. 把 sources 的 RPC 调用移到 arcanist，adapter 只提供 `RpcPort`。
4. 删除重复实现；`dsh-grimoire` 只剩注册、系统提示、事件、存储域、Runtime 构建。
5. 旧 `src/arcanist` 模块整体作废：不迁移、不保留旧语义；需要的 LSP 行为在 core 的 `sources/lsp.ts` 里重写，旧目录在迁移完成后删除。
6. 每步跑双门禁：`arcanist` 无 dsh 依赖；dsh 侧行为不变。

### 16.7 不做什么

- 不把 dsh 的 `defineTool`/`Context`/`HarnessError` 带进 arcanist；
- 不在 arcanist 里读环境变量、开文件、连数据库；
- 不做“万能 ResObject”或继承树；
- 不做隐式装饰器/代理式 AOP；中间件只放在 adapter 的显式包装里。

## 17. Rust 侧改动

weaved 的 RPC 已经是字段式（`workspace`、`path`、`server`、`tool`），地址解析只在 TS 侧。Rust 的改动是：删掉泄漏的地址字段、补缺失的查询能力、删掉安全机制。

### 17.1 不改的部分

- workspace alias / anchor：纯 TS 侧；weaved 只认 `workspace` 名字和 `path`。
- fs 路径语义：`workspace` + 相对路径、无 workspace 的绝对路径已经成立；去掉 grant 检查即可。
- `workspace.open` / `status` / `list`：返回 `{name, path, status, lsp, mcp}` 字段，形状不变。
- MCP `tools/call`、LSP `diagnostics`、shell、job：形状不变。
- global 层：storage domain 在 TS 侧，Rust 不参与。

### 17.2 协议字段

| DTO                            | 改动                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| `NodeMeta`                     | 删除 `description_resource`（唯一的 `res://` 泄漏）；增加 `machine`      |
| `Hello`                        | 增加 `machine`（若尚未上报）                                             |
| `NodeMeta.description_summary` | 保留；列表不携带全文                                                     |
| `node.describe`                | 新增：`{name}` → `{name, description}`；离线时从 registry 保留的全文返回 |

- `NodeMeta` 不再出现任何地址字符串。
- 全量 description 只在 `node.describe` 或在线 `node.info` 返回。

### 17.3 新 RPC

#### `fs.list`

```text
params  { workspace?: string, path: string }
result  { path: string, entries: [{ name, kind: "file"|"dir"|"link", size?: number }], total: number, truncated: boolean }
```

- 不跟随 symlink；条目的 `kind` 是链接本身。
- 按名字稳定排序；上限 2000 条，超出 `truncated: true`。
- `read` 对目录的 entries 就来自这里。

#### `job.wait`

```text
params  { ids: string[], mode?: "all"|"any", timeout_ms?: number }
result  { ready: JobInfo[], pending: string[], timed_out: boolean }
```

- 同一节点一次等待多个 id；`all` 默认，全部终态才返回；`any` 首个终态即返回。`completed` / `failed` / `killed` 都算终态。
- 复用每个 Job 已有的 settled watch，不轮询进程，不改变任务所有权；超时和调用取消只结束等待，绝不 kill job。
- 宿主按 target 分组调用本 RPC，再与 subagent activation result 组合成 §26 的统一 `wait`；跨节点和混合引用不需要 weaved 了解 subagent。

#### LSP 导航

```text
lsp.definition  { workspace, path, line, column } → { servers: [{ server, locations[], error? }] }
lsp.references  { workspace, path, line, column, include_declaration } → 同上
lsp.hover       { workspace, path, line, column } → { servers: [{ server, contents, range?, error? }] }
```

- `line` / `column` 是 1-based、按字符计；节点侧换算 UTF-16。
- 只发给已经在跟踪该文档的 server；不懒启动。
- 多 server fan-out，部分成功是成功。
- 位置越界按节点策略过滤（无授权层后只剩路径合法性）。
- `docs.rs` 不存文本：导航请求需要读文件（或给 `docs` 加有界文本缓存）；这是实现时最容易低估的一处。

#### MCP resources

```text
mcp.resources           { workspace, servers?, selector? }
                        → { servers: [{ server, resources[], templates[], total, truncated, next_selector?, error? }] }
mcp.resource            { workspace, server, uri, selector? }
                        → { server, contents: [{ uri, mimeType?, text }], first_line?, last_line?, total_lines?, truncated, next_selector? }
```

- `initialize` 解析 `capabilities.resources`（`listChanged`、`subscribe`）；能力缺失时资源操作返回 `mcp_unsupported`，不是空列表。
- `resources/list_changed` 使资源 catalog 失效，与 `tools/list_changed` 同构。
- blob 不返回 base64：文本投影为 `[Binary content: mime, base64 length N]`。
- templates 只列不展开。

### 17.4 通知与版本

| 项            | 改动                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------- |
| `notify` kind | 新增 `lsp_exited`（`{workspace, server, reason?}`）、`mcp_catalog_changed`（`{workspace, server, tools, resources}`） |
| 合并          | 节点侧按 `(workspace, server, kind)` 1s 合并，防崩溃循环                                                              |
| 协议版本      | MCP list/resources 改为 summary + selector 快照；升 `"3"`，`"2"` 在握手拒绝，避免旧插件按上游分页形状解析             |

### 17.5 安全删除（简述）

- 删除 `sandbox.rs`、`protect.rs`、`workspace/policy.rs`。
- 配置删除 `[sandbox]`、`[protect]`、`deny_roots`、`isolation`；`.weaved.toml` 不再读取。
- 请求删除 `approval`、`expected`、`grant_roots`、`grant_capabilities`；错误码删除 `grant_denied`、`process_not_granted`、`reason_required`、`approval_pending`、`protected_config`、`path_denied`。
- `authorize.rs` 收敛为方法分派；`fs.*` 只做路径语法与目标存在性校验。
- 进程启动不再包装 bwrap/Job Object；LSP/MCP 直接启动。

### 17.6 顺序与验收

1. 安全删除（机械、独立提交）。
2. `fs.list` + `machine` + `node.describe`（支撑 `read` 目录与 `node` 工具）。
3. MCP resources。
4. LSP navigation。
5. 通知 + 协议版本收尾。

验收：

- `NodeMeta` 序列化不再出现 `res://`；
- `fs.list` 的 link/排序/上限/truncated 有用例；
- LSP 导航覆盖非 ASCII 位置的 UTF-16 换算；
- MCP 无 resources 能力时返回 `mcp_unsupported`；
- `"2"` 连接被拒绝，`"3"` 完成握手；
- `cargo fmt`、严格 clippy、`cargo test` 全绿。

## 18. 术语

| 术语           | 含义                                                                           |
| -------------- | ------------------------------------------------------------------------------ |
| node           | 一个 weaved 执行环境；一台机器可有多个 node                                    |
| workspace      | 节点内目录的别名，绑定到真实绝对路径                                           |
| path           | 真实路径；有 workspace 时相对，否则绝对                                        |
| default target | 当前 Agent 的 `global`、`node:<name>` 或 `ws:<name>`；显式 `target` 整组替换它 |
| sigil          | 独立 SDK：帧、认证、注册表                                                     |
| weaved         | 节点侧二进制；fs/shell/job/workspace/LSP/MCP                                   |
| tier           | 技能的三层：global / node / ws                                                 |

## 19. Mode 迁移落地状态（2026-11-09）

本次迁移把 Grimoire 从“覆盖 dsh 默认工具面”改成 dsh 原生 agent preset。执行契约里的里程碑、样例代码和 DoD 已随实现收束到本节与 `docs/modes.md`；主计划中旧的 TypeScript 结构由以下事实取代：

- `packages/sigil` 新增 `SigilHub`，独占 WebSocketServer、accepted set、`node_id -> link`、握手、路由、通知、替换和关闭；dsh 只注册 `/sigil` upgrade。
- `packages/arcanist` 新增 `runtime/`：`createArcanist`、`Bindings`/`WorkspaceCatalog`/`NodeChains`、deadline 表、MCP/LSP fan-out、镜像 RPC、image/result/push 纯逻辑。
- `packages/dsh-grimoire` 只保留 host/mode 适配：`host/plugin.ts` 拥有 hub、storage、结果、Agent 生命周期和 `grimoireHost`；`mode/plugin.ts` 只对 `agentPreset === grimoire` 安装远程工具、mask 和 `grimoire-workflow`。
- `standard` preset 没有 mode 行，保持 dsh 默认本地工具；`grimoire` preset 由 host 插件通过 `agentPresets` 内置声明（`src/host/preset.ts`，`ctx.inject` 等服务出现再注册），`e2e/fixtures/preset-grimoire.yml` 只剩 host 行与 `default` 覆盖。
- 注册是 eager 的：有 registry 的部署即使没人选 grimoire 也会多挂一份组合，`preset.enabled: false` 是退路。registry 是 first-wins，插件先问 roster 再注册，已在册就不注册；若插件先注册，则 composition 自己的行会以重复失败，所以自声明 preset 的 profile 必须关掉内置声明。卸载会返回注销链，reload 不会与下一实例抢同一 id。
- 旧的 `adapter/runtime.ts`、dsh 侧 image/result/push 实现、`res://` path/selector 模块已删除。
- 静态 E2E 使用 `e2e/src/bin/mode.ts`；headless 是单模式 profile（`preset: "*"`）。它实际运行 `s0-standard` 加十二个字段场景；`s-mode-*` 是 Web preset 矩阵的目标定义，不是 headless 场景，preset 隔离由真实 Web session 覆盖。
- 每个切片的门禁顺序是：reviewer 审核 → 静态 E2E → 提交，结论写进 commit body 的 `Gate:` 行；依赖边界由 `oxlint.config.ts` 的 `no-restricted-imports` 保证，不靠 review 记忆。
- 运行时的失败模式（host 未加载、工具安装失败、preset 缺失、插件 reload、`/sigil` 被占用）见 `docs/modes.md`。
- 2026-11-09 M6 真实模型验收：commit `9f04cd6`，dsh `0.2.1-rc.2`，weaved `0.0.0`，Litellm `deepseek-v4.1-flash`；E1/E2/E6/E7 为 headless 真实模型，E3/E4/E5 为真实 Web 进程/session 检查，E8 清理通过。证据与范围说明见 `docs/mode-acceptance.md`。

---

## 20. 结果通道落地状态(2026-11-10)

> 2026-11-12：本节的“内存优先（`max_bytes` 50 KiB）”与“压缩（`Y` 16 MiB / `Yp = 2Y`）”两条由 §22 的行预算取代；其余条目不变。
> 2026-11-13：本节“注入但不 `followup`、不唤醒空闲 Agent”是旧设计，由 §26 取代；这里只保留当时实现事实，不表示目标契约，也不把未实现的唤醒改写成已落地。

当时的 `plan/target.md` 是这次结果通道迁移的执行契约；以下记录其落地事实，不指向 2026-11-18 重写后的阅读面实施文档：

- **结果在节点**:一条结果一个 append-only JSONL(`meta`/`r`/`end`)位于节点 `<state-dir>/streams/`,文件名 `<agent32>-<epoch>-<n>`;宿主不保存字节、不建索引、不解析 selector。空闲 TTL 1h、绝对寿命 24h、配额 2GiB,janitor 只删有 `end` 的记录;启动时给遗留的 open 文件补 `end` + `node-shutdown`。
- **内存优先**:前台结果在 `max_bytes`(默认 50 KiB)内只留在内存、不产生 id;越过后落盘并回 tail + id。后台 job 在准入时就建流,输出在命令结束前即可读。
- **行号唯一**:`l` 是合并流(任意通道换行即切行)上的单调序号;一条真实行的折行段同号且相邻;`c` 只记来源。
- **折行**:宽度 240 grapheme,优先在空白处断,空行保留,CRLF 去 CR,非法 UTF-8 计入 loss;续段以 `↳` 开头。
- **selector 共用**:`read` 与 `result` 同一套 token(`A-B`、`A-`、`-N`、`A+C`、单行、多段并集、`raw`);越过 EOF 是空页并携带 `total_lines`。截断只落在真实行边界,`next_selector` 保留 `raw` 与未访问段。
- **压缩**:逻辑保留 `Y`(16 MiB),物理压缩在 `Yp = 2Y`,按整条真实行丢头;单行超过 `Y` 只保留尾部并标 `partial_first_line`。`D`(64 MiB)是停读阈值,只由节点配置决定,调用方的 `max_bytes` 不能抬高它。
- **工具面**:`job { action: list | kill }` 管后台任务;`global { action: list | read | write | edit | delete }` 管全局文本层,层内只放文本指引,可执行技能放节点。
- **建议通道**:`ToolOutcome.advisories` 与正文同源;`CanonicalOutcome.advisories` 是排序后的 `{kind, fields}`,正文里另有同一条 `render()` 句子。`project` 是 `Produced` 到 `ToolOutcome` 的唯一入口。
- **失败**:`OutcomeError` 保留 code/data/advisories/cause;失败建议进 `HarnessError.message`;节点已有落盘结果时附 `Partial` 的 `result` 读法。
- **通知**:job 结束写 `end` 之后发 `job_finished`(独立成键,不合并);宿主从已认证 link 取 node,只投递给载荷里的 agent,注入但不 `followup`、不唤醒空闲 Agent。
- **E2E**:`e2e/src/bin/mode.ts` 覆盖 standard 基线 + 11 个字段场景(含 stored result 的折叠读回);`e2e/src/bin/full.ts` 用真实模型(LiteLLM `deepseek-v4.1-flash`)跑同一套工具面。

---

## 21. 结构收敛落地状态（2026-11-12）

本轮以冻结外部行为为基线完成结构收敛；各切片独立提交，以下结论取代主计划中对应的旧结构描述：

- 协议死面：`node.describe` 与 `ws_config_denied` 已删除；`ErrorCode` 由一张 `codes!` 表生成 enum、`ALL` 与 `as_str`，删码只需改一行。§17.2 的 `node.describe` 段落作废，`node` 仍由 registry 的全文回答（在线与离线相同）。（`9698f9d`、`2a4035a`）
- Result writer：`Retention`（策略数据）、`LineSequencer`（行序）、`TailWindow`（尾窗）、`ResultSink`（唯一写盘者）四单元 + `Parts` 编排；`Y/Yp/D`、`↳` 折行、`end` 提交时机、`facts` 字段全部不变，golden 固定。（`2a2be48`、`13a9e9b`、`bf3e968`）
- LSP 请求管线：`Call` + `Reply` + 一次 `exchange`；`navigate`/`format` 只保留参数与投影。请求超时结束会话、断连映射、错误文案各自只有一个实现。（`4a08549`、`9308e51`）
- lsp-hints：ledger / probe / config / render / 编排五层；去重键、token 寿命、清理时机不变。（`de62c8e`、`1edb3d6`、`4865e95`）
- GlobalStore：`planWrite`/`planRemove` 纯策略 + `refuseWrite` 唯一错误投影 + 两个 applier；串行化仍归 Domain，单调版本与 exact seed 语义固定。（`198425e`）
- 共享语料：`fixtures/selector-cases.json` 改名为 `conformance/selector-cases.json`，Rust 仍由 `include_str!` 读取，内容与顺序不变。（`7b33454`）
- TS 侧直接静态导入：`selection.test.ts` 使用 `with { type: 'json' }` 导入同一语料，不再有 `readFileSync`/`JSON.parse`；不引入 macro、依赖或 Vitest 插件，只在 noEmit tsconfig 开启 `resolveJsonModule`。（`d95897c`）
- P10 平铺面收口（2026-11-17）：旧 `anchor` 存储、`tools/scope`、grouped 注册与 grouped 分支从生产源码和测试中删除；唯一 selector 规则表合并为 `READ_CAPABILITIES`，flat LSP 的 logical/item profile 不再有第二张表；`conformance/architecture.test.ts` 保留被删文件清单作为源码面 drift 门禁。41 个工具的注册名由 Pkl/`CONTRACTS` 与 runtime 测试共同固定。
- P10 验收：无 LLM 套件 13 个场景 134 项通过；真实 dsh + weaved + Litellm `deepseek-v4.1-flash` 全量 21/21 通过，20 次工具调用零 error。证据见 `plan/llm-problems.md` §10 与 `docs/mode-acceptance.md`。
- §21 当时使用的执行契约与临时待办已收束；P0-P10 的旧执行计划保留在 Git 的 `5307ff7:plan/target.md`。2026-11-18 按用户要求复用 `plan/target.md` 编写统一阅读面的实施流程，不把新计划写成已落地状态。

---

## 22. 读层：统一文件（VFS）（2026-11-12）

### 22.0 我们要解决的问题，以及为什么

问题不是“文件系统不够用”，是**同一个读契约被实现了 N 遍**：每个读面各自渲染、各自分页、各自定义行号。模型要学 N 套语法，实现会漂移。要固定的不变量只有五个：

1. 一个行号权威；
2. 一个折行实现（240 grapheme）；
3. 一个 selector / merge / 分页 / 续读；
4. 一个 `raw` / `folded` 规则；
5. 一个能力表（可写、可 LSP）。

为什么必须这样：

- **模型按它看见的东西计量。** 模型消费的是“看见多少行”；一行源文件可以任意长，按源文件行数或字节都量不准模型的输入体积。
- **机器按它搬运的东西计量。** 帧、内存、磁盘是字节；字节只允许出现在存储和传输阈值里，不能当页预算。
- **地址必须稳定。** grep/edit/LSP 都用逻辑行；折行只是呈现，不能变成第二套地址。
- **默认必须可见。** 模型看不到默认页用了多少折行，就分不清 EOF 和额度用完。
- **显式请求是契约。** 默认是安全网；显式范围不能被默认上限再砍。
- **续读必须是可复制的字段。** cursor 是隐藏状态，会漂移；`next_selector` 是闭区间，模型原样复制。
- **同一状态必须读到同一页。** 内部的压缩/丢头/重排只要改变已读内容就是错误；只有显式改动（配置、源文件、生命周期）可以改变。
- **数据所有权决定 provider 位置，不决定机制位置。** 机制只有一份；provider 放在数据所在的那一侧。

### 22.1 一切可读对象都是文件

| provider     | 数据                                                    | 可写              | LSP | 行       | 呈现     |
| ------------ | ------------------------------------------------------- | ----------------- | --- | -------- | -------- |
| fs           | 节点磁盘                                                | 是                | 是  | 源文件行 | 纯文本   |
| result       | 节点 streams（shell / job / 落盘结果）                  | 否                | 否  | 合并流行 | 纯文本   |
| virtual-node | 节点状态（目录 / search / mcp / lsp / workspace / job） | 否                | 否  | 渲染行   | Markdown |
| virtual-host | host 状态（global、node 注册表、workspace list）        | global 是；其余否 | 否  | 渲染行   | Markdown |

为什么：

- 四类文件对读层完全同构：同一个 selector、折行、分页、`raw`、`next_selector`；工具层不再有 per-surface 分支。
- 默认视图都带 `N:` 行号；`raw` 的唯一含义是去掉 `N:`。
- 只有 fs 和 global 可写：fs 是执行面；global 是跨节点 skill/规则层，skill 现在由 agent 自己维护，所以必须可写。
- 只有 fs 可 LSP：LSP 的坐标是源文件，虚拟文件没有源文件。
- `mcp describe`、目录、`glob` / `grep`、MCP 列表、LSP 列表、`node` / `workspace` / `job` 列表、`global` 文本，全部是文件。

### 22.2 行号与折行

- 每个文件有两种行坐标：**逻辑行**（fs 是源文件行，虚拟文件是渲染行）和**折行**（逻辑行按 240 grapheme 折出来的行）。
- `first_line` / `last_line` / `total_lines` 和不带 `folded:` 的 selector，数的都是逻辑行。
- `folded:` 数的是折行。
- 折行规格：240 grapheme、优先在空白处断、CJK 直断、空行保留、CRLF 去 CR；续行以 `↳` 开头，与首行同号且相邻。折行编号在整份文件上全局连续。
- **`folded:1-2000` 就是整份文件折完的前 2000 个折行，精确切在折行边界。** 可以从一条逻辑行的中间开始或结束，不找行头、不扩成整行；页尾是半个逻辑行就显示到那里，下一页第一段是 `↳`。
- 为什么：折行计数是模型可见体积的唯一准确单位；精确切才能保证“请求 2000 就是 2000”，不因为一条大行变成 5000。
- 虚拟文件也有 `N:` 行号。默认视图不是合法的 Markdown；要合法 Markdown 就读 `raw`。

### 22.3 selector

```text
逻辑行：A-B、A-、-N、A+C、A
折行：  folded:A-B、folded:A-、folded:-N、folded:A+C、folded:A
```

- 不传 selector 等于 `["folded:1-2000"]`。
- 一次调用只能一种坐标：全是逻辑行，或全是 `folded:`；混用直接报错。
- `raw` 只能和逻辑行共存；`raw` + `folded:` 互斥，直接报错。
- 多 range 用数组多个 token；**不引入逗号写法**。模型习惯的 `a-b,c-d` 不在契约里，多段用数组。
- 项范围退休：没有“按项”的 selector。目录、列表、搜索都按行分页。
- `["raw"]` = 逻辑行 `1-2000`，不带行号。因为 `raw` 不能配 `folded:`，默认只能落在逻辑行坐标。
- `["raw", "1-100"]` = 逻辑行 1-100 不带行号；`["raw", "folded:..."]` = 报错。

### 22.4 一页、截断、续读

1. selector 按 §22.5 解析并合并成该坐标的闭区间。
2. 显式 selector：请求的范围全部服务；文件不够长截到 EOF；越过 EOF 是空页并带 `total_lines`。
3. 不传 selector：服务 `folded:1-2000`。
4. `truncated` 的含义是“后面还有内容没给”，不是“请求被砍”。
5. `next_selector`：同坐标、闭区间，**宽度 = merge 后并集的总单位数**，起点 = 实际服务到的最右端 + 1，末尾截到 EOF。
   - 默认页 → `["folded:2001-4000"]`
   - `folded:1-300` → `["folded:301-600"]`
   - `1-3000` → `["3001-6000"]`；只剩两行 → `["3001-3002"]`
   - `["1-10", "100-110"]`（并集 21）→ `["111-131"]`
6. 没有 cursor。
7. 逻辑行范围服务整行；`folded:` 精确切折行。**没有“永不切逻辑行”的规则**——那是和 folded 精确切矛盾的旧句。
8. 为什么：显式请求是契约；闭区间让模型不用算；宽度沿用请求，避免“下一页该多大”变成隐藏规则。

### 22.5 range merge

1. 每个 token 先按本坐标的总数解析成 span：`A-B` 截到 `[1,total]`；`A-` 是 `A..total`；`-N` 是 `total-N+1..total`；`A+C` 是 `A..A+C-1`；`A` 是 `A..A`。
2. 丢掉 `start > end` 的空 span；越界不是错误。
3. 按 `start` 排序。
4. 重叠或相邻就合并：`next.start <= last.end + 1`，保留 `last.start` 与两段中较大的 `end`。
5. 结果是互不重叠、升序的闭区间；并集按顺序服务。
6. 重复、包含、相邻都归并成一个 span。
7. 混坐标、`folded` + `raw` 在 merge 之前报错：`bad_frame` + `data.reason = "selector_unsupported"`，`data.kind` 为 `mixed_units` / `raw_folded`。
8. 折行的 `total` 是整份文件的折行总数；`-N` / `A-` 因此可能需要扫到尾部，这是显式范围的代价。
9. 为什么 merge：并集必须确定；重叠、包含、相邻如果保留多段，续读宽度和去重都会变得不可解释。

### 22.6 raw

- 唯一含义：去掉 `N:`。
- 真实文件：原文。
- result：存储文本。
- 虚拟文件：Markdown 原文；去掉行号后是合法 Markdown。
- 不再有 per-surface 的 `raw` 定义。
- `raw` + `folded:` 仍然报错。
- 为什么：`raw` 是呈现开关，不是第二个 API；统一才不会有“这个面 raw 输出 JSON、那个面 raw 输出纯文本”的特例。

### 22.7 虚拟文件：Markdown 与 MCP

- 在内存中从当前状态渲染，不落盘。
- 确定性：稳定排序、稳定字段顺序、不放时间戳。
- 折叠友好：短字段用表格；长文本（description、inputSchema、diagnostic message）用列表 + fenced code block；一行一个逻辑条目。
- 只渲染到请求范围，不缓存整份。
- `mcp list`：name + 一行 description。
- `mcp describe`：完整文档 + `## Schema` 下的 ``ts 块 `type Args = { ... }`，由上游 `inputSchema` 生成（required/optional、enum/const、union、oneOf/anyOf、additionalProperties、数组、`$ref`/递归、description 注释），可再附 ``json 原始 schema 供精确复制。
- 为什么：`xd://` 给模型的就是“Markdown 文档 + fenced TS 类型”；PTC 直接读这段文本；`value` 不进模型面，所以不需要结构化 pass-through。
- MCP 一次调用只生成一份文档：按 server 稳定排列，一个全局坐标；`describe` 接受 selector；删除每 server 各自的 `next_selector`。
- 虚拟文件无 version、无 LSP；`global` 例外是可写。

### 22.8 shell 与 result：只追加、压缩、稳定

- `shell` 前台在固定 50 KiB 内联预算内直接返回预览；超过就落盘为 result 并返回尾部 + id。后台 job 在准入时就建 result 文件，输出在命令结束前可读。
- result 逻辑上只追加；封存后不可变；不重排、不改行号。
- 物理存储用 zstd 无损压缩；分块 + 索引（块偏移、首行、折行偏移）；读页只解压覆盖到的块，解压结果与原字节逐字节相同。
- 保留上限只有一个字节数：`Y` = 16 MiB 折行字节。文件超过 `Yp` = 2×`Y` 时做一次物理重写，丢掉最旧的整行来回到 `Y` 以内，并在 facts 里标 `head_dropped`；重写起点落在一条逻辑行中间时标 `partial_first_line`。没有折行条数上限。
- `D` = 64 MiB：生产者越过该阈值就被取消，result 以 `incomplete_reason: ceiling` 封存。
- 为什么：页预算按折行，字节只约束存储与传输；压缩是磁盘问题，不是内容问题，任何改变已读内容或行号的“压缩”都是错误。

### 22.9 稳定性：同一状态，同一页

- 同一状态 + 同一请求 = 同一页。
- 状态丢失（workspace / MCP / LSP 超时停止）→ 明确错误（`mcp_unavailable` / `lsp_exited` / `ws_not_started`），不是悄悄给另一页。
- 不加 `render_id`；不靠快照。稳定性靠确定性渲染 + 只追加 + 不重排。
- 显式改动（配置、源文件、`mcp_reload`、workspace 变更、生命周期停止）是唯一允许改变读的来源；TTL 只删除整个 result，不改写。
- 为什么：模型续读依赖行号；内部重排会让同一 selector 指向不同内容，这比“读到旧内容”更糟。

### 22.10 目录与搜索：真实续读

- 不在 1000 / 2000 处停死；按 selector 起点扫描/跳过，服务到请求范围；`truncated` 给真正可用的下一段。
- `grep mode: "count"` 先完整聚合，再分页。
- 为什么：静态资源有 selector，截断却不给可用续读，等于骗模型。

### 22.11 VFS 与双编译

| 包                          | 内容                                                                                | 边界                                       |
| --------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| `vfs-core`                  | 切行、折行、selector、merge、`raw`、分页、`next_selector`、页信封                   | 纯函数；无 fs / net / time / async / tokio |
| `vfs-render`                | Markdown 渲染器；node 面与 host 面 feature 编译                                     | 只依赖协议 DTO 和纯数据结构                |
| `weaved`                    | provider：fs、result、目录、search、mcp、lsp、workspace、job；原生调用 `vfs-core`   | 可惰性读大文件                             |
| `dsh-grimoire` / `arcanist` | 加载 `vfs-core.wasm` + host renderer；provider：global、node 注册表、workspace list | 节点文件页不经过 WASM                      |

- 两个入口，一份逻辑：`page_from_source<S: LineSource>`（原生，惰性）与 `page_from_text(text, ...)`（WASM，host 数据）。
- ABI：一个 `page(input) -> output`；错误映射到 `bad_frame` / `selector_unsupported`；内嵌 `vfs-core` 版本，不一致拒绝。
- 构建：`wasm32-unknown-unknown` + wasm-bindgen；产物不进 git；Nix / pnpm 构建。
- 测试：Rust 单测 + 同一组 selector / fold / merge 语料通过 WASM 在 TS 测试里再跑一遍。
- 为什么 WASM：`global`、node 注册表、workspace list 的数据在 host，不能转发给节点（会反转所有权、破坏离线可读）；在 TS 再写一份折行/分页又回到漂移。共享 core 是唯一不重复的办法。
- **该规则适用于所有双实现模块，不限于 VFS**（2026-11-17）：建立 dual-implementation inventory；selector/fold/page、schema 渲染、result JSONL/facts/retention/TTL 及后续发现的同算法副本都抽成单一纯 Rust core，经 native/WASM 两种编译产物复用，迁移后删除旧实现与兼容 re-export。
- `selector-cases.json` 只是同一核心的 native/WASM 回归语料，不是两套实现长期互相追平的完成判据。当前 TS `selection/select.ts` 与 weaved `selection/selector.rs` 必须迁入 `vfs-core`，最终删除 TS parse/normalize/next 算法；schema-ts 与 result-core 同样不得保留第二 renderer/结果核心。

### 22.12 能力与边界

- `writable`：fs 与 global。写 / 改 / 删走 provider；result、virtual-node、node 注册表、workspace list 返回只读错误。
- `lsp_capable`：只有 workspace 内的 fs。所有 `lsp_*` 的 `target` 只接受 `ws:<workspace>`，省略时使用默认 workspace；node 全局、global 与其它虚拟文件明确报错。
- 除生命周期工具 `lsp_reload` 外，LSP 模型面没有 `server` 参数。普通导航、hover、重构与 raw request 由 `path` 选择 primary server；diagnostics、workspace symbols、capabilities 与 rename_file 按需聚合所有匹配 server；`lsp_stat` 报告目标下全部 server。
- `lsp_reload` 保留 `server`，因为它操作的是 server 生命周期本身，没有可用文件路由；`"*"` 仍表示目标下全部 server。其它 server 名只保留在节点配置、结果与内部生命周期管理中。
- `version`：只有 fs（读后写观察值）；`global` 的 `updatedAt` 是存储元数据，不是 fs version。
- 为什么：`global` 是跨节点 skill/规则层，skill 现在由 agent 自己维护，必须可写；LSP 的坐标只对源文件有意义。

### 22.13 存储与传输上限

| 常量    | 值         | 单位     | 含义                                  |
| ------- | ---------- | -------- | ------------------------------------- |
| `Y`     | 16 MiB     | 折行字节 | 一条结果逻辑保留的上限                |
| `Yp`    | 2 × `Y`    | 文件字节 | 一次物理重写的触发阈值                |
| `D`     | 64 MiB     | 折行字节 | 生产者取消阈值，结果以 `ceiling` 封存 |
| `quota` | 2 GiB      | 字节     | janitor 的磁盘配额；节点配置          |
| TTL     | 1 h / 24 h | —        | 空闲 / 绝对寿命；只删除，不改写       |

- 没有折行条数保留上限、没有 `Yp` 之外的第二个页预算、也没有 `partial_last_line`。
- 页预算没有字节；这些常量只约束存储和传输。
- **sigil 传输**：发送前 zstd 压缩，压缩后按帧上限切 chunk；终帧携带 `chunks / bytes / hash`；接收端校验 seq、块数、hash 后解压并拼回逐字节相同的内容。请求和响应都走同一条路，任何请求不再因大小被 `overloaded/response_too_large` 拒绝。解压必须有上限，防止压缩炸弹；这个上限是传输内部的，不是模型页预算。
- 为什么：页是语义单位，帧是传输单位；压缩 + 分块把两者解耦，页不必因为帧小而缩。

### 22.14 版本

不升协议版本。协议号是 `crates/sigil-protocol/src/version.rs` 的单一常量 `"3"`，由导出器写进 `packages/sigil/src/protocol.gen.ts` 的 `PROTOCOL_VERSION`；TS 侧不手写，握手仍要求完全相等。所有包自身的版本都是 `0.0.0`，与协议号无关；同一构建部署，不承诺滚动升级。

为什么：版本只能有一个事实源；手写协议号必然漂移。包版本与协议版本是两个问题，不互相冒充。

### 22.15 取代关系与待改清单（历史）

> 本节是 2026-11-12 的迁移清单，仅作历史对照。条目已由后续切片（协议与节点 → VFS 抽取 → TS/WASM → 文档 → golden，直至 R1–R6）完成或被取代；其中“协议版本取包版本”“`Y_lines` + `Y_bytes`”两列的写法不是现行契约，现行口径见 §22.8、§22.13、§22.14。本表不再指导实现。

本轮只改本文件。后续切片按“协议与节点 → VFS 抽取 → TS/WASM → 文档 → golden”排序。

| 位置                                                  | 现在写的                                     | 改为                                                             |
| ----------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `plan/plan.md:86`                                     | `protocol_version` 为 `"3"`                  | 取 `packages/sigil/package.json` 的版本；不升号                  |
| `plan/plan.md:255`                                    | `max_bytes` 只限制本次页面                   | 页大小由 selector 的 `folded:` 决定；默认 `folded:1-2000`        |
| `plan/plan.md:313`                                    | 每 job 1 MiB 缓存、单响应 256 KiB            | 超过 200 折行落盘；结果只追加 + 无损压缩                         |
| `plan/plan.md:374-382`                                | §10 工具表把 `max_bytes` 列为参数            | 删除预算参数；selector 增加 `folded:`                            |
| `plan/plan.md:806,815`                                | §16.2.1 伪代码里的 `max_bytes` / `maxBytes`  | 删除；selector 增加 `folded:`                                    |
| `plan/plan.md:1188`                                   | 前台结果在 `max_bytes`（50 KiB）内           | 前台结果在 200 折行内；存储按 16 MiB 压缩后                      |
| `plan/plan.md:1192`                                   | `Y` 16 MiB、`Yp = 2Y`                        | `Y_lines` 2000 折行 + `Y_bytes` 16 MiB（压缩后）；无 `Yp` / `D`  |
| `docs/files.md`                                       | 行 selector、`raw` 仅文本、`max_bytes`       | 逻辑行 + `folded:`；`raw` 对所有文件；删字节参数                 |
| `docs/search.md`                                      | 项范围、默认 1000 项                         | 行分页 + `folded:`；续读真的可用                                 |
| `docs/jobs.md`                                        | `facts`、结果                                | result 是只追加文件；统一行号 / 折行                             |
| `docs/lsp.md`                                         | LSP 面                                       | 只有 fs 文件可 LSP；virtual/result 明确报错                      |
| `docs/workspaces.md`                                  | 列表 / MCP 面                                | 全部是文件；删除项范围；MCP 单文档坐标                           |
| `docs/nodes.md`                                       | 节点列表                                     | virtual-host 文件                                                |
| `docs/index.md`                                       | 工具表、`max_bytes`                          | 删除预算参数；统一文件与 `folded:`                               |
| `crates/sigil-protocol/src/rpc/shared.rs:20-23`       | `DEFAULT_RESULT_BYTES` / `RESULT_PAGE_BYTES` | `DEFAULT_FOLDED_RANGE` 与存储常量                                |
| `crates/sigil-protocol/src/version.rs:13`             | 手写 `"3"`                                   | 包版本                                                           |
| `crates/weaved/src/stream/read.rs:32,107-113`         | 字节页预算                                   | 折行范围                                                         |
| `crates/weaved/src/fs/read/mod.rs:77-82`              | 字节页预算                                   | 折行范围                                                         |
| `crates/weaved/src/stream/writer/{retention,tail}.rs` | `inline` / `cap` 按字节、丢头                | `inline` 按折行数；只追加 + 无损压缩；不丢头                     |
| `crates/weaved/src/stream/store.rs:55-70`             | `Y` / `Yp` / `D` / quota                     | `Y_lines` + `Y_bytes`（压缩后）+ quota；删 `Yp` / `D`            |
| `crates/weaved/src/config/mod.rs:101-124`             | `[streams] max_bytes`                        | `retain_folded` + `retain_bytes` 等存储阈值                      |
| `crates/weaved/src/search/mod.rs`                     | 1000 命中停死                                | 按 selector 起点续扫；count 完整聚合                             |
| `crates/weaved/src/fs/list.rs`                        | 2000 项停死                                  | 按 selector 起点续列                                             |
| `packages/arcanist/src/{tools,sources}/*.ts`          | 各面渲染 / `max_bytes` / 项 selector         | 薄适配；页由 VFS 返回；行坐标                                    |
| `packages/sigil/src/protocol.gen.ts`                  | 字节常量                                     | 折行常量 + 存储常量（2000 折行、16 MiB）                         |
| `packages/sigil`                                      | 单帧超限即拒绝                               | zstd 压缩 + chunk + 终帧 hash；请求和响应                        |
| 新增                                                  | —                                            | `vfs-core`、`vfs-render`、host provider、WASM 构建与 parity 测试 |

### 22.16 Reviewer 阻断项的处置（历史）

> 本节记录 2026-11-12 的处置决定。第 4、5 项里的 `Y_lines` 与 `partial_last_line` 已被 §22.8 / §22.13 的字节保留模型取代：现行只有一个 `Y` = 16 MiB 折行字节保留上限，重写丢头时标 `head_dropped`，起点落在行中时标 `partial_first_line`。原记录保留用于对照。

| #   | 阻断项                            | 处置                                                                                            |
| --- | --------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | `folded:` 与“永不切逻辑行”矛盾    | 采用精确折行切；删掉“永不切逻辑行”；页尾可以是半行，下一页 `↳`                                  |
| 2   | 多 range / `["raw"]` / 续读未定义 | 宽度 = 并集总单位；起点 = 最右服务端 + 1；`["raw"]` = 逻辑行 `1-2000`；不加逗号；多段渲染像 OMP |
| 3   | 超帧没有分片                      | sigil 发送前压缩 + 分块 + 终帧 hash；请求和响应；解压上限                                       |
| 4   | 只有字节压缩触发、折叠编号会重排  | 删除丢头/重排；只追加；zstd/xz 无损；`Y_lines` + `Y_bytes`（压缩后）停止追加                    |
| 5   | 单条逻辑行超上限                  | 保留到上限，标 `partial_last_line`；不回头找行头                                                |
| 6   | 目录/搜索源上限使续读不可达       | 按 selector 起点续扫/续列；count 完整聚合                                                       |
| 7   | 虚拟文件续读无身份                | 不加 `render_id`；稳定性靠确定性渲染 + 只追加；状态丢失返回明确错误                             |
| 8   | host 范围写错、global 只读冲突    | global、node 注册表、workspace list 进 VFS；global 可写；保留 WASM                              |
| 9   | MCP schema 与分页不一致           | 一次调用一份文档、一个全局坐标；describe 接受 selector；删 per-server next                      |

### 22.17 已确认决议

1. 所有可读对象都是文件；四个 provider：fs、result、virtual-node、virtual-host。
2. 行号、折行、分页、`raw`、`next_selector` 全部统一。
3. 页预算按折行；默认 `folded:1-2000`；`shell` 的内联预算是固定 50 KiB 字节，越过后才落 result。
4. `folded:` 精确切折行，允许半行，不扩成逻辑行。
5. 显式 selector 全部服务；续读闭区间，宽度 = 并集总单位。
6. 没有 cursor；不加 `render_id`。
7. 项范围退休；目录、列表、搜索按行分页。
8. `raw` = 去行号；`raw` + `folded` 互斥；`["raw"]` = 逻辑行 `1-2000`。
9. 不加逗号；多段用数组；多段结果渲染用 `…` 标空档，和 OMP 一致。
10. 虚拟文件是内存中渲染的 Markdown；确定性；不落盘。
11. MCP `describe` 接受 selector；一次调用一份文档、一个全局坐标；TS `type Args` 是主契约。
12. result 只追加、封存后不可变；不重排、不改行号。`Yp` 触发的物理重写会丢掉最旧的整行并标 `head_dropped`。
13. 物理存储用 zstd 无损压缩；`Y = 16 MiB` 折行字节是保留上限，`Yp = 2 × Y` 触发一次重写，`D = 64 MiB` 取消生产者并以 `ceiling` 封存。
14. 重写起点落在一条逻辑行中间时标 `partial_first_line`，保留该行尾部。
15. 稳定性：同一状态 + 同一请求 = 同一页；状态丢失返回明确错误。
16. 目录/搜索按 selector 起点续扫；`grep count` 完整聚合。
17. `writable` = fs + global；`lsp` = fs；`version` = fs。
18. VFS 核心 `vfs-core` 原生 + WASM 双编译；provider 分平面。
19. sigil 传输：发送前压缩、分块、终帧 hash、接收校验；任何请求不再因大小被拒绝。
20. 协议号是 `sigil-protocol` 的单一常量 `"3"`，由导出器生成 TS 的 `PROTOCOL_VERSION`；TS 不手写。所有包版本为 `0.0.0`。

### 22.18 交给新 reviewer 的问题（已结案）

> 以下是 2026-11-12 提出的问题。2026-11-13 至 11-19 的切片已给出结论：压缩选用 zstd，解压上限在传输内部实现；WASM 只承载同一份核心（`vfs-core`、`vfs-render`、`result-core`）；多段续读宽度沿用并集总单位；`["raw"]` 固定为逻辑行 `1-2000`；目录与搜索按 selector 重扫而不做快照；MCP 一次调用一份文档；result 块索引随增量追加维护；不引入 `partial_last_line`（改用 `head_dropped` / `partial_first_line`）；host provider 的 renderer 输入是具体 DTO，不是通用 `Document`。原问题保留作历史。

1. **压缩格式**：zstd 还是 xz？块索引怎么设计才能按行随机读、支持运行中追加？
2. **解压上限**：压缩炸弹的 cap 怎么定，放在 sigil 还是 provider？
3. **WASM**：在 host 面（global / node 注册表 / workspace list）都纳入后，wasm-bindgen 的构建、体积、ABI、版本锁是否可接受？有没有更轻的共享方式？
4. **多段续读宽度**：宽度 = 并集总单位是否会在重复/包含区间上产生奇怪的下一次请求？
5. **`["raw"]` 默认**：逻辑行 `1-2000` 是否正确，还是应该要求 raw 必须显式带范围？
6. **搜索/目录续扫**：每页重扫 + 跳过 vs 节点侧快照；在不加 `render_id` 的前提下，哪种更符合“同一状态同一页”？
7. **MCP 单文档**：多 server 拼接的稳定顺序、页边界、TS `type Args` 生成（oneOf/anyOf/$ref）怎么验收？
8. **result 压缩**：运行中追加时，块索引如何保持一致；封存后如何保证解压逐字节相同？
9. **`partial_last_line`**：新字段是否必要，还是复用 `incomplete_reason: ceiling` 就够？
10. **host provider DTO**：global / node 注册表 / workspace list 的 Markdown renderer 输入怎么定，避免又出现 host 特判。

另有两处与预算无关的既有漂移，本轮不处理，记录在此：`plan/plan.md:90-98` 的方法表仍列着 `node.info`、`fs.readRange`、`fs.glob`、`fs.grep`、`job.output`、`lsp.start|stop|request`；`docs/files.md:159` 说“未读文件在调用前被拒绝”，实际是节点在 `not_observed` 时拒绝（`crates/weaved/src/fs/mutate/mod.rs:222-255`）。

### 22.19 图片读取（`img` selector）

> 状态：已实现。下面“现状”一段是 2026-11-12 设计时的记录，保留作对照；现行行为以该节设计段与 `docs/files.md` 为准。

现状：没有 `img` selector；`read` 用 `mode: "img"`，且该模式拒绝 selector；`fs.image` 只做类型嗅探、字节上限和原始字节的分块流，节点不解码；宽高由 host 的 attachment store 解码后提供。旧 `:img` 是 `res://` 路径后缀，已随 `res://` 删除，没有继承。

设计：

```text
["img"]                 原图，原封不动；不解码、不重编码
["img:rect=X,Y,W,H"]    像素矩形裁剪；0-based 左上；X,Y>=0；W,H>0；必须完全在图内
["img:scale=R"]         整体缩放；0<R<=1；宽高各乘 R，四舍五入，最少 1px；R=1 等同 ["img"]
```

- `img` 是模式 token，和 `raw` 同级；一个 selector 只能有一个 `img` token。
- `img` 与任何范围、`raw`、`folded:` 互斥；组合报 `bad_frame` + `selector_unsupported`，`kind: img_combined`。
- `rect` 与 `scale` 互斥；同时出现报 `img_conflict`。
- 只有 `image_capable` 的 provider 接受 `img`（目前只有 fs）；virtual / result 返回 `selector_unsupported`，`kind: img_unsupported`。
- 目录上 `img` 仍然是 `path_invalid` / `illegal_on_target`。
- 越界矩形是 `path_invalid` + `data.reason: "illegal_on_target"`，`detail: "rect_out_of_bounds"`；不静默 clamp。
- `img` 结果没有 `first_line` / `folded` / `next_selector` / `truncated`；它是 attachment，不是行页。
- `read` 的 `mode` 参数删除；`read` 只有 selector 一个开关。

处理位置：**节点**。裸 `img` 走现有 `fs.image` 流，不进入解码器；只有 `rect` / `scale` 才解码、处理、重编码。允许新增图片编解码依赖。

约束：

- 最大像素数、最大输出字节、解码超时；防解压炸弹。
- 动图 GIF 的 `rect` / `scale` 拒绝（`img_unsupported`，`reason: "animated"`）；裸 `img` 原样传输。
- 格式策略（推荐按源格式族）：PNG → PNG，JPEG → JPEG(q90)，WebP → WebP，静态 GIF → PNG；输出超过图片上限报 `image_too_large`，让调用方缩小 rect / scale。
- 结果形状：裸 `img` = `{ attachment, mediaType, bytes, width?, height?, processed: false }`；变换 = `{ attachment, mediaType, bytes, width, height, source: { width, height }, rect?, scale?, processed: true }`。宽高是输出图的，`source` 是原图。
- 文本旁注只写路径、媒体类型、输出/原图尺寸、rect / scale；不写行号。

为什么：

- 一个 selector、一个开关；`img` 和 `raw` 一样是模式 token，不再有 `mode` 第二轴。
- 裸 `img` 零解码、零重编码、零质量损失，满足“原封不动”。
- 裁剪/缩放是显式变换；越界、冲突报错，不猜、不 clamp。
- provider 能力表增加 `image_capable`，工具层仍然没有 if/else。

兼容：

- `fs.image` 参数增加可选的 `rect` / `scale`（或一个 `transform` 字段）；裸 `img` 不传。
- `docs/files.md`、`docs/index.md` 的 `mode` 全部改成 `img` selector。
- 旧 `:img` 不恢复为路径后缀；只在 selector 里。

交给 reviewer 的待确认（已结案）：

1. `img:rect=X,Y,W,H` 的语法与逗号是否可接受。
2. 格式策略与质量参数。
3. 动图策略。
4. 最大像素、输出字节、解码超时的具体数值。

结论：四项都已按本节设计实施；现行口径以 `docs/files.md` 的图片段和 `crates/sigil-protocol` 导出的图片常量为准（例如 8 MiB 编码上限）。原问题保留作历史。

### 22.20 global：文件与执行 result 分离

- `global` 文件是 host storage 里的文件层：`AGENTS.md`、`skills/<name>/SKILL.md`；`read` / `list` / `write` / `edit` / `delete` 直接操作文件。
- global 文件没有动态执行，所以**不进入 result**：不产生 result id，不落 result 文件，不受 `Y` / `Yp` / `D` / TTL / janitor 约束。
- 文件读取走同一套文件管线（逻辑行 + `folded:` + `raw` + `next_selector`）；写入 / 编辑 / 删除直接改 host storage，返回一个确认，不是 result。
- 文件仅有的上限来自存储层：单文件 body 64 KiB；一次 skill 删除最多 32 个 key。它们是文件/存储限制，不是 result 上限。
- `updatedAt` / version 是存储元数据；不是 fs 的读后写 version，也不参与 LSP。
- §24.1 的 global `mcp_tool_call` 是动态执行，推翻本节早期“global 没有执行输出”的前提。其超预算输出进入**宿主侧 result provider**，由 `result_read` / `result_ls` 的 `target:"global"` 访问；global 文件仍永不出现在 result 列表里。
- 能力：`global` 文件可写、无 LSP、无 result；global MCP 静态读取只有 next，动态 call 有 host result。宿主 result 的实现与共享核心见 §27–§28。

---

## 23. familiar：code-mode 与 MCP schema→TS（2026-11-13）

> 状态：**已实现**（2026-11-13）。本节实现 §22.7 的 `mcp describe` TS 块；§22.7 里 `type Args` 的命名细节由本节取代，其余不变。暂不做 host code-mode，不引入 JS runtime，不做 wasm。

### 23.0 为什么单独建 `familiar/`

`familiar` 是 code-mode 平面：现在只有 MCP schema→TS 生成器，未来会放 code-mode 的 TS SDK、Rust runtime 和相关测试。它和根 `crates/` 的协议/节点代码不是同一层：

- 生成器必须能被 `weaved` 调用，但不能把 code-mode 的依赖塞进节点二进制；
- 未来 code-mode 可能同时有 TS 包和 Rust crate，放在一个独立目录里才不会和 `sigil`/`weaved` 混；
- 仍然是一个 monorepo，根 `Cargo.toml` 注册 workspace member，不复制依赖和版本。

### 23.1 目录与注册

```text
familiar/
  README.md
  crates/
    schema-ts/
      Cargo.toml          # package: familiar-schema-ts
      src/lib.rs
      src/render.rs
      src/normalize.rs
      tests/golden.rs
```

根 `Cargo.toml`：

```toml
[workspace]
resolver = "3"
members = ["crates/*", "familiar/crates/*"]
```

`familiar/crates/schema-ts/Cargo.toml`：

```toml
[package]
name = "familiar-schema-ts"
version = "0.0.0"
edition.workspace = true
rust-version.workspace = true
license.workspace = true

[dependencies]
serde_json.workspace = true
```

- 只依赖 `serde_json`；不依赖 `weaved`、`tokio`、`rmcp`、`incurs` runtime、`pctx`。
- `weaved` 需要时用 path 依赖：`familiar-schema-ts = { path = "../../familiar/crates/schema-ts" }`。
- 生成器是纯函数；后续若 host 侧也要用，再编译 `wasm32`，本切片不做。

### 23.2 API

```rust
pub struct ToolSchema<'a> {
    pub server: &'a str,
    pub name: &'a str,
    pub description: Option<&'a str>,
    pub input_schema: &'a serde_json::Value,
    pub output_schema: Option<&'a serde_json::Value>,
}

pub struct RenderedTool {
    pub args_name: String,       // E2e_ReadFileArgs
    pub args_type: String,       // 完整 `type ...;` 声明
    pub mcp_tool_call: String,
    pub code_mode_member: String,
    pub degraded: Vec<String>,
    pub raw_schema: String,      // 已包好的 JSON fence 块；始终存在
}

pub fn render_tool(tool: &ToolSchema<'_>) -> RenderedTool;
pub fn render_mcp_tool_describe(tool: &ToolSchema<'_>) -> String;
pub fn render_code_mode_sdk(tools: &[ToolSchema<'_>]) -> String;
```

- `render_tool` 只做 schema→类型和两个展示片段；不拼 Markdown 页。
- `render_mcp_tool_describe` 输出 `## <tool>`、描述、`ts` 类型块、`mcp_tool_call` 调用片段，**并始终附 raw `inputSchema` 的 `json` 块**；降级时也必须附。
- `render_code_mode_sdk` 输出未来 `tools.<tool>(input: <PascalServer>_<PascalTool>Args)` 的声明；本切片只测试，不接入运行时。
- `degraded` 记录降级原因；`raw_schema` 是唯一兜底，不依赖调用方再决定是否附。
- **命名与单/多 tool 无关**：类型名始终 `<PascalServer>_<PascalTool>Args`。单 tool 的 `mcp describe` 与多 tool 的 SDK 用同一个名字，不做“有冲突才加 server”的上下文判断。
- Pascal 规则：非 ASCII 字母数字替换为 `_`；空名或以数字开头时前缀 `T`；归一化后同名时按原始名字典序追加 `_2`、`_3`。
- `tools` 成员名只在它是合法 JS 标识符时写成 `tools.read_file`；否则写成 `tools["read-file"]`。

### 23.3 输出契约

现在 `mcp describe` 给模型（示例为缩写；实际字段与 JSON 键按字典序全量输出）：

````text
## read_file

Read a file from the workspace.

```ts
type E2e_ReadFileArgs = {
  /** Absolute or workspace-relative path. */
  path: string;
  mode?: "text" | "base64";
  maxBytes?: number;
  cursor?: string | null;
  options?: {
    encoding?: string;
    followSymlinks?: boolean;
  };
  match?: "all" | "any";
};
```

```ts
mcp({
  action: "call",
  server: "e2e",
  tool: "read_file",
  arguments: E2e_ReadFileArgs,
});
```

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string" }
  },
  "required": ["path"]
}
```
````

未来 code-mode 动态 SDK 给模型：

```ts
type E2e_ReadFileArgs = {
  // 同一份类型
}

declare const tools: {
  read_file(input: E2e_ReadFileArgs): Promise<unknown>
}
```

- 两个面的类型名、字段、JSDoc 必须逐字一致；`arguments` 是 `E2e_ReadFileArgs` 的值，片段是形状说明，不是可执行 TS。
- 类型名始终是 `<PascalServer>_<PascalTool>Args`；§22.7 的 `type Args` 命名细节由本节取代。
- `mcp` 的调用骨架和 `tools.<tool>` 的声明是模板，不归 schema 转换器管。
- `mcp describe` 的类型块是主契约；raw `inputSchema` 的 `json` 块**始终**附加，降级时也附加，供精确复制/调试。

### 23.4 实现策略

- **语义底座**：vendor `incurs-codemode 0.12.1` 的 `src/typescript.rs`（MIT），去掉 `ConnectorDescription`/`generate_types`，只保留 `json_schema_to_type` 的 `convert`/`resolve_ref`/`object_type`/`literal`/`nullable`。
- **输出架构**：按 Cloudflare `packages/codemode/src/json-schema-types.ts` 的 emitter 重写：`ConversionContext`（root/depth/seen/maxDepth）、命名声明、JSDoc、per-tool 模板、`unknown` 降级。
- **归一化**：`$defs`/`definitions`、`$ref` 内联、`anyOf`/`oneOf` union、`allOf` intersection、`const`/`enum`、type array、`additionalProperties`、`prefixItems`、`nullable`；循环/深度 20 → `unknown`。
  - `oneOf` 用 union 表达；TS 无法表达“恰好一个”，这是近似，文档注明。
  - type array 只支持 primitive 成员（`string`/`number`/`integer`/`boolean`/`null`）；含 object/array 成员时 `unknown` + `degraded`，不静默丢子 schema。
  - `additionalProperties: false` 不生成 index signature；`true` 生成 `[key: string]: unknown`（与已声明属性兼容）；schema 且无已声明属性时生成 `[key: string]: T`；schema 且已有属性时省略 index signature 并 `degraded`，避免非法 TS。
  - `prefixItems` 生成 tuple；trailing `items` 为 `false` 是闭合 tuple，`true`/缺省是 `[...unknown[]]`，schema 是 `[...T[]]`；`items` 数组按 draft-07 tuple 处理。
- **命名**：始终 `<PascalServer>_<PascalTool>Args`；归一化后同名时按原始名字典序追加 `_2`、`_3`；嵌套对象默认内联，只有 tool 顶层分配类型名；非合法 JS 标识符的 tool 成员在 SDK 中写成 `tools["..."]`。
- **格式**：2 空格、JSDoc 从 `description` 生成并转义 `*/`；optional 只生成一次 `?`，不再拼 `| undefined`；union/intersection 必须加括号，避免 `A & B | C` 优先级错误。
- **降级**：不支持的结构返回 `unknown` 并记录 `degraded`；不使用 `any`，不静默丢约束；raw schema 仍强制附加。
- **确定性**：同一输入两次输出逐字节相同；对象键按字典序（`serde_json` 默认 BTreeMap），不依赖插入顺序，不插时间戳/随机名。

### 23.5 `mcp describe` 接入（已实现）

- `mcp.describe` 返回 `{ tool: <原始 Tool>, sdk: "<Markdown + ts 块>" }`；`value` 就是这个 envelope，`value.tool` 是原始 Tool，模型只读 `sdk`。
- `weaved` 的 `query.rs` 用 `familiar-schema-ts` 生成 `sdk`；`tool` 原样保留。缺 `inputSchema` 时用空对象渲染为 `unknown`，不修改 `tool`。
- `packages/arcanist` 的 describe action 用 `textProduced(result, result.sdk)`；不再对模型 `JSON.stringify`。
- 同步更新 `McpDescribeResult` 的协议类型、`packages/sigil` 生成类型、host 消费方和 E2E：`s5-mcp` 断言文本含 `type ...Args`、`mcp({ action: "call"`、`json` fence 与 raw schema 内容；原始 `tool` 的 `inputSchema` 由 weaved 的 catalog 测试验证。
- 不改协议版本号；版本仍取 `packages/sigil/package.json`（见 §22.14）；这是 pre-release 的原子契约替换，所有消费方必须同一提交迁移。
- `mcp describe` 的 selector 语义属于 §22.7，本切片不改；先保持“一次 describe 一份文档”。

### 23.6 非目标

- 不做 host code-mode/PTC runtime；不实现 `run_code`、动态 `tools.<name>` 执行、sandbox、审批。
- 不嵌 Node/Bun/Deno，不引入 QuickJS，不引入 Zod 作为模型面类型源。
- 不做运行时参数校验；MCP server 仍是权威校验方。
- 不把 `pctx_codegen`/`mcp-execution-codegen`/`json-schema-to-typescript` 直接作为依赖；它们只作为输出对照。

### 23.7 验收

- `cargo test -p familiar-schema-ts`：golden 覆盖
  - 简单 `echo`；
  - `read_file`：`$defs`/`$ref`、`anyOf`、`oneOf + const`、`enum`、数组、嵌套对象、`additionalProperties: false`；
  - `nullable: true` 与 `type: ["string", "null"]`；
  - type array 的 primitive union；type array 含 object/array → `unknown` + `degraded`；
  - `prefixItems` + trailing `items: false` / `true` / schema；
  - `additionalProperties: true`、schema 且无属性、schema 且已有属性（后者 `degraded`）；
  - `allOf` intersection；`allOf` 内 union、array item union 的括号优先级；
  - 递归/循环 `$ref` → `unknown` 且不挂起；
  - `patternProperties`/`if-then` 等不支持输入 → `unknown` + `degraded`；
  - JSDoc 含 `*/` 的转义；
  - 空名、数字开头、非 ASCII、归一化后同名 → 稳定类型名 / `tools["..."]`；
  - 同一输入两次输出逐字节相同，对象键按字典序。
- `cargo clippy -p familiar-schema-ts -- -D warnings`。
- `cargo tree -p familiar-schema-ts` 不出现 `tokio`、`rmcp`、`weaved`、`incurs` runtime。
- E2E：`mcp describe` 文本包含 `type <Server>_<Tool>Args`、`mcp({ action: "call"`、raw `json` 块；原始 `tool.inputSchema` 由 weaved catalog 测试覆盖；`s5-mcp` 的 describe 断言同步更新。
- 协议/消费方：`McpDescribe` 结果类型、`packages/sigil` 生成类型、host `textProduced` 参数全部同一提交更新；不允许旧消费方读到裸 Tool。
- 测试禁止模型面出现 `any`；`degraded` 必须伴随 raw schema。
- `pnpm test`/现有 Rust 门禁不回归；`pnpm exec oxfmt --check plan/` 通过。
- 最终无 LLM 验收：`pnpm e2e` 的 12/12 场景通过。
- 最终真实模型验收：`pnpm e2e:full` 退出 0，20/20 检查通过，dsh 正常退出；`mcp` 的 list → next_selector → list → describe → resource 路径必须走通。

### 23.8 工作量与风险

| 项                                            | 估算     |
| --------------------------------------------- | -------- |
| vendored 语义核心 + Cloudflare 风格 emitter   | 1–1.5 天 |
| `mcp.describe` 协议/weaved/host 接入          | 0.5–1 天 |
| golden 与边界（循环、union 优先级、命名冲突） | 0.5 天   |
| 合计                                          | 2–3 天   |

| 风险                                                | 处置                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| incurs 的 union/intersection 直接拼接导致优先级错误 | emitter 统一加括号；`allOf` 内层 union 必须包 `(...)`                                      |
| `$ref` 循环/深度                                    | `seen` + `max_depth`，超限 `unknown`                                                       |
| 单/多 tool 命名不一致                               | 始终 `<PascalServer>_<PascalTool>Args`；归一化同名按原始名字典序加 `_2`、`_3`              |
| `additionalProperties` 与已声明属性冲突             | false 不生成 index；true 用 `unknown`；schema 且有属性时省略 index + `degraded`            |
| type array / `prefixItems` 子 schema 丢失           | 只展开 primitive type array；object/array 成员与 trailing `items` 按 §23.4 明确处理或降级  |
| describe envelope 破坏旧消费方                      | 同一提交迁移 `McpDescribe` 类型、sigil 生成类型、host `textProduced`、`s5-mcp` 断言        |
| vendored 代码漂移                                   | pin incurs 0.12.1 + Cloudflare 源 commit；保留完整 MIT 文本；`THIRD_PARTY_NOTICES.md` 记录 |
| 模型面出现 `any`                                    | 只允许 `unknown` + raw schema；测试禁止 `any`                                              |

### 23.9 已确认决议

1. 新建 `familiar/`，不与根 `crates/` 混放；根 `Cargo.toml` 注册 `familiar/crates/*`。
2. 当前只有一个 crate：`familiar/crates/schema-ts`，package `familiar-schema-ts`。
3. 纯 Rust，只依赖 `serde_json`；不嵌 Node，不引 runtime。
4. 语义用 incurs 的 MIT 核心，输出用 Cloudflare 的 emitter 架构。
5. `mcp describe` 返回 `{ tool, sdk }`；`value` 是 envelope，`value.tool` 是原始 Tool，模型只读 `sdk`。
6. 类型契约是 `type <PascalServer>_<PascalTool>Args`；`mcp` 调用片段和未来 `tools.<tool>` 共用同一份类型。
7. `unknown` + raw schema 是唯一降级；raw `json` 块始终附加；禁止 `any`。
8. 本切片不做 code-mode runtime、PTC、Zod、运行时校验。
9. `oneOf` 用 union 近似（TS 无恰好一个）；对象键按字典序输出，保证逐字节确定。

### 23.10 参考

- Cloudflare Code Mode 官方指南：
  <https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/>
- Cloudflare `@cloudflare/codemode` 包：
  <https://github.com/cloudflare/agents/tree/main/packages/codemode>
- Cloudflare JSON Schema→TS 转换器：
  <https://github.com/cloudflare/agents/blob/main/packages/codemode/src/json-schema-types.ts>
- incurs（`incurs-codemode` 的语义底座；上游仓库当前 404，以 docs.rs 源码为准）：
  <https://docs.rs/crate/incurs-codemode/0.12.1>
  <https://docs.rs/crate/incurs-codemode/0.12.1/source/src/typescript.rs>
- pctx（输出对照，不直接依赖）：
  <https://github.com/portofcontext/pctx>
  <https://crates.io/crates/pctx_codegen/0.3.4>
- `mcp-execution-codegen`（输出对照，不直接依赖）：
  <https://crates.io/crates/mcp-execution-codegen/0.10.0>
- `json-schema-to-typescript`（输出对照，不直接依赖）：
  <https://github.com/bcherny/json-schema-to-typescript>
- `json-schema-to-zod`（输出对照；已弃用，不采用）：
  <https://github.com/StefanTerdell/json-schema-to-zod>
  <https://www.npmjs.com/package/json-schema-to-zod>

## 24. MCP 自动生命周期与后续能力（2026-11-13）

> 本节是目标契约，未写成已实现。§24.1 取代此前的 MCP 手动生命周期模型面；§14 与 §19–§23 的实现和 E2E 记录保持原样。删除的是模型工具，不要求删除 `workspace open`、`mcp_reload` 和 TTL 实现可以复用的内部 RPC。

### 24.1 生命周期：workspace 自动启停，node/global 常驻

- **workspace MCP**：`workspace open` 成功后自动启动该 ws 配置的全部 MCP server，不再默认停在 `stopped`；`workspace close` 按 §24.4 的 lease、优雅退出和 timeout 契约结束该 ws 的 MCP server。
- `workspace open` 仍是同步调用：启动该 ws 配置的全部 server，并等待每个启动尝试结束。只要 `.mcp.json` 声明了 server，就同步产生一次 `mcp_startup` advisory，携带逐 server 的 running/error 结果；无配置 server 时不产生。单个 server 启动失败写入 advisory，不回滚已经打开的 workspace；LSP 仍按原规则懒启动。
- **node/global MCP**：分别随 node/host 的生命周期启动并常驻，不参与 `workspace open`，也没有 idle TTL。
- global server 的唯一配置源是 dsh-grimoire 插件的受信任 `mcp` 配置映射；v0 每项只支持 stdio 的 `command` / `args` / `env` / `cwd`，并沿用 workspace 配置对 `env` 值的 `${VAR}` 展开。不得从模型可写的 global files 读取配置，不为宿主再发明 `.mcp.json`，也不开放 remote transport。
- **TTL 只用于 workspace MCP**：`[mcp] idle_ms` 默认 `900000`（15 分钟），`0` 可禁用回收；node/global MCP 永不因 idle 被回收。
- 对一个 workspace server 的 list、describe、call、resources、resource、reload 都刷新它的 idle deadline。有操作在途时不得回收；该次操作结束后重新计算 idle 窗口。
- TTL 到期后节点结束 server 并发送现有 `mcp_idle_stopped`。之后的普通访问返回 `mcp_unavailable` + `idle_stopped`，**不隐式重启**；恢复入口是 `mcp_reload`。
- 所有 MCP 模型操作（list、describe、call、resources、resource、reload；后续 prompts 同样）都覆盖 global/node/ws 三层，并统一使用 `target`：`"global"` 选择内置 global 虚拟节点，`"node:<node>"` 选择 node 全局，`"ws:<workspace>"` 选择 workspace；省略时使用调用者默认目标。完整规则见 §25.1，不新增 `provider` 字段。
- 模型面删除 `mcp_stat`、`mcp_start`、`mcp_stop`、`mcp_restart`，只保留 `mcp_reload`。`server` 可省，省略时作用于该目标全部已配置 server；重读配置并 reconcile added/changed/removed/disabled，down → start，running → restart，结果仍逐 server 返回；timeout 与 single-flight 语义见 §24.4。

验收：

1. `workspace open` 后无需任何手动 start 即可 list/call；`.mcp.json` 有 server 时同步返回一次逐 server 的 `mcp_startup`，无 server 时不返回该 advisory；单 server 失败不回滚 open。`workspace close` 仍回收该 ws 的进程。
2. 访问与调用推迟 TTL；在途调用不被回收；到期后有通知和 `idle_stopped`，普通访问不会隐式拉起。
3. 所有 MCP 操作都按 §25.1 覆盖 global/node/ws 三层；`mcp_reload` 对每层分别验证 down → start、running → restart，以及单 server 与全 server 两种形式；非法 target 形状或种类报 `target_invalid`。
4. node/global MCP 超过 workspace TTL 仍保持运行，不产生 `mcp_idle_stopped`。
5. 模型工具注册表中没有旧的四个管理工具，只有 `mcp_reload`。

### 24.2 后续能力候选（暂不实施）

现有 `outputSchema`、`structuredContent`、资源模板、内容块、取消和 tools/resources `list_changed` 已实现，不在下表重复立项。

| 顺序 | 能力                                                                                                | 目标契约                                                                                                                                                                                              |
| ---- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | [Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts)                  | 增加 `mcp_prompt_ls` / `mcp_prompt`，对应 `prompts/list` / `prompts/get`；支持 arguments、分页和 `prompts/list_changed` 失效。Prompt 内容只作为不可信引用数据返回，不注入 system prompt，不自动执行。 |
| 2    | Remote MCP transport                                                                                | 补 Streamable HTTP，覆盖全局非本地 MCP；node 同时支持本地 stdio 与 remote。node/global MCP 按 §24.1 常驻，不加 TTL；不新增模型动作。                                                                  |
| 3    | [MRTR / elicitation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)  | 接 dsh `ask` 收集输入并重试原请求，不新增 `mcp_elicit`；`requestState` 原样回传，不解析、不修改。                                                                                                     |
| 4    | [Resource subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) | 用 `subscriptions/listen` 接收单资源 `updated` 并使对应读取失效，不新增订阅工具；不新做旧式 `resources/subscribe` / `unsubscribe`。                                                                   |
| 5    | [Completion](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/completion)  | 用 `completion/complete` 辅助 prompt 与 resource template 参数；先作为客户端能力，不急着增加模型工具。                                                                                                |
| 6    | Tool annotations                                                                                    | 在 `mcp_tool_describe` 渲染 `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`，帮助模型判断副作用；不新增工具。                                                                 |

### 24.3 暂缓与边界

- **Tasks**：等真实长任务 server 有需求再做；最新规范已将其移为官方扩展，不与核心能力切片混合。
- **Roots / Sampling / Logging**：2026-07-28 已 Deprecated，新实现不添加。
- **旧 HTTP+SSE**：已 Deprecated；新能力只做 Streamable HTTP，旧 SSE 仅作为确有存量 server 时的兼容项。
- **stateless / `server/discover`**：协议版本迁移单独切片，不与 Prompts、transport 或生命周期改动混合。

版本依据：[MCP 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)。

### 24.4 工具命名、reload timeout 与共享 workspace close（2026-11-17）

> 本小节取代此前的 `mcp_call` / `mcp_describe` 模型名、`ws_reload` 组合入口，以及无持有检查的 workspace close；历史实现记录不改写。

- 模型工具改为 `mcp_tool_call` / `mcp_tool_describe`，分别执行和描述 MCP server 暴露的工具；`mcp_reload` 等只管理 server。旧模型名与 adapter 不保留 alias。
- 删除 `ws_reload`。`lsp_reload` 与 `mcp_reload` 分别重读并 reconcile LSP/MCP 配置；不保留 `workspace.reload` 模型 adapter 或转发 shim，内部 RPC 在无其他消费者后删除。
- `mcp_reload.timeout` 是必填毫秒，`lsp_reload.timeout` 保持必填秒。它们是调用方等待预算：到期分别返回 `timeout` + `data.reason = "mcp_reload_in_progress" / "lsp_reload_in_progress"`，已接受的实际 reload 继续，不重叠重启；模型通过 `ws_stat` / `lsp_stat` / `mcp_ls` 观察后续状态。
- 同一 target/server 的 reload single-flight：相同配置的并发调用等待同一 operation；在途期间读到不同新配置时接受接续 follow-up，既不重叠 restart，也不把未执行的新配置记为已应用。`mcp_tool_call.timeout` 则仍会取消上游工具调用，不与 lifecycle 等待混淆。
- `ws_open` 为调用 Agent 获取 lease；同一 node/path 的重复 open 幂等获取自己的 lease，Agent dispose 释放自己的 lease。同 ID 重建等待前一 incarnation 的 release；暂时离线或请求失败保留待 release 工作并在重连后重试，旧 dispose 不得误删替代 Agent 的持有。`ws_close.timeout` 为必填毫秒。
- `ws_close` 发现其他 Agent lease 时，在改变 binding、状态或进程之前返回 `precondition_failed` + `data.reason = "ws_in_use"` 与 `holder_count`；没有 force 参数，也不强清其他 Agent。
- 无其他 holder 后进入 `closing`，拒绝新 lease/业务操作，等待在途操作，优雅停止 LSP/MCP，清理完成后才删除 binding。close single-flight 按 registration 隔离，同名旧 registration 的收尾不得吞掉新 registration 的清理。timeout 到期返回 `timeout` + `data.reason = "ws_close_in_progress"`，不得假报成功；剩余进程在优雅期限后强制终止并继续清理，`ws_stat` 可观察，最终删除后为 `ws_unknown`。
- closing 后的基础设施失败返回 `upstream_error` + `data.reason = "workspace_close_failed"`，保留可重试状态，不删除 binding 后遗留进程。

验收：两个新 MCP 工具名注册且旧名消失；没有 `ws_reload`；两种 reload 超时后实际状态仍推进且模型收到结构化 timeout；两个 Agent 持有同一 ws 时 close 为 `ws_in_use` 且服务不受影响，释放其他 lease 后可优雅关闭，超时和失败不制造假关闭。

---

## 25. 单一 target、global 虚拟节点与子 Agent 委派（2026-11-13）

> 本节是目标契约，未写成已实现。它取代分离的 `node/workspace` 调用字段、`anchor` 工具名、`global_*` 独立模型工具、子 Agent 复制父默认目标，以及“所有 Agent 都能访问所有节点”的旧目标；§14、§19–§23 的当前实现与验收记录不改写。

### 25.1 单一 `target`、默认目标与 global

- 所有目标调用只用一个 `target` 字符串，不再同时出现 `node` / `workspace` 参数。它只有三种形式：
  - `global`：内置 global 虚拟节点；
  - `node:<node>`：真实节点的 node 全局层；
  - `ws:<workspace>`：已打开的 workspace。
- 不增加 `workspace:` 别名或第四种形式。空名字、未知前缀和其他形状都是 `target_invalid`；不存在的节点/workspace 仍是 `node_unknown` / `ws_unknown`，不再需要 `ws_ambiguous`。
- workspace 名在宿主 catalog 内全局唯一，包括离线节点上的已知绑定；`ws_open` 重名仍报 `ws_name_taken`。绑定后 `ws:<workspace>` 自己唯一确定 node 与真实路径，日常调用不再补 node。
- 普通目标工具的 `target` 都可省略：省略时使用调用者当前默认目标；两者都没有时报 `target_required`。显式 `target` 完整决定本次目标，不从默认目标继承 node，也不与默认目标合并。
- 目标 schema 只复用 `Tool.target`（含 global）、`Tool.nodeTarget`（node/ws）或 `Tool.workspaceTarget`（仅 ws），不得复制同义 description 字符串另写 `Tool.string`；`node_info`、ws 管理与 `job_ls.targets` 等目标集合不同的例外必须显式说明。
- `anchor` 工具改名为 **`set_default_target`**，参数只有可选 `target`：提供时替换调用者当前默认目标，省略时清空。它只影响当前 Agent，不是权限边界；子 Agent 不复制父 Agent 的默认目标。
- `path` / `workdir` 的形状由目标种类决定：`ws:` 与 `global` 使用各自根内的相对路径；`node:` 使用真实节点上的绝对路径。
- `global` 是保留虚拟节点名，真实节点在配置校验与握手注册时都不得占用。它只提供：
  - 全局 MCP，生命周期按 §24.1 常驻；
  - 全局虚拟 fs，用于全局 `AGENTS.md`、skills 与规则文本，底层仍是 §9.4 的 global storage domain，**不映射成任意宿主目录**；
  - 全局 MCP 执行结果，使用 §28 的宿主 result provider，不包含 global 文件。
- 普通 `read` / `write` / `edit` / `delete` 通过 `target:"global"` 访问全局虚拟 fs；`read "."` 列根，读取前缀列虚拟目录。`mode:"img"`、`glob` / `grep`、shell、LSP、job 不对 global 开放。`result_read` / `result_ls` 对 global 只开放 §28 的宿主 MCP 执行结果，global 文件仍不进入 result。
- global 删除复用现有全局技能删除限额与逐 key 失败报告；全局文本的 64 KiB 单文件上限不变。模型面删除 `global_*`，不再维护第二套 `file` 参数。
- 列表与管理动作只有以下例外，不另造目标字段：
  - `node_ls` 没有 `target`；
  - `ws_open` 的 `target` 只能是 `node:<node>`；省略时默认目标也必须是 node；`path` 仍必填，`name` 仍可省略并由 basename 推导；
  - `ws_close` / `ws_stat` 的 `target` 只能是 `ws:<workspace>`；省略时使用默认 workspace；`ws_close.timeout` 为必填毫秒，持有冲突与关闭语义见 §24.4；`ws_reload` 不注册；
  - `ws_ls` 的 `target` 是可选 `node:<node>` 筛选器，省略时列出所有有权限的 workspace，**不回落到默认目标**；
  - `node_info` 只接受 `global` / `node:<node>`；省略时使用默认目标，目标种类不符则报 `target_invalid`；其 `selector` 只分页 description 正文，身份与元数据始终完整返回，未读完带 `next_selector`。宿主直接对 registry 保留的全文做共享选择，**不恢复已删除的 `node.describe` RPC**，离线读取语义相同；
  - 所有 `lsp_*` 只接受 `ws:<workspace>`；省略时使用默认 workspace，node 全局与 global 都不能执行 LSP。
- `ws_stat` 把现有 `workspace.status` 的 `lsp[]` / `mcp[]` 在宿主侧投影为统一 `services` 页，每项为 `{kind, server, status}`；selector 是这个合并列表的条目窗口，稳定排序并提供 `next_selector`。workspace 身份、path、整体 status 与 environment 始终完整；RPC 参数和 wire 形状不变。
- 子 Agent 的 `node_ls` / `ws_ls` 只返回其权限内目标；global 行由权限项 `global` 控制。

### 25.2 `subagent` 包装器 schema

- 默认 preset 用 Grimoire 的 `subagent` 包装器替换同名通用工具，不新增第二个工具名；`send_message`、`interrupt_agent` 保持 dsh 原实现。
- 包装器仍调用 dsh `startActivation`，保留 activation id、完成通知、深度限制与失败交付。
- 顶层只有 `description`、`prompt`、`default_target`、`permissions`；`description` / `prompt` / `permissions` 必填，`default_target` 可选。**不保留 `cwd`**，也没有 `agent` 参数。

| 字段             | 类型与约束                                               |
| ---------------- | -------------------------------------------------------- |
| `description`    | 必填 string；3–5 词任务标签                              |
| `prompt`         | 必填 string；完整子任务，子 Agent 看不到父对话           |
| `default_target` | 可选 target string；省略表示没有默认目标，不复制父 Agent |
| `permissions`    | 必填封闭 object；含可选 `allow` / `deny` 目标列表        |

`default_target` 复用 §25.1 的三种形式，不用空对象表示空默认目标；提供时必须在本次授予的权限内，否则创建失败。

`permissions` 的静态结构：

```text
permissions {
  allow?: string[]  // global、node:<node> 或 ws:<workspace>
  deny?: string[]
}
```

- `permissions` 是封闭 object；allow/deny 的每一项都复用 §25.1 的 target 语法，不再有 nodes/workspaces 分组或独立 global 布尔。
- 权限项表示授权范围：`global` 只匹配 global；`node:<node>` 匹配该 node 全局层及其全部 workspace；`ws:<workspace>` 只匹配这个 workspace。
- `allow` 省略表示不因该列表收窄，空数组表示一个也不允许。调用目标被自身项或所属 node 项覆盖即通过 allow。
- `deny` 在 allow 之后计算并优先；拒绝自身项或所属 node 项都会拒绝该调用。因此 deny 一个 node 同时 deny 它的全部 workspace。
- 例：`{allow:["node:dev"], deny:["ws:secret"]}` 允许 dev 整棵子树但排除 secret；`{allow:["ws:proj"]}` 只允许 proj，不允许 dev 的 node 全局层；`{allow:["global"]}` 只允许 global。
- 声明真源是 `conformance/tools/subagent.pkl`。`Tool.ObjectParameter` 为此增加 `properties/required`，`Tool.shape` 统一生成封闭 object；通用 `Tool.object` 仍保留原来的开放对象语义。

### 25.3 权限不变式与生命周期

- 子 Agent 的初始默认目标和权限都由父 Agent 在本次创建中显式给出；默认目标可省略，权限必须给出；两者都不复制父 Agent。
- 子 Agent 的有效权限必须是父 Agent 有效权限的子集，不能用创建子 Agent 扩大权限。
- 权限固定在创建时，子 Agent 不能修改；`set_default_target` 只能改调用者自己的当前默认目标，且新目标必须仍在权限内。
- 每次工具调用先解析最终目标并检查权限，然后才做会泄露目标存在性的后续检查或 RPC 路由。显式 `target` 与默认目标走同一检查；越权统一返回 `target_denied`，不借 `node_unknown` / `ws_unknown` 泄露被隐藏目标。
- 权限项 `global` 同时约束全局虚拟 fs 与全局 MCP；`node:<node>` 权限约束该节点的 fs、shell、搜索、LSP、MCP、job 及其全部 workspace。
- 新增 `grimoire_agents` storage domain，以 child Session id 为 key，保存不可变权限和当前 `default_target`。子 Agent 自己调 `set_default_target` 时更新当前默认目标；权限字段不可变。
- 包装器预留 `childId`，在 `startActivation` 前写入持久记录并填充宿主内存索引；创建失败清理本次记录。现有 `agent/created` 在首个 prompt 提交前同步安装索引里的默认目标/权限，不要求修改 `send_message` 或 `interrupt_agent`。
- 宿主启动时先把持久记录加载为内存索引。冷恢复与插件重载都按 child Session id 重新安装；`agent/disposed` 只释放驻留状态，不删除可恢复子 Session 的权限记录。子 Agent 记录缺失时必须失败关闭，不能退回父权限或全允许。

### 25.4 验收

1. 所有普通目标工具只有 `target`，没有 `node` / `workspace` 参数；`anchor` 不再注册，`set_default_target` 的设置、替换、清空和显式调用覆盖都有行为测试。
2. `global` / `node:dev` / `ws:proj` 三种形式正确；空名字、未知前缀、种类不符均报 `target_invalid`；workspace 全局唯一，不再出现 `ws_ambiguous`。
3. `ws_open` 只接受 node 目标，其他 ws 管理动作只接受 ws 目标；`ws_ls` 的筛选与不回落默认目标行为各自固定。
4. `subagent` schema 只有 `description/prompt/default_target/permissions`，没有 `cwd` 或 `agent`；`permissions` 只有可选 `allow/deny`，数组项与调用 target 同语法；所有声明 object 封闭，必填字段与空数组语义有解析测试。
5. 创建时不复制父默认目标；省略、node 全局、workspace、global 四种初始形式各自正确；越权初始目标拒绝。
6. 只用 dev、禁用 prod、禁用全部真实节点、只允许指定 workspace、允许/禁用 global 都有行为测试；node deny 同时挡住其 workspace。
7. 子 Agent 不能扩大父权限或修改权限；子 Agent 修改自己的默认目标受同一权限约束，显式 `target` 不能绕过。
8. `node_ls`、`ws_ls` 和所有目标工具都过滤或拒绝越权目标；权限检查先于目标存在性泄露与 RPC 路由。
9. 冷恢复后保留权限和最新默认目标；缺少持久记录的子 Agent 失败关闭；`send_message` / `interrupt_agent` 的 dsh 行为不变。
10. `read/write/edit/delete {target:"global"}` 能维护全局 `AGENTS.md` 与 skills，`global_*` 不再注册；global 不能搜索、执行 shell/LSP/job，也不能读取任意宿主路径。
11. 六个 MCP 操作都接受同一 target 语法；真实节点注册 `global` 被拒，三种目标分别落到 global/node/ws 层。
12. 全部 Pkl 可解析，`pnpm check`、相关 TS 测试与真实 dsh 子 Agent E2E 通过。
13. `node_info` 的 description 支持共享 selector、截断后的 `next_selector` 续读与 `raw`；身份/元数据不被裁掉，在线与离线 registry 读取结果一致，且不调用已删除的 `node.describe` RPC。
14. `ws_stat` 的合并 `services` 列表支持 selector 与 `next_selector`；LSP/MCP 同名条目由 `kind` 区分，workspace 身份、path、整体 status 和 environment 不被分页裁掉，节点 `workspace.status` 请求保持不变。

---

## 26. 统一等待、完成 advisory 与 job 发现（2026-11-13）

> 本节是目标契约，未写成已实现。它取代 §3.3 / §8.2 / §20 中“`job_finished` 不唤醒空闲 Agent”的旧设计，并新增统一 `wait`、`job.wait` 与全量/多 target `job_ls`；§14 已标明当前实现缺口，§20 的历史落地记录不改写成新行为。

### 26.1 完成 advisory 是主动消息

- 术语统一为 **advisory**：代码已有 `Advice`、`ToolOutcome.advisories` 与 `{kind, fields, render}`，不另造第二套提示类型。普通工具 advisory 仍按 §20 随 tool result 投影；本节新增的是生命周期完成时的主动投递。
- 完成 advisory 是宿主主动放进 Agent 消息流的通知，不是资源、文件或另一个工具，不需要 LLM 再调用工具读取提示对象。
- Agent 忙时，advisory 注入下一步；Agent 空闲时，advisory 通过 follow-up 开启一轮，**必须唤醒**。不允许只写入一个无人领取的 inbox 后停住。
- job 在 result 的 `end` 落盘后才发完成 advisory；subagent 在 activation 结算并取得最终输出后才发完成 advisory。
- **job advisory 带 result id，不内联完整 stdout/stderr**。result id 与 `shell { run_in_background: true }` 返回的 id 相同，模型需要内容时用它调用 `result_read`。
- **subagent advisory 带完整最终结果**，包括最终回答及失败诊断；不是只给 child id 让父 Agent 猜结果，也不把 subagent 输出伪装成 job result。
- 完成通知的投递管线与 `wait` 无关；每个对象的每次完成最多投递一次，该消息可以打断正在等待的 `wait`。

模型可见示例：

```text
[job finished] target=node:dev result_id=7-1 status=completed exit_code=0
```

```text
[subagent finished] subagent=child-01 status=completed
<the child's complete final answer>
```

### 26.2 一个 `wait`，混合等待 jobs 与 subagents

```json
{
  "jobs": [
    { "target": "node:dev", "id": "7-1" },
    { "target": "ws:proj", "id": "8-2" }
  ],
  "subagents": ["child-01", "child-02"],
  "mode": "any",
  "timeout": 30000
}
```

- 声明真源是 `conformance/tools/wait.pkl`，adapter 为 `wait.settle`。`jobs` 的每项是 `{target?, id}`，可混合不同 node/workspace；省略某个 target 时只对该项使用调用者默认目标。`subagents` 是 `subagent` 返回的 id，不需要 target。
- `jobs` 与 `subagents` 合起来至少一项；`mode` 作用于它们的并集，不分别等待两族。开始等待前先解析并校验全部引用，未知、已越权或形状错误的引用立即报错，不能当作“已完成”。
- **`wait` 不拥有 advisory**：job/subagent 的完成 advisory 始终属于原生产者；`wait` 不暂存、不持有、不转发，也不产生自己的 `job_finished` / `subagent_finished`。
- **任何消息都打断 `wait`**：等待期间收到任意消息，包括其他工具或工作产生的 advisory，立即结束本次调用并返回 pending 引用与中断原因；底层 job/subagent 继续运行。
- **`all`（默认）**：等待并集内全部对象进入终态后返回；未收到消息时不逐条返回。**`any`**：任一对象进入终态后立即返回。`completed`、失败、被杀、取消都算终态，不能只把成功当作完成。
- `timeout` 单位毫秒，默认 30000、上限 600000。超时、调用取消和消息打断都是正常工具结果，带 pending 引用；它们只结束等待，不 kill job、不 interrupt subagent。
- 等待结束、超时、取消或被打断都不影响完成通知的后续投递：未终态对象以后完成时照常推 advisory；已经投递的消息不会因 `wait` 返回而重复。
- 工具结果只回答等待是否满足、哪些引用 ready/pending，以及是否被消息打断；job 输出不内联，subagent 最终回答也不只藏在工具结果里。完成信息通过生产者自己的主动 advisory 到达 LLM。

### 26.3 投递仲裁与去重

- 宿主维护完成 advisory broker：job 以 `(target, id)` 为键，subagent 以 `(parent, id)` 为键；只记录 `pending` / `delivered`。
- 完成事件到达后立即投递，不因某个 `wait` 正在等待而持有或延后。该 advisory 同时是普通消息，因此会打断正在等待的 `wait`。
- 已投递的终态对象让后续 `wait` 立即满足相应条件，但不重复推旧 advisory。普通 `job_finished`、subagent 完成通知与 `wait` 竞争同一个投递状态，不允许双份。
- `wait` 不负责投递 advisory，因此它的成功不依赖 Agent inbox 接受某条 advisory；完成通知的投递与等待结果各自独立。
- dsh 重启后不再保留未完成的 subagent activation 等待句柄；旧 id 报未知，不能把历史会话里的终态记录重新执行。job 仍遵守节点生命周期：dsh 断线可继续等，weaved 重启后的旧 id 是 `gone`。

### 26.4 实现边界

- 节点新增 §17.3 的 `job.wait`：同节点多 id、`all` / `any`、有界超时，复用现有 settled watch；不新增 `job_output` 游标，也不给 `result_read` 增加 wait 参数。
- `job_ls` 的宿主 adapter 负责全量/多 target fan-out、去重、稳定排序与聚合 selector；节点 `job.list` 仍只回答本节点任务，不为了跨节点列举增加节点间通信。
- arcanist 只定义 `WaitSource` 抽象；dsh adapter 按 target 分组调用 `job.wait`，并与 `startActivation` 返回的 activation result 组合。arcanist 不 import dsh 的 subagent 类型。
- 完成 advisory 复用现有 `Advice` 的 `{kind, fields, render}` 形状，`kind` 为 `job_finished` / `subagent_finished`；异步完成不伪造一次 `ToolOutcome`，broker 直接投递 `render()` 的消息。
- §25 的 subagent 包装器登记 activation result 与完成投递状态，复用 dsh 已有的完整最终结果和失败交付，不启动第二次子任务。
- `job_finished` 仍由节点在 result 封存后发出；宿主 broker 决定立即投递还是由 `all` 暂存。节点不知道 subagent，宿主也不把 subagent 结果写入节点 result。

### 26.5 验收

1. 同一调用混合等待跨节点 jobs 与 subagents：`all` 必须全部终态后返回，`any` 首个终态立即返回；失败和 killed 都满足 `any`。
2. `wait` 不暂存或推送完成 advisory；任意消息或 advisory 到达即中断。超时/取消/中断不取消底层工作，未终态对象以后完成时仍由生产者投递通知。
3. job advisory 含可复制的 result id，能直接用于 `result_read`；subagent advisory 含完整最终回答或失败诊断，而不是只有 id。
4. busy Agent 在下一步收到 advisory；idle Agent 被 follow-up 唤醒并读取 result/处理最终回答。任意消息或 advisory 都会打断进行中的 `wait`；`wait` 不重复投递已送达的完成 advisory，也不拥有 advisory。
5. 未知/越权引用 fail fast；`any` 不把失败当成功，但也不把它留在 pending；`all` 不因单个失败永远等待。
6. `wait.pkl` 与其他 Pkl 全部解析通过；`wait` 的 advisories 为空且 `interruptible=true`，节点 `job.wait`、宿主混合等待、完成 advisory 去重、消息打断和真实 dsh 空闲唤醒各有行为/E2E 测试。
7. 无参 `job_ls` 能发现多个 target 上持续运行且 stdout/stderr 已重定向的 job；显式 `targets` 过滤、node/ws 别名去重、部分 target 失败与聚合分页各有行为测试。

---

## 27. 结果与续读能力标记（2026-11-13）

> 本节是目标契约，2026-11-19 已按 R4/R6 落地：41 个工具、25 个 `next_selectable`、3 个 `resultable`、1 个 `interruptible`。`resultable` / `next_selectable` 是给宿主业务逻辑消费的声明元数据，位于 `parameters` 之外；它们不是新的调用参数，不改变模型工具 JSON Schema、RPC 或权限。

### 27.1 两个标记只描述当前响应的后续处理

- **`resultable`**：此次调用可能返回一个 stored result id，业务需要保留该 id 并用 `result_read` 继续读。它表示“可能”，不要求每次响应都有 id。
- **`next_selectable`**：此次响应可能携带 `next_selector`，业务需要用同一资源、同一动作和该 selector 续读。它同样表示“可能”，空页或末页不需要 next。
- 当前工具面二者互斥：静态、可重读资源只走 next；不可重放、可能无界的动态执行输出只走 result。不得让同一声明同时为 true，避免业务为一个响应准备两条后续路径。
- 是否使用 result 取决于**输出是否是不可重放的执行输出**，不取决于资源状态是否会变化。`job_ls` 是可重新查询的动态元数据列表，仍只走 next；分页期间的状态漂移由完成 advisory 与重新查询处理，job 的 stdout/stderr 仍走 result。
- `resultable` 不表示工具能读取 result：`result_read` / `result_ls` 只是消费者，自己不产生新的 stored result，因此仍为 `false`。
- subagent 的最终回答、`wait` 的完成状态和 advisory 都不是 stored result；`subagent` / `wait` 仍为 `false`。
- 普通文件 `read` 与 `mcp_res` 在所有 target 上都直接分页，不产生 stored result；global 与 node/ws 都是 `resultable=false, next_selectable=true`。

### 27.2 global result 与声明默认值

`Tool.Tool` 的两个标记默认都是 `false`，只有可能产生相应响应的工具显式写 `true`。global 引入动态 MCP call 后，result 按执行位置选择 provider，而不是给能力标记增加 target 例外：

- `result_read` / `result_ls` 的 `target` 使用 `Tool.target`；node/ws 解析到对应节点 provider，`global` 解析到宿主 provider。
- `mcp_tool_call` 在 global/node/ws 上都可能产生执行 result，统一 `resultable=true, next_selectable=false`。
- `mcp_res` 在所有 target 上都是静态资源读取，统一 `resultable=false, next_selectable=true`。
- global 文件永不进入 result；`target:"global"` 的 result 列表只包含宿主执行结果。
- 删除目前没有消费者的 `TargetCapabilities` / `target_capabilities`。未来若出现真实 target 差异，再带调用方与测试重新引入，不预留空转抽象。

### 27.3 声明矩阵

| 声明                                                                                                                                                                                                   | resultable | next_selectable | 说明                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | --------------- | ------------------------------------------------------------------------ |
| `shell`                                                                                                                                                                                                | `true`     | `false`         | 前台超预算或后台任务可能给 id，分页由 `result_read` 承担                 |
| `mcp_tool_call`                                                                                                                                                                                        | `true`     | `false`         | 所有 target 都是动态执行；global 使用宿主 result provider                |
| `lsp_request`                                                                                                                                                                                          | `true`     | `false`         | 方法只执行一次；回复超内联预算时封存为 result，后续用 `result_read` 翻页 |
| `mcp_res`                                                                                                                                                                                              | `false`    | `true`          | 所有 target 都直接分页，大资源也不转 result                              |
| `read`                                                                                                                                                                                                 | `false`    | `true`          | 所有 target 都是文件页，不是执行 result                                  |
| `result_read` / `result_ls`                                                                                                                                                                            | `false`    | `true`          | 只消费已有 result；接受 global/node/ws target                            |
| `job_ls`                                                                                                                                                                                               | `false`    | `true`          | 动态元数据列表；状态漂移靠 advisory 与重查，job 输出仍走 result          |
| `glob` / `grep` / `node_ls` / `node_info` / `ws_ls` / `ws_stat`                                                                                                                                        | `false`    | `true`          | 静态列表或搜索页                                                         |
| `lsp_capabilities` / `lsp_code_actions` / `lsp_definition` / `lsp_diagnostics` / `lsp_hover` / `lsp_implementation` / `lsp_ls` / `lsp_references` / `lsp_stat` / `lsp_symbols` / `lsp_type_definition` | `false`    | `true`          | 静态导航、状态或列表页；两个静态状态面也接受 selector                    |
| `mcp_tool_describe` / `mcp_ls` / `mcp_res_ls`                                                                                                                                                          | `false`    | `true`          | 静态 MCP 目录页                                                          |
| 其余声明                                                                                                                                                                                               | `false`    | `false`         | 无后续 result 或 selector 通道                                           |

### 27.4 验收

1. 每份声明都导出两个布尔默认值；未标注工具均为 false/false，元数据不出现在 `parameters`，不再导出 `target_capabilities`。
2. 每个带 `selector` / `imageSelector` 的声明都有 `next_selectable=true`，共 25 个；没有 selector 的声明不得误标 true；`shell` 的下游分页不误传给 shell 自己。
3. `resultable=true` 只出现在 `shell`、`mcp_tool_call`、`lsp_request`（共 3 个）；全部 41 份声明中没有任何双 true。`read`、`mcp_res`、`result_read`、`lsp_capabilities`、`lsp_stat`、`subagent`、`wait` 明确为 false。
4. `result_read` / `result_ls` 的 target schema 接受 global/node/ws；业务解析覆盖显式 target 与省略 target 后的实际默认目标，global 文件不会因此进入 result。
5. 全部 Pkl 解析通过，并对全部声明做矩阵一致性检查，而不是只检查几个示例。

---

## 28. 共享 result-core：native 与 WASM（2026-11-13）

> 状态：已实现。`crates/result-core` 以 native 与 WASM 两种产物供节点与宿主使用；本节取代 §22.20 早期“global 完全无 result”的规则，§27 的标记与工具 target 以本节为最终语义。§23 的“不做 wasm”仅属于 familiar/host code-mode，不阻止这里的专用 WASM 构建。下面保留设计与实施顺序，作为已完成工作的记录。

### 28.1 一份 Rust 核心，不在 TypeScript 重写

新增独立 `crates/result-core`，同一份 Rust 源码分别：

- 编译为 native library，供 `weaved` 的 node/ws result provider 使用；
- 编译为 `wasm32-unknown-unknown` + `wasm-bindgen`，由 `packages/result-core-wasm` 只负责加载与类型绑定，供 dsh 宿主 global result provider 使用；
- 核心不依赖 weaved、dsh、Tokio、MCP 或网络，不直接读取环境时钟与随机数；这些输入由调用方注入。

核心独占以下语义，两侧不得各写一份：

1. 字节流 UTF-8 解码、grapheme 安全折行、跨块 carry 与非法字节计数。
2. 多通道按到达顺序合并、真实行号、folded continuation、tail 与 `Facts`。
3. result id 形状、Agent ownership 判定、JSONL `meta` / `r` / `end` 记录编码与解码。
4. `Y` 保留、`Yp` 压缩、丢弃上限、closed 判定、TTL/绝对寿命/配额与 janitor 决策。
5. selector 解析、真实行分页、`next_selector`、head drop 与 partial first line。页预算按折行，没有页字节预算。
6. 中立的 `Page` / `Facts` / `Record` / `ResultInfo` 类型；RPC DTO 适配只做字段转换，不重新解释语义。

### 28.2 平台只适配存储与调度

- 核心通过同步存储抽象执行 append、原子 rewrite、snapshot read、remove 等操作；文件字节格式与操作计划由核心决定，适配器只落实 I/O 并回报失败。时钟、epoch、计数器与 sweep 触发也从平台注入。
- **native adapter**：保留在 weaved，使用节点专用 result 目录与 `std::fs`；节点输出字节仍只留节点。
- **WASM adapter**：由 dsh 宿主提供宿主专用 result 目录和同步文件操作；默认目录是 dsh home 下的 `grimoire/results`（0700，受信任插件配置可覆盖）；global 执行结果留宿主，不经过 global files storage domain，不映射成任意宿主目录。
- global result 复用同一 Agent 隔离、id 校验、selector、TTL 和清理规则；`result_read` / `result_ls` 的 target 只决定选择节点 provider 还是宿主 provider。
- `packages/result-core-wasm` 不实现 fold、selector、压缩或清理策略。大段 body 以 typed bytes 穿越 WASM 边界，JSON/serde 只用于小型元数据，不让 TS 再解析 JSONL 或复制整套核心逻辑。
- global MCP server 仍在宿主执行；不得为了复用节点 result 而把 global call 暗中转发到某个 node。

### 28.3 实施顺序

1. **纯抽取**：把 `fold`、`selection` 与 `stream` 的确定性核心移入 `result-core`，weaved 改调 native crate；先固定现有 JSONL、页面、facts、next 与测试语料，节点行为不变。
2. **WASM provider**：增加 WASM 构建和宿主存储适配，让 `result_read` / `result_ls` 接受 global；先通过宿主 provider 的独立一致性测试。
3. **接入动态调用**：global `mcp_tool_call` 超预算时写宿主 result 并返回 id；node/ws 继续走 native provider。
4. **收束静态读取**：`mcp_res` 在所有 target 上只按 selector 直接分页，删除资源超预算转 result 的旧路径与文案。
5. **删除重复**：业务层只按 §27 标记选择 result 或 next；不得保留 TS 版结果核心、global result 禁用分支或 target capability 空覆盖。

### 28.4 非目标

- 不因此开放 global shell、job、LSP、任意宿主文件读取或通用 host code-mode。
- 不引入 JS runtime 来执行结果逻辑；WASM 只承载同一份 Rust result 核心。
- 不给动态 call 伪造 next 翻页：若要保存动态输出快照，就必须使用 result，而不是另造一套快照协议。

### 28.5 验收

1. 同一 conformance 语料在 native 与 WASM 上产生逐字节相同的 JSONL、页面、facts 和 `next_selector`；覆盖跨块 emoji、CRLF、空行、非法 UTF-8、单行超预算、压缩与 head drop。
2. global `mcp_tool_call` 超预算返回 id，`result_read { target:"global" }` 能续读，`result_ls` 只列调用者自己的宿主执行结果；TTL、关闭、释放与宿主重启后的 open 文件封存行为同节点一致。
3. 大 `mcp_res` 在 global/node/ws 上都直接返回 `next_selector`，不产生 id，也不进入任何 result 列表。
4. global 文件仍不进入 result；跨 Agent id、过期 id、未知 id 都保持同一错误模型，宿主存储不能借 result id 越权读任意路径。
5. native/WASM 构建来自同一 crate；代码检查能证明 TS 侧没有第二套 fold、selector、JSONL、压缩或 janitor 语义实现。

---

## 29. 执行模式与 advisory 声明（2026-11-13）

> 本节是目标契约，未写成已实现。`conformance/tools/*.pkl` 是执行模式与工具关联 advisory 的权威声明；本节只解释字段，不再允许 MD 私自增加另一种触发、投递或唤醒规则。当前代码已具备的行为与 §26 目标行为的差异在 §29.3 明确列出。

### 29.1 Pkl 字段与默认值

每个 `Tool.Tool` 除 `resultable` / `next_selectable` 外，还必须导出：

- **`execution`**：`sync` / `async` / `by_parameter`，默认 `sync`。`async` 表示工具先接受并返回工作 id，工作本体在调用返回后继续；有界等待的 `wait` 仍是 `sync`。
- **`execution_parameter`**：只有 `by_parameter` 使用，命名一个 boolean 参数；`true` 选择 async，省略或 `false` 选择 sync。当前只有 `shell.run_in_background`。
- **`interruptible`**：默认 `false`。为 `true` 时，任意到达的消息或 advisory 立即结束本次调用并返回当前状态；已接受的工作继续。当前只有 `wait`。
- **`advisories`**：默认空数组。每项固定声明：
  - `kind`：实际线上 kind，不改写为文档别名；
  - `delivery`：`sync` 随本次工具结果或失败返回，`async` 主动投递到 Agent 消息流；
  - `occurrence`：`always` 表示条件满足时必产一次，不是每次工具调用都产；`conditional` 表示条件窗口出现后可以没有 advisory；
  - `trigger` + `condition`：稳定触发名及完整边界，包括结果封存、provider、去重、超时和失败；
  - `carries`：`result_id` / `final_result` / `lsp_config` / `lsp_diagnostics` / `retry_matches` / `mcp_server_statuses`；
  - `wake_idle`：异步 advisory 是否必须 follow-up 唤醒空闲 Agent；同步 advisory 为 false。

这些字段都在 `parameters` 之外，不是模型调用参数。后续实现必须由 Pkl 生成或校验 adapter/advisory 注册表，禁止在 TS 手维护第二份无 drift test 的表。

### 29.2 非默认工具矩阵

| 工具       | execution                         | advisory 契约                                                                                                                                                                                                                                     |
| ---------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edit`     | `sync`                            | 成功且解析到 workspace 时可同步产 `lsp-config`；有匹配 LSP 且同一 mutation version 的四级诊断非空时可同步产 `lsp-diagnostics`，携带 `{path,version,server,diagnostics[]}`；`edit_ambiguous` 且 `data.matches` 为 >=2 的安全整数时必同步产 `retry` |
| `write`    | `sync`                            | 成功且解析到 workspace 时可同步产 `lsp-config`；有匹配 LSP 且同一 mutation version 的四级诊断非空时可同步产 `lsp-diagnostics`，携带 `{path,version,server,diagnostics[]}`                                                                         |
| `ws_open`  | `sync`                            | 成功 open 后可同步产 `lsp-config`；`.mcp.json` 有 server 时等待全部启动尝试并必产一次 `mcp_startup`，携带逐 server 状态，失败不回滚 open                                                                                                          |
| `shell`    | `by_parameter(run_in_background)` | 前台 sync，**即使返回 result id 也没有 advisory**；后台 async，job 终态且 result `end` 已提交后必产一次 `job_finished`，携带 result id                                                                                                            |
| `subagent` | `async`                           | accepted activation 进入成功/失败/取消终态后必产一次 `subagent_finished`，携带完整最终回答或失败诊断                                                                                                                                              |
| `wait`     | `sync` (`interruptible`)          | 无 advisory；不拥有、持有或转发他人的完成 advisory；任意消息或 advisory 到达即返回 pending，底层工作继续                                                                                                                                          |
| 其余工具   | `sync`                            | 无工具关联 advisory                                                                                                                                                                                                                               |

`job_ls` 不生产 advisory；它只重新查询元数据。`job_kill` 也不另产一份：完成 advisory 仍归原 background job 所有，整个 job 只能有一次终态投递。

### 29.3 与当前代码的对齐及目标差异

- 当前 `AdviceProvider` 只接受 workspace open 与 write/edit mutation；`lsp-config` 是条件 advisory。provider 未挂载、没有新例子、已去重、探测超时或失败都返回空，且绝不把成功工具调用改成失败。
- 当前 write/edit 不产 `lsp-diagnostics`；Pkl 目标是复用同一 mutation version 返回四级非空诊断，空结果、版本取代、去重、超时或失败都不改变写入结果。`delete` 保持无 advisory，不查询 deleted URI。
- 当前 workspace open 不启动 MCP，也没有 `mcp_startup`；Pkl 声明的是 §24.1 目标：同步等待全部启动尝试，有配置 server 时必带逐 server 结果，失败不回滚 open。
- 当前 `retry` 由 `edit_ambiguous` 的错误码和 `matches>=2` 唯一决定；它不是 provider 建议，也不依赖 LSP。
- 当前 foreground shell 不进入 advice seam；后台 `supervise` 先关闭 result，只有 `job.closed()` 为真才 post `job_finished`。所以“必出”指该触发条件满足后的节点事件，不承诺 Agent 已 dispose 或 host inject 失败时仍能送达。
- 当前代码的 `job_finished` 只 inject、不唤醒；**目标 Pkl 的 `wake_idle=true`** 按 §26 要求忙时注入、空闲 follow-up 唤醒。§20 的“不唤醒”只是历史落地记录，不得再指导实现。
- `subagent_finished`、统一 `wait` 和唤醒仍是 §26 未实现目标；目标 `wait` 没有 advisory、`interruptible=true`，完成通知只归 job/subagent，消息到达即打断等待。不得因 Pkl 已声明而写成当前代码能力。
- `mcp_idle_stopped`、`mcp_catalog_changed`、`lsp_exited` 是资源生命周期产生的 ambient node notices，不是某个工具调用的同步 advisory；不得把它们复制到每个 MCP/LSP 工具的 `advisories` 中。若要把通知目录也迁入 Pkl，应另建 notification catalog，而不是混淆这两种关系。

### 29.4 验收

1. 全部工具 Pkl 解析并导出 execution/advisories；默认工具均为 sync、空 advisory，元数据不进入 `parameters`。
2. 只有 `subagent` 为 async，只有 `shell` 为 by_parameter 且参数必须是 boolean，只有 `wait` 为 `interruptible=true`；其余均 sync 且不可打断。
3. 生产者集合恰好为 `edit` / `write` / `ws_open` / `shell` / `subagent`；`wait` 的 advisories 恰为空，不拥有或释放他人的完成 advisory；不存在 `release` 角色。kind、delivery、occurrence、carries 和 wake_idle 与矩阵逐项一致。
4. `edit` / `write` 同时有 conditional `lsp-config` 与 conditional `lsp-diagnostics`；后者只在匹配 LSP 的同一 mutation version 上携带非空 error/warning/information/hint，空数组不产，provider 失败不改变已成功写入。`edit` 另有条件满足时 always 的 `retry`；不得把 retry 漏掉，也不得把 lsp-config 写成必出。`delete` 的 advisories 恰为空，不得对 deleted URI 伪造诊断。
5. foreground shell 没有任何 advisory；background 的 `job_finished` 必须在 result close 之后且每 job 一次。异步丢投递与节点不产事件不能被混写成一种“可能”。
6. `ws_open` 同时有 conditional `lsp-config` 与条件满足时 always 的同步 `mcp_startup`；后者必须等待逐 server 启动结果，不能写成 async、ambient notice 或可选 provider 建议。
7. 后续代码变更必须通过 Pkl↔adapter/producer drift test；新增 MD 描述不能绕过 Pkl 改执行或 advisory 契约。

## 30. DSH 0.2.2-rc.5 对齐计划

> 状态：已实施并通过 DSH 运行时验收，见 `docs/mode-acceptance.md`。Grimoire 的 npm 依赖和 Nix devshell 的 DSH 宿主已同步固定到 `0.2.2-rc.5`，仅支持此目标版本。§25 的工具、目标与子 Agent 权限契约不变；未改 `weaved`、线协议或历史验收记录。

### 30.1 固定宿主与依赖

1. 先确认 [Moraxyc 打包提交 `90b9616`](https://github.com/Moraxyc/deepseek-harness.nix/commit/90b9616d8f1488a95a060e1469260ea4501707ae) 的 `packages.x86_64-linux.dsh.version` 为 `0.2.2-rc.5`，并用 `nix build --dry-run` 查看 `dsh` 的缓存命中范围。该提交的 [Package CI](https://github.com/Moraxyc/deepseek-harness.nix/actions/runs/44702834711) 已通过；不把 CI 通过视为本地缓存命中。打包仓的分支头会跟踪其他 DSH 版本，因此选择已核对的提交。
2. 将 `flake.nix` 的 `deepseek-harness.url` 设为 `github:moraxyc/deepseek-harness.nix/90b9616d8f1488a95a060e1469260ea4501707ae`，执行 `nix flake update deepseek-harness` 更新 `flake.lock`。保留该 input 自己的 nixpkgs、Cachix 配置及现有 `packages.${system}.dsh` 接线；根 nixpkgs、Node 和 pnpm 不随此升级。Nix devshell 继续提供唯一的 `dsh` CLI。
3. 将 `packages/dsh-grimoire/package.json` 中 11 个直接依赖的 `@deepseek-ai/dsh-*` 包及对应 peer 全部钉在 `0.2.2-rc.5`。这些版本均已发布；按包使用 `@latest` 会混入旧版，例如 `dsh-tools@latest` 仍为 `0.0.1-rc.1`。Cordis 和 Schemastery 的 dev pin 改为 `4.1.0`、`3.19.0`，peer 对齐到 `~4.1.0`、`~3.19.0`。`engines.dsh` 精确声明 `0.2.2-rc.5`，避免旧的宽范围放过未适配的宿主。
4. 用仓库固定的 pnpm 重生成 `pnpm-lock.yaml`。确认 `packages/dsh-grimoire` importer 及其 DSH 依赖树没有旧版本混用，不带入无关依赖升级。根 Node `24.21.0` 满足目标 CLI 的 `>=24.9.0` 要求。

### 30.2 适配已确认的 API 变化

1. **子 Agent 识别。** 在 `packages/dsh-grimoire/src/host/plugin.ts` 的 `attachAgent` 删除 `ctx.agents.isOwnedBy()`，按 `agent.session.header.origin` 区分普通与委派会话。已写入的托管权限优先；标记为 `subagent` 却缺少权限记录的会话必须拒绝工具调用。不能用 `parentSession` 判断，普通 fork 也可能有该字段；也不能在 `agent/created` 中调用 `ctx.subagents.rootOf()`，那时 activation 的归属尚未发布。依据：[Subagent 运行时归属迁移](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/upgrade-guide/v0.2.1-rc.3/subagent-runtime-ownership/guide.zh.md)。
2. **迁移 `startActivation` 入参并保留创建顺序。** `packages/dsh-grimoire/src/host/subagent.ts` 将 `request.parent` 和 `request.prompt` 移到参数顶层，删除 `request`；`parent` 仍传同一个存活 Agent 实例。省略新版的可选 `name`，由 DSH 命名，不新增模型参数。调用顺序仍是预分配 `childId`、写入 `grimoire_agents`、以 `delivery: 'caller'` 启动；保留失败清理，`agent/disposed` 不删会话权限。更新 `packages/dsh-grimoire/test/host/subagent.test.ts` 的启动断言及测试 activation 返回值（新版要求 `name`），并移除 `packages/dsh-grimoire/test/support/plugin.ts` 的旧 `isOwnedBy` 实现。依据：[RC.5 `SubagentActivationSpec`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/subagent/subagent/src/types.ts#L29)。
3. **按作用域选 native executor。** Web preset 挂载 `@deepseek-ai/dsh-tool-executor-native`，空白会话切换时执行器随 preset 改变，工具、掩码和提示同步切换。独立部署（`preset: '*'` 或省略）在 Agent 作用域选择 native，重载模式插件时保留该选择。`run_code` 由 PTC 生成，不传给 `restrict`；按 RC.5 工具名屏蔽 `schedule_view`、`schedule_edit`。依据：[工具执行器迁移](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/docs/upgrade-guide/v0.2.1-rc.2/tool-executor-plugins/guide.zh.md)。

### 30.3 验收与回退

1. **静态与插件测试。** 在新 devshell 核对 `command -v dsh` 和 `dsh --version`，确认宿主来自新 flake pin，输出 `0.2.2-rc.5`。运行 `pnpm check`、`pnpm test:contracts`、`pnpm --filter dsh-grimoire test`。处理导出、类型或配置不匹配时，只改 DSH adapter 和受影响的测试；工具契约保持不变。
2. **真实 profile 加载。** 用临时 `DSH_HOME` 走一次实际 bundle 安装和 `--dump-config`，确认版本门禁通过、Cordis 能解析宿主依赖和执行器。现有 E2E 的 `writeProfile` 直接写 link 与 patch，不能替代插件安装验收。不使用 `compatibility.json` 豁免。
3. **真实 headless 和 Web。** 用该 CLI 的绝对路径设定 `DSH_BIN`，运行 `pnpm e2e`，确认远端读写、结构化错误及 node 断线后无本机回退。另用 `e2e/fixtures/preset-grimoire.yml` 在同一个 Web 宿主创建 `standard` 与 `grimoire` 会话：`standard` 保留本地工具，`grimoire` 注册既有远端工具且模型看不到 `run_code`。`pnpm e2e:full` 同样启动 headless，不能替代 Web 检查。
4. **子 Agent 生命周期。** 用真实宿主验证子 Agent 首次工具调用与冷恢复：允许的调用成功、越权调用在 RPC 前拒绝、缺少持久策略时拒绝、父 Agent 只收到一次完成通知。使用同一临时 profile 完成重启，不修改现有 `DSH_HOME`。需要验证旧 profile 时只操作副本。
5. **交付与回退。** npm pin、flake pin、两份 lockfile 和 adapter 作为一次升级交付，避免混部新依赖与旧宿主。任一运行时门槛未过，整组保留或回退到 `0.2.1-rc.2`；如已有 profile 发生数据迁移，回退时用升级前备份。新验收结果单独记录到 `docs/mode-acceptance.md`，不改写旧版本的结果。

## 31. 目标传递与工作区租约恢复

父 Agent 只需授予子 Agent 一个工作区，子 Agent 就能在其中启动后台任务，并按完成通知读回结果，无需获得整个节点的权限。

- **工作流与工具声明。** 工作流和全部 41 个工具（含 `subagent`）使用同一份契约目录。Grimoire 的首轮和后续请求都应包含且仅包含一份工作流正文，Standard 不应包含该正文。
- **目标发现。** `node_ls` 直接返回 `node:dev`，`ws_ls` 和 `ws_open` 返回实际绑定的 `ws:proj`。调用方复制 `target` 即可，不从路径或所属节点推算别名。
- **后台任务。** `job_finished` 可携带启动时的工作区别名。完成通知和 `wait` 返回结果时重新核对绑定和权限，不依赖当前默认目标。原工作区失效时，仅在已授权的情况下改用原节点；否则保留任务状态和 ID，提示重新发现。详见 [后台任务](../docs/jobs.md)。
- **租约恢复。** 宿主按 Agent 和节点身份恢复已持久化的释放请求。旧请求不得撤销同一 Agent 新取得的租约，也不得影响其他持有者。断线本身不释放租约，不能根据崩溃或超时推断未登记的释放。详见 [工作区](../docs/workspaces.md)。

验收按 `callId` 配对调用与结果，核对目标、实际输出和最终回答，区分首次成功、失败后恢复和未完成。租约恢复须在同一节点进程存活的条件下验证。结果见 [模式验收记录](../docs/mode-acceptance.md)。
