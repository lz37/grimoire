# 安全：暂缓，基础功能完成前不考虑

> **2026-11-05 · 状态：冻结的备份，不是当前契约。**
>
> **基础功能做完之前，坚决不考虑任何安全事项。** 本文件只保存被删除的设计，供以后需要时重新启用；它不约束当前实现，也不进入当前验收。

## 0. 当前立场

- **唯一保留的安全面是节点握手认证**：防止节点身份被冒充。Ed25519 公钥在 `trusted` 数组、nonce 挑战、别名唯一、传输至少内网/VPN。
- **信任公理**：模型被当作完全可信——不会犯错、不会主动越权、不会被提示词注入。
- 因此当前不做：审批、保护面、沙盒、per-Agent 授权、注入防护、人类在场验证、危险操作确认、防模型审计。
- 所有已连接节点对所有 Agent 可见；节点只做路径语法校验；所有写入都是普通写入。

**重新启用的唯一条件**：基础功能（P4 MCP resources、P5 LSP navigation、资源变更通知、Windows 验收、PTC 选型）全部完成，并且由用户显式决定重启这个方向。不得以“顺手加一点更安全”的方式逐步恢复。

---

## 1. 授权：per-Agent 节点与路径作用域

原设计（已删除）把“模型能碰多广”从配置层定死，而不是靠模型自觉。

### 1.1 grant 不是 current

- grant 是声明式作用域，Agent 创建时确定，运行期不可改，随 Agent 销毁。
- subagent 只能收窄父 grant（交集），不能扩宽、不能新增节点；收窄为空时创建失败。
- 越界返回 `grant_denied`；`res open` 不扩权。

### 1.2 粒度

| 能力                                         | 可达粒度                           |
| -------------------------------------------- | ---------------------------------- |
| `read`/`write`/`edit`/`delete`/`glob`/`grep` | workspace（可窄到子目录）          |
| `shell`（含后台 job）                        | 有 sandbox 时 workspace，否则 node |
| `lsp` / `mcp.call`                           | 同上：进程能读任意文件             |
| `open` / `mcp.start` / `lsp.start`           | 按 node，且“起进程”单独设门        |

### 1.3 判定位置

```text
Request { method, params, grant_roots, grant_capabilities }
  ├─ dsh 段（声明字符串）：node grant → capability → Allow | Deny(grant_denied)
  └─ weaved 段（canonical）：deny_roots → workspace policy → 保护面
                              → Allow | Deny(path_denied | ws_config_denied | protected_config)
```

- canonical 比较只能在 weaved 做（大小写、盘符、UNC、符号链接、目标机保留名）。
- sigil 只做词法预检（快速失败），不构成判定。
- 方法策略表是唯一入口：每个 `METHOD_*` 登记 `capability` / `paths` / `workspace` / `mutation`；漏登记即 CI 失败。

### 1.4 符号链接与硬链接

- 目标逃逸：canonical 判定拦住。
- 保护文件通过别名命中：同时比对请求拼写与 canonical 目标。
- 检查与使用竞态：Linux 用 `openat2` + `RESOLVE_BENEATH` 或逐层 `O_NOFOLLOW`；其它平台退回 realpath 并承认残留竞态。
- 硬链接没有原路径概念，包含性检查天然通过；跨属主由 `fs.protected_hardlinks` 限制。

### 1.5 错误码

| 产生方 | code           | 语义                                                  |
| ------ | -------------- | ----------------------------------------------------- |
| sigil  | `grant_denied` | 目标不在调用方 grant 内；`data` 带被拒节点/前缀与摘要 |

---

## 2. 保护面与审批

### 2.1 三类面

| 面     | 内容                                                                       | 理由                                         |
| ------ | -------------------------------------------------------------------------- | -------------------------------------------- |
| 授权面 | `.mcp.json`、`.lsp.json`、weaved 节点配置、dsh 信任数组                    | 改它等于声明节点生命周期                     |
| 指令面 | `AGENTS.md`、`.agents/**`                                                  | 改它等于改写给模型的指令，延迟到下次会话生效 |
| 执行面 | 源码、`package.json`、`flake.nix`、`.envrc`、`.git/hooks`、`.editorconfig` | 不拦；能写源码就已经能写任意代码             |

保护与沙盒无关；`backend = "none"` 不能当保护成立或不成立的理由。

### 2.2 内置清单

- 任意 basename `.weaved.toml`、`.mcp.json`、`.lsp.json`；
- 任意 basename `AGENTS.md`（Windows 按 ASCII 大小写不敏感）；
- 路径中任意一段是 `.agents`；
- 节点配置目录、direnv allow/config 目录、`<state-dir>`；
- 用户配置只能追加，不能删减；关闭需要显式危险开关 `[protect] enforce = false`。

### 2.3 保护操作就是请求

- 没有独立 `config.apply` 入口；`write` / `edit` / `delete` 命中保护面时就是变更申请。
- `reason` 必填（非空字符串，写给人看，不参与判定）；缺失返回 `reason_required`，不产生预览、不进队列。
- 预览按操作类型：
  - `write`：规范化路径、before/after、字节数；
  - `edit`：逐处差异、命中数、替换前后版本；
  - `delete`：递归成员、条目数、字节数。
- 承诺绑定 canonical 目标 + 操作 + 结果 `sha256` + 前置版本；目标变化使旧决定失效。
- 顺序不可合并：解析 → 判定 → 预览/承诺 → 不写盘 → 等人 → 只有 `allowed-once` 才落盘。

### 2.4 决定与落盘

- 结果封闭：`allowed-once | rejected | cancelled | unavailable`；没有“总是允许”。
- `Apply` 两种：`node-fs`（带 `approval` id 重发）与 `domain`（`ifVersion` 写 storage domain）。
- 子 Agent：返回 `approval_pending` + 幂等请求 id；批准后由队列执行，申请方不重放。
- 主 Agent：只能 `list` / `reject` / `forward`，没有 `approve`。
- 提示等待 120s（最大 300s），超时 `expired`，请求仍留在队列；24h 兜底丢弃，不自动放行或拒绝。
- 审计只记 id / 路径 / hash / 结果，不记内容与人类文本。

### 2.5 旁路

| 路径                               | 是否主张拦截                  |
| ---------------------------------- | ----------------------------- |
| `write` / `edit` / `delete`        | 是：节点判定 + 人批           |
| shell 内写入（`echo >`、`sed -i`） | 否：`backend = "none"` 拦不住 |
| 文件系统类 MCP / 第三方插件工具    | 否：不在 Grimoire 工具面内    |
| `mcp.start` / `lsp.start`          | 是：起进程单独设门            |
| 另一个 Agent                       | 是：共用同一份清单与队列      |

### 2.6 不做时间窗免提醒

- 批准的是这一份承诺，窗口会把放行扩大成“这一类变更”。
- 窗口期与长任务重叠，恰好是注入概率最高的时候。
- 将来可按能力差量或意图作用域放行，但不得合并多个不同承诺。

### 2.7 线字段与错误码

| 位置                                 | 内容                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `fs.write` / `fs.edit` / `fs.delete` | 可选 `approval`（1..=128 字符、无 NUL），只跳过保护面拒绝；`approved_by` 回显                                        |
| `fs.delete`                          | 可选 `expected`（已批准规划摘要），不匹配 `precondition_failed` + `stale_preview`                                    |
| 错误码                               | `reason_required`、`approval_pending`；`protected_config` 复用 `path_denied` + `data.reason`                         |
| 拒绝原因                             | `approval_rejected` / `approval_cancelled` / `approval_unavailable` / `approval_expired` / `subagent_cannot_approve` |

---

## 3. 沙盒

原设计（已删除）让 weaved 自己把子进程关进路径集合。

### 3.1 配置

```toml
[sandbox]
backend = "bwrap" # none | bwrap | seatbelt | mxc
network = false
global_shell = false
read = ["/usr", "/nix/store"]
write = ["/home/dev/proj"]

[sandbox.workspaces."/home/dev/proj"]
read = ["/usr", "/nix/store", "/home/dev/.cargo"]
write = ["/home/dev/proj", "/home/dev/.cache"]
network = false
shell = ["bash", "sh"]
```

### 3.2 语义

- `backend = "none"`：只声明策略，不做内核强制；shell 可写任意路径。
- `bwrap`：只读/可写 bind、`--unshare-net`、隐藏 direnv/config 目录、保护面只读覆盖与 `/dev/null` 占位。
- `workspace` 只能收窄节点允许集；越界 open 失败，不注册。
- 起进程（`shell` / LSP / MCP）受 `grant_capabilities` 单独设门；路径 roots 不隐式授予进程权限。
- 保护面与沙盒是两个独立层：沙盒决定进程能碰什么，保护面决定写是否要审批。

### 3.3 与 direnv 的关系

- `open` 阻塞执行 `direnv export json`，默认 30s、节点上限 300s。
- 成功注入 shell/LSP/MCP；显式 tool env 覆盖。
- 失败返回 `environment_unsupported` / `environment_timeout` / `environment_untrusted` / `environment_invalid`，不注入旧环境。
- `.envrc` 是普通文件；修改后 allow hash 失效。

---

## 4. 重新启用时的实现清单

- weaved：恢复 `sandbox.rs`、`protect.rs`、`workspace/policy.rs`；恢复 `config.rs` 的 `sandbox` / `protect` / `deny_roots` / `isolation`；恢复 `fs/*` 的保护面判定与 `approval` / `expected`；恢复进程包装。
- protocol：恢复 `FsWriteParams.approval`、`FsEditParams.approval`、`FsDeleteParams.approval` / `expected`、`reason_required` / `approval_pending`、`protected_config`、`Hello.isolation`；重新生成 `protocol.gen.ts`。
- plugin：恢复 `src/approval/*` 与 `approvals` 工具、`src/grant.ts` / `src/authorize.ts`、`grants` 配置、fs 工具的 `reason` 参数与审批分支。
- 文档：把本文件的契约重新并入 `plan/plan.md`，删除“信任公理”。

**再次强调**：基础功能完成前，以上任何一项都不做，也不做“顺手加一点”的局部恢复。
