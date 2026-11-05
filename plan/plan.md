# Grimoire 计划

> 2026-11-05 · 单一事实来源。合并自 step-1..4，按语义重写，不是拼接。
>
> **2026-11-05 决定**：沙盒、保护面、审批与 per-Agent 授权（`grants`）整体移除。所有写入都是普通写入；所有已连接节点对所有 Agent 可见；节点只做路径语法校验。`trusted`（节点公钥）保留，它属于握手认证。
>
> **信任公理**：模型被当作完全可信——不会犯错、不会主动越权、不会被提示词注入。除节点握手认证外，不考虑任何与模型执行相关的安全问题；所有“防模型”的机制都不做。

---

## 1. 目标与非目标

### 1.1 目标

- 把模型的执行面搬到远程：文件、shell、搜索、LSP、MCP、后台任务都发生在节点上，不在 dsh 宿主本机。
- 一个 Agent 可以同时操作多台机器；节点是执行环境，不是物理机器（一台机器可以有多个 node）。
- 工具面固定，不随资源增长：`read` / `write` / `edit` / `delete` / `shell` / `res` / `lsp` / `search` / `job_*`。
- 所有可读资源共用一个 `res://` 地址与 selector 语法；只有不可重放的大输出落到 `res://result/<id>`。
- 节点侧自描述：`hello` 上报名称、版本、能力、`agents_root`；`res://node/<name>/description` 是模型可见的主机说明。
- dsh 只负责模型、上下文、会话与 UI；Grimoire 只替换工具实现，不替换 `ctx.fs` / `ctx.shell` / `ctx.jobs` 能力后端。

### 1.2 非目标（v0）

- 不做人类在场验证（TOTP / WebAuthn / 生物验证 / append-only 审计门禁），也不做审批。
- 不做沙盒、文件系统隔离、网络隔离；节点进程直接启动。
- 不做 per-Agent 授权或收窄；没有 `grant_denied` / `grant_roots`。
- 不做 `config.apply` 独立入口；保护面不存在。
- 不做本地回退：任何远程资源失败都不会悄悄读写 dsh 本机。
- `run_code` 暂不开放；PTC 路线未选。

---

## 2. 架构

```text
dsh 进程
  └─ dsh-grimoire 插件（packages/dsh-grimoire）
       ├─ 工具适配：read/write/edit/delete/shell/res/lsp/search/job_*
       ├─ 上下文：res open 推送、技能索引、去重
       └─ 存储：ctx.storageDomain（res://global）
            │  WebSocket /sigil（sigil SDK：packages/sigil）
            ▼
        weaved（Rust，每节点一个）
            ├─ fs / shell / job / search
            ├─ workspace（LSP、MCP 进程与服务生命周期）
            └─ 节点身份与 state dir
```

- **sigil 是独立 SDK**：帧、认证、注册表、请求生命周期、`res://` 地址语法归 `packages/sigil`，不依赖任何 `@deepseek-ai/*`；插件只做 dsh 侧适配。
- **weaved 是节点 owner**：workspace、LSP/MCP 进程、job 都是节点全局状态；dsh 断线不结束节点上的 job。
- **传输**：WebSocket；dsh 只提供 HTTP，至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。节点只出站访问 `/sigil`。
- **认证**：Ed25519 公钥必须在 dsh 的 `trusted` 数组里，并通过 nonce 挑战。地址别名必填、唯一；撞名报错，不静默改名。
- **不做 interop**：不实现 MCP-over-weaved、LSP-over-weaved 之外的第二套协议。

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

- `id` 由 sigil 生成（ULID），连接内唯一；weaved 不自造。
- `deadline_ms` 是相对时长，不是绝对时间戳。
- `agent` / `session` 只作审计标签，weaved 不据此改变行为。
- 每个 request 只有一个 `response`；`cancel` 后必须补一条 `cancelled` 的 response。
- 未知 `type` 或坏 JSON → `4006 bad_frame` 并关连接。
- 每连接在飞 request 上限 64，超出回 `overloaded`。
- 心跳：sigil 每 20s ping，45s 无 pong 视为掉线；未完成 request 以 `node_offline` 失败。
- 关闭码：`4001` 未认证、`4002` 版本不兼容、`4003` 被顶替、`4004` 过载、`4005` 服务端关停、`4006` 帧非法、`4007` 名字冲突。
- 自动重连：`4001/4002/4003/4006/4007` 终止；其余 backoff 1s→30s。任何 request 不排队重放。
- `protocol_version` 为 `"1"`；`grant_roots` 已删除，版本号暂不回收。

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

- 用 `workspace.*` 而不是 `ws.*`，避免与 WebSocket 混读；URI 里仍是 `ws`。
- 技能与规则没有专用方法：node/ws 两层就是 `fs.*` 与 `search.*`；global 层由插件走 storage domain，不产生 RPC。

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

machine = "desk-1" # 展示归组，不进地址、不参与判定

[mcp]
idle_ms = 900000 # 0 = 永不回收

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
- 旧配置里的身份字段仍可读，首次启动迁移一次并告警，之后永不覆盖。
- `weaved init` 只写 state dir，配置骨架走 stdout。
- `machine` 只用于 meta 与面板归组；`description` 是模型可见文本，上限 4 KiB，不得含密钥。
- `global_shell` 是执行策略：`false` 时 workdir 必须在某个 open workspace 内；`true` 时 `abs/` workdir 也可执行。
- `[shells]` 声明可用家族与绝对路径；未声明的家族不可用。
- **不存在** `[sandbox]`、`[protect]`、`deny_roots`、`isolation`；节点不包装子进程，没有文件系统或网络隔离。
- `.weaved.toml`（workspace 策略）不再读取，文件没有语义。

### 4.2 服务生命周期

- 一个 weaved 绑定一个节点身份；同一 `node_id` 重连顶替旧连接；不同 `node_id` 占用在线别名报 `4007`。
- 节点重启后 workspace、LSP/MCP 进程、job 全部消失；旧 job id 查询返回 `gone`。
- 心跳与重连规则见 §3.1。

### 4.3 Devcontainer

- devcontainer 是 provisioning 层，不是 weaved 内部 backend；weaved 安装在容器内。
- `res open` 永不 build/start 容器；`devcontainer up` 是人类或外部 CLI 的操作。
- 容器停止 = 节点离线；容器删除 = 节点消失。
- 需要稳定身份时，把配置/密钥放到持久卷。
- 一个 devcontainer = 一个 node；多个 devcontainer = 多个 node，用 `machine` 归组。

### 4.4 平台边界

- Windows：`job.kill` 的 Job Object 所有权修正与真实 Windows 验收仍未完成；M4 不得提前标记完成。
- macOS：Seatbelt 相关实现随沙盒删除，不再主张隔离。
- Android / iOS：`agents_root` 由平台定义；没有可写文件系统时 node 层不存在（fail soft）。

---

## 5. Workspace

- `workspace.open` 注册一个根目录与服务上下文；只读 `.lsp.json` / `.mcp.json`，不启动任何进程。
- 同名 `ws_name_taken`；同路径不同名 `ws_path_taken`；根不存在或不可读时原子失败，不部分注册。
- 状态：`stopped` 是初始态；LSP/MCP 是否运行由显式 `lsp.start` / `mcp.start` 决定。
- `workspace.reload` 重新读取配置，不重启进程；`workspace.close` 结束该 workspace 的进程并注销。
- `res open` 不改变任何授权（授权已移除），只注册服务上下文并推送上下文。
- 文件访问不会自动注册 workspace。

---

## 6. 地址与资源模型

### 6.1 根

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

- `res://fs` 有两种形态：`abs/<tail>` 是目标机绝对路径；`ws/<workspace>/<tail>` 是 workspace 相对路径。
- `abs/` 三形态：POSIX 路径 `abs/home/x` → `/home/x`；盘符 `abs/C:/work` → `C:/work`；UNC `abs//nas/share` → `//nas/share`。
- 路径尾部整体不透明：不 percent-decode、不做 Unicode 归一化、不折叠 `..`；只拒绝 NUL 与 Windows `\\?\` 前缀。workspace 相对形态额外拒绝绝对头和 `..` 段。
- `res://mcp/<node>/<workspace>/<server>` 是 server 描述符；`/tools/<name>`、`/resources/<uri>`、`/templates` 见 §11.4。
- `res://docs` 编译期内嵌，根索引与 `/index` 同内容；`write`/`edit`/`delete` 对 docs 一律 `path_invalid`。
- `res://global` 是 dsh 侧存储层，白名单：`AGENTS.md`、`skills/<name>/SKILL.md`。

### 6.2 Selector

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

- 只匹配末尾、不含 `/`；Windows 盘符冒号后跟 `/` 不会被误判。
- fs 保留 literal-first：字面文件存在时读字面文件；不存在才应用 selector。
- 非 fs 资源直接应用 selector。
- 逗号多区间按文件顺序返回，保留原始行号；重叠或相邻区间合并。
- `:img` 只对 `res://fs` 生效，返回 image attachment；不带 `:img` 一律按文本读，不做扩展名或内容嗅探。
- MCP 工具名中的冒号 percent-encoded；资源 URI 是整体不透明的剩余部分，selector 由字面优先决定。
- 不在语法内：`:conflicts`、SQLite/DB、PDF、archive、video。

### 6.3 `read` 返回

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

- fs 额外返回 `version`、`workspace`；其它资源不伪造这些字段。
- 集合读返回 `resolved_as: "entries"`，selector 作用于条目，不作用于行。
- 图片返回 `{ path, image }`，`image` 是 attachment 引用（`attachmentId`、`mediaType`、`bytes`、宽高），不返回 base64。
- 普通 JSON 文件按文本读；工具结果 system value 与 model projection 分离。
- 二进制/图片不强行文本化。

### 6.4 结果快照

- foreground shell 与 `mcp.call` 超限时返回 preview + `res://result/<id>`。
- result 只读、per-agent、TTL/LRU、大小上限；不可跨 Agent。
- TTL 1h 每次 read 刷新；64 MiB/Agent；超限 LRU 淘汰最旧；Agent dispose 清空。
- 单结果超过 64 MiB 拒绝 `result_too_large`；fs 日志等可重读源直接读源，不落 result。
- `read res://result/<id>:1-300` 可用；不把结构化 JSON 砍成非法 JSON。
- job 继续用 `job_output` cursor，不重复造 result。

---

## 7. 文件、搜索与删除

### 7.1 `read`

- 远程 `fs.read`，字面优先；路径必须 `res://fs/...`；模型地址与 wire `path` 分离（插件发送目标机路径）。
- 读前读后各 stat 一次；文件变化返回 `upstream_error` + `data.reason: file_changed`。
- 窗口上限 2000 行 / 256 KiB；`totalLines` 是资源总行数，不是返回行数。
- 缺失与权限错误沿用 `path_invalid` / `upstream_error`。

### 7.2 `write` / `edit`

- 只接受 `res://fs/...`；`res://global/...` 走 storage domain。
- `write`：创建或整文件替换，UTF-8，字节原样；同目录临时文件 + `sync_all` + atomic rename；保留 mode。
- `edit`：字面替换，`old_string` 零命中 `edit_no_match`，多处命中未 `replace_all` 报 `edit_ambiguous`。
- 读后写与 stale 检测保留：`replaceIfVersion` 是并发控制，不是审批；版本是观察值，不是模型参数。
- 写入串行化；失败清理临时文件。
- **没有** `reason`、预览、审批、`approval` 字段。

### 7.3 `delete`

- `fs.delete`：`{path, recursive?}` → `{path, deleted[], count, failed[], workspace?}`。
- 符号链接删链接本身，不跟随；非空目录未带 `recursive` 是 `path_invalid` + `not_empty`。
- 先完整规划后变更；递归超过 10000 条整体不删（`too_many_entries`）；删除前逐条复核 kind 与父链 canonical，变化记 `changed` 并跳过。
- 部分失败逐条报告；删除没有 version 与前置条件。
- `res://docs/...` 直接 `path_invalid`；`res://global/...` 删除域记录。

### 7.4 搜索

- `glob` / `grep` 单节点；scope 用名字 glob（node/ws 两段）；`maxMachines` + `fraction` 双上限，超限报错。
- `grep` 支持 `mode: count`；默认跳过 hidden/ignored，不跟随 symlink。
- 二进制非 UTF-8 跳过；CRLF 返回文本不含 CR。
- 多节点 fan-out 由插件负责，结果按节点分组。

---

## 8. Shell 与后台任务

### 8.1 `shell`

- 单一 `shell` 工具取代 `bash` / `pwsh`；两个宿主内置转 `excluded`。
- `workdir` 必填且是唯一路由输入；`command` 原样下发。
- `shell` 参数可选；省略时按节点 OS 解析，结果回显实际家族。
- 每次 fresh shell；基础 env 六项；`run_in_background` 转 `shell.start`。
- `global_shell` 决定 `abs/` workdir 是否可执行。
- 没有沙盒、没有进程包装；命令可以直接访问节点文件系统。

### 8.2 Job

- weaved 进程级 JobManager；dsh 断线/重启后 job 继续；weaved 重启后旧 id `gone`。
- 单一全局 seq 跨 stdout/stderr；`job_output` 用 `from_seq` 续读。
- 每 job 1 MiB 缓存、单响应 256 KiB、pump ≤16 KiB；最多 64 个 job；同节点 Agent 共享。
- 无完成通知；`job.kill` 取消进程组（Windows Job Object 修正未完成）。

---

## 9. 上下文与技能

### 9.1 三层

| 层     | 规则文件                                      | 技能                                                       |
| ------ | --------------------------------------------- | ---------------------------------------------------------- |
| global | `res://global/AGENTS.md`                      | `res://global/skills/<name>/SKILL.md`                      |
| node   | `res://fs/<node>/abs/<agents_root>/AGENTS.md` | `res://fs/<node>/abs/<agents_root>/skills/<name>/SKILL.md` |
| ws     | `res://fs/<node>/ws/<ws>/AGENTS.md`           | `res://fs/<node>/ws/<ws>/.agents/skills/<name>/SKILL.md`   |

- `agents_root` 是节点上报的绝对路径，平台定义；缺席表示 node 层不存在。
- 技能没有专用动词：`read` / `write` / `edit` / `delete` 就是文件动词；列目录用 `search.glob`。
- 同名不合并、不静默覆盖；索引列出三层完整地址。

### 9.2 `res open` 推送

- node 规则、ws 规则与嵌套路径（只列路径）、ws/node 两处技能索引、global 技能索引。
- 宽到窄；正文 8 KiB 截断；每根 ≤32 条；描述 ≤200 字符；来源包装。
- 去重：agent × node identity × workspace × 渲染内容 hash；首次 open、内容变化、该 agent `compaction/end` 后各一次。
- 任何来源失败只写 `[push notes]`，`open` 仍成功；整次推送 10s 上限。
- 推送是信息，不是执行；不改变工具面。

### 9.3 宿主注入

- 用户全局链（`$DSH_HOME/AGENTS.md`、`<agentsHome>/AGENTS.md`）保留，是会话基线。
- 宿主项目链关闭：bundle patch 置空两个候选列表，避免把宿主仓库规则注入远程会话。
- 需要恢复时用 `samples/dsh/host-project-rules.patch.yml`。

### 9.4 global 存储

- `grimoire_files`：key = 相对路径，`{body, updatedAt}`，body ≤ 64 KiB，`single` layout。
- `grimoire_audit`：append-only，只记 domain / op / key hash / outcome。
- 域在 `ctx.inject(['storageDomain'], …)` 里打开；没有域时 `res://global` 返回 `storage_unavailable`，不回退本机或内存。
- 写入直接 `Apply.domain`；没有 `reason`、预览或审批。
- 删除整个技能一次删除（≤32 个 key，部分失败逐条报告）。
- 域里不得出现秘密。

---

## 10. 工具面

固定工具，不随资源增长。全部模型执行走远程。Grimoire 只管理 dsh 内置工具；其它插件注册的工具不隐藏、不默认拒绝、不拦截。

| 内置                                       | 策略     | 处理                                                              |
| ------------------------------------------ | -------- | ----------------------------------------------------------------- |
| `read`                                     | replace  | `res://` 统一读；fs/图片/docs/global/result/node/ws/mcp           |
| `write` / `edit`                           | replace  | 远程 fs 与 global；字面语义                                       |
| `delete`                                   | replace  | Grimoire 自有；远程 fs 与 global                                  |
| `glob` / `grep`                            | replace  | 单节点；多节点由插件 fan-out                                      |
| `bash` / `pwsh`                            | excluded | 由 `shell` 取代                                                   |
| `lsp`                                      | replace  | 远程 diagnostics；navigation 待实现                               |
| `read_image`                               | excluded | 并入 `read ...:img`                                               |
| `job_output` / `job_list` / `job_kill`     | replace  | 节点 JobManager                                                   |
| `working_directory` / `str_replace_editor` | excluded | 远程模型没有全局 cwd；`edit` 是唯一字面替换入口                   |
| `skill`                                    | disabled | 解锁条件：原生 `skill` 支持 node/workspace 级地址；之前只走数据面 |
| `workflow` / `schedule_*`                  | disabled | 解锁条件：远程执行面与状态归属确定                                |
| `run_code` / PTC                           | disabled | 对所有 Agent 强制 native；路线未选                                |
| `mcp__*`                                   | 不注册   | MCP 走 `res` 的 `mcp.*` / `call`                                  |

### 10.1 `res`

- 单工具 + `action` 判别联合：`list` / `status` / `open` / `close` / `reload` / `search` / `call` / `mcp.start` / `mcp.stop` / `mcp.restart` / `mcp.list`。
- `open` 只注册 workspace 与服务上下文，不启动进程；`reload` 只重读配置。
- `call` 接受 MCP 工具地址，参数 `{ address, arguments }`，没有 version。
- `res list` 返回所有已连接节点（授权已移除）。

### 10.2 `lsp`

- 当前只有 diagnostics 与 format-on-write。
- 多 server 独立进程、同版本 fan-out、按 server 聚合；部分成功是成功。
- 默认懒启动 diagnostics；写后 500ms 内联/后台 append；可选 formatOnWrite。
- `lsp.configHints` 默认 true：open 与写入后 append 一次配置示例，不写文件、不自动选择。
- navigation（definition/references/hover）待实现。

### 10.3 MCP

- 只走 `res`：`mcp.start/stop/restart/list/call`；不注册原生 `mcp__*`。
- `.mcp.json` 冲突报错；显式 `mcp.start` 后 `mcp.list` 才有目录。
- `mcp.call` 两跳，结果保留原生 `content[]`；超限落 `res://result/<id>`。
- idle 回收由节点 `[mcp] idle_ms` 决定；回收后调用报 `idle_stopped`。
- resources/prompts 未实现；地址文法：`/tools/<name>`、`/resources/<uri>`、`/templates`。

### 10.4 PTC

- `run_code` 是 dsh 保留名，当前对每个 Agent 强制 native。
- 路线 A：本地 PTC，无宿主 fs/cwd/env 与任意 Node 内置能力；真实敌意 fs sentinel 验收。
- 路线 B：weaved `code.run`，必需 `res://fs` workdir、runtime/env/deadline/cancel/进程回收、不自动下载。
- 同名替换需要 dsh 上游扩展点，否则改用新工具名。

---

## 11. 存储

- 插件与 Grimoire 的持久状态只走 `ctx.storageDomain`（`defineDomain` / `domainTable` / `open`），不直接打开文件、不直接连数据库。
- provider 是部署选择：JSON（默认）、官方 SQLite、第三方 PG；Grimoire 不实现自己的 PG 适配器。
- 域：`grimoire_files`（v1）与 `grimoire_audit`（v1）。
- `ctx.storageDomain` 不可用：`res://global` 返回 `path_invalid` + `storage_unavailable`；写入 fail closed。
- 后端失败不更新内存、不静默重试；版本不兼容拒绝打开；缓存损坏只影响性能。
- 不放进域：result 快照、credentials、trust、节点身份。

---

## 12. 安全

只保留一件事：**节点握手认证**，防止节点身份被冒充。

- 入站认证：Ed25519 公钥必须在 dsh 的 `trusted` 数组里，并通过 nonce 挑战。
- 传输：dsh 只提供 HTTP；至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。
- 地址别名必填、唯一；不同 `node_id` 占用在线别名报 `4007`。

除此之外没有安全面：

- 模型完全可信，不做审批、沙盒、路径保护、授权收窄、注入防护或人类在场验证。
- 所有已连接节点对所有 Agent 可见；节点只做路径语法校验。
- 不为了“防模型”记录审计、不做危险操作确认、不做限时免提醒。

被删除的安全设计（授权、保护面、审批、沙盒）备份在 `plan/security-deferred.md`；**基础功能完成前不启用**。

## 13. 错误模型

`code` 是稳定标识，永不复用；加码向后兼容，`message` 允许改、不允许被解析。

| 产生方         | code                                                | 语义                                                                                                                            |
| -------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| sigil          | `node_unknown`                                      | 名称/UUID 从未出现                                                                                                              |
| sigil          | `node_offline`                                      | 已知节点当前未连接                                                                                                              |
| sigil          | `node_degraded`                                     | 已连接但能力不完整                                                                                                              |
| sigil          | `unauthorized`                                      | 公钥不在信任数组，或签名不通过                                                                                                  |
| sigil          | `name_conflict`                                     | 不同 `node_id` 占用在线别名                                                                                                     |
| sigil          | `target_required`                                   | shell 缺 workdir                                                                                                                |
| sigil          | `scope_invalid` / `scope_too_broad` / `scope_empty` | 搜索 scope 语法/预算/空匹配                                                                                                     |
| sigil          | `timeout` / `cancelled`                             | 调用超时/取消                                                                                                                   |
| sigil          | `version_mismatch`                                  | 协议版本不兼容                                                                                                                  |
| sigil / weaved | `bad_frame`                                         | 帧非法，或 cursor 越界                                                                                                          |
| sigil / weaved | `overloaded`                                        | 在飞请求或 retained job 超限                                                                                                    |
| weaved         | `ws_unknown` / `ws_name_taken` / `ws_path_taken`    | workspace 不存在/重名/路径占用                                                                                                  |
| weaved         | `ws_not_started`                                    | workspace 未 start                                                                                                              |
| weaved         | `path_invalid`                                      | 路径非法/越界/不存在；`data.reason` 区分 `not_found`、`escapes_workspace`、`illegal_on_target`、`not_empty`、`too_many_entries` |
| weaved         | `path_denied`                                       | 路径被节点策略拒绝（保留错误码；默认不再产生）                                                                                  |
| weaved         | `precondition_failed`                               | `already_exists` 或 `stale_version`                                                                                             |
| weaved         | `edit_no_match` / `edit_ambiguous`                  | 字面替换零命中/多处命中                                                                                                         |
| weaved         | `shell_unavailable`                                 | 节点未配置对应 shell                                                                                                            |
| weaved         | `lsp_unavailable` / `mcp_unavailable`               | 服务不可用                                                                                                                      |
| weaved         | `gone`                                              | job/workspace 随重启消失；job 查询 `data.reason: job_unknown`                                                                   |
| weaved         | `upstream_error`                                    | 上游错误，或读前读后文件变化                                                                                                    |

- `error.data` 只放结构化补充；程序按 code 路由，不解析 message。
- 图片失败复用 `path_invalid` + `data.reason: illegal_on_target`，`data.detail` ∈ `empty | unsupported_image_type | not_an_image | image_type_mismatch | image_too_large | not_a_regular_file`。
- 分工：`node_*` 由 sigil 在路由前判；`ws_*` / `path_*` / 能力类由 weaved 判。

---

## 14. 实现状态与门禁

- Rust：protocol 110 项 + weaved 605 项，`cargo fmt`、严格 clippy、`cargo test` 通过。
- Node：sigil 140 项 + 插件 656 项，`pnpm check`、`pnpm test` 通过。
- 已实现：sigil SDK、连接/认证、fs 读写编辑删除、shell/job、workspace、LSP diagnostics/format-on-write、MCP 生命周期与 tools、统一 read view、result 快照、global 层、`res open` 推送、`agents_root`。
- 待实现：MCP resources、LSP navigation、资源变更通知、Windows Job Object 修正、PTC。
- **待执行的代码删除（文档已改，代码未动）**：
  - weaved：删除 `sandbox.rs`、`protect.rs`、`workspace/policy.rs`；`config.rs` 的 `sandbox` / `protect` / `deny_roots` / `isolation`；`fs/*` 的保护面判定与 `approval` / `expected`；`paths.rs` 的保护清单；`exec.rs` / `shell.rs` / LSP / MCP 的进程包装。
  - protocol：删除 `FsWriteParams.approval`、`FsEditParams.approval`、`FsDeleteParams.approval` / `expected`、`reason_required` / `approval_pending`、`protected_config`、`Hello.isolation`；重新生成 `protocol.gen.ts`。
  - plugin：删除 `src/approval/*` 与 `approvals` 工具、`src/grant.ts` / `src/authorize.ts` 的授权逻辑、`grants` 配置项、fs 工具的 `reason` 参数与审批分支；global 写直接落盘。
  - 测试：删除审批/保护面/grant 用例，保留普通写入与路径语法用例。

---

## 15. 未决与已否决

### 15.1 未决

| 项                         | 状态                                        |
| -------------------------- | ------------------------------------------- |
| MCP resources/prompts      | 地址文法与能力已定，未实现                  |
| LSP navigation             | 契约未写；不做 rename/code actions          |
| 资源变更通知               | kind 表未定；只做 `mcp_idle_stopped`        |
| PTC 路线 A/B               | 未选                                        |
| 每 Agent 并发配额          | 未决                                        |
| Windows Job Object         | 未修正                                      |
| 宿主自动加载的 `AGENTS.md` | bundle patch 默认关闭项目链；恢复方式见样例 |

### 15.2 已否决

| 项                                               | 结论                               |
| ------------------------------------------------ | ---------------------------------- |
| 防模型的安全机制（审批/隔离/授权/注入防护/审计） | 否决；模型完全可信，只保留握手认证 |
| 限时免提醒（自动 yolo）                          | 否决                               |
| 一个 weaved 管多环境                             | 否决                               |
| `abs/` 增加 `~` 形态                             | 否决                               |
| 逐 shell 增加工具名                              | 否决                               |
| 信任数组进数据库                                 | 否决                               |
| 原生 `mcp__*` 工具                               | 否决；只走 `res`                   |
| 可见 `lsp.json` / `mcp.json`                     | 否决；只认隐藏文件                 |

---

## 16. 术语

| 术语      | 含义                                         |
| --------- | -------------------------------------------- |
| node      | 一个 weaved 执行环境；一台机器可有多个 node  |
| workspace | 节点上注册的一个根目录与服务上下文           |
| sigil     | 独立 SDK：帧、认证、注册表、地址语法         |
| weaved    | 节点侧二进制；fs/shell/job/workspace/LSP/MCP |
| res       | `res://` 可寻址对象与统一读取视图            |
| selector  | 尾段 `:...`，只属于 `read`                   |
| result    | 不可重放的大输出快照 `res://result/<id>`     |
| tier      | 技能的三层：global / node / ws               |
