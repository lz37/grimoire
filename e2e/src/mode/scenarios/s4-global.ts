import type { Check, Scenario } from '../scenario.ts'

export const s4Global: Scenario = {
  id: 's4-global',
  task: 'global layer',
  nodes: ['a'],
  steps: [
    { tool: 'global', args: { action: 'list' } },
    {
      tool: 'global',
      args: {
        action: 'write',
        file: 'skills/e2e-field/SKILL.md',
        content: '# e2e skill\n\nbody-one\n',
      },
    },
    { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
    {
      tool: 'global',
      args: {
        action: 'edit',
        file: 'skills/e2e-field/SKILL.md',
        old_string: 'body-one',
        new_string: 'body-two',
      },
    },
    { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
    { tool: 'global', args: { action: 'list' } },
    { tool: 'global', args: { action: 'delete', file: 'skills/e2e-field' } },
    { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
    { tool: 'global', args: { action: 'list' } },
    { text: 'global complete' },
  ],
  check({ rows }) {
    const [list1, write, read1, edit, read2, list2, del, read3, list3] = rows
    const checks: Check[] = []
    checks.push([
      list1.tool === 'global' && list1.status === 'completed',
      `global list: ${list1.result.slice(0, 200)}`,
    ])
    checks.push([write.status === 'completed', `global write: ${write.result.slice(0, 200)}`])
    checks.push([
      read1.result.includes('body-one'),
      `global read after write: ${read1.result.slice(0, 300)}`,
    ])
    checks.push([edit.status === 'completed', `global edit: ${edit.result.slice(0, 200)}`])
    checks.push([
      read2.result.includes('body-two'),
      `global read after edit: ${read2.result.slice(0, 300)}`,
    ])
    checks.push([
      list2.result.includes('skills/e2e-field/SKILL.md'),
      `global list names the skill: ${list2.result.slice(0, 400)}`,
    ])
    checks.push([
      del.status === 'completed',
      `global delete whole skill: ${del.result.slice(0, 200)}`,
    ])
    checks.push([
      read3.status !== 'completed',
      `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
    ])
    checks.push([
      !list3.result.includes('skills/e2e-field/SKILL.md'),
      `global list no longer names it: ${list3.result.slice(0, 400)}`,
    ])
    const all = rows.map((row) => row.result).join('\n')
    checks.push([!all.includes('res://'), 'no res:// address appears in any result'])
    return checks
  },
}
