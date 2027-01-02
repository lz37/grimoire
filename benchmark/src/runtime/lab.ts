import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { start } from 'e2e/harness/process'
import { ensureIdentity, sigilUrl, writeNodeConfig } from 'e2e/harness/profile'
import { sleep } from 'e2e/harness/wait'

import { questions } from '../tasks/catalog.ts'
import { driftInventories } from '../tasks/drift.ts'

import type { ChildProcess } from 'node:child_process'

import type { Task } from '../tasks/catalog.ts'

import type { BenchmarkEntry } from './config.ts'

// Mount dependency closures, not /nix/store: it can contain unrelated private sources.
function sandbox(runtime: string, weaved: string): string[] {
  const manifest = process.env.GRIMOIRE_MEMORY_BENCH_CLOSURE
  let closure: string[]
  if (manifest !== undefined) {
    // The outer memory-lab sandbox cannot query Nix; it binds this trusted
    // closure manifest read-only for the nested benchmark sandboxes.
    const listed = fs
      .readFileSync(manifest, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('/nix/store/'))
    if (listed.length === 0) throw new Error('Memory benchmark closure manifest is empty')
    const nodeRoots = `${process.execPath}\n`.match(/\/nix\/store\/[^/\s]+/gu) ?? []
    closure = [...new Set([runtime, ...nodeRoots, ...listed])]
  } else {
    const libraries = execFileSync('ldd', [weaved], { encoding: 'utf8' })
    const roots = new Set([
      runtime,
      ...(`${process.execPath}\n${libraries}`.match(/\/nix\/store\/[^/\s]+/gu) ?? []),
    ])
    closure = execFileSync('nix-store', ['-qR', ...roots], { encoding: 'utf8' })
      .trim()
      .split('\n')
  }
  return [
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
    'HOME',
    '/tmp/home',
    '--setenv',
    'LC_ALL',
    'C',
    '--setenv',
    'PATH',
    '/bin',
    ...closure.flatMap((p) => ['--ro-bind', p, p]),
    '--ro-bind',
    runtime,
    '/runtime',
    '--symlink',
    '/runtime/bin/bash',
    '/bin/bash',
    '--symlink',
    '/bin/bash',
    '/bin/sh',
    '--symlink',
    process.execPath,
    '/bin/node',
    '--symlink',
    '/bin',
    '/usr/bin',
  ]
}

// Only relay the isolated node's connection to this turn's loopback Sigil listener.
function relay(port: number): net.Server {
  return net.createServer((source) => {
    const dest = net.connect(port, '127.0.0.1')
    source.on('error', () => dest.destroy()).on('close', () => dest.destroy())
    dest.on('error', () => source.destroy()).on('close', () => source.destroy())
    source.pipe(dest).pipe(source)
  })
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  const closed = once(child, 'close')
  child.kill('SIGKILL')
  await closed
}

interface MemoryWorktree {
  readonly path: string
  readonly remote: string
}

function stageMemoryWorktree(work: string, fixture: MemoryWorktree): void {
  fs.cpSync(fixture.path, work, { recursive: true })
  // weaved reads the worktree's Git config directly; no Git executable or access to the remote.
  const git = path.join(work, '.git')
  fs.mkdirSync(git)
  fs.writeFileSync(path.join(git, 'config'), `[remote "origin"]\n\turl = ${fixture.remote}\n`)
}

export async function lab(
  base: string,
  dir: string,
  task: Task,
  runtime: string,
  port: number,
  options: {
    seed?: number
    entry?: BenchmarkEntry
    memory?: { readonly bench: MemoryWorktree; readonly peer?: MemoryWorktree }
  } = {},
) {
  const dual = task === 'drift' || (task === 'memory' && options.memory?.peer !== undefined)
  const impactLike = task === 'impact' || (task === 'cli' && options.entry === 'paired')
  const impactSource = path.join(questions, 'impact')
  const work = path.join(dir, 'work')
  const workB = path.join(dir, 'work-b')
  const source = path.join(questions, task)
  const weaved = path.join(base, 'target/debug/weaved')
  const box = sandbox(runtime, weaved)
  const node = { dir: path.join(dir, 'node'), alias: 'bench' }
  const peerNode = { dir: path.join(dir, 'node-b'), alias: 'peer' }
  const url = sigilUrl(43800)
  const peerUrl = sigilUrl(43801)
  const key = await ensureIdentity(node, weaved, url)
  writeNodeConfig(node, { url, description: 'Project: /work', machine: 'lab' })
  const peerKey = dual ? await ensureIdentity(peerNode, weaved, peerUrl) : undefined
  if (dual)
    writeNodeConfig(peerNode, {
      url: peerUrl,
      description: 'Project: /work',
      machine: 'lab-b',
    })
  for (const folder of ['work', 'bus', 'submit', 'grading', 'feedback', 'observations'])
    fs.mkdirSync(path.join(dir, folder))
  if (dual) for (const folder of ['work-b', 'bus-b']) fs.mkdirSync(path.join(dir, folder))
  fs.chmodSync(path.join(dir, 'feedback'), 0o700)
  const children = new Set<ChildProcess>()
  function launch(args: string[], log: string) {
    const fd = fs.openSync(path.join(dir, log), 'a')
    try {
      const child = start('bwrap', [...box, ...args], {
        cwd: '/tmp',
        env: { PATH: process.env.PATH },
        stdio: ['ignore', fd, fd],
      })
      children.add(child)
      child.once('close', () => children.delete(child))
      return child
    } finally {
      fs.closeSync(fd)
    }
  }
  const links = [relay(port)]
  if (dual) links.push(relay(port))
  async function close() {
    await Promise.all(Array.from(children, stop))
    for (const link of links) if (link.listening) link.close()
  }
  try {
    links[0].listen(`${dir}/bus/sigil`)
    await once(links[0], 'listening')
    if (dual) {
      links[1].listen(`${dir}/bus-b/sigil`)
      await once(links[1], 'listening')
    }
    if (task === 'computer') {
      const gui = launch(
        [
          '--bind',
          `${dir}/bus`,
          '/bus',
          '--bind',
          `${dir}/submit`,
          '/submit',
          '--ro-bind',
          `${source}/desktop.sh`,
          '/desktop',
          '/bin/bash',
          '/desktop',
        ],
        'desktop.log',
      )
      const deadline = Date.now() + 12_000
      while (!fs.existsSync(`${dir}/bus/desktop`)) {
        if (gui.exitCode !== null || Date.now() > deadline)
          throw new Error(
            `Desktop startup failed: ${fs.readFileSync(`${dir}/desktop.log`, 'utf8').slice(-1000)}`,
          )
        // oxlint-disable-next-line no-await-in-loop -- Poll desktop startup before wiring its MCP config
        await sleep(80)
      }
      fs.writeFileSync(
        `${work}/.mcp.json`,
        JSON.stringify({
          mcpServers: {
            desktop: {
              command: '/runtime/bin/socat',
              args: ['STDIO', 'UNIX-CONNECT:/bus/desktop'],
            },
          },
        }),
      )
    } else if (task === 'repair' || impactLike) {
      fs.cpSync(`${impactLike ? impactSource : source}/project`, work, { recursive: true })
      if (impactLike) {
        // A second sandbox owns the answer map, server traces and the
        // same-query LSP log. The solver sees only three stdio endpoints.
        const services = launch(
          [
            '--bind',
            `${dir}/bus`,
            '/bus',
            '--bind',
            `${dir}/observations`,
            '/observations',
            '--ro-bind',
            work,
            '/work',
            '--ro-bind',
            path.resolve(questions, '../../e2e/src/semantic/fixtures'),
            '/fixtures',
            '--ro-bind',
            `${impactSource}/owners.json`,
            '/owners.json',
            '--chdir',
            '/work',
            '/bin/bash',
            '-ec',
            `source /runtime/paths
          for server in semantic broken; do
            socat UNIX-LISTEN:/bus/$server,fork EXEC:"/bin/node /fixtures/lsp-server.mjs $server /work /observations/lsp-$server.jsonl /observations/lsp-references.jsonl" &
          done
          exec socat UNIX-LISTEN:/bus/owner,fork EXEC:"/bin/node /fixtures/mcp-server.mjs /owners.json /observations/mcp-owner.jsonl /observations/lsp-references.jsonl"`,
          ],
          'semantic.log',
        )
        const deadline = Date.now() + 10000
        while (
          !['semantic', 'broken', 'owner'].every((name) =>
            fs.existsSync(path.join(dir, 'bus', name)),
          )
        ) {
          if (services.exitCode !== null || Date.now() >= deadline)
            throw new Error('Semantic service startup failed')
          // oxlint-disable-next-line no-await-in-loop -- Poll semantic service sockets before returning the sandbox
          await sleep(40)
        }
      }
    } else if (task === 'memory' && options.memory !== undefined) {
      stageMemoryWorktree(work, options.memory.bench)
      if (options.memory.peer !== undefined) stageMemoryWorktree(workB, options.memory.peer)
    } else if (task === 'drift') {
      if (!dual || workB === undefined) throw new Error('Drift requires two nodes')
      const seed = options.seed ?? 1
      const inventories = driftInventories(seed)
      fs.writeFileSync(`${work}/inventory.jsonl`, inventories.a)
      fs.writeFileSync(`${workB}/inventory.jsonl`, inventories.b)
      // Protected originals live in the host-only grading directory, never mounted.
      fs.writeFileSync(`${dir}/grading/drift-a.jsonl`, inventories.a, { mode: 0o600 })
      fs.writeFileSync(`${dir}/grading/drift-b.jsonl`, inventories.b, { mode: 0o600 })
    } else {
      const seed = task === 'code' ? 'price.mjs' : 'access.log'
      fs.copyFileSync(`${source}/${seed}`, `${work}/${seed}`)
    }
    // No host environment, other projects, desktop sockets, or gateway credentials.
    const launchNode = (
      nodeDir: { dir: string },
      nodeWork: string,
      bus: string,
      sigilPort: number,
      log: string,
    ) =>
      launch(
        [
          '--bind',
          nodeWork,
          '/work',
          '--ro-bind',
          bus,
          '/bus',
          '--bind',
          nodeDir.dir,
          '/state',
          ...(nodeDir === node ? ['--ro-bind', `${dir}/feedback`, '/feedback'] : []),
          '--ro-bind',
          weaved,
          '/weaved',
          '--chdir',
          '/work',
          '/bin/bash',
          '-ec',
          `source /runtime/paths
       socat TCP4-LISTEN:${sigilPort},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bus/sigil &
       exec /weaved --config /state/weaved.toml --state-dir /state/state`,
        ],
        log,
      )
    const startBench = () => launchNode(node, work, `${dir}/bus`, 43800, 'node.log')
    const startPeer = () => launchNode(peerNode, workB, `${dir}/bus-b`, 43801, 'node-b.log')
    const benchNode = { alias: node.alias, key, worker: startBench(), work, dir: node.dir }
    const peer = dual
      ? {
          alias: peerNode.alias,
          key: peerKey!,
          worker: startPeer(),
          work: workB,
          dir: peerNode.dir,
        }
      : undefined
    // Each memory phase starts a different dsh with its own trust list. Preserve
    // physical roots and identities, not a closing workspace or a rejected link.
    async function restartNodes() {
      await Promise.all(
        peer ? [stop(benchNode.worker), stop(peer.worker)] : [stop(benchNode.worker)],
      )
      benchNode.worker = startBench()
      if (peer) peer.worker = startPeer()
    }
    return {
      work,
      workB: dual ? workB : undefined,
      key,
      dir,
      get worker() {
        return benchNode.worker
      },
      restartNodes,
      close,
      box,
      nodes: peer ? { bench: benchNode, peer } : { bench: benchNode },
      seed: dual ? (options.seed ?? 1) : undefined,
    }
  } catch (error) {
    await close()
    throw error
  }
}
export type Lab = Awaited<ReturnType<typeof lab>>
