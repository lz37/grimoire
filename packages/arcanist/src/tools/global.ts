import { CoreError } from '#arcanist/domain/errors'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import {
  assertNoSelector,
  assertSelector,
  selectorPropertyForActions,
} from '#arcanist/selection/schema'

import type { ToolSpec } from '#arcanist/tools/spec'

type GlobalAction = 'list' | 'read' | 'write' | 'edit' | 'delete'

interface GlobalArgs {
  readonly action: GlobalAction
  readonly file?: string
  readonly content?: string
  readonly old_string?: string
  readonly new_string?: string
  readonly replace_all?: boolean
  readonly selector?: readonly string[]
}

/**
 * The global layer is text: rules and operational guidance.
 *
 * It is not a place for executables — a script a skill needs belongs on a node
 * (`.agents/skills`, the agents root, or the workspace), where `shell` can run it
 * and `write`/`edit` maintain it. A single file is capped by `RULE_MAX_BYTES`,
 * which is the size of a guideline, not of a build artefact.
 */
const DESCRIPTION =
  'The global layer holds text only: rules and how-to guidance. Do not put executable content ' +
  '(scripts, binaries, files that need an exec bit) here — a skill that needs a script lives on ' +
  'a node (.agents/skills, the agents root, or the workspace), maintained with read/write/edit ' +
  'and run with shell. Actions: list, read, write, edit, delete. file is a relative path, e.g. ' +
  'AGENTS.md. write replaces the whole file; edit replaces a literal old_string.'

/** `global` lists, reads, writes, edits, or deletes one global-layer file. */
export const globalTool: ToolSpec<GlobalArgs> = {
  name: 'global',
  description: DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'read', 'write', 'edit', 'delete'],
        description: 'What to do with the global layer',
      },
      file: { type: 'string', description: 'Relative file, e.g. AGENTS.md' },
      content: { type: 'string', description: 'Whole file body for write' },
      old_string: { type: 'string', description: 'Literal text to replace for edit' },
      new_string: { type: 'string', description: 'Replacement text for edit' },
      replace_all: { type: 'boolean', description: 'Replace every match for edit' },
      selector: selectorPropertyForActions([
        READ_CAPABILITIES['global.list'],
        READ_CAPABILITIES['global.read'],
      ]),
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    switch (args.action) {
      case 'list':
        assertSelector(READ_CAPABILITIES['global.list'], args.selector)
        return ctx.global.list(args.selector)
      case 'read':
        assertSelector(READ_CAPABILITIES['global.read'], args.selector)
        return ctx.global.read(file(args), args.selector)
      case 'write':
        assertNoSelector('global.write', args.selector)
        if (args.content === undefined) {
          throw new CoreError('path_invalid', 'write needs content')
        }
        return ctx.global.write(file(args), args.content)
      case 'edit': {
        assertNoSelector('global.edit', args.selector)
        if (args.old_string === undefined || args.new_string === undefined) {
          throw new CoreError('path_invalid', 'edit needs old_string and new_string')
        }
        return ctx.global.edit(file(args), {
          oldString: args.old_string,
          newString: args.new_string,
          replaceAll: args.replace_all ?? false,
        })
      }
      case 'delete':
        assertNoSelector('global.delete', args.selector)
        return ctx.global.delete(file(args))
    }
    const unhandled: never = args.action
    throw new CoreError('bad_frame', `unknown global action ${String(unhandled)}`)
  },
}

/** The file every action except list names. */
function file(args: GlobalArgs): string {
  if (args.file === undefined || args.file.length === 0) {
    throw new CoreError('path_invalid', `${args.action} needs file`)
  }
  return args.file
}
