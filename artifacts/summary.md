# 结果通道验收摘要（2026-11-10）

## 真实模型全量 E2E

- 命令：`node e2e/full.mjs`
- 模型：LiteLLM `deepseek-v4.1-flash`（`anthropic-messages`，baseURL 取 `LITELLM_BASE_URL`，key 取 `LITELLM_API_KEY`，未读任何密钥文件）
- 结果：14/14 检查 PASS，dsh exit 0（2026-11-10 末次运行，含 mcp 预算切片）
- 模型实际调用的工具：node, workspace, anchor, read, write, edit, glob, grep, shell, mcp, result, job, global
- 日志：`e2e/artifacts/2026-11-10T15-44-01-358Z/{summary.txt,dsh.stdout.log,weaved.log}`
- 摘要副本：`artifacts/full-e2e-summary.txt`

## 静态 E2E

- 命令：`node e2e/mode/run.mjs`
- 覆盖：`s0-standard`、`s1-fs-cycle`、`s2-anchor-replace`、`s3-read-shapes`、`s4-global`、`s5-mcp`、`s6-lsp`、`s7-shell-job`、`s8-errors`、`s9-protocol-version`、`s10-image`、`s11-stream`
- 状态见各 scenario 的 PASS 行与 `e2e/mode/artifacts/<run>/`。

## 门禁

- `pnpm check`
- `pnpm test`（arcanist / sigil / dsh-grimoire）
- `cargo fmt --check`、`cargo clippy -p weaved -p sigil-protocol --all-targets -- -D warnings`、`cargo test -p weaved -p sigil-protocol`
