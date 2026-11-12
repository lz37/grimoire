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

> 2026-11-12：本节的“内存优先（`max_bytes` 50 KiB）”与“压缩（`Y` 16 MiB / `Yp = 2Y`）”两条由 §22 的行预算取代；其余条目不变。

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

### 22.8 shell 与 result：只追加、无损压缩、稳定

- `shell` 前台返回的是 txt 预览：带 `N:`、不折行；超过 `SHELL_INLINE_FOLDED`（200 折行）就落盘并返回尾部 + id。
- result 逻辑上只追加；封存后不可变；不丢头、不重排、不改行号。
- 物理存储用 zstd（推荐）或 xz 无损压缩；分块 + 索引（块偏移、首行、折行偏移）；读页只解压覆盖到的块，解压结果与原字节逐字节相同。
- 上限：`Y_lines` 2000 折行（逻辑）与 `Y_bytes` 16 MiB（压缩后存储）先到者；停止追加、封存，标 `incomplete_reason: ceiling`。
- 单条逻辑行在边界被截断：保留到上限，标 `partial_last_line`；不回头找行头。
- 为什么：压缩是磁盘问题，不是内容问题；无损压缩不改变读。任何改变已读内容或行号的“压缩”都是错误。
- 后台 job 在准入时就建 result 文件，输出在命令结束前可读；封存后稳定。

### 22.9 稳定性：同一状态，同一页

- 同一状态 + 同一请求 = 同一页。
- 状态丢失（workspace / MCP / LSP 超时停止）→ 明确错误（`mcp_unavailable` / `lsp_exited` / `ws_not_started`），不是悄悄给另一页。
- 不加 `render_id`；不靠快照。稳定性靠确定性渲染 + 只追加 + 不重排。
- 显式改动（配置、源文件、`mcp start/stop`、workspace 变更、生命周期停止）是唯一允许改变读的来源；TTL 只删除整个 result，不改写。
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

### 22.12 能力与边界

- `writable`：fs 与 global。写 / 改 / 删走 provider；result、virtual-node、node 注册表、workspace list 返回只读错误。
- `lsp_capable`：只有 fs。`lsp` 工具只解析 fs 文件；其它文件明确报错。
- `version`：只有 fs（读后写观察值）；`global` 的 `updatedAt` 是存储元数据，不是 fs version。
- 为什么：`global` 是跨节点 skill/规则层，skill 现在由 agent 自己维护，必须可写；LSP 的坐标只对源文件有意义。

### 22.13 存储与传输上限

| 常量      | 值         | 单位           | 含义                                      |
| --------- | ---------- | -------------- | ----------------------------------------- |
| `Y_lines` | 2000       | 折行           | 一条结果逻辑保留的折行上限                |
| `Y_bytes` | 16 MiB     | 字节（压缩后） | 单条结果存储上限；与 `Y_lines` 先到者生效 |
| `quota`   | 2 GiB      | 字节           | janitor 的磁盘配额；节点配置              |
| TTL       | 1 h / 24 h | —              | 空闲 / 绝对寿命；只删除，不改写           |

- 没有 `Yp`、`D`、丢头、压缩重排。
- 页预算没有字节；这些只约束存储和传输。
- **sigil 传输**：发送前 zstd 压缩，压缩后按帧上限切 chunk；终帧携带 `chunks / bytes / hash`；接收端校验 seq、块数、hash 后解压并拼回逐字节相同的内容。请求和响应都走同一条路，任何请求不再因大小被 `overloaded/response_too_large` 拒绝。解压必须有上限，防止压缩炸弹；这个上限是传输内部的，不是模型页预算。
- 为什么：页是语义单位，帧是传输单位；压缩 + 分块把两者解耦，页不必因为帧小而缩。

### 22.14 版本

不升协议版本。所有包 `0.0.0`；协议版本直接取 `packages/sigil/package.json` 的 `version`：Rust 构建期读取（include / `CARGO_PKG_VERSION`），TS 用 unplugin-macro 在构建期内联。握手仍要求完全相等；删掉硬编码的 `"3"`。

为什么：版本只能有一个事实源；手写协议号必然和包版本漂移。

### 22.15 取代关系与待改清单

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

### 22.16 Reviewer 阻断项的处置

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
3. 页预算按折行；默认 `folded:1-2000`；`shell` 内联 200 折行。
4. `folded:` 精确切折行，允许半行，不扩成逻辑行。
5. 显式 selector 全部服务；续读闭区间，宽度 = 并集总单位。
6. 没有 cursor；不加 `render_id`。
7. 项范围退休；目录、列表、搜索按行分页。
8. `raw` = 去行号；`raw` + `folded` 互斥；`["raw"]` = 逻辑行 `1-2000`。
9. 不加逗号；多段用数组；多段结果渲染用 `…` 标空档，和 OMP 一致。
10. 虚拟文件是内存中渲染的 Markdown；确定性；不落盘。
11. MCP `describe` 接受 selector；一次调用一份文档、一个全局坐标；TS `type Args` 是主契约。
12. result 只追加、封存后不可变；不丢头、不重排、不改行号。
13. 物理存储用 zstd/xz 无损压缩；`Y_bytes = 16 MiB` 是压缩后上限；`Y_lines = 2000` 是逻辑上限。
14. 单条逻辑行在边界被截断时标 `partial_last_line`。
15. 稳定性：同一状态 + 同一请求 = 同一页；状态丢失返回明确错误。
16. 目录/搜索按 selector 起点续扫；`grep count` 完整聚合。
17. `writable` = fs + global；`lsp` = fs；`version` = fs。
18. VFS 核心 `vfs-core` 原生 + WASM 双编译；provider 分平面。
19. sigil 传输：发送前压缩、分块、终帧 hash、接收校验；任何请求不再因大小被拒绝。
20. 版本跟 `packages/sigil/package.json`，全部 `0.0.0`，不手写协议号。

### 22.18 交给新 reviewer 的问题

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

交给 reviewer 的待确认：

1. `img:rect=X,Y,W,H` 的语法与逗号是否可接受。
2. 格式策略与质量参数。
3. 动图策略。
4. 最大像素、输出字节、解码超时的具体数值。

### 22.20 global：文件，不是 result

- `global` 是 host storage 里的文件层：`AGENTS.md`、`skills/<name>/SKILL.md`；`read` / `list` / `write` / `edit` / `delete` 直接操作文件。
- 没有动态执行，所以**没有 result 逻辑**：不产生 result id，不落 result 文件，不进 `result` 列表，不受 `Y_lines` / `Y_bytes` / TTL / janitor 约束。
- 读取走同一套文件管线（逻辑行 + `folded:` + `raw` + `next_selector`）；写入 / 编辑 / 删除直接改 host storage，返回一个确认，不是 result。
- 仅有的上限来自存储层：单文件 body 64 KiB；一次 skill 删除最多 32 个 key。它们是文件/存储限制，不是 result 上限。
- `updatedAt` / version 是存储元数据；不是 fs 的读后写 version，也不参与 LSP。
- `result` 工具只列 node 的执行结果；global 文件永远不会出现在 result 列表里。
- 为什么：result 是为“不可重放、可能无界的执行输出”准备的；global 是可重取、可编辑的文件，没有执行输出；套 result 只会多一层 id / TTL / 上限，没有收益。
- 能力：`global` 可写（agent 维护跨节点 skill / 规则），无 LSP，无 result。

---

## 23. familiar：code-mode 与 MCP schema→TS（2026-11-13）

> 状态：设计已定，**未实现**。本节实现 §22.7 的 `mcp describe` TS 块；§22.7 里 `type Args` 的命名细节由本节取代，其余不变。暂不做 host code-mode，不引入 JS runtime。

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
    pub mcp_call: String,
    pub code_mode_member: String,
    pub degraded: Vec<String>,
    pub raw_schema: String,      // 已包好的 JSON fence 块；始终存在
}

pub fn render_tool(tool: &ToolSchema<'_>) -> RenderedTool;
pub fn render_mcp_describe(tool: &ToolSchema<'_>) -> String;
pub fn render_code_mode_sdk(tools: &[ToolSchema<'_>]) -> String;
```

- `render_tool` 只做 schema→类型和两个展示片段；不拼 Markdown 页。
- `render_mcp_describe` 输出 `## <tool>`、描述、`ts` 类型块、`mcp call` 片段，**并始终附 raw `inputSchema` 的 `json` 块**；降级时也必须附。
- `render_code_mode_sdk` 输出未来 `tools.<tool>(input: <PascalServer>_<PascalTool>Args)` 的声明；本切片只测试，不接入运行时。
- `degraded` 记录降级原因；`raw_schema` 是唯一兜底，不依赖调用方再决定是否附。
- **命名与单/多 tool 无关**：类型名始终 `<PascalServer>_<PascalTool>Args`。单 tool 的 `mcp describe` 与多 tool 的 SDK 用同一个名字，不做“有冲突才加 server”的上下文判断。
- Pascal 规则：非 ASCII 字母数字替换为 `_`；空名或以数字开头时前缀 `T`；归一化后同名时按原始名字典序追加 `_2`、`_3`。
- `tools` 成员名只在它是合法 JS 标识符时写成 `tools.read_file`；否则写成 `tools["read-file"]`。

### 23.3 输出契约

现在 `mcp describe` 给模型：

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
  "name": "read_file",
  "description": "Read a file from the workspace.",
  "inputSchema": { "...": "原始 schema，始终附加" }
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

### 23.5 `mcp describe` 接入

当前：

- `packages/arcanist/src/sources/mcp.ts:180` 拿 `METHOD_MCP_DESCRIBE` 的原始 Tool 后直接 `JSON.stringify`。
- `crates/weaved/src/workspace/mcp/manager/query.rs:93` 返回原始 Tool JSON。
- 协议方法在 `crates/sigil-protocol/src/rpc/methods.rs:111`。

改为：

- `mcp.describe` 返回 `{ tool: <原始 Tool>, sdk: "<Markdown + ts 块>" }`；`value` 就是这个 envelope，`value.tool` 是原始 Tool，模型只读 `sdk`。
- `packages/arcanist` 的 describe action 用 `textProduced({ tool, sdk }, sdk)`；不再对模型 `JSON.stringify`。
- `weaved` 增加 `familiar-schema-ts` path 依赖，在 `query.rs` 生成 `sdk`；不新增 RPC 方法，不改 `mcp call`。
- 同步更新 `McpDescribe` 的协议结果类型、`packages/sigil` 生成类型、host 消费方和 E2E：`s5-mcp` 的 describe 断言从“文本里含 `inputSchema`/`name`”改为“文本含 `type ...Args` + `mcp({ action: "call"`，且 `value.tool.inputSchema` 仍可读”。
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
- E2E：`mcp describe` 文本包含 `type <Server>_<Tool>Args`、`mcp({ action: "call"`、raw `json` 块；`value.tool.inputSchema` 仍可读；`s5-mcp` 的 describe 断言同步更新。
- 协议/消费方：`McpDescribe` 结果类型、`packages/sigil` 生成类型、host `textProduced` 参数全部同一提交更新；不允许旧消费方读到裸 Tool。
- 测试禁止模型面出现 `any`；`degraded` 必须伴随 raw schema。
- `pnpm test`/现有 Rust 门禁不回归；`pnpm exec oxfmt --check plan/` 通过。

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
