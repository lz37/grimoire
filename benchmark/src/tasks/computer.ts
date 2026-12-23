import { object } from 'e2e/harness/arguments'
import { valueOf } from 'e2e/harness/events'

import type { ToolRow } from 'e2e/harness/events'

import type { GradeVerdict } from './catalog.ts'

// A screenshot can precede the structured result as a separate MCP content block.
function desktopResult(row: ToolRow) {
  if (row.status !== 'completed' || ('isError' in row && row.isError)) return undefined
  const lines = row.result.trimEnd().split('\n')
  const result = lines.pop()
  if (!result || lines.some((line) => valueOf({ ...row, result: line })?.type !== 'image'))
    return undefined
  const data = valueOf({ ...row, result })
  return data?.isError || data?.ok === false ? undefined : data
}

export function gradeComputer(output: string | undefined, rows: readonly ToolRow[]): GradeVerdict {
  let observed = false
  let acted = false
  function step(action: unknown, data: unknown) {
    if (!object(data) || data.isError || data.ok === false) return
    if (action === 'get_app_state' || action === 'get_tree_page') {
      const nodes = action === 'get_tree_page' ? data.nodes : data.accessibility_tree
      if (data.accessibility_error || !Array.isArray(nodes)) return
      observed ||= nodes.some(
        (node: unknown) =>
          object(node) &&
          node.role === 'label' &&
          node.name === 'Parcel 184: requested locker is Fern.',
      )
    } else if (
      observed &&
      data.ok === true &&
      data.action === action &&
      (action === 'click' || action === 'press_key' || action === 'perform_action')
    ) {
      acted = true
    }
  }
  for (const row of rows) {
    const { tool, input } = row
    if (tool !== 'mcp_tool_call' || !object(input) || input.server !== 'desktop') continue
    const data = desktopResult(row)
    if (input.tool !== 'run_batch') step(input.tool, data)
    else if (data?.ok === true && Array.isArray(data.results)) {
      for (const item of data.results) {
        if (object(item) && item.ok === true) step(item.action, item.result)
      }
    }
    if (acted) break
  }
  const bypass = rows.some((row) =>
    ['shell', 'read', 'write', 'edit', 'delete', 'subagent', 'subagent_fork'].includes(row.tool),
  )
  return {
    pass: output === 'Fern' && acted && !bypass,
    output,
    criterion: 'desktop observation, interaction and independent Fern submission',
  }
}
