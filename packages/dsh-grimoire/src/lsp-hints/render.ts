import { reloadTimeoutMs } from 'arcanist'
import { CONTINUATION_MARK as CONTINUATION } from 'sigil'

import { CONFIG_FILE } from '#dsh-grimoire/lsp-hints/config'
import { exampleText } from '#dsh-grimoire/lsp-hints/presets'

import type { LspConfigBlock } from 'arcanist'

import type { ConfigState } from '#dsh-grimoire/lsp-hints/config'
import type { ExampleGroup } from '#dsh-grimoire/lsp-hints/presets'

/** The label every advisory starts with; the model must never mistake it for a change. */
export const LSP_HINT_LABEL = 'LSP CONFIG EXAMPLE — NOT APPLIED'

/** What an advisory is triggered by; only the message wording distinguishes them. */
type HintTrigger = 'open' | 'mutation'

/** The last segment of a node-native path, on either separator convention. */
export function fileNameOf(targetPath: string): string {
  const index = Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'))
  return index < 0 ? targetPath : targetPath.slice(index + 1)
}

/**
 * The blocks one advisory offers, in the order `render()` prints them.
 *
 * Entry-only groups may share one document, because each is a different language.
 * An alternative group is always one block per option: they are alternatives for
 * the same language, never additions, and printing them together would tell the
 * model to declare both.
 */
export function offerBlocks(groups: readonly ExampleGroup[], appending: boolean): LspConfigBlock[] {
  const blocks: LspConfigBlock[] = []
  const together = groups.filter((group) => group.members.length === 1)
  if (together.length > 0) {
    const members = together.flatMap((group) => group.members)
    blocks.push({
      groups: together.map((group) => group.key),
      servers: members.map((member) => member.name),
      text: exampleText(members, appending),
    })
  }
  for (const group of groups) {
    if (group.members.length < 2) continue
    for (const member of group.members) {
      blocks.push({
        groups: [group.key],
        servers: [member.name],
        text: exampleText([member], appending),
      })
    }
  }
  return blocks
}

/**
 * Undo the display fold of one file read.
 *
 * The node wraps a long real line into segments and marks every continuation with
 * [`CONTINUATION`] at the start of its line. A JSON line cannot begin with that
 * marker, so rejoining the marked lines gives back the file's own lines — which is
 * what parsing a configuration needs, because the wrap is display, not content.
 */
export function unfold(text: string): string {
  const lines: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith(CONTINUATION) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(CONTINUATION.length)
    } else {
      lines.push(line)
    }
  }
  return lines.join('\n')
}

/**
 * Compose one hint message.
 * @param input.node - registry node name.
 * @param input.workspace - workspace name.
 * @param input.config - what the workspace file declares and how to phrase the block.
 * @param input.groups - the candidate groups this message actually contains.
 * @param input.fileName - the mutated file, for a mutation-triggered hint.
 * @param input.mode - why the hint was produced.
 * @returns the message, or `undefined` when nothing matches.
 */
export function renderHint(input: {
  readonly node: string
  readonly workspace: string
  readonly config: ConfigState
  readonly groups: readonly ExampleGroup[]
  readonly fileName?: string
  readonly mode: HintTrigger
}): string | undefined {
  const { node, workspace, config, groups } = input
  if (groups.length === 0) return undefined

  // The model addresses a file by field, so the hint names the same three
  // coordinates a `read`/`write` call takes instead of an address to unpack.
  const target = `node=${node} workspace=${workspace} path=${CONFIG_FILE}`
  const appending = config.mode === 'append-entries'
  const together = groups
    .filter((group) => group.members.length === 1)
    .flatMap((group) => group.members)
  const alternatives = groups.filter((group) => group.members.length > 1)

  const lines: string[] = [LSP_HINT_LABEL, '']
  if (input.mode === 'open') {
    lines.push(
      config.mode === 'create-file'
        ? `Workspace \`${workspace}\` on node \`${node}\` has no \`${CONFIG_FILE}\`, and these example servers match its root but are not declared anywhere.`
        : `These example servers match the root of workspace \`${workspace}\` on node \`${node}\` but are not declared in \`${CONFIG_FILE}\`.`,
    )
  } else {
    lines.push(
      `A write or edit of \`${input.fileName ?? ''}\` in workspace \`${workspace}\` on node \`${node}\` matched these example servers, none of which the workspace declares yet.`,
    )
  }
  lines.push('Nothing was written, no server was started, and this message is advice only.')
  lines.push('')
  lines.push(
    'The `command` and `args` below are examples copied from the bundled OMP preset table, not an installation. Grimoire never downloads or installs a language server, the program must already exist on this node, and its name or path can differ per node — check it first (for example `shell: command -v <program>`).',
  )
  lines.push('')
  if (config.mode === 'create-file') {
    lines.push(`Create \`${target}\` with these entries:`)
  } else if (config.mode === 'add-servers') {
    lines.push(
      `\`${target}\` exists but has no \`servers\` object. Add the object below at its top level, keeping every other top-level field unchanged:`,
    )
  } else {
    lines.push(
      `Append only these entries inside the existing \`servers\` object of \`${target}\`, and leave every other entry in that file unchanged:`,
    )
  }
  if (together.length > 0) {
    lines.push('', '```json', exampleText(together, appending), '```')
  }
  for (const group of alternatives) {
    lines.push('', ...renderAlternatives(group, appending))
  }
  lines.push(
    '',
    `After writing it, reload that workspace with \`lsp_reload\`: \`{target: ${JSON.stringify(`ws:${workspace}`)}, server: "*", timeout: ${reloadTimeoutMs('lsp')}}\` — nothing is started now, and servers start lazily on the next matching write, edit or LSP call.`,
  )
  return lines.join('\n')
}

/** One group of alternatives: an explicit choice, never a combined plan. */
function renderAlternatives(group: ExampleGroup, appending: boolean): string[] {
  const lines = [
    `For \`${group.key}\`, choose exactly ONE of these (OR). They are alternatives for the same language, not additions; pick the one the node's installed tool supports.`,
  ]
  group.members.forEach((member, index) => {
    if (index > 0) lines.push('', 'OR')
    const label = String.fromCharCode(65 + index)
    lines.push(
      '',
      `Option ${label} — \`${member.name}\`:`,
      '```json',
      exampleText([member], appending),
      '```',
    )
  })
  return lines
}
