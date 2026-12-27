import { describe, expect, it } from 'vitest'

import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_BODY_MAX_BYTES,
  globalBodyRefusal,
  globalFilePath,
  globalRemovalFile,
  globalRemovalTarget,
  isGlobalSkillName,
} from '#arcanist/domain/global'

describe('global path whitelist', () => {
  it('accepts exactly the rules file and one skill manifest', () => {
    for (const path of [GLOBAL_AGENTS_PATH, 'skills/report/SKILL.md', 'skills/a.b-c_1/SKILL.md']) {
      expect(globalFilePath(path)).toBe(path)
    }
  })

  it('rejects every other path shape', () => {
    for (const path of [
      '',
      '/AGENTS.md',
      'agents.md',
      'AGENTS.MD',
      'notes.md',
      'AGENTS.md/x',
      'skills/report',
      'skills/report/README.md',
      'skills/report/SKILL.md.bak',
      'skills/SKILL.md',
      'skills//SKILL.md',
      'skills/Bad/SKILL.md',
      'skills/a b/SKILL.md',
      'skills/a/b/SKILL.md',
      'skills/./SKILL.md',
      'skills/../SKILL.md',
    ]) {
      expect(globalFilePath(path)).toBeUndefined()
    }
  })

  it('keeps skill names inside the resource alphabet', () => {
    for (const name of ['report', 'a.b-c_1', '-']) expect(isGlobalSkillName(name)).toBe(true)
    for (const name of ['', 'Report', 'a b', '.', '..', 'a/b'])
      expect(isGlobalSkillName(name)).toBe(false)
  })
})

describe('global removal targets', () => {
  it('names the rules file or a whole skill, and nothing else', () => {
    expect(globalRemovalTarget(GLOBAL_AGENTS_PATH)).toEqual({
      kind: 'file',
      path: GLOBAL_AGENTS_PATH,
    })
    expect(globalRemovalTarget('skills/report')).toEqual({
      kind: 'skill',
      name: 'report',
      prefix: 'skills/report/',
      manifest: 'skills/report/SKILL.md',
    })
    for (const path of ['', 'skills/report/SKILL.md', 'skills/Bad', 'notes.md', 'skills/a/b']) {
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
