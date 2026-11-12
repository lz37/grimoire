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
> **信任公理**：模型被当作完全可信——不会犯错、不会主动越权、不会被提示词注入。除节点握手认证外，不考虑任何与模型执行相关的安全问题。

---

## 1. 目标与非目标

### 1.1 目标

- 把模型的执行面搬到远程：文件、shell、搜索、LSP、MCP、后台任务都发生在节点上，不在 dsh 宿主本机。
- 一个 Agent 可以同时操作多台机器；节点是执行环境，不是物理机器（一台机器可以有多个 node）。
- 工具按资源族拆分，参数显式；模型不拼路径、不解析地址。
- 小型任务用 `anchor` 钉住 node/workspace，后续调用只传业务字段；跨节点时显式覆盖。
- 节点侧自描述：`hello` 上报名称、版本、能力、`agents_root`；`node` 工具提供主机说明。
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
       ├─ 工具适配：node/workspace/read/write/edit/delete/shell/
       │            global/result/mcp/lsp/anchor/glob/grep/job_*
       ├─ 上下文：workspace open 推送、技能索引、去重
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
job.list  job.get  job.output  job.kill
workspace.open  workspace.close  workspace.reload  workspace.status  workspace.list
mcp.list  mcp.start  mcp.stop  mcp.restart  mcp.describe  mcp.call
lsp.start  lsp.stop  lsp.request
```

- 用 `workspace.*` 而不是 `ws.*`，避免与 WebSocket 混读。
- 技能与规则没有专用方法：node/ws 两层就是 `fs.*` 与 `search.*`；global 层由插件走 storage domain。

### 3.3 通知

`notify` 的 `kind` 是开放字符串，消费方忽略不认识的 kind。当前：

| kind               | 载荷                           | 语义                        |
| ------------------ | ------------------------------ | --------------------------- |
| `mcp_idle_stopped` | `{workspace, server, idle_ms}` | 节点回收了闲置的 MCP server |

插件把通知注入为带标签消息，不 `followup`、不唤醒空闲 Agent。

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

## 6. 寻址：字段，不是地址

### 6.1 规则

- 所有工具用字段表达目标：`node`、`workspace`、`path`、`server`、`tool`、`uri`、`id`。
- 列表返回字段；模型复制字段，不拼接字符串。
- 显式字段 > `anchor` 默认值 > 报错。
- 所有读取动作共用一个 `selector`：文本按真实行，列表按项；`raw` 只在文本动作可用，列表动作拒绝。
- 每个分页结果带 `next_selector`；调用方原样传回，不自己算下一页。
- 图片用 `mode: "img"`，且不接受 selector。

### 6.2 `anchor`

```json
anchor { "node": "dev", "workspace": "proj" }
```

- **整组替换，不合并**：`anchor { "node": "dev" }` → `node=dev, workspace=undefined`。
- `anchor {}` 清空两者。
- 子 Agent 创建时复制父 Agent 的 anchor；也可按 id 设置：
  `anchor { "agent": "<id>", "node": "dev", "workspace": "proj" }`。
- 只给 `workspace` 时，调用期按已连接节点解析：唯一命中则使用；多个 `ws_ambiguous`；没有 `ws_unknown`。
- anchor 是工效，不是权限：显式参数永远可以指向别处。

### 6.3 解析顺序

```text
显式 node/workspace > anchor.node/workspace > 报错 / 绝对路径
```

- fs 的 `path` 在有 workspace 时是相对路径；没有 workspace 时必须是绝对路径。
- `mcp` / `lsp` / `glob` / `grep` 的 node/workspace 可省略，按 anchor 解析。

---

## 7. 文件、搜索与删除

### 7.1 `read`

```json
{ "node": "dev", "workspace": "proj", "path": "src/a.ts", "selector": ["1-200"] }
```

- `node` / `workspace` 可省略（anchor）。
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

- `glob` / `grep` 单节点；`node` / `workspace` 可省略（anchor）。
- `grep` 支持 `mode: count`；默认跳过 hidden/ignored，不跟随 symlink。
- 二进制非 UTF-8 跳过；CRLF 返回文本不含 CR。
- 多节点 fan-out 由插件负责，结果按节点分组。

---

## 8. Shell 与后台任务

### 8.1 `shell`

```json
{ "node": "dev", "workspace": "proj", "workdir": "src", "command": "pnpm test", "shell": "bash" }
```

- `node` / `workspace` 可省略（anchor）；`workdir` 必填。
- 有 workspace：`workdir` 相对；无 workspace：绝对。
- 单一 `shell` 工具取代 `bash` / `pwsh`；省略 `shell` 按节点 OS 解析，结果回显实际家族。
- 每次 fresh shell；基础 env 六项；`run_in_background` 转 `shell.start`。
- 没有沙盒、没有用于隔离的进程包装；`process_wrap` 只承担进程树所有权（SIGTERM→SIGKILL、drop 时清理），不是 confinement。Windows Job Object 的 ownership 修正仍未完成（§15.1）。

### 8.2 Job

- weaved 进程级 JobManager；dsh 断线/重启后 job 继续；weaved 重启后旧 id `gone`。
- 单一全局 seq 跨 stdout/stderr，只用于结果内部的真实行编号；job 输出通过 `result { node, id, selector }` 阅读，没有 `job_output` 游标。
- 每 job 1 MiB 缓存、单响应 256 KiB、pump ≤16 KiB；最多 64 个 job；同节点 Agent 共享。
- 完成时 node 写 `end` 并发 `job_finished`；通知只投递给启动它的 Agent，不唤醒空闲 Agent。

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

| 工具            | 参数                                                                                                          | 行为                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `node`          | `name?`, `selector?`                                                                                          | 空参列节点；给名字看 info；selector 只作用于列表                           |
| `workspace`     | `action?`, `node?`, `name?`, `path?`, `selector?`                                                             | 空参列 workspace；`open`/`close`/`reload`/`status`；selector 只作用于 list |
| `anchor`        | `node?`, `workspace?`, `agent?`                                                                               | 整组替换默认锚点                                                           |
| `read`          | `node?`, `workspace?`, `path`, `selector?`, `mode?`, `max_bytes?`                                             | fs 文件页 / 目录 / 图片                                                    |
| `write`         | `node?`, `workspace?`, `path`, `content`                                                                      | fs                                                                         |
| `edit`          | `node?`, `workspace?`, `path`, `old_string`, `new_string`, `replace_all?`                                     | fs                                                                         |
| `delete`        | `node?`, `workspace?`, `path`, `recursive?`                                                                   | fs                                                                         |
| `global`        | `action`, `file?`, `content?`, `old_string?`, `new_string?`, `replace_all?`, `selector?`                      | 列表 / 读 / 写 / 改 / 删（纯文本层）                                       |
| `result`        | `node?`, `workspace?`, `id?`, `selector?`, `max_bytes?`                                                       | 空参列结果；给 `id` 按行区间读                                             |
| `mcp`           | `action?`, `node?`, `workspace?`, `server?`, `tool?`, `arguments?`, `uri?`, `selector?`, `max_bytes?`         | 列表 / 生命周期 / 调用 / 资源                                              |
| `lsp`           | `action?`, `node?`, `workspace?`, `server?`, `path?`, `line?`, `column?`, `include_declaration?`, `selector?` | 诊断 / 导航 / 列表分页                                                     |
| `shell`         | `node?`, `workspace?`, `workdir`, `command`, `shell?`, `run_in_background?`, `timeout?`, `max_bytes?`         | 执行；超预算落盘                                                           |
| `glob` / `grep` | `node?`, `workspace?`, `path`, `pattern`, `selector?`                                                         | 搜索；selector 是匹配项窗口                                                |
| `job`           | `action`, `node?`, `workspace?`, `id?`, `selector?`                                                           | 列后台任务 / 终止一个；selector 只作用于 list                              |

### 10.0 系统提示：跨工具流程

跨工具、无法从单个 schema 推出的规则放在一个 system section（`ctx.systemPrompt.section({ name: 'grimoire-workflow', order: 100, text })`），约 1–2 KB：

```text
1. workspace open {node, path} 返回 name；之后所有工具的 workspace 用这个 name。
2. anchor {node?, workspace?} 整组替换默认值；显式参数永远覆盖。
3. 有 workspace 时 path 相对；没有时 path 必须绝对。
4. 先 list 再调用：
   mcp 空参列 server，给 server 展开 tools，再 mcp action=call。
   lsp 空参列 server，再 action=diagnostics|definition|references|hover。
   任何分页结果都带 next_selector；原样传回，不要自己算下一页。
5. 列表返回字段；把字段原样传给下一个工具，不要拼字符串。
6. 常见错误：node_required → 设 anchor 或传 node；ws_ambiguous → 同时传 node；ws_unknown → workspace open 或 list。
```

工具 description 只写局部事实与联动：

- `anchor`：整组替换，不是合并；影响所有 `node?` / `workspace?` 字段。
- `workspace`：`open` 返回的 `name` 就是其他工具的 workspace 值；`path` 是真实路径。
- `read`：有 workspace 时 `path` 相对，否则绝对；`mode: "img"` 只对文件。
- `mcp`：空参列 server；`server` 展开 tools；`action: "call"` 需要 `tool` + `arguments`。
- `lsp`：空参列 server；导航需要 `line` / `column`。
- `global*`：不需要 node/workspace，dsh 本地存储。

不再注册 `docs` 工具；错误 message 直接给出下一步。

### 10.1 发现与调用

- `mcp` 默认 `action:"list"` 返回每个 server 的 tool summary（`name`/`description?`），每批 32 条并返回 `next_selector`。
- `mcp {action:"describe", …, server, tool}` 返回唯一完整 `Tool` 对象。
- `mcp {action:"resources", …, server, selector?}` 读节点缓存的完整 resource 快照；模板只在第一批。
- `mcp {action:"resource", …, server, uri, selector?}` 读一个资源；文本资源使用行 selector/raw，非文本保持 attachment/result 规则。
- `mcp {action:"call", …, tool, arguments}` 调用。
- `mcp {action:"start"|"stop"|"restart", …}` 生命周期。
- `lsp` 空参列 server；`diagnostics` 需要 `path`；`definition`/`references`/`hover` 需要 `line`/`column`。
- 所有结果返回字段；模型复制字段。
- `mcp.resources` 不在 wire 上暴露上游分页：节点拉完上游所有页并缓存，按资源 selector 分批；`resources/list_changed` 清空快照，续读旧 selector 报 `mcp_not_listed`。
- `lsp` 的 server 行来自 `workspace.status` 的 `{server, status}`，没有单独的 `lsp.list`；跨 workspace fan-out 在 `packages/arcanist/src/runtime/fanout.ts`，默认上限 32 个 workspace。
- 跨部署 fan-out 只枚举镜像里的 live workspace；离线节点不贡献任何行（而不是贡献超时行）。
- LSP 导航超时结束该 LSP 会话，与格式化失败同一规则。

### 10.2 结果形状

```json
read   → { text, first_line, last_line, total_lines, next_selector?, truncated, version, resolved_as }
       | { entries[], ... } | { attachment, version }
write  → { path, version, ... }
delete → { path, deleted[], count, failed[] }
mcp    → { servers[] } | { tools[], resources[] } | server 结果
lsp    → { servers[] } | { diagnostics[] } | { locations[] } | hover
global → { files[] } | 文本页
result → { results[] } | { text, first_line, last_line, total_lines, next_selector?, truncated, closed }
shell  → { resolved_as, tail: { stdout, stderr }, id?, facts }
```

`selector` 是字符串数组：`A-B`、`A-`、`-N`、`A+C`、单行、多段并集，以及 `raw`
（抑制 `N:` 前缀，`↳` 保留）。所有读动作共用这一套语法：文本动作按真实行计，列表动作按项计；`raw` 只允许文本动作，列表动作拒绝。每条分页结果带 `next_selector`，调用方原样传回。

### 10.3 预算

- `mcp` 列表每 server 默认 32 个 tool，可用 selector 翻页；`truncated` + `total` + `next_selector`。
- `lsp` 每个动作默认 300 项，可用 selector 翻页；只返回 server + status + capabilities 或该动作的行。
- 大 schema 只在显式请求单个 tool 时返回。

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

只保留一件事：**节点握手认证**，防止节点身份被冒充。

- 入站认证：Ed25519 公钥必须在 `trusted` 数组里，并通过 nonce 挑战。
- 传输：至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。
- 地址别名必填、唯一；不同 `node_id` 占用在线别名报 `4007`。

除此之外没有安全面：

- 模型完全可信，不做审批、沙盒、路径保护、授权收窄、注入防护或人类在场验证。
- 所有已连接节点对所有 Agent 可见；节点只做路径语法校验。
- 不为了“防模型”记录审计、不做危险操作确认、不做限时免提醒。

被删除的安全设计（授权、保护面、审批、沙盒）备份在 `plan/security-deferred.md`；**基础功能完成前不启用**。

---

## 13. 错误模型

`code` 是稳定标识，永不复用；`message` 允许改、不允许被解析。

| 产生方         | code                                                | 语义                                                                                                                                         |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| sigil          | `node_unknown`                                      | 节点不存在                                                                                                                                   |
| sigil          | `node_offline`                                      | 已知节点当前未连接                                                                                                                           |
| sigil          | `node_degraded`                                     | 已连接但能力不完整                                                                                                                           |
| sigil          | `node_required`                                     | 调用缺少 node，且 anchor 没有                                                                                                                |
| sigil          | `unauthorized`                                      | 公钥不在 trusted，或签名不通过                                                                                                               |
| sigil          | `name_conflict`                                     | 不同 `node_id` 占用在线别名                                                                                                                  |
| sigil          | `ws_unknown`                                        | workspace 别名不存在                                                                                                                         |
| sigil          | `ws_ambiguous`                                      | 只给了 workspace，多个节点同名                                                                                                               |
| sigil          | `target_required`                                   | shell 缺 workdir                                                                                                                             |
| sigil          | `scope_invalid` / `scope_too_broad` / `scope_empty` | 搜索 scope 语法/预算/空匹配                                                                                                                  |
| sigil          | `timeout` / `cancelled`                             | 超时/取消                                                                                                                                    |
| sigil          | `version_mismatch`                                  | 协议版本不兼容                                                                                                                               |
| sigil / weaved | `bad_frame`                                         | 帧非法，或 selector 参数不在协议允许的形状                                                                                                   |
| sigil / weaved | `overloaded`                                        | 在飞请求或 retained job 超限                                                                                                                 |
| weaved         | `ws_name_taken` / `ws_path_taken`                   | workspace 重名/路径占用                                                                                                                      |
| weaved         | `ws_not_started`                                    | workspace 未 start                                                                                                                           |
| weaved         | `path_invalid`                                      | 相对/绝对形态不合法、越界、不存在；`data.reason` 区分 `not_found`、`escapes_workspace`、`illegal_on_target`、`not_empty`、`too_many_entries` |
| weaved         | `precondition_failed`                               | `already_exists` 或 `stale_version`                                                                                                          |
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
- 已实现：字段化 §10 工具面、`anchor`（整组替换/子 Agent 继承/跨 Agent 设置）、`node`/`workspace` 列表与生命周期、`read`（文件/目录/图片）、`write`/`edit`/`delete`、`global*`、`result`、`mcp`（列表/调用/资源/生命周期/跨 workspace fan-out）、`lsp`（列表/诊断/定义/引用/hover）、`shell`/`job_*`、`glob`/`grep`、`grimoire-workflow` system section。
- 已实现（Rust §17）：`fs.list`、`machine`、LSP UTF-16 navigation、MCP resources/templates、`lsp_exited`/`mcp_catalog_changed`、协议 `"3"`。
- 已移除：沙盒、保护面、审批、grants、`res://` 工具面与旧 `docs` 工具；`docs/` 保留给人。
- 真实 dsh + weaved E2E：12 个场景通过（standard 基线、文件循环、anchor、文件页/目录、global、MCP 40 tools/3 resources 含 selector 翻页、LSP、shell/job、错误码、协议版本、图片、stored result）；真实模型全量 E2E 见 §20，含 `mcp list → next_selector → list → describe → resource`。
- 未实现：Windows Job Object、PTC、macOS/Android/iOS 特定工作；macOS Seatbelt 随沙盒删除。本轮不做，见 §15.1。
- 2026-11-10 归并：原 `plan/pending.md` 的实现差异已并入 §5.1 / §7.2 / §8.1 / §10.1 / §13 / §16.3 / §19，未完成项进了 §15.1；该文件随后删除。

---

## 15. 未决与已否决

### 15.1 未决

| 项                            | 状态                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------- |
| MCP prompts                   | 未暴露；resources 已实现                                                         |
| LSP navigation                | 契约见 `docs/lsp.md`；不做 rename/code actions                                   |
| 资源变更通知                  | `mcp_catalog_changed` / `lsp_exited` 已发；没有通用 resource changed kind        |
| PTC 路线 A/B                  | 未选                                                                             |
| 每 Agent 并发配额             | 未决                                                                             |
| Windows Job Object            | 未修正                                                                           |
| anchor 是否跨 compaction 保留 | 已定：保留（工具状态，不是上下文）；`compaction/end` 只清 push 与 lsp-hints 状态 |
| observe TTL 是常量            | `WATCH_TTL = 10 min`，未做成节点配置                                             |
| 大结果/建议通道               | 已落地（2026-11-10，见 §20）；后续结构收敛见 §21                                 |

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
  output(input: JobOutputInput): Promise<ToolOutcome>
  list(scope: Scope): Promise<ToolOutcome>
  kill(input: JobKillInput): Promise<ToolOutcome>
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
    return ctx.anchors.replace(args.agent ?? ctx.agentId, {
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

| 术语      | 含义                                         |
| --------- | -------------------------------------------- |
| node      | 一个 weaved 执行环境；一台机器可有多个 node  |
| workspace | 节点内目录的别名，绑定到真实绝对路径         |
| path      | 真实路径；有 workspace 时相对，否则绝对      |
| anchor    | 当前 Agent 的默认 node/workspace；整组替换   |
| sigil     | 独立 SDK：帧、认证、注册表                   |
| weaved    | 节点侧二进制；fs/shell/job/workspace/LSP/MCP |
| tier      | 技能的三层：global / node / ws               |

## 19. Mode 迁移落地状态（2026-11-09）

本次迁移把 Grimoire 从“覆盖 dsh 默认工具面”改成 dsh 原生 agent preset。执行契约里的里程碑、样例代码和 DoD 已随实现收束到本节与 `docs/modes.md`；主计划中旧的 TypeScript 结构由以下事实取代：

- `packages/sigil` 新增 `SigilHub`，独占 WebSocketServer、accepted set、`node_id -> link`、握手、路由、通知、替换和关闭；dsh 只注册 `/sigil` upgrade。
- `packages/arcanist` 新增 `runtime/`：`createArcanist`、`Bindings`/`WorkspaceCatalog`/`NodeChains`、deadline 表、MCP/LSP fan-out、镜像 RPC、image/result/push 纯逻辑。
- `packages/dsh-grimoire` 只保留 host/mode 适配：`host/plugin.ts` 拥有 hub、storage、结果、Agent 生命周期和 `grimoireHost`；`mode/plugin.ts` 只对 `agentPreset === grimoire` 安装远程工具、mask 和 `grimoire-workflow`。
- `standard` preset 没有 mode 行，保持 dsh 默认本地工具；`grimoire` preset 由 host 插件通过 `agentPresets` 内置声明（`src/host/preset.ts`，`ctx.inject` 等服务出现再注册），`e2e/fixtures/preset-grimoire.yml` 只剩 host 行与 `default` 覆盖。
- 注册是 eager 的：有 registry 的部署即使没人选 grimoire 也会多挂一份组合，`preset.enabled: false` 是退路。registry 是 first-wins，插件先问 roster 再注册，已在册就不注册；若插件先注册，则 composition 自己的行会以重复失败，所以自声明 preset 的 profile 必须关掉内置声明。卸载会返回注销链，reload 不会与下一实例抢同一 id。
- 旧的 `adapter/runtime.ts`、dsh 侧 image/result/push 实现、`res://` path/selector 模块已删除。
- 静态 E2E 使用 `e2e/src/bin/mode.ts`；headless 是单模式 profile（`preset: "*"`）。它实际运行 `s0-standard` 加十个字段场景；`s-mode-*` 是 Web preset 矩阵的目标定义，不是 headless 场景，preset 隔离由真实 Web session 覆盖。
- 每个切片的门禁顺序是：reviewer 审核 → 静态 E2E → 提交，结论写进 commit body 的 `Gate:` 行；依赖边界由 `oxlint.config.ts` 的 `no-restricted-imports` 保证，不靠 review 记忆。
- 运行时的失败模式（host 未加载、工具安装失败、preset 缺失、插件 reload、`/sigil` 被占用）见 `docs/modes.md`。
- 2026-11-09 M6 真实模型验收：commit `9f04cd6`，dsh `0.2.1-rc.2`，weaved `0.0.0`，Litellm `deepseek-v4.1-flash`；E1/E2/E6/E7 为 headless 真实模型，E3/E4/E5 为真实 Web 进程/session 检查，E8 清理通过。证据与范围说明见 `docs/mode-acceptance.md`。

---

## 20. 结果通道落地状态(2026-11-10)

`plan/target.md` 是这次迁移的执行契约;落地后,主计划中与“结果、折行、寻址窗口”相关的旧表述由以下事实取代:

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
- 本轮执行契约 `plan/target.md` 与临时待办 `plan/todos.md` 在 §21 落地后删除；后续状态以本节为准。
