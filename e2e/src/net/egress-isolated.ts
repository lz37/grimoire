import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { runSync } from '../harness/process.ts'

/** The loopback port every isolated node sees inside its own network namespace. */
export const ISOLATED_PORT = 43917
/** The sigil port inside each network namespace, bridged to one host listener. */
export const ISOLATED_SIGIL_PORT = 43900

export interface SandboxBinaries {
  readonly bash: string
  readonly sh: string
  readonly node: string
  readonly curl: string
}

export interface SandboxMounts {
  readonly weaved: string
  readonly runtimeDir: string
  readonly workDir: string
  readonly stateDir: string
  readonly busDir: string
  readonly evidenceDir?: string
}

export interface SandboxOptions extends SandboxMounts {
  readonly binaries: SandboxBinaries
  readonly command: readonly string[]
}

const closures = new Map<string, readonly string[]>()

/** Written by the in-sandbox curl wrapper for every real curl invocation. */
export const CURL_INVOCATIONS = 'curl-invocations.log'

function writeCurlWrapper(runtimeDir: string): void {
  const file = path.join(runtimeDir, 'curl-wrapper.sh')
  const script = `#!/bin/sh
if [ -d /evidence ]; then
  printf '%s\\n' "$*" >> /evidence/${CURL_INVOCATIONS}
fi
exec /bin/curl.real "$@"
`
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === script) return
  fs.mkdirSync(runtimeDir, { recursive: true })
  fs.writeFileSync(file, script, { mode: 0o755 })
  fs.chmodSync(file, 0o755)
}

/** Arguments of each curl invocation recorded inside one sandbox. */
export function curlInvocations(evidenceDir: string): string[] {
  const file = path.join(evidenceDir, CURL_INVOCATIONS)
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
}

function storeRoot(file: string): string | undefined {
  const resolved = fs.realpathSync(file)
  const match = /^(\/nix\/store\/[^/]+)/u.exec(resolved)
  return match?.[1]
}

function lddRoots(binary: string): string[] {
  const roots = new Set<string>()
  let output = ''
  try {
    output = execFileSync('ldd', [binary], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  for (const match of output.matchAll(/\/nix\/store\/[^/\s]+/gu)) roots.add(match[0])
  return [...roots]
}

/** The store closure needed to run the binaries inside a bubblewrap root. */
export function sandboxClosure(binaries: SandboxBinaries, weaved: string): string[] {
  const roots = new Set<string>()
  for (const binary of [binaries.bash, binaries.sh, binaries.node, binaries.curl, weaved]) {
    const root = storeRoot(binary)
    if (root !== undefined) roots.add(root)
    for (const dependency of lddRoots(fs.realpathSync(binary))) roots.add(dependency)
  }
  const key = [...roots].toSorted().join('\n')
  const cached = closures.get(key)
  if (cached !== undefined) return [...cached]
  const output = execFileSync('nix-store', ['-qR', ...roots], { encoding: 'utf8' })
  const closure = output
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .toSorted()
  closures.set(key, closure)
  return [...closure]
}

/**
 * Build the bubblewrap invocation for one node: no host network, no host home,
 * and only the runtime closure plus this node's state, work and bus mounts.
 * This is the benchmark sandbox shape, with the loopback interface left up.
 */
export function sandboxArgv(options: SandboxOptions): string[] {
  const { binaries, weaved, runtimeDir, workDir, stateDir, busDir, evidenceDir } = options
  writeCurlWrapper(runtimeDir)
  const args = [
    '--unshare-all',
    '--unshare-user',
    '--new-session',
    '--die-with-parent',
    '--disable-userns',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/tmp/home',
    '--setenv',
    'PATH',
    '/bin',
    '--setenv',
    'HOME',
    '/tmp/home',
    '--setenv',
    'LANG',
    'C',
    '--setenv',
    'TMPDIR',
    '/tmp',
  ]
  for (const store of sandboxClosure(binaries, weaved)) args.push('--ro-bind', store, store)
  args.push(
    '--dir',
    '/bin',
    '--symlink',
    fs.realpathSync(binaries.bash),
    '/bin/bash',
    '--symlink',
    fs.realpathSync(binaries.sh),
    '/bin/sh',
    '--symlink',
    fs.realpathSync(binaries.node),
    '/bin/node',
    '--symlink',
    fs.realpathSync(binaries.curl),
    '/bin/curl.real',
    '--symlink',
    '/runtime/curl-wrapper.sh',
    '/bin/curl',
    '--ro-bind',
    weaved,
    '/weaved',
    '--ro-bind',
    runtimeDir,
    '/runtime',
    '--bind',
    workDir,
    '/work',
    '--bind',
    stateDir,
    '/state',
    '--bind',
    busDir,
    '/bus',
  )
  if (evidenceDir !== undefined) args.push('--bind', evidenceDir, '/evidence')
  if (options.command.length > 0) args.push('--chdir', '/work', '--', ...options.command)
  return args
}

/** A node entry script: private bridge to the host relay, optional marker server, weaved. */
export function writeNodeEntry(file: string): void {
  fs.writeFileSync(
    file,
    `import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import { spawn } from 'node:child_process'

function flag(name, fallback) {
  const at = process.argv.indexOf(name)
  return at === -1 ? fallback : process.argv[at + 1]
}

const bus = flag('--bus')
const bridgePort = Number(flag('--bridge-port'))
const weaved = flag('--weaved')
const config = flag('--config')
const stateDir = flag('--state-dir')
const ready = flag('--ready')
const markerPortText = flag('--marker-port', undefined)
const markerId = flag('--marker-id', undefined)
const evidence = flag('--evidence', undefined)
const counterPortText = flag('--counter-port', undefined)
const counterEvidence = flag('--counter-evidence', undefined)
const errors = []
let markerConsumed = false

function listen(server, port) {
  const { promise, resolve, reject } = Promise.withResolvers()
  server.once('error', reject)
  server.listen(port, '127.0.0.1', resolve)
  return promise
}

const bridge = net.createServer((source) => {
  const dest = net.connect(bus)
  const close = () => {
    source.destroy()
    dest.destroy()
  }
  source.on('error', close).on('close', () => dest.destroy())
  dest.on('error', close).on('close', () => source.destroy())
  source.pipe(dest).pipe(source)
})

let marker
if (markerPortText !== undefined && markerId !== undefined && evidence !== undefined) {
  const markerPort = Number(markerPortText)
  marker = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/health') {
      res.writeHead(200).end('ok')
      return
    }
    const first = !markerConsumed
    markerConsumed = true
    fs.appendFileSync(
      evidence,
      JSON.stringify({
        method: req.method,
        path: url.pathname,
        origin: url.searchParams.get('origin'),
        status: first ? 200 : 410,
        marker: first ? markerId : null,
      }) + '\\n',
    )
    if (first) res.writeHead(200, { 'content-type': 'text/plain' }).end(markerId)
    else res.writeHead(410, { 'content-type': 'text/plain' }).end('already consumed')
  })
  await listen(marker, markerPort)
}

let counter
if (counterPortText !== undefined && counterEvidence !== undefined) {
  const counterPort = Number(counterPortText)
  counter = net.createServer((socket) => {
    socket.on('error', () => {})
    fs.appendFileSync(
      counterEvidence,
      JSON.stringify({ at: Date.now(), remote: socket.remoteAddress }) + '\\n',
    )
    socket.end('counted\\n')
  })
  await listen(counter, counterPort)
}

await listen(bridge, bridgePort)
fs.writeFileSync(
  ready + '.new',
  JSON.stringify({
    netns: fs.readlinkSync('/proc/self/ns/net'),
    bridgePort,
    marker: marker !== undefined,
    counter: counter !== undefined,
    errors,
  }),
)
fs.renameSync(ready + '.new', ready)

const child = spawn(weaved, ['--config', config, '--state-dir', stateDir], {
  stdio: 'inherit',
  env: process.env,
})

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  child.kill('SIGTERM')
  setTimeout(() => child.kill('SIGKILL'), 2000).unref()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
child.on('exit', (code, signal) => {
  bridge.close()
  marker?.close()
  counter?.close()
  process.exit(code ?? (signal === null ? 1 : 0))
})
`,
  )
}

/** Relay a host-unix socket to the host sigil TCP listener. */
export async function unixRelay(
  socketPath: string,
  targetPort: number,
): Promise<() => Promise<void>> {
  fs.rmSync(socketPath, { force: true })
  const sockets = new Set<net.Socket>()
  const track = (socket: net.Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const server = net.createServer((source) => {
    const dest = net.connect(targetPort, '127.0.0.1')
    track(source)
    track(dest)
    const close = () => {
      source.destroy()
      dest.destroy()
    }
    source.on('error', close).on('close', () => dest.destroy())
    dest.on('error', close).on('close', () => source.destroy())
    source.pipe(dest).pipe(source)
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(socketPath, () => {
    ready.resolve()
  })
  await ready.promise
  return async () => {
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    const closed = Promise.withResolvers<void>()
    server.close(() => closed.resolve())
    await closed.promise
    fs.rmSync(socketPath, { force: true })
  }
}

/** Wait for a file to exist, optionally non-empty, with an explicit bound. */
export async function waitFile(file: string, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return
    const wait = Promise.withResolvers<void>()
    setTimeout(wait.resolve, 50)
    // oxlint-disable-next-line no-await-in-loop -- Poll for the node marker before the next wait.
    await wait.promise
  }
  throw new Error(`${label}: ${file} did not appear within ${timeoutMs} ms`)
}

/** Count occurrences of a log marker, for reconnect and cleanup assertions. */
export function logCount(file: string, needle: string): number {
  if (!fs.existsSync(file)) return 0
  return fs.readFileSync(file, 'utf8').split(needle).length - 1
}

/** Run the same sandbox with a one-off node probe and return its output. */
export async function sandboxProbe(
  options: SandboxOptions,
  script: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runSync(
    'bwrap',
    [
      ...sandboxArgv({ ...options, command: [] }),
      '--chdir',
      '/work',
      '--',
      '/bin/node',
      '-e',
      script,
    ],
    {
      timeout: 10_000,
      killSignal: 'SIGKILL',
      env: { PATH: process.env.PATH },
    },
  )
}
