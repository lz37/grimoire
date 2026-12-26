# End-to-end harness

Exercise actual dsh profiles, installed tools, weaved nodes and the relevant service processes.
Script the model for offline coverage, not the code path under test. Keep grading and performance
comparisons in [benchmark](../benchmark/AGENTS.md).

Keep process scenarios independent of product imports. The typed checks in `src/semantic/`
are the exception: use only the public Arcanist and Sigil entry points. Declare these build
prerequisites as workspace dev dependencies so a clean typecheck waits for their declarations.

## Select the test that proves the claim

- Use `pnpm --filter e2e typecheck` or the affected offline harness unit tests for helper changes.
- Use `pnpm --filter e2e e2e:mode s1-fs-cycle` for a scripted tool scenario. Inspect actual
  provider requests for tool exposure, including delegated requests when testing child Agents.
- Use `pnpm --filter e2e e2e:net command-bridge script-handoff` for real service traffic and
  shell script reuse. Correlate the observed requests with the intended workspace and Agent.
- Use `pnpm --filter e2e e2e:recovery` for host restarts with a surviving node.
- `pnpm e2e:full` uses a live gateway. Obtain explicit approval first. A headless run does not
  prove Web preset isolation. See the [suite and case list](README.md).

## Isolation and evidence

The harness runs `.ts` source, but the plugin and daemon are built artifacts.
[Rebuild both](../docs/development/testing.md#cross-process-changes) before integration checks.
Do not overlap suites that share ports. Use [harness paths](src/harness/context.ts) and a disposable
`DSH_HOME`, node state and profile rather than a personal installation.

Keep evidence outside the temporary execution root. Network cases write under
`e2e/.artifacts/mode/<run>/net/` by default. Never commit credentials, raw requests or transcripts.
A completed SDK turn alone is not proof that a tool succeeded or reached the intended server.
