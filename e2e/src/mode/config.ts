// The mode suite's fixed facts: two loopback ports, two nodes, three paths.
//
// These are module singletons on purpose — a scenario file imports `ROOT_A` or
// `STANDARD_ROOT` directly, exactly as the single-file harness did. Everything
// here derives from `CONTEXT`, the one place that knows the repository layout.
import path from 'node:path'

import type { Node } from '../harness/profile.ts'
import { rootOf } from '../harness/profile.ts'
import { createContext } from '../harness/context.ts'

export const CONTEXT = createContext('mode')

/** The plugin's WebSocket listener. Fixed: every scenario reuses it. */
export const SIGIL_PORT = 43827
/** The loopback OpenAI-completions stub. Fixed for the same reason. */
export const PROVIDER_PORT = 43120

export const BASH = process.env.E2E_BASH ?? '/bin/bash'
export const SH = process.env.E2E_SH ?? '/bin/sh'

/** The two nodes every scenario can use. Both roots are directories named `root`. */
export const NODES = {
  a: { alias: 'e2e-node', dir: path.join(CONTEXT.runRoot, 'node', 'a') },
  b: { alias: 'e2e-node-b', dir: path.join(CONTEXT.runRoot, 'node', 'b') },
} satisfies Record<string, Node>

export const ROOT_A = rootOf(NODES.a)
export const ROOT_B = rootOf(NODES.b)

/** Overlay for the headless profile: both trusted keys, the stub provider. */
export const PATCH = path.join(CONTEXT.runRoot, 'patch.yml')
/** Overlay for the no-plugin baseline: the stub provider only. */
export const STANDARD_PATCH = path.join(CONTEXT.runRoot, 'standard-patch.yml')
export const STANDARD_ROOT = path.join(CONTEXT.runRoot, 'standard')
