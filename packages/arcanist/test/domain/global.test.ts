import { describe, expect, it } from 'vitest'

import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_COMMAND_SUFFIX,
  GLOBAL_COMMANDS_PREFIX,
  GLOBAL_SKILL_FILE,
  GLOBAL_SKILLS_PREFIX,
  globalBodyRefusal,
  globalCommandPath,
  globalDefinitionPath,
  globalDirectoryPath,
  globalFilePath,
  globalRemovalFile,
  globalRemovalTarget,
  globalResolveReference,
  globalSkillManifestPath,
  isGlobalCommandName,
  isGlobalDirectoryPath,
  isGlobalSkillName,
} from '#arcanist/domain/global'

describe('global path whitelist', () => {
  it('accepts rules, commands, skill manifests, and skill attachments', () => {
    for (const path of [
      GLOBAL_AGENTS_PATH,
      `${GLOBAL_COMMANDS_PREFIX}review${GLOBAL_COMMAND_SUFFIX}`,
      `${GLOBAL_COMMANDS_PREFIX}a.b-c_1${GLOBAL_COMMAND_SUFFIX}`,
      `${GLOBAL_SKILLS_PREFIX}report/${GLOBAL_SKILL_FILE}`,
      `${GLOBAL_SKILLS_PREFIX}a.b-c_1/${GLOBAL_SKILL_FILE}`,
      `${GLOBAL_SKILLS_PREFIX}report/references/guide.md`,
      `${GLOBAL_SKILLS_PREFIX}report/templates/out.txt`,
      `${GLOBAL_SKILLS_PREFIX}report/a/b/c`,
    ]) {
      expect(globalFilePath(path)).toBe(path)
    }
  })

  it('rejects traversal, absolute spellings, invalid names, and unknown shapes', () => {
    for (const path of [
      '',
      '/AGENTS.md',
      'agents.md',
      'AGENTS.MD',
      'notes.md',
      'AGENTS.md/x',
      'skills',
      'skills/report',
      'skills/report/',
      'skills/report/SKILL.md.bak',
      'skills/SKILL.md',
      'skills//SKILL.md',
      'skills/Bad/SKILL.md',
      'skills/a b/SKILL.md',
      'skills/./SKILL.md',
      'skills/../SKILL.md',
      'skills/report/../review/SKILL.md',
      'skills/report/references//a.md',
      'skills/report/references/',
      'skills/report\\a.md',
      'commands',
      'commands/',
      'commands/report',
      'commands/report.txt',
      'commands/.md',
      'commands/a/b.md',
      'commands/Bad.md',
      'commands/a b.md',
      'commands/../a.md',
      '/commands/a.md',
      'commands/a\\b.md',
    ]) {
      expect(globalFilePath(path)).toBeUndefined()
    }
  })

  it('keeps skill and command names inside the resource alphabet', () => {
    for (const name of ['report', 'a.b-c_1', '-']) {
      expect(isGlobalSkillName(name)).toBe(true)
      expect(isGlobalCommandName(name)).toBe(true)
    }
    for (const name of ['', 'Report', 'a b', '.', '..', 'a/b']) {
      expect(isGlobalSkillName(name)).toBe(false)
      expect(isGlobalCommandName(name)).toBe(false)
    }
  })

  it('builds canonical manifest and command paths only for valid names', () => {
    expect(globalSkillManifestPath('report')).toBe('skills/report/SKILL.md')
    expect(globalCommandPath('review')).toBe('commands/review.md')
    expect(globalSkillManifestPath('Bad')).toBeUndefined()
    expect(globalCommandPath('bad/name')).toBeUndefined()
  })

  it('classifies only main definitions, excluding attachments and rules', () => {
    expect(globalDefinitionPath('skills/report/SKILL.md')).toEqual({
      kind: 'skill',
      name: 'report',
      path: 'skills/report/SKILL.md',
      directory: 'skills/report',
    })
    expect(globalDefinitionPath('commands/review.md')).toEqual({
      kind: 'command',
      name: 'review',
      path: 'commands/review.md',
    })
    for (const path of [
      'AGENTS.md',
      'skills/report/references/guide.md',
      'skills/report/nested/SKILL.md',
      'skills/report',
      'commands',
      'commands/review/v2.md',
    ]) {
      expect(globalDefinitionPath(path)).toBeUndefined()
    }
  })
})

describe('global virtual directories', () => {
  it('canonicalizes root, namespace, skill, and nested attachment directories', () => {
    expect(globalDirectoryPath('.')).toBe('.')
    expect(globalDirectoryPath('./')).toBe('.')
    expect(globalDirectoryPath('skills')).toBe('skills')
    expect(globalDirectoryPath('skills/')).toBe('skills')
    expect(globalDirectoryPath('commands')).toBe('commands')
    expect(globalDirectoryPath('commands/')).toBe('commands')
    expect(globalDirectoryPath('skills/report')).toBe('skills/report')
    expect(globalDirectoryPath('skills/report/')).toBe('skills/report')
    expect(globalDirectoryPath('skills/report/references')).toBe('skills/report/references')
    expect(globalDirectoryPath('skills/report/references/')).toBe('skills/report/references')
    expect(isGlobalDirectoryPath('skills/report')).toBe(true)
    expect(isGlobalDirectoryPath('skills/report/SKILL.md')).toBe(false)
  })

  it('refuses files, traversal, absolute spellings, and flat command subdirectories', () => {
    for (const path of [
      '',
      'AGENTS.md',
      'AGENTS.md/',
      'skills/report/SKILL.md',
      '/skills',
      'skills/../report',
      'skills/Bad',
      'skills/report/./x',
      'skills/report/../x',
      'commands/review',
      'commands/review/',
      'notes',
    ]) {
      expect(globalDirectoryPath(path)).toBeUndefined()
      expect(isGlobalDirectoryPath(path)).toBe(false)
    }
  })

  it('resolves relative references only within the selected skill directory', () => {
    expect(globalResolveReference('skills/report', 'references/guide.md')).toBe(
      'skills/report/references/guide.md',
    )
    expect(globalResolveReference('skills/report', './templates/out.md')).toBe(
      'skills/report/templates/out.md',
    )
    expect(globalResolveReference('skills/report/references', 'guide.md')).toBe(
      'skills/report/references/guide.md',
    )
    for (const reference of [
      '',
      '/AGENTS.md',
      '../../review/SKILL.md',
      '../other/SKILL.md',
      'references/../guide.md',
      'references/./guide.md',
      'C:/skills/report/a.md',
      '\\\\server\\share\\a.md',
      'skills/review/SKILL.md',
      'references/',
      'references//guide.md',
      'Bad/guide.md',
      'node:dev:path',
    ]) {
      expect(globalResolveReference('skills/report', reference)).toBeUndefined()
    }
    expect(globalResolveReference('commands', 'review.md')).toBeUndefined()
    expect(globalResolveReference('.', 'skills/report/SKILL.md')).toBeUndefined()
  })
})

describe('global removal targets', () => {
  it('names one file, a command, an attachment, or a whole skill', () => {
    expect(globalRemovalTarget(GLOBAL_AGENTS_PATH)).toEqual({
      kind: 'file',
      path: GLOBAL_AGENTS_PATH,
    })
    expect(globalRemovalTarget('commands/review.md')).toEqual({
      kind: 'file',
      path: 'commands/review.md',
    })
    for (const path of ['skills/report/references/guide.md', 'skills/a/b']) {
      expect(globalRemovalTarget(path)).toEqual({ kind: 'file', path })
    }
    expect(globalRemovalTarget('skills/report')).toEqual({
      kind: 'skill',
      name: 'report',
      prefix: 'skills/report/',
      manifest: 'skills/report/SKILL.md',
    })
    for (const path of [
      '',
      'skills/report/SKILL.md',
      'skills/report/',
      'skills/report/references/',
      'skills/Bad',
      'notes.md',
      'commands',
      'commands/review.txt',
    ]) {
      expect(globalRemovalTarget(path)).toBeUndefined()
    }
  })

  it('guards a skill removal through its manifest path', () => {
    const file = { kind: 'file', path: GLOBAL_AGENTS_PATH } as const
    const skill = globalRemovalTarget('skills/report')
    if (skill === undefined) throw new Error('expected a skill removal target')
    expect(globalRemovalFile(file)).toBe(GLOBAL_AGENTS_PATH)
    expect(globalRemovalFile(skill)).toBe('skills/report/SKILL.md')
  })
})

describe('global body limit', () => {
  it('measures UTF-8 bytes against the 64 KiB cap', () => {
    expect(globalBodyRefusal(GLOBAL_AGENTS_PATH, 'x'.repeat(GLOBAL_BODY_MAX_BYTES))).toBeUndefined()
    expect(globalBodyRefusal(GLOBAL_AGENTS_PATH, 'x'.repeat(GLOBAL_BODY_MAX_BYTES + 1))).toEqual({
      path: GLOBAL_AGENTS_PATH,
      bytes: GLOBAL_BODY_MAX_BYTES + 1,
    })
    const multibyte = 'x'.repeat(GLOBAL_BODY_MAX_BYTES - 2) + '长'
    expect(globalBodyRefusal('skills/report/SKILL.md', multibyte)).toEqual({
      path: 'skills/report/SKILL.md',
      bytes: GLOBAL_BODY_MAX_BYTES + 1,
    })
  })
})
