# e2e

Version-controlled end-to-end harness for Grimoire. Two suites, one package:

- `src/bin/mode.ts` — the static suite: a real `dsh` headless profile, one or two
  real `weaved` nodes, real plugin load, WebSocket handshake, MCP/LSP child
  processes, shell/job, and the attachment store. The model is a loopback
  OpenAI-completions stub that emits literal tool calls, so every turn is exact.
- `src/bin/full.ts` — the real-model suite: the same stack against a LiteLLM
  gateway model, with a checklist prompt and assertions about the tools the model
  actually reached.

Nothing below the model is faked in either suite.

## TypeScript, no build

The harness runs as TypeScript through Node's native type stripping: there is no
`lib/` and no build step, so a scenario can never pass against a stale artifact.

```bash
pnpm --filter e2e typecheck     # tsc -p tsconfig.json, no emit
```

Constraints that come with it: relative imports carry `.ts`, only erasable
syntax is used (`erasableSyntaxOnly`), and JSON boundaries are narrowed by hand.

## Run

Build the packages and `weaved` first:

```bash
pnpm -r build
cargo build -p weaved
```

Then run every mode scenario, or name specific ones:

```bash
pnpm e2e
pnpm --filter e2e e2e:mode s1-fs-cycle s10-image
```

The real-model suite needs the gateway in the environment:

```bash
LITELLM_BASE_URL=... LITELLM_API_KEY=... pnpm e2e:full
```

| Variable              | Default                            |
| --------------------- | ---------------------------------- |
| `DSH_BIN`             | `dsh` on `PATH`                    |
| `WEAVED_BIN`          | `target/debug/weaved`              |
| `GRIMOIRE_E2E_RUN_ID` | UTC timestamp                      |
| `GRIMOIRE_E2E_OUT`    | `e2e/.artifacts/<suite>/<run-id>/` |
| `GRIMOIRE_E2E_MODEL`  | `deepseek-v4.1-flash` (full only)  |
| `GRIMOIRE_E2E_PORT`   | `43841` (full only)                |
| `E2E_BASH`, `E2E_SH`  | `/bin/bash`, `/bin/sh` (mode only) |

The harness creates a fresh `DSH_HOME`, node state, and profile under
`/tmp/grimoire-<suite>-e2e-*`. It writes logs, `tool-calls.jsonl`, and
`summary.json` under `e2e/.artifacts/<suite>/<run-id>/`; that directory is
gitignored.

## Layout

| Path           | Owns                                                              |
| -------------- | ----------------------------------------------------------------- |
| `src/harness/` | repository paths, child processes, ports, waits, profiles, events |
| `src/servers/` | the child processes dsh spawns: stub provider, MCP, LSP, probe    |
| `src/mode/`    | `config`, `fixtures`, `patch`, `scenarios/`, `runner`, `main`     |
| `src/full/`    | `config`, `checks`, `runner`                                      |
| `fixtures/`    | `presets.yml` (headless single-mode), `preset-grimoire.yml` (Web) |

`src/harness/context.ts` is the only module that derives a path from
`import.meta.dirname`; everything else asks it for `PACKAGE_ROOT` or
`REPO_ROOT`, so moving a file never reinterprets a fixture or the plugin link.

## Baseline

Measured on commit `aa5394d`'s suite shape, dsh `0.2.1-rc.2`, weaved `0.0.0`;
the original single-file harness and this package print byte-identical `PASS`
lines.

```text
PASS s0-standard (6 checks)
PASS s1-fs-cycle (11 checks)
PASS s2-anchor-replace (9 checks)
PASS s3-read-shapes (8 checks)
PASS s4-global (11 checks)
PASS s5-mcp (14 checks)
PASS s6-lsp (9 checks)
PASS s7-shell-job (7 checks)
PASS s11-stream (5 checks)
PASS s8-errors (6 checks)
PASS s9-protocol-version (4 checks)
PASS s10-image (4 checks)
PASS s12-wait (11 checks)
```

`s0-standard` boots a no-plugin `standard` profile and proves the native local
`read` surface, the absence of `node`/`workspace`/`anchor`, and the absence of
the `grimoire-workflow` prompt section. The remaining scenarios prove the
field-tool path itself.

The mode suite uses a dedicated single-mode headless profile
(`fixtures/presets.yml` mounts `dsh-grimoire/mode` with `preset: "*"`), because
dsh headless creates Agents without a session preset header. The real Web preset
composition is `fixtures/preset-grimoire.yml` (default `standard`, grimoire
selectable); its isolation is exercised by the real-model run, not this headless
harness.
