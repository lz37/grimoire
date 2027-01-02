# Benchmark harness

Own task fixtures, isolated workspaces, independent graders, review feedback and reports. Reuse
[the E2E harness](../e2e/AGENTS.md) for transport. Keep product fixes out of the grader.

## Choose the comparison

- `pnpm benchmark impact` compares a frozen baseline with the working build, offline. Use either
  `BENCH_REV` or a prebuilt `BENCH_BEFORE`, never both. The baseline cannot be the working tree.
- `pnpm benchmark cli --entry=paired` compares direct calls with the command bridge on one build.
  For `drift` and `impact`, the paired alternative is Code Mode. Unset baseline overrides and
  omit `--calls`. Paired entry is offline only.
- `pnpm benchmark:live impact` compares revisions with paid inference. Require explicit approval;
  keep `LITELLM_BASE_URL` and `LITELLM_API_KEY` out of offline runs and child environments.
- `pnpm benchmark memory` runs the same-build memory contrast over isolated fixtures. Offline
  arms run without real credentials, a real service or model inference: `off`, `text` (local plain
  text provider), `hindsight-contract` (loopback Hindsight contract fixture), `hindsight-fault`
  (loopback 503 proving explicit failure without a local fallback) and `hindsight-durable` (closed
  loopback endpoint with the host queue proving a pending durable receipt without a local copy).
  `hindsight-contract` is loopback contract evidence only, never an intelligent result; the
  `hindsight-real` arm requires explicit loopback `--hindsight`/`--bank` and readiness/retrieval
  polling, and sets `memory.provider: 'hindsight'` with the explicit loopback endpoint and Bank.
  Memory calls use LegendLore v1 target sets. Per-sample synthetic Git remotes exercise automatic
  project identity, including HTTPS/SSH aliases in `migration`. External arms never read a local
  copy; the contract fixture checks v1 tags and observation scopes without running extraction.
  Live memory runs surface independent dsh tasks (scripted seed/probe/readback sessions are
  excluded) and enforce a per-invocation `--task-limit` guard (default 10). This guard is not
  authorization. Account separately for retries and any shared E2E and benchmark allowance.

Check `pnpm benchmark --help` and [the entry script](scripts/compare.sh) for current prerequisites,
limits and options. Build the [host and node](../docs/development/testing.md#cross-process-changes)
first. Preserve the isolated lab's network and file boundaries, including protected grader inputs.
Memory benchmark evidence stays under `e2e/.artifacts/benchmark/<memory-run>/`; never commit its
transcripts, and distinguish scripted calibration from autonomous model adoption.

## Interpret evidence

Freeze the independent solve verdict before review. Keep failed and incomplete attempts visible.
Distinguish provider intent, SDK delivery, dispatch and server arrival. A correct file alone cannot
prove the selected route. Do not present scripted calibration as autonomous model behavior.

Read `report.txt` and `summary.json` under `e2e/.artifacts/benchmark/<run>/` first. Private
transcripts may contain tool inputs and results; never publish them or use them as a grading input.
Use [rescore](src/rescore.ts) for offline analysis, not to replace recorded scores. Check harness
changes with `pnpm --filter benchmark typecheck` and the affected tests under [src](src/).
