import { transfer } from '#arcanist/operations/arcanegate'
import { codeMode } from '#arcanist/operations/code-mode'
import { fsOperations } from '#arcanist/operations/fs'
import { jobOperations } from '#arcanist/operations/job'
import { lspOperations } from '#arcanist/operations/lsp'
import { mcpOperations } from '#arcanist/operations/mcp'
import { memoryOperations } from '#arcanist/operations/memory'
import { nodeOperations } from '#arcanist/operations/node'
import { reload, reloadReply } from '#arcanist/operations/reload'
import { getDefaultTarget, setDefaultTarget } from '#arcanist/operations/scope'
import { shellOperations } from '#arcanist/operations/shell'
import { waitOperations } from '#arcanist/operations/wait'
import { workspaceOperations } from '#arcanist/operations/workspace'
import { defineOperations } from '#arcanist/tools/registry'

export const OPERATIONS = defineOperations([
  ['code_mode.run', codeMode],
  ['target.reload', reload],
  ['reload.reply', reloadReply],
  ['transfer.run', transfer],
  ...Object.entries(fsOperations),
  ...Object.entries(jobOperations),
  ...Object.entries(lspOperations),
  ...Object.entries(mcpOperations),
  ...Object.entries(memoryOperations),
  ...Object.entries(nodeOperations),
  ['default_target.get', getDefaultTarget],
  ['default_target.set', setDefaultTarget],
  ...Object.entries(shellOperations),
  ...Object.entries(waitOperations),
  ...Object.entries(workspaceOperations),
])
