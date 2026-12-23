import { fsOperations } from '#arcanist/operations/fs'
import { jobOperations } from '#arcanist/operations/job'
import { lspOperations } from '#arcanist/operations/lsp'
import { mcpOperations } from '#arcanist/operations/mcp'
import { nodeOperations } from '#arcanist/operations/node'
import { resultOperations } from '#arcanist/operations/result'
import { getDefaultTarget, setDefaultTarget } from '#arcanist/operations/scope'
import { shellOperations } from '#arcanist/operations/shell'
import { waitOperations } from '#arcanist/operations/wait'
import { workspaceOperations } from '#arcanist/operations/workspace'
import { defineOperations } from '#arcanist/tools/registry'

/** The implemented P3 operations; P4–P9 add their own real implementations. */
export const OPERATIONS = defineOperations([
  ...Object.entries(fsOperations),
  ...Object.entries(jobOperations),
  ...Object.entries(lspOperations),
  ...Object.entries(mcpOperations),
  ...Object.entries(nodeOperations),
  ...Object.entries(resultOperations),
  ['default_target.get', getDefaultTarget],
  ['default_target.set', setDefaultTarget],
  ...Object.entries(shellOperations),
  ...Object.entries(waitOperations),
  ...Object.entries(workspaceOperations),
])
