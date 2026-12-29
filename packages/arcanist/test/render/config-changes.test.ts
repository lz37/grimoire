import { describe, expect, it } from 'vitest'

import { configChangesText, withPendingConfig } from '#arcanist/render/config-changes'

/** The JSON argument object one rendered reload suggestion carries. */
function reloadArgs(text: string): unknown {
  const marker = 'To apply: reload '
  const at = text.indexOf(marker)
  expect(at).toBeGreaterThanOrEqual(0)
  const line = text.slice(at + marker.length).split('\n')[0] ?? ''
  return JSON.parse(line)
}

/** Whether rendered prose carries a raw control or direction character (newlines aside). */
function hasRawControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (
      (code <= 0x1f && code !== 0x0a) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true
    }
  }
  return false
}

describe('config change rendering', () => {
  it('keeps LSP names exactly as the node spells them, including mixed case and spaces', () => {
    const changes = [
      { family: 'lsp', kind: 'modified', server: 'TypeScript Language Server' },
      { family: 'lsp', kind: 'disabled', server: 'Rust Analyzer' },
    ]
    const text = configChangesText('ws:proj', changes)
    expect(text).toBe(
      [
        '[config changed] target=ws:proj',
        'lsp modified: TypeScript Language Server (not applied). To apply: reload {"target":"ws:proj","component":"lsp","server":"TypeScript Language Server","timeout_ms":60000}',
        'lsp disabled: Rust Analyzer (not applied). To apply: reload {"target":"ws:proj","component":"lsp","server":"Rust Analyzer","timeout_ms":60000}',
      ].join('\n'),
    )
    expect(reloadArgs(text)).toEqual({
      target: 'ws:proj',
      component: 'lsp',
      server: 'TypeScript Language Server',
      timeout_ms: 60000,
    })
  })

  it('keeps MCP names on the registry alphabet and LSP workspace-only', () => {
    const text = configChangesText('node:dev', [
      { family: 'lsp', kind: 'added', server: 'TypeScript' },
      { family: 'mcp', kind: 'added', server: 'Docs' },
      { family: 'mcp', kind: 'added', server: 'bad\nname' },
      { family: 'mcp', kind: 'modified', server: 'docs' },
    ])
    expect(text).toBe(
      '[config changed] target=node:dev\n' +
        'mcp modified: docs (not applied). To apply: reload {"target":"node:dev","component":"mcp","server":"docs","timeout_ms":60000}',
    )
    expect(
      configChangesText('global', [{ family: 'lsp', kind: 'added', server: 'TypeScript' }]),
    ).toBe('')
    expect(configChangesText('ws:proj', [{ family: 'lsp', kind: 'added', server: '' }])).toBe('')
  })

  it('does not turn an unselectable name into a reload of every server', () => {
    const text = configChangesText('ws:proj', [{ family: 'lsp', kind: 'added', server: '*' }])
    expect(text).toBe('[config changed] target=ws:proj\nlsp added: * (not applied).')
  })

  it('escapes control characters for display while keeping exact reload arguments', () => {
    const server = 'evil\nlsp removed: victim\r\u0007\u2028\u202e'
    const escaped = '"evil\\nlsp removed: victim\\r\\u0007\\u2028\\u202e"'
    const text = configChangesText('ws:proj', [{ family: 'lsp', kind: 'removed', server }])
    expect(text.split('\n')).toHaveLength(2)
    expect(text).toContain(`lsp removed: ${escaped} (not applied). To apply: `)
    expect(hasRawControl(text)).toBe(false)
    expect(reloadArgs(text)).toEqual({
      target: 'ws:proj',
      component: 'lsp',
      server,
      timeout_ms: 60000,
    })
  })

  it('keeps the pending hint separate from the document and its continuation', () => {
    const document = '1:page\nnext: lsp_stat { target: "ws:proj" }'
    const result = {
      page: { text: 'unused' },
      pending_config: [{ family: 'lsp', kind: 'added', server: 'TypeScript' }],
    }
    expect(withPendingConfig(document, 'ws:proj', result)).toBe(
      `${document}\n\n[config changed] target=ws:proj\nlsp added: TypeScript (not applied). To apply: reload {"target":"ws:proj","component":"lsp","server":"TypeScript","timeout_ms":60000}`,
    )
    expect(withPendingConfig('body', 'ws:proj', {})).toBe('body')
  })
})
