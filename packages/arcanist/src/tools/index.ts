import { anchorTool } from '#arcanist/tools/anchor'
import { deleteTool } from '#arcanist/tools/delete'
import { editTool } from '#arcanist/tools/edit'
import { globalDeleteTool } from '#arcanist/tools/global-delete'
import { globalEditTool } from '#arcanist/tools/global-edit'
import { globalWriteTool } from '#arcanist/tools/global-write'
import { globalTool } from '#arcanist/tools/global'
import { globTool } from '#arcanist/tools/glob'
import { grepTool } from '#arcanist/tools/grep'
import { jobKillTool, jobListTool, jobOutputTool } from '#arcanist/tools/job'
import { lspTool } from '#arcanist/tools/lsp'
import { mcpTool } from '#arcanist/tools/mcp'
import { nodeTool } from '#arcanist/tools/node'
import { readTool } from '#arcanist/tools/read'
import { resultTool } from '#arcanist/tools/result'
import { shellTool } from '#arcanist/tools/shell'
import type { ToolSpec } from '#arcanist/tools/spec'
import { workspaceTool } from '#arcanist/tools/workspace'
import { writeTool } from '#arcanist/tools/write'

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
    globalWriteTool,
    globalEditTool,
    globalDeleteTool,
    resultTool,
    mcpTool,
    lspTool,
    shellTool,
    globTool,
    grepTool,
    jobOutputTool,
    jobListTool,
    jobKillTool,
  ]
}
