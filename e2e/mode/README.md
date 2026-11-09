# e2e/mode

Version-controlled static E2E for the Grimoire field tools and the mode migration.

This harness is derived from the former `.dsh-dev/e2e/field` scratch directory. It
runs the whole stack without a real model:

- a real `dsh` headless profile;
- a real `weaved` node process (two for the error scenarios);
- a real plugin load, WebSocket handshake, MCP/LSP child process, shell/job, and
  attachment store;
- a loopback OpenAI-completions stub that emits literal tool calls.

Nothing below the model is faked.

## Run

Build the packages and `weaved` first:

```bash
pnpm -r build
cargo build -p weaved
```

Then run every scenario, or name specific ones:

```bash
node e2e/mode/run.mjs
node e2e/mode/run.mjs s1-fs-cycle s10-image
```

Overrides:

| Variable              | Default               |
| --------------------- | --------------------- |
| `DSH_BIN`             | `dsh` on `PATH`       |
| `WEAVED_BIN`          | `target/debug/weaved` |
| `GRIMOIRE_E2E_RUN_ID` | UTC timestamp         |

The harness creates a fresh `DSH_HOME`, node state, and profile under
`/tmp/grimoire-mode-e2e-*`. It writes logs and `summary.json` under
`e2e/mode/artifacts/<run-id>/`; that directory is gitignored.

The field scenarios use a dedicated single-mode headless profile
(`presets.yml` mounts `dsh-grimoire/mode` with `preset: "*"`), because dsh
headless creates Agents without a session preset header. The real Web preset
composition is `preset-grimoire.yml` (default `standard`, grimoire selectable);
its isolation is exercised by the M6 real-model experiment, not by this headless
harness.

## Baseline

M0 baseline commit `aa5394d`, dsh `0.2.1-rc.2`, weaved `0.0.0`:

```text
PASS s0-standard (6 checks)
PASS s1-fs-cycle (11 checks)
PASS s2-anchor-replace (9 checks)
PASS s3-read-shapes (6 checks)
PASS s4-global (11 checks)
PASS s5-mcp (10 checks)
PASS s6-lsp (9 checks)
PASS s7-shell-job (7 checks)
PASS s8-errors (6 checks)
PASS s9-protocol-version (4 checks)
PASS s10-image (4 checks)
```

`s0-standard` boots a no-plugin `standard` profile and proves the native local
`read` surface, the absence of `node`/`workspace`/`anchor`, and the absence of
the `grimoire-workflow` prompt section. The remaining scenarios prove the
pre-migration field-tool path. The headless harness does not run the Web preset
isolation matrix (`s-mode-*`); that requires a Web profile and is exercised by
the M6 real-model experiment. This harness does not claim those checks.
