import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadDocuments } from '../../../src/resources/docs/docs.macro.ts'

const roots: string[] = []

function documentRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'grimoire-docs-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Markdown build-time discovery', () => {
  it('discovers new and nested pages without a TypeScript registry', () => {
    const root = documentRoot()
    mkdirSync(path.join(root, 'guides'), { recursive: true })
    writeFileSync(path.join(root, 'index.md'), '# Root index\n', 'utf8')
    writeFileSync(path.join(root, 'nodes.md'), '# Nodes\n', 'utf8')
    writeFileSync(path.join(root, 'guides', 'search.md'), '# Search guide\n', 'utf8')
    writeFileSync(path.join(root, 'guides', 'ignored.txt'), 'not Markdown\n', 'utf8')

    expect(loadDocuments(root)).toEqual({
      'res://docs/nodes': '# Nodes\n',
      'res://docs/guides/search': '# Search guide\n',
      'res://docs/index': '# Root index\n',
      'res://docs': '# Root index\n',
    })
  })

  it('fails with the document root in the error when it is unavailable', () => {
    const root = path.join(documentRoot(), 'missing')

    expect(() => loadDocuments(root)).toThrow(root)
  })
})
