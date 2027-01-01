import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { launchSdk } from '../compact/dsh.ts'
import { assistantMessage, functionCallItem, inputItems, itemText } from '../compact/protocol.ts'
import { startResponsesProvider } from '../compact/provider.ts'
import { object } from '../harness/arguments.ts'
import { REPO_ROOT } from '../harness/context.ts'

import { measureNative } from './measure-native.ts'

import type { SdkClient } from '../compact/dsh.ts'
import type { CapturedRequest } from '../compact/provider.ts'

const arms = ['baseline', 'prune', 'shake', 'snap', 'summary', 'no-gain'] as const
type Arm = (typeof arms)[number]
const model = 'fixture-model'
const providerName = 'measure'
const profile = 'measure-continuity'
const seed = 'Seed the two synthetic continuity results.'
const next = 'Continue from the synthetic fixture.'
const fullBody =
  'MEASURE-FIXTURE-HEAD\n' +
  'Archive inspection: ordered synthetic output for continuity and lookup.\n'.repeat(448) +
  'MEASURE-FIXTURE-TAIL\n'

async function profilePatch(
  root: string,
  dshHome: string,
  arm: Arm,
  baseURL: string,
  bodyPath: string,
  resultPath: string,
) {
  const directory = join(dshHome, 'profiles', profile)
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({
      name: profile,
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } },
    }),
  )
  await writeFile(join(directory, 'cordis.yml'), '[]\n')
  await writeFile(join(directory, 'cordis.patch.yml'), '[]\n')
  const source = pathToFileURL(
    join(REPO_ROOT, 'packages', 'dsh-modify-memory', 'test', 'measure-host.ts'),
  ).href
  const patch = join(root, 'measure.patch.yml')
  await writeFile(
    patch,
    `- id: llm-pi-ai
  config:
    providers:
      ${providerName}:
        displayName: Continuity fixture
        api: openai-responses
        baseURL: ${JSON.stringify(baseURL)}
        apiKeyEnv: MEASURE_LOOPBACK_KEY
        models:
          - id: ${model}
            name: Continuity fixture
            contextWindow: 65536
            maxTokens: 1024
            input: [text, image]
- id: agent-default-model
  config: { provider: ${providerName}, model: ${model} }
- id: session-title-llm
  disabled: true
- id: tool-result-pruner
  disabled: true
- id: command-compact
  disabled: true
- id: compaction-basic
  disabled: true
- insert:
    - id: measure-continuity
      name: ${JSON.stringify(source)}
      config: ${JSON.stringify({ arm, bodyPath, resultPath, probePrompt: next })}
`,
  )
  return patch
}

function wireComparison(before: CapturedRequest, after: CapturedRequest, fixture: string) {
  const original = inputItems(before.body)
  const projected = inputItems(after.body)
  const encodedFixture = JSON.stringify(fixture).slice(1, -1)
  const outputCount = (items: typeof original) =>
    items.filter(
      (item) =>
        item.type === 'function_call_output' &&
        JSON.stringify(item['output']).includes(encodedFixture),
    ).length
  assert.equal(outputCount(original), 2, 'Both original fixture bodies must reach the provider')
  let common = 0
  while (
    common < Math.min(original.length, projected.length) &&
    JSON.stringify(original[common]) === JSON.stringify(projected[common])
  )
    common++
  const images = []
  let visibleHistoryRefs = 0
  for (const item of projected) {
    const output = item['output']
    const text =
      item.type === 'function_call_output' && typeof output === 'string' ? output : itemText(item)
    visibleHistoryRefs += text.match(/read_history\(\{"seq":\d+\}\)/gu)?.length ?? 0
    if (!Array.isArray(item['content'])) continue
    const parts: readonly unknown[] = item['content']
    for (const part of parts) {
      if (!object(part) || part['type'] !== 'input_image') continue
      const uri = part['image_url']
      assert(typeof uri === 'string')
      const prefix = /^data:(image\/(?:png|jpeg));base64,/u.exec(uri)
      assert(prefix, 'Expected an inline provider image')
      const mediaType = prefix[1]
      // The stock route can transcode the saved PNG to a request JPEG.
      const bytes = Buffer.from(uri.slice(prefix[0].length), 'base64')
      assert(
        bytes.length > 24 &&
          (mediaType === 'image/png'
            ? bytes.readBigUInt64BE() === 0x89504e470d0a1a0an
            : bytes.readUInt16BE() === 0xffd8),
        'Invalid request image bytes',
      )
      images.push({ mediaType, encodedBytes: Buffer.byteLength(uri), bytes: bytes.length })
    }
  }
  return {
    beforeBytes: Buffer.byteLength(before.rawBody),
    afterBytes: Buffer.byteLength(after.rawBody),
    unchangedInputPrefixItems: common,
    priorInputItems: original.length,
    headerUnchanged:
      before.body['instructions'] === after.body['instructions'] &&
      JSON.stringify(before.body['tools']) === JSON.stringify(after.body['tools']),
    fullBodyCopiesAfter: outputCount(projected),
    visibleHistoryRefs,
    images,
  }
}

async function measureArm(root: string, arm: Arm) {
  await mkdir(root)
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const tmp = join(root, 'tmp')
  const workspace = join(root, 'workspace')
  await Promise.all([mkdir(home), mkdir(tmp), mkdir(workspace)])
  const bodyPath = join(root, 'tool-body.txt')
  const resultPath = join(root, 'result.json')
  const fixture = arm === 'no-gain' ? 'tiny synthetic result' : fullBody
  await writeFile(bodyPath, fixture, { mode: 0o600 })
  const provider = await startResponsesProvider({
    model,
    handler(request) {
      return {
        kind: 'items',
        items:
          request.seq === 0
            ? [
                functionCallItem('fc_transient', 'call_transient', 'measure_transient', {}),
                functionCallItem('fc_payload', 'call_payload', 'measure_payload', {}),
              ]
            : [
                assistantMessage(
                  `msg_fixture_${request.seq}`,
                  'The two synthetic results were received; consult the retained lookup before reuse.',
                ),
              ],
      }
    },
  })
  let sdk: SdkClient | undefined
  const sessionId = 'measure-continuity'
  let stage = 'profile'
  try {
    const patchPath = await profilePatch(root, dshHome, arm, provider.baseURL, bodyPath, resultPath)
    sdk = launchSdk({
      dsh: process.env.DSH_BIN ?? 'dsh',
      boot: 1,
      profile,
      patchPath,
      cwd: workspace,
      logDir: root,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        DSH_HOME: dshHome,
        TMPDIR: tmp,
        DSH_TELEMETRY_DISABLED: '1',
        MEASURE_LOOPBACK_KEY: 'synthetic-not-a-provider-key',
      },
    })
    const client = sdk
    await client.request(
      'initialize',
      { cwd: workspace, provider: providerName, model },
      { timeoutMs: 8_000 },
    )
    stage = 'seed'
    await client.request(
      'session/prompt',
      { sessionId, contentBlocks: [{ type: 'text', text: seed }] },
      { timeoutMs: 4_000 },
    )
    await client.request('session/wait', { sessionId }, { timeoutMs: 6_000 })
    const before = provider.requests[1]
    assert(before)
    assert.equal(provider.requests.length, 2)
    const seedReason = client.events.findLast(({ type }) => type === 'turn/end')?.data['reason']
    assert(object(seedReason) && seedReason['kind'] === 'completed', 'Fixture seed did not settle')
    stage = 'follow-up'
    const started = performance.now()
    await client.request(
      'session/prompt',
      { sessionId, contentBlocks: [{ type: 'text', text: next }] },
      { timeoutMs: 4_000 },
    )
    await client.request('session/wait', { sessionId }, { timeoutMs: 6_000 })
    const followUpIncludingMaintenanceMs = Math.round((performance.now() - started) * 100) / 100
    const report: unknown = JSON.parse(await readFile(resultPath, 'utf8'))
    assert(object(report))
    const after = provider.requests.at(-1)
    const analysisRequests = provider.requests.slice(2, -1)
    assert(after)
    assert.equal(after.seq, arm === 'summary' ? 3 : 2)
    const reason = client.events.findLast(({ type }) => type === 'turn/end')?.data['reason']
    assert(object(reason) && reason['kind'] === 'completed', 'Measured follow-up did not settle')
    const wire = wireComparison(before, after, fixture)
    const expectedCopies = arm === 'baseline' || arm === 'no-gain' ? 2 : arm === 'prune' ? 1 : 0
    assert.equal(wire.fullBodyCopiesAfter, expectedCopies)
    if (arm === 'prune' || arm === 'shake' || arm === 'snap')
      assert(
        wire.visibleHistoryRefs >= 2 - expectedCopies,
        'Recovery references did not reach the provider',
      )
    assert.equal(wire.images.length > 0, arm === 'snap')
    stage = 'shutdown'
    await client.shutdown()
    const paths = await readdir(dshHome, { recursive: true })
    assert(
      !paths.some((name) => /(?:^|[/\\])(?:pglite|sending\.sqlite)(?:$|[/\\])/u.test(name)),
      'Unused profile opened a Sending backend',
    )
    return {
      arm,
      fixtureBytes: Buffer.byteLength(fixture),
      ...report,
      wire,
      followUpIncludingMaintenanceMs,
      requests: {
        seed: 2,
        maintenance: analysisRequests.length,
        followUp: 1,
        maintenanceBytes: analysisRequests.reduce(
          (n, request) => n + Buffer.byteLength(request.rawBody),
          0,
        ),
      },
      queueBackendCreated: false,
    }
  } catch {
    throw new Error(`${arm}: ${stage}`)
  } finally {
    try {
      await sdk?.kill()
    } finally {
      await provider.close()
    }
  }
}

async function main() {
  const [phase = 'all', ...args] = process.argv.slice(2)
  if (phase === '--help') {
    console.log(
      'Usage: node e2e/src/continuity/measure.ts [all|queue|compaction|native|baseline|prune|shake|snap|summary|no-gain]\nSENDING_TEST_POSTGRES_URL: disposable PostgreSQL on 127.0.0.1 (optional).\nMEASURE_NATIVE_DIR: synthetic compact proof directory from e2e:compact (required for native and all).',
    )
    return
  }
  const single = arms.find((arm) => arm === phase)
  if (args.length > 0 || (!single && !['all', 'queue', 'compaction', 'native'].includes(phase))) {
    console.error('Choose a measurement phase; see --help.')
    process.exitCode = 2
    return
  }
  const proof = process.env.MEASURE_NATIVE_DIR
  if ((phase === 'all' || phase === 'native') && !proof) {
    console.error('Set MEASURE_NATIVE_DIR to the isolated e2e:compact artifact directory.')
    process.exitCode = 2
    return
  }
  const root = await mkdtemp(join(tmpdir(), 'grimoire-measure-'))
  let stage = 'queue'
  try {
    const report: Record<string, unknown> = {
      method:
        'one offline synthetic sample per arm; tokens and visual prices are estimates, not billing; prefix equality is not a cache hit; native metrics are from a separate fixture; database sizes are not erasure evidence',
    }
    if (phase === 'all' || phase === 'queue') {
      const probe = join(REPO_ROOT, 'packages', 'sending', 'scripts', 'measure-queue.ts')
      const result = execFileSync(process.execPath, [probe, 'all', root], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      report['queue'] = JSON.parse(result) as unknown
    }
    stage = 'compaction'
    if (single || phase === 'all' || phase === 'compaction') {
      const local = []
      for (const arm of single ? [single] : arms) {
        stage = `compaction/${arm}`
        // oxlint-disable-next-line no-await-in-loop -- Measure one arm at a time so the arms do not overlap.
        local.push(await measureArm(join(root, arm), arm))
      }
      report['compaction'] = local
    }
    stage = 'native receipts'
    if (proof && (phase === 'all' || phase === 'native')) {
      report['native'] = await measureNative(proof)
    }
    console.log(JSON.stringify(report))
  } catch (error) {
    // Print only fixed probe stages. Database errors and provider/capture data are not safe diagnostics.
    const diagnostic =
      stage.startsWith('compaction/') &&
      error instanceof Error &&
      /^(?:baseline|prune|shake|snap|summary|no-gain): (?:profile|seed|follow-up|shutdown)$/u.test(
        error.message,
      )
        ? error.message
        : stage
    console.error(`Continuity measurement failed (${diagnostic}).`)
    process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (import.meta.main) await main()
