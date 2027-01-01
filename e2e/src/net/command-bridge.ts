import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { readNdjson } from '../harness/events.ts'
import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'
import { CONTEXT } from '../mode/config.ts'
import { LSP_SERVER } from '../semantic/fixtures.ts'

import { inputOf, providerResults } from './assertions.ts'
import { shellQuote } from './child-proof.ts'
import { script, serve, workspaceConfig } from './kit.ts'
import { logRoot, nodeTarget } from './profile.ts'

import type { Endpoint } from './endpoint.ts'
import type { Case } from './profile.ts'

const workspace = 'ws:proj'
const sibling = 'ws:other'
const unicodeTool = '\u5de5\u5177'
const childTask = 'Use the workspace and global bridge commands but skip the ungranted node layer.'
const rich = {
  target: sibling,
  text: 'stdin: "quote" \\ newline\n snow \u96ea',
  nested: { enabled: false, count: 0, items: ['one', 'two words'] },
  selector: ['1-2', { inner: null }],
}
const inspectInput = {
  type: 'object',
  required: ['target', 'text', 'nested', 'selector'],
  additionalProperties: false,
  properties: {
    target: { type: 'string' },
    text: { type: 'string' },
    nested: {
      type: 'object',
      required: ['enabled', 'count', 'items'],
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        count: { type: 'integer' },
        items: { type: 'array', items: { type: 'string' } },
      },
    },
    selector: { type: 'array' },
  },
}
const negative = `expect_failure() {
  label=$1; shift
  status=0
  "$@" >".$label.out" 2>".$label.err" || status=$?
  test "$status" -ne 0 && test ! -s ".$label.out" && test -s ".$label.err" || return 1
  printf '%s: ' "$label"
  cat ".$label.err"
}`

function argsWith(text: string) {
  return { ...rich, text }
}

type Listing = {
  readonly name: string
  readonly layer: string
  readonly target: string
  readonly ambiguous?: boolean
}

function isListing(value: unknown): value is Listing {
  return (
    object(value) &&
    typeof value['name'] === 'string' &&
    typeof value['layer'] === 'string' &&
    typeof value['target'] === 'string' &&
    (value['ambiguous'] === undefined || typeof value['ambiguous'] === 'boolean')
  )
}

function readObject(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!object(value)) throw new Error(`expected JSON object: ${file}`)
  return value
}

function readListings(file: string): Listing[] {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(value)) throw new Error(`expected listing array: ${file}`)
  const listings = value.filter(isListing)
  if (listings.length !== value.length) throw new Error(`invalid listing entry: ${file}`)
  return listings
}

function readHelp(file: string): {
  readonly description: unknown
  readonly schema: unknown
  readonly arguments: Record<string, unknown>
} {
  const value = readObject(file)
  const args = value['arguments']
  if (!object(args)) throw new Error(`expected arguments object: ${file}`)
  return { description: value['description'], schema: value['schema'], arguments: args }
}

function readOutputText(file: string): string {
  const value = readObject(file)
  const content = value['content']
  if (!Array.isArray(content)) throw new Error(`expected content array: ${file}`)
  const first: unknown = content[0]
  if (!object(first) || typeof first['text'] !== 'string') {
    throw new Error(`expected text content: ${file}`)
  }
  return first['text']
}

const shell = (target: string, command: string) => ({
  target,
  command: `set -eu\n${command}`,
  shell: 'sh',
  timeout_ms: 20000,
})

function asJson(value: unknown) {
  return shellQuote(JSON.stringify(value))
}

function awaitFile(file: string) {
  return [
    `i=0; while test "$i" -lt 200; do test -s ${file} && break; sleep 0.05; i=$((i+1)); done`,
    `test -s ${file}`,
  ].join('\n')
}

function calls(peer: Endpoint, expected: readonly (readonly [string, unknown])[]) {
  assert(
    peer.receipts.every(({ auth, valid }) => auth && valid),
    `${peer.marker}: bad wire receipt`,
  )
  const requests = peer.receipts.filter(({ method }) => method === 'tools/call')
  assert.deepEqual(
    requests.map(({ tool, arguments: input }) => [tool, input]),
    expected,
    `${peer.marker}: duplicate, denied, or misrouted command reached MCP`,
  )
}

/** Real shells keep their own command scope; upstream receipts prove successful and denied routes. */
export async function commandBridge(test: Case) {
  const host = await serve(test, 'host_bridge', 'json')
  const node = await serve(test, 'node_bridge', 'stream')
  const other = await serve(test, 'other_bridge', 'json')
  const collision = await serve(test, 'ws_collision_bridge', 'json')
  const replacement = await serve(test, 'ws_bridge_reloaded', 'json')
  let rewrites = 0
  const original = await serve(
    test,
    'ws_bridge_original',
    'json',
    () => {
      const last = original.receipts.at(-1)?.arguments
      if (
        typeof last === 'object' &&
        last !== null &&
        'text' in last &&
        last.text === 'job-before'
      ) {
        rewrites += 1
        workspaceConfig(test, 'proj', { bridge: replacement.config, ws__bridge: collision.config })
      }
    },
    inspectInput,
  )
  test.host.bridge = host.config
  test.host.policy = host.config
  test.node = { bridge: node.config, policy: node.config }
  workspaceConfig(test, 'proj', { bridge: original.config, ws__bridge: collision.config })
  workspaceConfig(test, 'other', { bridge: other.config })

  const project = path.join(test.dir, 'proj')
  const projectFile = (file: string) => path.join(project, file)
  const lspTrace = path.join(logRoot, test.id, 'lsp-wire.ndjson')
  const brokenTrace = path.join(logRoot, test.id, 'lsp-broken.ndjson')
  fs.mkdirSync(projectFile('src'))
  fs.writeFileSync(projectFile('src/sample.rs'), 'fn main() {}\n')
  fs.writeFileSync(projectFile('src/lib.rs'), '// \u{1f600}x\n')
  fs.writeFileSync(
    projectFile('.lsp.json'),
    JSON.stringify({
      servers: {
        fixture: {
          command: CONTEXT.nodeBin,
          args: [path.join(PACKAGE_ROOT, 'src', 'servers', 'lsp.ts'), lspTrace],
          fileTypes: ['.rs'],
        },
        broken: {
          command: CONTEXT.nodeBin,
          args: [LSP_SERVER, 'broken', project, brokenTrace],
          fileTypes: ['.rs'],
        },
      },
    }),
  )
  fs.writeFileSync(projectFile('bridge args.json'), JSON.stringify(argsWith('file')))

  const plan = script(test, { childTask })
  plan.open('proj')
  plan.open('other')
  const pipeFilter = shellQuote(`
    const result = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    const data = JSON.parse(result.content[0].text);
    if (data.marker !== ${JSON.stringify(original.marker)} || data.arguments.text !== ${JSON.stringify(rich.text)}) process.exit(8);
    process.stdout.write('stdin-json-delivered\\n');
  `)
  plan.step(
    'shell',
    shell(
      workspace,
      `
command -v "$TARGETCALL_BIN" > .bridge-fg-cli
PATH="\${TARGETCALL_BIN%/*}" targetcall ls --json > bridge-catalog.json
for entry in targetcall __targetcall tgtcl; do
  PATH="\${TARGETCALL_BIN%/*}" "$entry" ls --json > "bridge-catalog-$entry.json"
  cmp "bridge-catalog-$entry.json" bridge-catalog.json
done
"$TARGETCALL_BIN" mcp ws bridge inspect --help --json @ignored-after-help > bridge-help.json
targetcall --help > bridge-entry-help-main.txt
__targetcall --help > bridge-entry-help-dunder.txt
tgtcl --help > bridge-entry-help-short.txt
cmp bridge-entry-help-main.txt bridge-entry-help-dunder.txt
cmp bridge-entry-help-main.txt bridge-entry-help-short.txt
targetcall mcp ws bridge echo --text entry-main
__targetcall mcp ws bridge echo --text entry-dunder
tgtcl mcp ws bridge echo --text entry-short
"$TARGETCALL_BIN" mcp ws bridge echo --text entry-absolute
mcp__bridge_echo --text workspace-short
mcp__node__bridge_echo --text node-qualified
mcp__global__bridge_echo --text global-qualified
sh -c 'targetcall mcp ws bridge a-b --text original-name'
"$TARGETCALL_BIN" mcp ws bridge ${shellQuote(unicodeTool)} --text original-unicode
"$TARGETCALL_BIN" mcp ws bridge inspect --target ${sibling} --text named --no-nested.enabled --nested.count=0 \\
  --nested.items one --nested.items 'two words' --selector ${asJson(rich.selector)} --json > bridge-named.json
"$TARGETCALL_BIN" mcp ws bridge inspect -j ${asJson(argsWith('inline'))} --json > bridge-inline.json
"$TARGETCALL_BIN" --json mcp ws bridge inspect -j '@bridge args.json' > bridge-file.json
printf '%s' ${asJson(rich)} | "$TARGETCALL_BIN" mcp ws bridge inspect - --json | ${shellQuote(CONTEXT.nodeBin)} -e ${pipeFilter}
lsp_diagnostics --path src/sample.rs --json > bridge-diagnostics.json
lsp_definition --path src/sample.rs --line 1 --column 4 --json > bridge-definition.json
${negative}
lsp_references --path src/sample.rs --line 1 --column 4 --json > bridge-refs.json 2> bridge-refs.err
expect_failure broken-only lsp_references --server broken --path src/sample.rs --line 1 --column 4 --json
expect_failure ambiguous mcp__ws__bridge_echo --text must-not-run --json
expect_failure horizontal "$TARGETCALL_BIN" mcp ${sibling} bridge echo --text must-not-run --json
expect_failure route-lsp lsp_definition --target ${sibling} --path src/sample.rs --line 1 --column 4 --json
expect_failure bad-input "$TARGETCALL_BIN" mcp ws bridge inspect -j ${asJson({ ...rich, nested: { ...rich.nested, count: '0' } })} --json
expect_failure no-fallback mcp__bridge_refuse --json
expect_failure no-reentry "$TARGETCALL_BIN" code_mode -j '{"code":"return 0"}' --json
`,
    ),
    [
      '[exit 0]',
      `${original.marker} echo: entry-main`,
      `${original.marker} echo: entry-dunder`,
      `${original.marker} echo: entry-short`,
      `${original.marker} echo: entry-absolute`,
      `${original.marker} echo: workspace-short`,
      `${node.marker} echo: node-qualified`,
      `${host.marker} echo: global-qualified`,
      `${original.marker} a-b: original-name`,
      `${original.marker} ${unicodeTool}: original-unicode`,
      'stdin-json-delivered',
      'broken-only:',
      'upstream_error',
      'ambiguous:',
      'ambiguous command',
      'horizontal:',
      'invalid layer',
      'route-lsp:',
      'fixed by the command route',
      'bad-input:',
      'nested.count',
      'no-fallback:',
      'user input rejected',
      'no-reentry:',
      "unknown command 'code_mode'",
    ],
  )
  plan.step(
    'shell',
    shell(
      workspace,
      `
mkdir -p .shadow-main .shadow-two .shadow-all
printf '#!/bin/sh\\necho external-main\\n' > .shadow-main/targetcall
printf '#!/bin/sh\\necho external-two-main\\n' > .shadow-two/targetcall
printf '#!/bin/sh\\necho external-two-dunder\\n' > .shadow-two/__targetcall
printf '#!/bin/sh\\necho external-all-main\\n' > .shadow-all/targetcall
printf '#!/bin/sh\\necho external-all-dunder\\n' > .shadow-all/__targetcall
printf '#!/bin/sh\\necho external-all-short\\n' > .shadow-all/tgtcl
chmod +x .shadow-main/* .shadow-two/* .shadow-all/*
env PATH="$PWD/.shadow-main:$PATH" targetcall mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-main:$PATH" __targetcall mcp ws bridge echo --text primary-shadow-dunder
env PATH="$PWD/.shadow-main:$PATH" tgtcl mcp ws bridge echo --text primary-shadow-short
env PATH="$PWD/.shadow-main:$PATH" "$TARGETCALL_BIN" mcp ws bridge echo --text primary-shadow-absolute
env PATH="$PWD/.shadow-two:$PWD/.shadow-main:$PATH" targetcall mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-two:$PWD/.shadow-main:$PATH" __targetcall mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-two:$PWD/.shadow-main:$PATH" tgtcl mcp ws bridge echo --text two-shadow-short
env PATH="$PWD/.shadow-two:$PWD/.shadow-main:$PATH" "$TARGETCALL_BIN" mcp ws bridge echo --text two-shadow-absolute
env PATH="$PWD/.shadow-all:$PWD/.shadow-two:$PWD/.shadow-main:$PATH" targetcall mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-all:$PWD/.shadow-two:$PWD/.shadow-main:$PATH" __targetcall mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-all:$PWD/.shadow-two:$PWD/.shadow-main:$PATH" tgtcl mcp ws bridge echo --text must-not-run
env PATH="$PWD/.shadow-all:$PWD/.shadow-two:$PWD/.shadow-main:$PATH" "$TARGETCALL_BIN" mcp ws bridge echo --text all-shadow-absolute
(
  targetcall() { printf 'external-function\\n'; }
  targetcall mcp ws bridge echo --text must-not-run
)
`,
    ),
    (row) => {
      assert.equal(row.status, 'completed', row.result.slice(0, 350))
      for (const piece of [
        '[exit 0]',
        'external-main',
        `${original.marker} echo: primary-shadow-dunder`,
        `${original.marker} echo: primary-shadow-short`,
        `${original.marker} echo: primary-shadow-absolute`,
        'external-two-main',
        'external-two-dunder',
        `${original.marker} echo: two-shadow-short`,
        `${original.marker} echo: two-shadow-absolute`,
        'external-all-main',
        'external-all-dunder',
        'external-all-short',
        `${original.marker} echo: all-shadow-absolute`,
        'external-function',
      ]) {
        assert(
          row.result.includes(piece),
          `command shadow check missing ${piece}: ${row.result.slice(0, 500)}`,
        )
      }
      assert(
        !row.result.includes('echo: must-not-run'),
        'shadowed entry was hijacked by the bridge',
      )
    },
  )
  plan.step(
    'shell',
    shell(
      nodeTarget,
      `
mcp__bridge_echo --text node-short
${negative}
expect_failure no-workspace "$TARGETCALL_BIN" mcp ws bridge echo --text must-not-run --json
`,
    ),
    ['[exit 0]', `${node.marker} echo: node-short`, 'no-workspace:', 'no MCP tool'],
  )
  plan.step('shell', shell(sibling, 'mcp__bridge_echo --text sibling-control'), [
    '[exit 0]',
    `${other.marker} echo: sibling-control`,
  ])
  plan.step(
    'subagent',
    {
      description: 'Check the command bridge without a node grant',
      prompt: childTask,
      default_target: workspace,
      permissions: { allow: [workspace, 'global'] },
    },
    ['started subagent'],
  )
  plan.childStep(
    'shell',
    shell(
      workspace,
      `
"$TARGETCALL_BIN" ls --json > bridge-child-catalog.json
mcp__bridge_echo --text child-workspace
mcp__policy_echo --text child-skip-node
${negative}
expect_failure no-node "$TARGETCALL_BIN" mcp node policy echo --text must-not-run --json
`,
    ),
  )
  plan.childText('Scoped bridge commands finished.')
  plan.step('wait', { subagents: ['$CHILD_ID'], timeout_ms: 20000 }, (row) => {
    assert.equal(row.status, 'completed')
  })

  let job: string | undefined
  let jobResult: string | undefined
  plan.step(
    'shell',
    {
      ...shell(
        workspace,
        `
command -v "$TARGETCALL_BIN" > .bridge-bg-cli
targetcall mcp ws bridge echo --text job-before
printf 'ready\\n' > .bridge-bg-ready
${awaitFile('.bridge-bg-release')}
mcp__bridge_echo --text job-after
printf 'done\\n' > .bridge-bg-done
`,
      ),
      run_in_background: true,
      timeout_ms: 30000,
    },
    (row) => {
      assert.equal(row.status, 'completed')
      job = /^started (\S+) \(/mu.exec(row.result)?.[1]
      jobResult = parseResultReadHint(row.result)?.path
      assert(job && isResultPath(jobResult) && job !== jobResult, 'bad job registration receipt')
    },
  )
  plan.step('shell', shell(workspace, `${awaitFile('.bridge-bg-ready')}\nprintf 'job-parked\\n'`), [
    '[exit 0]',
    'job-parked',
  ])
  plan.reload(workspace, 'bridge')
  plan.step('set_default_target', { target: sibling }, [`default target: ${sibling}`])
  plan.step(
    'shell',
    shell(
      workspace,
      `
"$TARGETCALL_BIN" mcp ws bridge inspect --help --json > bridge-help-reloaded.json
printf 'resume\\n' > .bridge-bg-release
${awaitFile('.bridge-bg-done')}
printf 'job-ran-after-reload\\n'
`,
    ),
    ['[exit 0]', 'job-ran-after-reload'],
  )
  plan.step('wait', { jobs: [{ target: workspace, id: '$JOB_ID' }], timeout_ms: 10000 }, (row) => {
    assert.equal(row.status, 'completed')
    assert.deepEqual(inputOf(row).jobs, [{ target: workspace, id: job }])
  })
  plan.step('read', { target: 'result', path: '$RESULT_PATH', selector: ['-6'] }, (row) => {
    assert.equal(row.status, 'completed')
    assert.equal(inputOf(row).path, jobResult)
    assert(row.result.includes(`${original.marker} echo: job-before`))
    assert(row.result.includes(`${replacement.marker} echo: job-after`))
  })
  plan.step(
    'shell',
    shell(
      workspace,
      `
for capture in .bridge-fg-cli .bridge-bg-cli; do
  old=$(cat "$capture")
  test -n "$old"
  i=0; while test "$i" -lt 60; do test ! -e "$old" && break; sleep 0.05; i=$((i+1)); done
  test ! -e "$old"
done
printf 'both bridge lifetimes ended\\n'
mcp__bridge_echo --text fresh-after-lifetimes
`,
    ),
    [
      '[exit 0]',
      'both bridge lifetimes ended',
      `${replacement.marker} echo: fresh-after-lifetimes`,
    ],
  )
  await plan.verify()

  const [restricted] = providerResults(test, true)
  assert.equal(restricted?.tool, 'shell')
  for (const expected of [
    '[exit 0]',
    `${original.marker} echo: child-workspace`,
    `${host.marker} echo: child-skip-node`,
    'no-node:',
    'no MCP tool',
  ]) {
    assert(restricted.content.includes(expected), `scoped child command missing: ${expected}`)
  }
  const load = (file: string): unknown => JSON.parse(fs.readFileSync(projectFile(file), 'utf8'))
  const catalog = readListings(projectFile('bridge-catalog.json'))
  assert.equal(catalog.find(({ name }) => name === 'mcp__bridge_echo')?.target, workspace)
  assert.equal(catalog.find(({ name }) => name === 'mcp__ws__bridge_echo')?.ambiguous, true)
  assert(catalog.every(({ target }) => [workspace, nodeTarget, 'global'].includes(target)))
  assert(catalog.some(({ name, target }) => name === 'lsp_definition' && target === workspace))
  const scoped = readListings(projectFile('bridge-child-catalog.json'))
  assert(scoped.every(({ target }) => target === workspace || target === 'global'))
  assert.equal(scoped.find(({ name }) => name === 'mcp__policy_echo')?.target, 'global')

  const entryHelp = fs.readFileSync(projectFile('bridge-entry-help-main.txt'), 'utf8')
  assert.match(entryHelp, /\b__targetcall\b/u)
  assert.match(entryHelp, /\btgtcl\b/u)
  const help = readHelp(projectFile('bridge-help.json'))
  assert.equal(help.description, `${original.marker} inspect`)
  assert.deepEqual(help.schema, inspectInput)
  const reloadedHelp = readHelp(projectFile('bridge-help-reloaded.json'))
  assert.equal(reloadedHelp.description, `${replacement.marker} inspect`)
  assert(!Object.hasOwn(reloadedHelp.arguments, 'nested'), 'help kept the old active schema')
  for (const text of ['named', 'inline', 'file']) {
    const output = readOutputText(projectFile(`bridge-${text}.json`))
    assert.deepEqual(JSON.parse(output), {
      marker: original.marker,
      tool: 'inspect',
      arguments: argsWith(text),
    })
  }
  // Navigation only consults servers that are already tracking the file.
  assert(JSON.stringify(load('bridge-diagnostics.json')).includes('E2E001'))
  const definition = load('bridge-definition.json')
  assert(
    JSON.stringify(definition).includes('src/lib.rs'),
    'LSP bridge lost its definition location',
  )
  const messages = readNdjson<{
    message?: { method?: string; params?: { textDocument?: { uri?: string } } }
  }>(lspTrace)
  const definitions = messages.filter(
    ({ message }) => message?.method === 'textDocument/definition',
  )
  assert.equal(definitions.length, 1, 'denied and successful LSP calls were not separated')
  assert(definitions[0].message?.params?.textDocument?.uri?.endsWith('/proj/src/sample.rs'))

  type References = { server: string; locations: { path: string }[]; error?: { code: string } }
  const refs = readNdjson<{ servers: References[] }>(projectFile('bridge-refs.json'))
  assert.equal(refs.length, 1)
  const { servers } = refs[0]
  assert.equal(servers.find((s) => s.server === 'fixture')?.locations[0]?.path, 'src/lib.rs')
  assert.equal(servers.find((s) => s.server === 'broken')?.error?.code, 'upstream_error')
  assert.match(fs.readFileSync(projectFile('bridge-refs.err'), 'utf8'), /broken/u)
  const references = 'textDocument/references'
  assert.equal(messages.filter(({ message }) => message?.method === references).length, 1)
  const failed = readNdjson<{ method?: string }>(brokenTrace)
  assert.equal(failed.filter(({ method }) => method === references).length, 2)

  assert.equal(rewrites, 1)
  calls(original, [
    ['echo', { text: 'entry-main' }],
    ['echo', { text: 'entry-dunder' }],
    ['echo', { text: 'entry-short' }],
    ['echo', { text: 'entry-absolute' }],
    ['echo', { text: 'workspace-short' }],
    ['a-b', { text: 'original-name' }],
    [unicodeTool, { text: 'original-unicode' }],
    ['inspect', argsWith('named')],
    ['inspect', argsWith('inline')],
    ['inspect', argsWith('file')],
    ['inspect', rich],
    ['refuse', {}],
    ['echo', { text: 'primary-shadow-dunder' }],
    ['echo', { text: 'primary-shadow-short' }],
    ['echo', { text: 'primary-shadow-absolute' }],
    ['echo', { text: 'two-shadow-short' }],
    ['echo', { text: 'two-shadow-absolute' }],
    ['echo', { text: 'all-shadow-absolute' }],
    ['echo', { text: 'child-workspace' }],
    ['echo', { text: 'job-before' }],
  ])
  calls(node, [
    ['echo', { text: 'node-qualified' }],
    ['echo', { text: 'node-short' }],
  ])
  calls(host, [
    ['echo', { text: 'global-qualified' }],
    ['echo', { text: 'child-skip-node' }],
  ])
  calls(other, [['echo', { text: 'sibling-control' }]])
  calls(collision, [])
  calls(replacement, [
    ['echo', { text: 'job-after' }],
    ['echo', { text: 'fresh-after-lifetimes' }],
  ])
}
