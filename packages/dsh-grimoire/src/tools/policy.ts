/**
 * Temporary policy for dsh built-ins while Grimoire's remote surface is completed.
 *
 * This is deliberately not a global allowlist. Only names listed here are managed;
 * tools owned by other plugins retain their normal dsh resolution and execution.
 * Every `disabled` entry records why it is unavailable and the observable work that
 * unlocks `inherit` or `replace`. No entry is intended to be disabled permanently.
 */
export const BUILT_IN_TOOL_POLICY = {
  // A complete remote implementation exists and is tested against the node RPC.
  read: { mode: 'replace' },
  write: { mode: 'replace' },
  edit: { mode: 'replace' },
  glob: { mode: 'replace' },
  grep: { mode: 'replace' },
  bash: { mode: 'replace' },
  pwsh: { mode: 'replace' },
  lsp: { mode: 'replace' },

  // Mutable cwd would bypass explicit per-call res://fs workdir selection.
  working_directory: {
    mode: 'disabled',
    reason: 'Hidden host cwd state has no remote equivalent.',
    unlock: ['Define and implement explicit res://fs working-directory state.'],
  },
  // The plain-text read contract cannot safely stand in for image decoding.
  read_image: {
    mode: 'disabled',
    reason: 'No remote image bytes, media type, or decode contract exists.',
    unlock: ['Implement node image reads with bounded bytes and media metadata.'],
  },
  // weaved owns jobs today; no dsh job lifecycle or stable job-id mapping exists.
  job_output: {
    mode: 'disabled',
    reason: 'Host job ids do not identify weaved-owned remote jobs.',
    unlock: ['Implement the remote job lifecycle and output retrieval.'],
  },
  job_list: {
    mode: 'disabled',
    reason: 'Host job ids do not identify weaved-owned remote jobs.',
    unlock: ['Implement the remote job lifecycle and per-node listing.'],
  },
  job_kill: {
    mode: 'disabled',
    reason: 'Host cancellation cannot select or clean up a weaved process group.',
    unlock: ['Implement remote cancellation and process-group cleanup.'],
  },
  // Host skills and .agents auto-injection would read the dsh machine, not a node.
  skill: {
    mode: 'disabled',
    reason: 'The host skill loader resolves files and injection state locally.',
    unlock: ['Define node-scoped skill discovery and remote auto-injection.'],
  },
  workflow: {
    mode: 'disabled',
    reason: 'Host workflow execution has no explicit node or remote lifecycle.',
    unlock: ['Implement node-addressed workflow execution and cleanup.'],
  },
  schedule_create: {
    mode: 'disabled',
    reason: 'Host schedules would create local execution state without a node owner.',
    unlock: ['Define durable node ownership and remote scheduled execution.'],
  },
  schedule_list: {
    mode: 'disabled',
    reason: 'Host schedules have no node ownership or remote identity.',
    unlock: ['Define durable node ownership and remote schedule queries.'],
  },
  schedule_update: {
    mode: 'disabled',
    reason: 'Host schedules have no node ownership or remote identity.',
    unlock: ['Define durable node ownership and remote schedule mutation.'],
  },
  schedule_delete: {
    mode: 'disabled',
    reason: 'Host schedules have no node ownership or remote identity.',
    unlock: ['Define durable node ownership and remote schedule deletion.'],
  },
  // Optional dsh surface; mask it when composed rather than requiring its package.
  str_replace_editor: {
    mode: 'disabled',
    reason: 'The separate host editor is not the observation-safe Grimoire edit tool.',
    unlock: ['Remove it upstream or provide the same remote observation contract.'],
  },

  /**
   * Special case: never pass run_code to restrict. While visible it is presented
   * as native so dsh keeps it out of PTC; a native declaration is retained across
   * plugin unload to make hot reload idempotent. Unlock by either proving that the
   * local PTC has no host ambient access, or by implementing weaved code.run.
   */
  run_code: {
    mode: 'disabled',
    reason: 'dsh PTC can execute with host ambient authority rather than on a node.',
    unlock: [
      'Prove and acceptance-test an isolated local PTC, then inherit it.',
      'Implement bounded remote code.run with explicit workdir, then replace it.',
    ],
  },

  // Non-execution and user-interaction surfaces do not need node redirection.
  web_search: { mode: 'inherit' },
  web_fetch: { mode: 'inherit' },
  todo: { mode: 'inherit' },
  goal: { mode: 'inherit' },
  subagent: { mode: 'inherit' },
  fork: { mode: 'inherit' },
  ask_user: { mode: 'inherit' },
  present: { mode: 'inherit' },
} as const

export type BuiltInToolName = keyof typeof BUILT_IN_TOOL_POLICY

/** Names masked before Grimoire registrations; run_code uses presentAs instead. */
export const MASKED_TOOL_NAMES: readonly BuiltInToolName[] = Object.entries(BUILT_IN_TOOL_POLICY)
  .filter(([name, policy]) => policy.mode !== 'inherit' && name !== 'run_code')
  .map(([name]) => name as BuiltInToolName)
