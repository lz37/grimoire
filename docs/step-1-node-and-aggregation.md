# 第一步：dsh 远程执行插件 + weaved + sigil

> 2026-10-27 · 状态：v0 设计冻结；协议、认证、路径、搜索、工具面已定（见 §14.1），其余标注 TBD
>
> 本文替代旧版“MCP 聚合/sigil 独立进程”方案。旧文档里的 Weave 四工具、多节点 MCP 聚合、sigil 独立二进制不再适用。

## 0. 命名

| 名字         | 含义                                                  | 是否给模型看                     |
| ------------ | ----------------------------------------------------- | -------------------------------- |
| **Grimoire** | org / repo / 文档伞名                                 | 否                               |
| **weaved**   | 每台执行机上的常驻节点代理                            | 仅通过 `res://node/...` 间接看到 |
| **sigil**    | dsh 侧的汇聚层；插件内部组件，同时是网络路径 `/sigil` | 否                               |
| **Arcanist** | dsh 的 mind / agent 本体                              | 否                               |
| **Weave**    | 内部协议名                                            | **否**                           |
| **`res://`** | 模型唯一的资源命名空间                                | 是                               |

规则：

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
- 不做审批 UI/人类 presence（安全边界见 §12）。

## 2. 架构

```mermaid
flowchart LR
  A["dsh / Arcanist<br/>(web profile)"] --> P["sigil plugin<br/>/sigil upgrade"]
  W1["weaved @ linux-box"] -->|"ws/wss /sigil"| P
  W2["weaved @ win-box"] -->|"ws/wss /sigil"| P
  W3["weaved @ mac"] -->|"ws/wss /sigil"| P
  W1 --> L1["local fs / shell / LSP / MCP"]
  W2 --> L2["local fs / pwsh / LSP / MCP"]
  W3 --> L3["local fs / shell / LSP / MCP"]
```

- **反向连接**：weaved 连 dsh，不要求节点有公网/入站端口。
- **只有一个公网入口**：dsh web server；路径 `/sigil`。
- **插件即 sigil 汇聚层**：维护连接、路由请求、汇聚搜索结果、代理 LSP/MCP。
- **weaved 是节点 owner**：本机 fs、shell、进程、LSP、MCP 生命周期都在 weaved 侧。
- **模型执行不落本机**：除非本机也注册了 weaved。dsh 自身的 session/skills/attachment 属于宿主内部，不走模型工具路径。

## 3. 资源模型

### 3.1 Node

```json
{
  "node_id": "uuid",
  "name": "win-box",
  "os": "windows",
  "arch": "x86_64",
  "status": "online | offline | degraded",
  "capabilities": ["fs", "shell", "lsp", "mcp", "search"],
  "shells": {
    "pwsh": { "available": true, "path": "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
    "bash": { "available": false }
  },
  "default_cwd": "C:\\Users\\zero",
  "last_seen": "2026-10-27T00:00:00Z"
}
```

- `node_id` 稳定 UUID；`name` 是 display name。
- **改名规则**：weaved 不 watch 配置；改名必须断线/重启。对 mind 来说就是旧节点下线、新名字上线。v0 不引入 `node_renamed`；旧名字调用表现为 `node_unknown` 或 `node_offline`。UUID 只在 meta 里用于辨认同一台机器。
- URI 使用 `name`；`node_id` 不进入模型主路径。

### 3.2 Workspace

Workspace 是**项目级 LSP/MCP 的生命周期单元**，不是 weaved 的项目配置容器。

```text
<project>/
  .agents/
    skills/
    commands/
  .mcp.json 或 mcp.json
  .lsp.json 或 lsp.json
```

- weaved 没有项目级配置；只有全局配置。
- skills 当普通文件读，不进入 agent 内部机制。
- commands 具体形态 TBD（文件 / dsh slash command）。
- MCP/LSP 由 workspace 按需启动。
- **显式 open**：不自动发现成 workspace；agent 必须 `res open`。
- 默认不启动任何进程；LSP 懒启动，MCP 手动启动。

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
res://skill/<node>/<workspace>/<name>
res://cmd/<node>/<workspace>/<name>

res://docs/...
```

规则：

- 资源名（node / workspace / server / skill / cmd）限制 `[a-z0-9._-]`；display name 放 meta。
- `fs` 下只有两个 form：`ws/` 和 `abs/`。form 之后是**不透明尾段**，解析器不再拆分，也**不做百分号编码**：中文、空格、`[`、`]`、`#`、`?`、`%` 一律原样。`[ ]` 在 Next.js 路由目录里是常态，绝不能编码。
- `abs/` 之后整体是绝对路径，POSIX 开头的 `/` 省略（`abs/home/zero/x`）；Windows 盘符保留 `C:`、分隔符统一 `/`（`abs/C:/work/proj`）；UNC 用 `abs//nas/share/x`（`abs/` 后紧跟 `//`）。`\\?\` 长路径前缀不支持，报 `path_invalid`。
- `abs` 按目标节点 OS 解释：Windows 上 `C:` 是盘符，Linux 上只是字面目录名。sigil 不区分，weaved 自己判。
- 不做 Unicode 归一化；比较/去重只用 weaved 返回的 canonical 路径。大小写随目标机文件系统，不归一。
- `\0` → `path_invalid`；`ws/` 形式出现 `..` → `path_invalid`（越出 workspace）；`abs/` 里允许，由 weaved canonical 化。
- 目标机非法字符（Windows 的 `< > : " | ? *`、结尾空格/点、`CON` 等保留名）由 weaved 判，报 `path_invalid` 并带原因；sigil 不预判。
- `res list` 返回**可直接复制**的规范路径；解析宽松（模型手写裸 `#`/空格/中文也能用）。
- `read` 读资源文档/文件；`res list` 列目录；`res call` 调 MCP/资源动作。
- 根索引必须紧凑：只列 node 名/状态/计数；workspace 按 node 展开；不一次列全部。

### 3.5 资源变更通知

- 用 `agent.inject()` append 到模型上下文，不改 system prompt / tool schema。
- 不调用 `tools/change` 做资源变化。
- 去抖/合并，只在有意义变化时发：
  - node 稳定上线/下线；
  - workspace start/stop；
  - LSP/MCP server 状态；
  - `.mcp.json`/`.lsp.json` 显式 reload 后的变化。
- 无 fs watch：文件内容/配置变化不会自动通知；模型需 `read` 或 `res reload`。
- 空闲 agent 可以等到下一轮；关键变化（目标节点掉线）可考虑 `followup`，TBD。

## 4. 工具面

固定工具，不随资源增长。全部模型执行走远程。

| dsh 工具                                              | v0 处理                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------- |
| `read`                                                | 换成远程 fs；`file_path` 接受 `res://fs/...`                |
| `read_image`                                          | TBD；远程字节 + 本机 attachment                             |
| `write`                                               | 换成远程 fs；`file_path` 接受 `res://fs/...`                |
| `edit`                                                | 同上；保留 literal edit 语义                                |
| `glob`                                                | 单节点；`path` 接受 `res://fs/...`                          |
| `grep`                                                | 单节点；`path` 接受 `res://fs/...`                          |
| `bash`                                                | 远程 shell；`workdir` 必填且为 `res://fs/...`               |
| `pwsh`                                                | 远程 shell；`workdir` 必填且为 `res://fs/...`               |
| `job_output` / `job_list` / `job_kill`                | 远程 job；id 内部映射 node/ws                               |
| `working_directory`                                   | 禁用/替换；没有全局 cwd                                     |
| `mcp__*`                                              | 不注册；MCP 走 `res` 的 `mcp.*` 动作 / `res call`           |
| `skill`                                               | 远程；用 `ctx.skills.registerProvider` 还是当普通文件读 TBD |
| `web_search` / `web_fetch`                            | 保持本地                                                    |
| `todo` / `goal` / `subagent` / `ask_user` / `present` | 保持本地                                                    |
| `run_code` / PTC                                      | TBD；v0 可能 disable                                        |

### 4.1 文件工具

- 路径统一 `res://fs/<node>/...`，规则见 §3.4（尾段不转义、不归一化）。
- `read`/`write`/`edit` 保持 dsh 原生 args（`file_path`、`content`、`old_string` 等），不额外加 node 参数。
- 行区间后缀（`:120-180`、`:50+150`、`:-60`、`:raw`）**按字面优先**解析：整串是真实文件就读它，否则把后缀当行区间。不额外往返——`read` 把 `path` 与 `selectorFallback` 一起下发，weaved 先按字面 `open`，`ENOENT` 再套区间，结果带 `resolved_as: "literal" | "lines"`；两边都不存在 → `path_invalid`，`data` 带两个尝试过的路径。
- 写/编辑仍走 dsh 的 diff、read-before-write、审批逻辑。
- 目标机原子写（临时文件 + rename）、字节保真（不做 CRLF 转换）、跟随 symlink、case sensitivity 由 weaved 负责。
- 没有本地 fallback：模型侧的文件操作永不落本机，本机有没有 weaved 都一样。

### 4.2 Shell

```json
bash  { "command": "...", "workdir": "res://fs/win-box/ws/proj" }
pwsh  { "command": "...", "workdir": "res://fs/win-box/ws/proj" }
```

- `workdir` 必填；解析出 node/workspace/cwd。
- 缺 `workdir` → `target_required`；不默认本机。
- 环境由模型在命令里加载：`pixi exec` / `direnv exec` / `nix develop -c`。
- weaved 只注入基础 env：`HOME` `PATH` `LANG` `TMPDIR` `USER` `SHELL`（Windows 对应 `USERPROFILE` `PATH` `TEMP` `USERNAME`），不自动激活项目环境。
- `bash`/`pwsh` 两个工具始终存在；目标 node 没配置对应 shell → `shell_unavailable`，带 available 列表。
- 默认：Windows 只开 pwsh；Linux 只开 bash；macOS 默认 `/bin/bash`；Android 默认 sh + 设备能力扩展位。可用绝对路径覆盖：`[shells]` 表中的 `bash = "/bin/bash"` / `pwsh = "/path/to/pwsh"`；缺失或不可执行的路径只将该 shell 标为 unavailable，不阻止 weaved 启动。
- stdout/stderr 分别通过 `event` 流式上报，每流保留最后 1 MiB 作为最终结果 tail；更早输出或非法 UTF-8 字节用 `lost` / `*_lost` 标记，不做无限缓冲。
- 进程树回收：Linux `setsid` + `kill(-pgid)`；Windows Job Object（M4）。v0 只做 fresh shell，不做 persistent shell。命令自身超时先回收进程树并返回带部分输出的 `timeout`；sigil 的 RPC deadline 额外留 5s 清理宽限。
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
- weaved 侧 search：有 `rg` 复用，没有则自带实现；命中数达到 `max_results` 立即早停，不遍历完再截断。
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

- `list` 的名字通配不受任何上限约束（纯 registry 只读）。
- node 的 canonical 资源调用：`res list res://node/<node>/meta` 返回单个 meta；`res status res://node/<node>/status` 返回实时状态并执行 `node.ping`。`res://node` 与 `res://node/<glob>` 仍用于列表，不新增 `meta` action。
- `search` 的 scope/上限见 §4.3；`limit` 只能收紧不能突破 `maxMachines`。
- `mcp.*` / `start` / `stop` 不带 `servers` = 全部，带名单 = 指定 server。
- `call` 走 `res://mcp/...` 路径；参数与结果编码在 MCP 实现时再定。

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

- 目标解析到 `res://ws/<node>/<ws>` 下的文件。
- 未启动 LSP 时可按需懒启动（TBD 细节）。
- 多 server 匹配时 diagnostics 合并；导航类选 primary/type-checker（TBD）。

### 4.6 默认预算

| 调用                                        | 默认 deadline | 说明                                                 |
| ------------------------------------------- | ------------- | ---------------------------------------------------- |
| `read` / `write` / `edit` / `glob` / `grep` | 30s           | 单次 `read` 默认 2000 行 / 256 KiB，超出提示用行区间 |
| `res search`                                | 30s           | 单根 50 条命中，早停                                 |
| `res call`（MCP）                           | 120s          | server 自身可能慢                                    |
| `bash` / `pwsh`                             | 120s          | 可传 `timeout_ms`，硬上限 600s；后台跑走 job，无超时 |
| `res open` / `start` / `stop`               | 60s           | LSP 初始化可能慢                                     |

- deadline 一律是**相对时长**，跨机不传绝对时间戳。
- 超时回 `timeout`；已产生的输出（job）保留可取。

## 5. Workspace 生命周期

```text
res open <path>
  → 注册 ws，读 .lsp.json / .mcp.json
  → 不 spawn 任何进程
  → 返回 ws meta + lsp 摘要 + mcp server 名称 + hint

edit/write 命中 .lsp.json fileTypes
  → 懒启动对应 LSP server
  → didChange/didSave
  → 收 diagnostics（超时不阻塞写入）

res mcp.start <ws> [...]
  → 显式启动 MCP；默认 open 不启动

res stop <ws>
  → 回收 LSP/MCP
```

- `open` 只创建懒管理器；`start` 才是 eager。
- MCP 默认不启动；`open` 的 tool result 提示可启动的 server，不额外 append。
- 没有 fs watch；配置变化靠 `res reload` 或下次显式读。
- 同一 ws 多 agent 共用时，LSP/MCP 是共享一组还是每 agent 一套 TBD。

## 6. LSP

- weaved 内置**预置 LSP 表**：command/args/fileTypes/rootMarkers；如 tsgo/typescript、eslint、rust-analyzer、pkl 等。
- **不自动下载**：目标机有二进制才启动；没有则跳过并给 hint，模型自己装。
- 多个 LSP 同时匹配是正常的（例如 eslint + tsgo）：
  - diagnostics 合并；
  - 导航选 primary/type-checker；
  - linter 只贡献诊断；
  - 具体规则 TBD。
- `.lsp.json`/`lsp.json` 采用 OMP / Claude Code / opencode 的大众 schema；差异按 server 适配。
- LSP server 跑在 weaved；sigil 只代理。
- `edit`/`write` 后推送变更；诊断同步等待超时（例如 1s）或异步 append，TBD。
- shell 命令改文件不经过 write/edit，是否触发重扫 TBD。

## 7. MCP

- **weaved 维护所有本机 MCP**；sigil/Arcanist 本地不允许 stdio MCP，也不允许配置。
- 启动时 disable 所有 `dsh-mcp-client` 行；检测到本地 MCP 配置时警告并忽略（TBD 是否直接报错）。
- workspace 配置：只认 `.mcp.json`；`.mcp.json` 与 `mcp.json` 同时存在 → 报错，不合并。
- 默认 open 不启动；`res mcp.start` 手动启动；`res mcp.stop` / `mcp.restart`。
- 是否 ws start 后 lazy spawn（首次 list/call）TBD；idle 回收 TBD。
- 只支持 tools；resources/prompts TBD。
- MCP server 的 env/secret：只读节点本机环境；配置里允许 `${VAR}` 展开，不跨机传 secret。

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
      - name: win-box # 可选，仅提示/日志，不参与鉴权
        key: 'ed25519:<64 位小写十六进制公钥>' # weaved init 打印的完整公钥
```

- 实际宿主配置使用 Cordis patch 的 `config.trusted`，不是独立的 TOML 文件。
- 公钥和私钥的文本形式都是 `ed25519:` + 64 位小写十六进制（32 字节）；信任数组保存完整公钥，不是截断的指纹。
- nonce 与签名使用标准 padded base64；签名输入是原始字节 `nonce || utf8(node_id) || utf8(protocol_version)`，没有分隔符或长度前缀。

```mermaid
sequenceDiagram
  participant W as weaved
  participant S as sigil
  W->>S: hello{protocol_version,node_id,name,pubkey,os,arch,shells,capabilities}
  alt 公钥不在 trusted
    S-->>W: close 4001（日志打完整指纹）
  else 可信
    S-->>W: challenge{nonce}
    W->>S: auth{signature = sign(nonce || node_id || protocol_version)}
    S-->>W: welcome{node_id, protocol_version, heartbeat}
  end
```

- 私钥与 `node_id` 由 `weaved init` 生成，config 0600；重装 = 新密钥 = 新节点。
- 公钥不在数组 → 直接关闭；日志打出完整指纹，用户复制进配置即可（新增机器唯一的人工步骤）。
- 挑战签名只为证明持有私钥，成本一次往返。
- 同名保护：同一 `node_id` 再连 → 顶替旧连接（`4003`）；不同 `node_id` 却用已被在线节点占用的 `name` → 拒绝（`4007 name_conflict`），不静默改名。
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
- `seq` 每个 `(id, stream)` 单调递增；`job.output` 用 `from_seq` 续读。
- 文本流按 UTF-8，无法解码的字节替换并置 `lost: true`；二进制（`fs.readRange`、图片）走 base64。
- 每个 request 只有一个 `response`；`cancel` 之后必须补一条 `cancelled` 的 response，不能静默。
- `cancel.reason` 是自由文本，本切片 sigil 只发 `timeout` 与 `cancelled`；重复或未知 `id` 的 `cancel` 不产生额外 response，也不关连接。
- 事件是同一 request 的非终态分片：sigil 本地已结算（超时/取消/断线）后到达的 `event` 与 `response` 一律丢弃，不做第二次结算。
- 未知 `type` 或坏 JSON → `4006 bad_frame` 并关连接，不做恢复尝试。
- 每连接在飞 request 上限 64，超出回 `overloaded`；事件发送队列有上限，weaved 合并 stdout 分片而不是无限堆。
- 心跳用 WebSocket ping：sigil 每 20s 主动 ping，weaved 自动 pong；45s 无 pong 视为掉线，未完成 request 以 `node_offline` 失败。两个数值可配。
- weaved 遇到传输错误、异常断开或服务端关停（`4005`）时自动重连；backoff 从 1s 增至最多 30s，带 jitter，认证进入 ready 后重置。`4001` / `4002` / `4003` / `4006` / `4007` 是终止性关闭，退出进程；尤其 `4003` 不得重连抢回顶替者。任何 request 都不排队重放。
- 关闭码：`4001` 未认证、`4002` 版本不兼容、`4003` 被顶替、`4004` 过载、`4005` 服务端关停、`4006` 帧非法、`4007` 名字冲突。
- 断线：未完成 request 直接失败（`node_offline`），不排队重放；write/edit 自动重试一律不做。
- 当前 `protocol_version` 为字符串 `"0"`，只在 hello 出现；路径 `/sigil` 精确匹配。

### 8.4 weaved RPC 方法（v0）

```text
node.info  node.ping
fs.stat  fs.read  fs.readRange  fs.list  fs.write  fs.edit  fs.glob  fs.grep
shell.run  shell.start
job.list  job.get  job.output  job.kill
workspace.open  workspace.close  workspace.reload  workspace.status  workspace.list
mcp.list  mcp.start  mcp.stop  mcp.call
lsp.start  lsp.stop  lsp.request
# 后期：device.*
```

- 用 `workspace.*` 而不是 `ws.*`，避免与 WebSocket 混读；URI 里仍是 `ws`。
- v0 实现 fs / shell / workspace / MCP；`lsp.*` 与 `device.*` 按里程碑推进。

### 8.5 M1 RPC 形状（契约已冻结，M1c 已实现）

方法名与载荷形状定义在 `crates/sigil-protocol/src/rpc.rs`，TypeScript 接口由生成器产出，两侧共享同一批 fixtures。下面只写 `request.params` 与 `response.result` 的载荷，帧外形见 §8.3。`fs.stat` / `fs.read` / `fs.write` / `fs.edit` / `shell.run` 均已完成端到端实现；§8.4 的其余方法仍不能凭接口或方法名存在推断节点支持。

通用约束：

- 除下面标注的两处外，字段一律 snake_case。
- 请求里的 `path` 是目标机路径（M1 端到端用 `abs/` 形态）；结果里的 `path` 是 weaved 解析后的规范路径，不做反向 `res://` 映射。
- `version` 是不透明字符串，只用于前置条件回传；sigil 不解析、不比较、不排序。
- `deadline_ms` 是相对时长；sigil 到期即本地以 `timeout` 结算并发送一次 `cancel`，weaved 独立执行同一期限。
- 每个 request 只有一个终态帧；本地已结算后的 `event`/`response` 丢弃。
- `event.seq` 在 `(id, stream)` 内单调递增；`lost: true` 表示该流有被丢弃或无法解码的字节。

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

`shell.run`

```json
params { "shell": "bash", "command": "pnpm build",
         "workdir": "/home/dev/proj", "timeout_ms": 120000 }
result { "exit_code": 0, "stdout": "done\n", "stderr": "",
         "stdout_lost": false, "stderr_lost": false }
```

`shell` 是 `bash | pwsh`，且必须是 `hello.shells` 中 `available` 的项，否则 `shell_unavailable`；`workdir` 必填，不默认继承；`timeout_ms` 是命令自身预算；`exit_code` 为 `null` 时由 `signal` 说明结束信号；`*_lost` 表示该流有缓冲被丢弃。

路径与 workspace：M1 端到端只用 `abs/`；`ws/` 形态要求目标 workspace 已注册，`workspace.open` 仍在 M2，所以本切片不解析 `ws/`，也不假设节点上存在 workspace。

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

### 9.2 init

```sh
weaved init --sigil wss://dsh.example.com/sigil --name win-box
weaved init --config /etc/weaved/config.toml --sigil ... --name ...
```

- 生成 Ed25519 密钥对与 `node_id`，写入 config（0600）；私钥不出本机。
- 结束时打印完整公钥（`ed25519:` + 64 位小写十六进制），并给出可直接合并进 dsh Cordis patch 的 `config.trusted` YAML 项；`name` 仅作提示，可省略。
- 创建父目录；默认不覆盖，`--force` 覆盖——覆盖即换密钥，等于新节点。
- 不传 `--name` 用 hostname。
- `weaved status` 本地查看连接状态与自身指纹。

### 9.3 服务

- v0 文档给 systemd unit 模板；Windows 只给 `sc.exe` 示例，不做 `weaved service install`。
- 配置变更后需要重启（无 watch）。

### 9.4 部署文档

- `res://docs` 由插件内置，不依赖节点在线。
- v0 只做中文（`res://docs/zh/...`），英文后补；版本与 sigil 同版本，不单独加版本路径。
- 结构建议：

```text
res://docs/zh/deploy/linux
res://docs/zh/deploy/macos
res://docs/zh/deploy/windows
res://docs/zh/deploy/android
res://docs/zh/weaved/config
res://docs/zh/weaved/service
res://docs/zh/weaved/reverse-proxy
res://docs/zh/weaved/troubleshooting
...
```

- 面向 agent 的文档全部命令化；不要“点下一步”。
- 语言由路径决定，默认中文。

## 10. 错误模型（v0 冻结）

`code` 是稳定标识，永不复用；加码向后兼容，`message` 允许改、不允许被解析。

| 产生方 | code                  | 语义                                                                                           |
| ------ | --------------------- | ---------------------------------------------------------------------------------------------- |
| sigil  | `node_unknown`        | 名称/UUID 从未出现                                                                             |
| sigil  | `node_offline`        | 已知节点当前未连接                                                                             |
| sigil  | `node_degraded`       | 已连接但能力不完整                                                                             |
| sigil  | `unauthorized`        | 公钥不在信任数组，或签名不通过                                                                 |
| sigil  | `name_conflict`       | 不同 `node_id` 占用在线节点已用的 name                                                         |
| sigil  | `ws_unknown`          | workspace 不存在                                                                               |
| sigil  | `ws_name_taken`       | 同 node 下重名                                                                                 |
| sigil  | `ws_path_taken`       | 同一 path 已用别的 name 注册                                                                   |
| sigil  | `target_required`     | shell 缺 workdir                                                                               |
| sigil  | `scope_invalid`       | scope 语法非法（通配位置不对、`abs` 通配）                                                     |
| sigil  | `scope_too_broad`     | 展开超出机器数预算                                                                             |
| sigil  | `scope_empty`         | scope 匹配不到任何根                                                                           |
| sigil  | `timeout`             | 调用超时                                                                                       |
| sigil  | `cancelled`           | 客户端取消                                                                                     |
| sigil  | `version_mismatch`    | 协议版本不兼容                                                                                 |
| sigil  | `bad_frame`           | 帧非法                                                                                         |
| sigil  | `overloaded`          | 在飞请求超限                                                                                   |
| weaved | `ws_not_started`      | workspace 未 start                                                                             |
| weaved | `path_invalid`        | 路径非法/越界/不存在；`data.reason` 区分 `not_found`、`escapes_workspace`、`illegal_on_target` |
| weaved | `path_denied`         | 命中 `deny_roots`                                                                              |
| weaved | `precondition_failed` | 写入前置条件失败；`data.reason` 为 `already_exists` 或 `stale_version`                         |
| weaved | `edit_no_match`       | `old_string` 零命中                                                                            |
| weaved | `edit_ambiguous`      | 未指定 `replace_all` 时多处命中；`data.matches` 为命中数                                       |
| weaved | `shell_unavailable`   | 目标 node 未配置对应 shell；`data.available`                                                   |
| weaved | `lsp_unavailable`     | 无匹配 server 或二进制缺失                                                                     |
| weaved | `mcp_unavailable`     | server 未配置或启动失败                                                                        |
| weaved | `gone`                | job/workspace 等已随 weaved 重启消失                                                           |
| weaved | `upstream_error`      | 上游 MCP/LSP/命令自身错误；原始 errno 放 `data`                                                |

- `error.data` 只放结构化补充（可用 shell、limit、尝试过的路径等），模型只看分类后的 code。
- 分工：`node_*` 由 sigil 在路由前判；`ws_*` / `path_*` / 能力类由 weaved 判，sigil 不重复校验。

## 11. 状态与持久化

- v0 全内存：node 连接表、workspace 最近观测状态、MCP/LSP 状态、pending 请求，都不落盘。
- workspace 的真实生命周期在 weaved；sigil 只是缓存，重连后由 weaved 重新上报。
- 重启：pending 直接失败；job 一律 `gone`（weaved 重启即丢），不做跨进程续读。
- 信任数组来自 dsh 配置，不进数据库。
- 以后确实需要持久化再用 dsh storage domain，不引第三方存储。

## 12. 安全与审批

v0 的安全边界只做“机器身份”，不做人类在场验证。

- 入站认证：Ed25519 公钥必须在 dsh 配置的信任数组里，并通过 nonce 挑战（见 §8.2）。
- 执行审批：没有。模型对已信任节点的操作不弹审批、不二次确认。
- 传输：dsh 只提供 HTTP；至少 localhost/内网/VPN 或用户反代，不允许默认可公网明文。
- 配置写入口：dsh 不把自己注册成 node，也不向节点开放 SSH 入站；节点到 dsh 只需出站访问 `/sigil`。这样节点上的 agent 没有路径改 dsh 配置，信任数组只有用户能改。
- 预留缝隙：
  - 单一执行入口：所有模型执行都过 `res://` → sigil；
  - request 对象固定 `{node, ws, op, args_hash, agent}`；
  - 连接状态留 `pending`（见 §8.2），以后接审计/生物验证不改帧；
  - `authorize(request) -> allow` 钩子，v0 恒真。
- 明确保留的风险：被控制的节点可以 ssh 到未知机器并部署 weaved，它连不上是因为公钥不在数组；用户若手工把该公钥加进数组，等于把那台机器交给 agent 支配。
- 后续方向：审计门禁（连上但不下发指令）、TOTP/WebAuthn/YubiKey、append-only 审计、高危操作人类 presence。
- weaved 侧 v0 不做 allowlist/destructive 策略；配置里留 `deny_roots`（默认空）与策略字段位。

## 13. 里程碑（建议）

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

| 主题       | 结论                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------- |
| 实现路线   | 替换 dsh 的工具实现，不替换 `ctx.fs`/`ctx.shell`/`ctx.jobs` 能力后端                          |
| 本机执行   | 模型侧 fs/shell/skill/MCP 一律不走本机；禁哪些 dsh 内置行到对应里程碑再看                     |
| 文件工具   | dsh 原生 args；路径尾段不转义、不归一化；行区间按“字面文件优先”判                             |
| shell      | `workdir` 必填；fresh shell；基础 env 六项；macOS 默认 `/bin/bash`                            |
| 搜索       | scope 用名字 glob（node/ws 两段）；`maxMachines` + `fraction` 双上限，超限报错；`mode: count` |
| `res` 工具 | 单工具 + `action` 判别联合                                                                    |
| MCP        | 只走 `res call` 两跳，不注册原生 `mcp__*` 工具；`.mcp.json` 冲突报错                          |
| 认证       | 公钥信任数组 + nonce 挑战；无人类在场环节                                                     |
| 帧与错误码 | 八种帧、关闭码、错误码表冻结                                                                  |
| 连接       | 同 `node_id` 顶替、名字冲突拒绝、心跳 20/45s、在飞 64                                         |
| 路径       | `abs/` 三形态（posix / 盘符 / UNC）；`\\?\` 不支持；`..` 按 form 处理                         |
| 状态       | v0 全内存；job 随 weaved 重启销毁                                                             |
| 文档       | `res://docs` 内置；v0 只做中文                                                                |
| 命名       | URI 用 `name`，`node_id` 只在 meta；撞名报错不静默 `_2`                                       |

### 14.2 未决

1. weaved 侧策略：`deny_roots` 之外要不要 allowlist / destructive 判定，与审计门禁一起做。
2. 人工/生物审计的形状：`pending` 状态怎么被放行。
3. LSP：多 server 的 primary 判据、诊断同步/异步、shell 改文件是否重扫、`.lsp.json` 字段映射。
4. MCP：懒 spawn 时机、idle 回收、resources/prompts、`res call` 的参数与结果编码。
5. 多 agent 共用 workspace 时 LSP/MCP 共享还是每 agent 一套。
6. `read_image`、`run_code`/PTC 是否进 v0。
7. 每 agent 的并发配额与公平性。
8. 首个节点怎么装（人类安装 vs 通过已有节点部署）。
9. `res://docs` 何时补英文。
10. 资源变更通知的 followup 策略；`.agents` skills/commands 的具体结构。

## 15. 术语速查

- **node**：一台执行机器。
- **workspace**：node 上的一个项目目录，承载 LSP/MCP 生命周期；显式 open。
- **sigil**：dsh 侧汇聚层/插件；网络路径 `/sigil`。
- **weaved**：节点代理。
- **`res://`**：模型可见资源命名空间。
- **`res://fs`**：文件路径命名空间。
- **`res://docs`**：内置部署/使用文档。
