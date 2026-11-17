import { anchorTool } from '#arcanist/tools/anchor'
import { deleteTool } from '#arcanist/tools/delete'
import { editTool } from '#arcanist/tools/edit'
import { globTool } from '#arcanist/tools/glob'
import { globalTool } from '#arcanist/tools/global'
import { grepTool } from '#arcanist/tools/grep'
import { jobTool } from '#arcanist/tools/job'
import { lspTool } from '#arcanist/tools/lsp'
import { mcpTool } from '#arcanist/tools/mcp'
import { nodeTool } from '#arcanist/tools/node'
import { readTool } from '#arcanist/tools/read'
import { resultTool } from '#arcanist/tools/result'
import { shellTool } from '#arcanist/tools/shell'
import { waitTool } from '#arcanist/tools/wait'
import { workspaceTool } from '#arcanist/tools/workspace'
import { writeTool } from '#arcanist/tools/write'

import type { ToolSpec } from '#arcanist/tools/spec'

/** The complete §10 tool surface, in registration order. */
export function createTools(): readonly ToolSpec[] {
  return [
    nodeTool,
    workspaceTool,
    anchorTool,
    readTool,
    writeTool,
    editTool,
    deleteTool,
    globalTool,
    resultTool,
    mcpTool,
    lspTool,
    shellTool,
    globTool,
    grepTool,
    jobTool,
    waitTool,
  ]
}
