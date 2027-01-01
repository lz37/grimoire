/**
 * Policy for dsh built-ins under Grimoire's remote surface.
 *
 * This is deliberately not a global allowlist. Only names listed here are
 * managed; tools owned by other plugins retain their normal dsh resolution and
 * execution.
 *
 * Three managed modes exist:
 *
 * - `replace` — a complete remote implementation is registered in every agent
 *   scope, and the inherited tool is masked so it can never run here;
 * - `disabled` — temporarily unavailable, with the observable work that unlocks
 *   `inherit` or `replace` recorded beside it;
 * - `excluded` — permanently outside this surface: the tool's contract is bound
 *   to host-local state a node cannot own, so it records a `reason` for
 *   developers but no `unlock`. Excluded names are masked exactly like disabled
 *   ones, and the absence of `unlock` is the difference: nothing will reopen
 *   them.
 *
 * Nothing here is an allowlist of arbitrary tools, and no entry is a runtime
 * switch: the table is a composition decision, not model-facing configuration.
 */
export const BUILT_IN_TOOL_POLICY = {
  // A complete remote implementation exists and is tested against the node RPC.
  read: { mode: 'replace' },
  write: { mode: 'replace' },
  edit: { mode: 'replace' },
  glob: { mode: 'replace' },
  grep: { mode: 'replace' },
  lsp: { mode: 'replace' },
  // Read images explicitly with `read ...:img`; keep the host image tool masked.
  read_image: {
    mode: 'excluded',
    reason:
      'Remote images are read through the explicit `read ...:img` selector; the host read_image tool has separate local attachment semantics.',
  },
  apply_patch: { mode: 'replace' },
  cordis_inspect: {
    mode: 'excluded',
    reason: 'Runtime inspection addresses the controlling Host or its Client, not a node.',
  },
  document_render: {
    mode: 'excluded',
    reason: 'Rendering opens a document in the host workspace.',
  },
  document_convert: {
    mode: 'excluded',
    reason: 'Conversion reads and publishes files on the host.',
  },
  document_recalculate: {
    mode: 'excluded',
    reason: 'Recalculation uses a spreadsheet from the host workspace.',
  },
  // The node owns background jobs for its whole process, shared by every agent.
  job_output: { mode: 'replace' },
  job_list: { mode: 'replace' },
  job_kill: { mode: 'replace' },

  /**
   * Excluded, not disabled: command execution lives in Grimoire's own `shell`
   * tool, which is one model-facing name with the family as an argument and the
   * node choosing that family from its own OS. The two host names cannot be
   * redirected at all — a host `bash` or `pwsh` runs a process on this machine,
   * which is exactly the local fallback the remote surface exists to remove —
   * so there is no unlock. `shell` itself is a Grimoire registration, not a dsh
   * built-in, and therefore has no row in this table.
   */
  bash: {
    mode: 'excluded',
    reason:
      'A host bash executes on this machine; the remote `shell` tool owns command execution and lets the node resolve the family.',
  },
  pwsh: {
    mode: 'excluded',
    reason:
      'A host pwsh executes on this machine; the remote `shell` tool owns command execution and lets the node resolve the family.',
  },
  /**
   * Excluded, not disabled: a current directory is per-session mutable state
   * that only a host can own, and every remote call selects its workdir
   * explicitly instead. There is no unlock because there is no remote semantics
   * to define.
   */
  working_directory: {
    mode: 'excluded',
    reason:
      'A current directory is per-session mutable host state; every remote call selects its workdir explicitly instead.',
  },
  /**
   * Excluded, not disabled: the separate host editor is a second editor with its
   * own observation and path semantics, not a shape the remote `edit` can stand
   * in for. The remote `edit` is this surface's editor.
   */
  str_replace_editor: {
    mode: 'excluded',
    reason:
      'The separate host editor is a second editor with its own observation and path semantics, not a shape the remote edit can stand in for.',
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
  schedule_view: {
    mode: 'disabled',
    reason: 'Host schedule details are not scoped to a node.',
    unlock: ['Define durable node ownership and remote schedule queries.'],
  },
  schedule_edit: {
    mode: 'disabled',
    reason: 'Editing or deleting a host schedule mutates state outside the node.',
    unlock: ['Define durable node ownership and remote schedule mutation.'],
  },

  /**
   * Special case: never pass run_code to restrict, and never mask it. dsh
   * reserves the name for the PTC registry's generated transport, which refuses
   * registration and restriction outright; Grimoire selects the native
   * registry in each mode Agent, so it never produces the name. The row is
   * composition documentation only. Unlock by either proving that the local PTC
   * has no host ambient access, or by implementing weaved code.run.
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
  /**
   * Replaced: Grimoire's wrapper starts the same `spawn` provider, but the child
   * gets an explicit closed target policy derived from its parent, and this host
   * owns the one completion message. The built-in delegating with the parent's
   * ambient surface is exactly the fallback the remote surface removes.
   */
  subagent: { mode: 'replace' },
  subagent_fork: { mode: 'replace' },
  fork: { mode: 'excluded', reason: 'History sharing requires the managed delegation policy.' },
  ask_user: { mode: 'inherit' },
  present: { mode: 'replace' },
} as const

export type BuiltInToolName = keyof typeof BUILT_IN_TOOL_POLICY

/**
 * Names masked before Grimoire registrations; `run_code` is never one of them.
 *
 * Masking is independent of mode: `replace` names shadow an inherited tool the
 * remote surface re-provides, `disabled` names are hidden until their unlock
 * lands, and `excluded` names are hidden for good. All three must be denied in
 * the agent scope, including names not registered yet. The native deny list
 * also covers providers that register inherited tools after installation.
 */
export const MASKED_TOOL_NAMES: readonly BuiltInToolName[] = Object.entries(BUILT_IN_TOOL_POLICY)
  // `run_code` is the reserved PTC transport: dsh refuses to restrict it, and a
  // native-registry Agent never generates it, so denying it would only throw.
  .filter(([name, policy]) => policy.mode !== 'inherit' && name !== 'run_code')
  // oxlint-disable-next-line no-unsafe-type-assertion -- Own keys of this static policy literal are exactly BuiltInToolName.
  .map(([name]) => name as BuiltInToolName)
