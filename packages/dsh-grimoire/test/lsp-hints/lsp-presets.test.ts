import { describe, expect, it } from 'vitest'

import {
  exampleEntry,
  exampleGroups,
  exampleText,
  globMatches,
  handlesFile,
  markersPresent,
  MAX_EXAMPLE_GROUPS,
  serversDocument,
  TABLE,
} from '#dsh-grimoire/lsp-hints/presets'

import type { ServerDeclaration } from '#dsh-grimoire/lsp-hints/presets'

/**
 * One declaration map for a test: file types and `disabled` are the only fields a
 * hint reads, so a fixture names exactly those.
 */
function declared(
  entries: Record<string, { fileTypes?: readonly string[]; disabled?: boolean }>,
): Map<string, ServerDeclaration> {
  return new Map(
    Object.entries(entries).map(([name, fields]) => [
      name,
      { fileTypes: fields.fileTypes ?? [], disabled: fields.disabled ?? false },
    ]),
  )
}

/** Fields a workspace file accepts; an example may contain nothing else. */
const EXAMPLE_FIELDS = [
  'args',
  'command',
  'fileTypes',
  'initOptions',
  'languageId',
  'rootMarkers',
  'settings',
]

/** Fields that belong to Arcanist or to OMP's runtime and must never surface. */
const INTERNAL_FIELDS = [
  'alternativeGroup',
  'suggest',
  'capabilities',
  'isLinter',
  'warmupTimeoutMs',
]

/**
 * The bundled example table and the pure rules that turn it into a suggestion.
 *
 * These assertions are about the *knowledge*, not about a node: the table is
 * inlined data, and every function here is pure. What matters is that the data
 * stays OMP's preset table, that an example can never carry Arcanist's metadata or
 * OMP's runtime hints, that alternatives stay an explicit choice, and that marker
 * and file-type filtering matches what weaved would do with a written entry.
 */
describe('the bundled LSP example table', () => {
  it('is OMP’s whole preset table, with this project as the host', () => {
    expect(Object.keys(TABLE)).toHaveLength(55)
    const typescript = TABLE['typescript-language-server']
    expect(typescript?.initOptions).toMatchObject({ hostInfo: 'grimoire' })
    expect(JSON.stringify(TABLE)).not.toContain('omp-coding-agent')
  })

  it('never emits metadata or OMP-only hints in an example', () => {
    for (const [name, preset] of Object.entries(TABLE)) {
      const entry = exampleEntry(preset)
      for (const key of Object.keys(entry)) {
        expect(EXAMPLE_FIELDS, `${name} leaked ${key}`).toContain(key)
      }
      const document = serversDocument([{ name, entry }])
      for (const key of INTERNAL_FIELDS) {
        expect(document, `${name} leaked ${key}`).not.toContain(key)
      }
    }
  })

  it('marks the entries that are alternatives for one language', () => {
    expect(TABLE['typescript-language-server']?.alternativeGroup).toBe('typescript')
    expect(TABLE['typescript-native']?.alternativeGroup).toBe('typescript')
    expect(TABLE['nixd']?.alternativeGroup).toBe('nix')
    expect(TABLE['nil']?.alternativeGroup).toBe('nix')
    expect(TABLE['pyright']?.alternativeGroup).toBe('python')
    expect(TABLE['ty']?.alternativeGroup).toBe('python')
    expect(TABLE['rust-analyzer']?.alternativeGroup).toBeUndefined()
  })

  it('never suggests the entry that needs a dedicated client', () => {
    const groups = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['.swiftlint.yml', 'Package.swift']),
    })
    const names = groups.flatMap((group) => group.members.map((member) => member.name))
    expect(names).toContain('sourcekit-lsp')
    expect(names).not.toContain('swiftlint')
  })
})

describe('example selection', () => {
  it('offers the two TypeScript servers as one OR group, and none once declared', () => {
    const groups = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['tsconfig.json']),
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]?.key).toBe('typescript')
    expect(groups[0]?.members.map((member) => member.name)).toEqual([
      'typescript-language-server',
      'typescript-native',
    ])

    const settled = exampleGroups({
      table: TABLE,
      declared: declared({ 'typescript-language-server': { fileTypes: ['.ts'] } }),
      present: new Set(['tsconfig.json']),
    })
    expect(settled).toEqual([])
  })

  it('drops a whole group when one of its members is already declared', () => {
    const groups = exampleGroups({
      table: TABLE,
      declared: declared({ pyright: { fileTypes: ['.py'] } }),
      present: new Set(['pyproject.toml']),
    })
    // The Python group is closed by its declared member, and `ruff` shares `.py`
    // with that declaration, so neither is suggested.
    expect(groups).toEqual([])
  })

  it('never suggests a declared entry, even when it is disabled or root-filtered', () => {
    const groups = exampleGroups({
      table: TABLE,
      // `disabled` and a filtered-out root still count as "the file says so".
      declared: declared({
        'rust-analyzer': { fileTypes: ['.rs'], disabled: true },
        eslint: { fileTypes: ['.ts'] },
      }),
      present: new Set(['Cargo.toml', 'package.json', 'eslint.config.js']),
    })
    const names = groups.flatMap((group) => group.members.map((member) => member.name))
    expect(names).not.toContain('rust-analyzer')
    expect(names).not.toContain('eslint')
    // A `.ts` declaration also covers the TypeScript group's file types.
    expect(names).not.toContain('typescript-language-server')
    expect(names).not.toContain('typescript-native')
  })

  it('treats a declaration as configured coverage for its file types', () => {
    const base = {
      table: TABLE,
      declared: declared({ solargraph: { fileTypes: ['.rb', '.rake', '.gemspec'] } }),
      present: new Set(['Gemfile']),
    }
    // Open: the declared Ruby server covers the group's `.rb`, so the group closes.
    expect(exampleGroups(base)).toEqual([])
    // Mutation on `.rb`: the declaration covers the file, so nothing is suggested.
    expect(exampleGroups({ ...base, fileName: 'lib/app.rb' })).toEqual([])
    // `.erb` is not declared coverage; the undeclared alternative is offered.
    const erb = exampleGroups({ ...base, fileName: 'views/app.erb' })
    expect(erb.flatMap((group) => group.members.map((member) => member.name))).toEqual(['ruby-lsp'])
  })

  it('lets a custom declaration cover its language, disabled or not', () => {
    for (const disabled of [false, true]) {
      const declaredCustom = declared({ 'my-rs': { fileTypes: ['.rs'], disabled } })
      // Open: `.rs` overlap closes the rust-analyzer group.
      expect(
        exampleGroups({
          table: TABLE,
          declared: declaredCustom,
          present: new Set(['Cargo.toml']),
        }),
      ).toEqual([])
      // Mutation on a `.rs` file: the declaration covers the file type.
      expect(
        exampleGroups({
          table: TABLE,
          declared: declaredCustom,
          present: new Set(['Cargo.toml']),
          fileName: 'src/main.rs',
        }),
      ).toEqual([])
    }
  })

  it('treats equivalent dotted and bare suffixes as declaration overlap', () => {
    for (const disabled of [false, true]) {
      expect(
        exampleGroups({
          table: TABLE,
          declared: declared({ 'my-go': { fileTypes: ['go'], disabled } }),
          present: new Set(['go.mod']),
        }),
      ).toEqual([])
    }
  })

  it('filters a mutation hint by the file the mutation touched', () => {
    const groups = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['package.json', 'Cargo.toml']),
      fileName: 'src/main.rs',
    })
    expect(groups.map((group) => group.key)).toEqual(['rust-analyzer'])
  })

  it('bounds how many groups one hint mentions', () => {
    const present = new Set(
      Object.values(TABLE)
        .flatMap((preset) => preset.rootMarkers ?? [])
        .map((marker) => marker),
    )
    const groups = exampleGroups({ table: TABLE, declared: declared({}), present })
    expect(groups.length).toBeLessThanOrEqual(MAX_EXAMPLE_GROUPS)
    expect(groups.length).toBeGreaterThan(0)
  })

  it('does not treat a repository root as language evidence', () => {
    // `.git` alone matches several entries upstream, but it says nothing about the
    // language of the workspace, so an open hint offers nothing for it.
    const opened = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['.git']),
    })
    expect(opened).toEqual([])

    // The same server still counts through a marker that is evidence.
    const swift = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['.git', 'Package.swift']),
    })
    expect(swift.flatMap((group) => group.members.map((member) => member.name))).toEqual([
      'sourcekit-lsp',
    ])

    // A write/edit is different: the file type is direct evidence, so the marker
    // blacklist does not block the mutation hint.
    const mutation = exampleGroups({
      table: TABLE,
      declared: declared({}),
      present: new Set(['.git']),
      fileName: 'notes.yaml',
    })
    expect(mutation.map((group) => group.key)).toEqual(['yamlls'])
  })

  it('matches markers at one level of the root only', () => {
    expect(markersPresent(['*.cabal'], new Set(['my.cabal']))).toBe(true)
    expect(markersPresent(['*.cabal'], new Set(['nested/other.cabal']))).toBe(false)
    expect(markersPresent(['prisma/schema.prisma'], new Set(['prisma/schema.prisma']))).toBe(true)
    expect(markersPresent([], new Set())).toBe(true)
    expect(markersPresent(['Cargo.toml'], new Set(['Cargo.toml']))).toBe(true)
    expect(markersPresent(['Cargo.toml'], new Set(['src/Cargo.toml']))).toBe(false)
    // A blacklisted marker needs explicit inclusion to count.
    expect(markersPresent(['.git'], new Set(['.git']))).toBe(false)
    expect(markersPresent(['.git'], new Set(['.git']), true)).toBe(true)
    expect(markersPresent(['Package.swift', '.git'], new Set(['.git']))).toBe(false)
    expect(markersPresent(['Package.swift', '.git'], new Set(['Package.swift', '.git']))).toBe(true)
  })

  it('compares file types as case-insensitive suffixes, as weaved does', () => {
    expect(handlesFile({ command: 'x', fileTypes: ['.rs'] }, 'src/MAIN.RS')).toBe(true)
    expect(handlesFile({ command: 'x', fileTypes: ['.rs'] }, 'src/main.ts')).toBe(false)
    expect(handlesFile({ command: 'x', fileTypes: ['Dockerfile'] }, 'Dockerfile')).toBe(true)
    expect(handlesFile({ command: 'x' }, 'main.rs')).toBe(false)
  })

  it('matches a shell-style glob, with `*` and `?` only', () => {
    expect(globMatches('*.cabal', 'my.cabal')).toBe(true)
    expect(globMatches('*.cabal', 'my.cabal.bak')).toBe(false)
    expect(globMatches('a?c', 'abc')).toBe(true)
    expect(globMatches('a?c', 'ac')).toBe(false)
    expect(globMatches('*', 'anything')).toBe(true)
    expect(globMatches('Cargo.toml', 'Cargo.toml')).toBe(true)
    expect(globMatches('Cargo.toml', 'cargo.toml')).toBe(false)
  })

  it('prints a servers document with only the entries it was given', () => {
    const document = serversDocument([
      { name: 'rust-analyzer', entry: exampleEntry(TABLE['rust-analyzer']) },
    ])
    const parsed: unknown = JSON.parse(document)
    expect(parsed).toEqual({
      servers: {
        'rust-analyzer': {
          command: 'rust-analyzer',
          args: [],
          fileTypes: ['.rs'],
          rootMarkers: ['Cargo.toml', 'rust-analyzer.toml'],
          initOptions: {},
          settings: { 'rust-analyzer': { checkOnSave: false } },
        },
      },
    })
  })

  it('prints bare entry fragments when the configuration already exists', () => {
    const entries = [
      { name: 'a', entry: exampleEntry(TABLE['rust-analyzer']) },
      { name: 'b', entry: exampleEntry(TABLE['clangd']) },
    ]
    const created = exampleText(entries, false)
    expect(JSON.parse(created)).toMatchObject({
      servers: { a: { command: 'rust-analyzer' }, b: { command: 'clangd' } },
    })

    const appended = exampleText(entries, true)
    expect(appended).not.toContain('"servers"')
    expect(appended).toContain('"a": {')
    expect(appended).toContain(',\n"b": {')
    // The fragment is exactly what belongs inside a `servers` object.
    expect(JSON.parse(`{${appended}}`)).toMatchObject({
      a: { command: 'rust-analyzer' },
      b: { command: 'clangd' },
    })
  })
})
