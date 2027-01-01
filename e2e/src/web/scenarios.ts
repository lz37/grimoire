import path from 'node:path'

import type { TransformResult } from '../harness/scripted.ts'

export const CHILD_TASK = 'W2 CHILD'
export const MCP_SERVER = 'bridge'

// Only the operator can revise this script. Every tool request still goes through dsh.
type Step = TransformResult & { readonly gate?: string }

const openWorkspace = (name: string, directory: string) => ({
  tool: 'ws_open',
  args: { target: 'node:web-a', path: directory, name },
})

export function webTurns(alpha: string, gamma: string) {
  const workspace = 'ws:alpha'
  const check = 'IFS= read -r answer < answer.txt && test "$answer" = 42'
  const handoff = `#!/bin/sh
set -eu
IFS= read -r answer < answer.txt
test "$answer" = 42
"$TARGETCALL_BIN" mcp ws ${MCP_SERVER} echo --text "$1:$answer"
`
  const wait = { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 90_000 } }
  return {
    'W3 PRESENT': [
      openWorkspace('alpha', alpha),
      {
        tool: 'shell',
        args: { target: workspace, command: "printf 'node-data\\000file-end\\n' > report.bin" },
      },
      {
        tool: 'present',
        args: {
          target: workspace,
          files: [
            { path: 'report.bin', description: 'Binary result from alpha' },
            { path: 'notes/reference.txt' },
          ],
        },
      },
      { text: 'Delivery references returned.' },
    ],
    'W3 CHANGE': [
      { tool: 'shell', args: { target: workspace, command: 'printf changed > report.bin' } },
      { text: 'Changed the remote file.' },
    ],
    'W3 ASK': [
      {
        tool: 'code_mode',
        args: {
          wait_ms: 2000,
          timeout_ms: 80000,
          code: 'const approved = await host.ask_user_question({questions:[{id:"pick",header:"Sample",question:"Which synthetic report?",options:[{label:"Alpha",description:"Use alpha"},{label:"Beta",description:"Use beta"}]}]});return JSON.stringify(approved)',
        },
      },
      { text: 'Answer step finished.' },
    ],
    'W2 LIST': [
      { tool: 'ws_ls', args: {} },
      { tool: 'get_default_target', args: {} },
      { text: 'Workspace and default-target observations recorded.' },
    ],
    'W2 INFERENCE': [
      { gate: 'release-inference', tool: 'ws_ls', args: {} },
      { text: 'Inference hold released.' },
    ],
    'W2 OPEN GAMMA': [openWorkspace('gamma', gamma), { text: 'Agent open attempt recorded.' }],
    'W2 CLOSE GAMMA': [
      { tool: 'ws_close', args: { target: 'ws:gamma' } },
      { text: 'Agent close attempt recorded.' },
    ],
    'W2 HOLD ALPHA': [
      openWorkspace('alpha', alpha),
      { text: 'Second Root lease attempt recorded.' },
    ],
    'W2 HANDOFF': [
      { tool: 'shell', args: { target: workspace, command: check } },
      { tool: 'read', args: { target: workspace, path: 'answer.txt' } },
      {
        tool: 'edit',
        args: {
          target: workspace,
          path: 'answer.txt',
          old_string: 'BROKEN',
          new_string: '42',
        },
      },
      { tool: 'write', args: { target: workspace, path: 'handoff.sh', content: handoff } },
      { tool: 'shell', args: { target: workspace, command: 'sh handoff.sh parent' } },
      {
        tool: 'subagent',
        args: {
          description: 'Verify the synthetic repair in alpha',
          prompt: `\n${CHILD_TASK}\n`,
          default_target: workspace,
          permissions: { allow: [workspace] },
        },
      },
      wait,
      { ...wait, gate: 'resume-parent' },
      { tool: 'mcp_ls', args: { target: workspace } },
      { tool: 'mcp_tool_call', args: { target: workspace, server: MCP_SERVER, tool: 'bulk' } },
      { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-2'] } },
      { text: 'Handoff and result-tail attempts recorded.' },
    ],
    [CHILD_TASK]: [
      { tool: 'read', args: { target: 'node:web-a', path: path.join(alpha, 'answer.txt') } },
      { tool: 'shell', args: { command: 'sh handoff.sh child' } },
      { gate: 'release-child', text: 'W2 child finished after the workspace-only shell attempt.' },
    ],
  } satisfies Readonly<Record<string, readonly Step[]>>
}
