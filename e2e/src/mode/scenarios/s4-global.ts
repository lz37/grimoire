import type { Check, Scenario } from '../scenario.ts'

export const s4Global: Scenario = {
  id: 's4-global',
  task: 'global layer',
  nodes: ['a'],
  steps: [
    { tool: 'read', args: { target: 'global', path: '.' } },
    {
      tool: 'write',
      args: {
        target: 'global',
        path: 'skills/e2e-field/SKILL.md',
        content: '# e2e skill\n\nbody-one\n',
      },
    },
    { tool: 'read', args: { target: 'global', path: 'skills/e2e-field/SKILL.md' } },
    {
      tool: 'edit',
      args: {
        target: 'global',
        path: 'skills/e2e-field/SKILL.md',
        old_string: 'body-one',
        new_string: 'body-two',
      },
    },
    { tool: 'read', args: { target: 'global', path: 'skills/e2e-field/SKILL.md' } },
    { tool: 'read', args: { target: 'global', path: 'skills/e2e-field/' } },
    { tool: 'delete', args: { target: 'global', path: 'skills/e2e-field' } },
    { tool: 'read', args: { target: 'global', path: 'skills/e2e-field/SKILL.md' } },
    { tool: 'read', args: { target: 'global', path: '.' } },
    { text: 'global complete' },
  ],
  check({ rows }) {
    const [list1, write, read1, edit, read2, list2, del, read3, list3] = rows
    const checks: Check[] = []
    checks.push([
      list1.tool === 'read' && list1.result === '1:No entries.',
      `an empty global layer lists no files: ${list1.result.slice(0, 200)}`,
    ])
    checks.push([
      write.result.startsWith('wrote skills/e2e-field/SKILL.md ('),
      `global write names the virtual path: ${write.result.slice(0, 200)}`,
    ])
    checks.push([
      read1.result.includes('body-one'),
      `global read after write: ${read1.result.slice(0, 300)}`,
    ])
    checks.push([
      edit.result === 'updated skills/e2e-field/SKILL.md',
      `global edit names the virtual path: ${edit.result.slice(0, 200)}`,
    ])
    checks.push([
      read2.result.includes('body-two'),
      `global read after edit: ${read2.result.slice(0, 300)}`,
    ])
    checks.push([
      list2.result.includes('| Name | Kind | Size |') &&
        list2.result.includes('| skills/e2e-field/SKILL.md | file |'),
      `global list names the skill: ${list2.result.slice(0, 400)}`,
    ])
    checks.push([
      del.result === 'deleted skills/e2e-field',
      `global delete names the virtual path: ${del.result.slice(0, 200)}`,
    ])
    checks.push([
      read3.result.includes('path_invalid'),
      `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
    ])
    checks.push([
      list3.result === '1:No entries.',
      `global list no longer names it: ${list3.result.slice(0, 400)}`,
    ])
    const all = rows.map((row) => row.result).join('\n')
    checks.push([!all.includes('res://'), 'no res:// address appears in any result'])
    return checks
  },
}
