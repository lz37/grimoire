import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import { start } from 'e2e/harness/process'
import { ensureIdentity, sigilUrl, writeNodeConfig } from 'e2e/harness/profile'
import { sleep } from 'e2e/harness/wait'

import type { ChildProcess } from 'node:child_process'

export const questions = path.resolve(import.meta.dirname, '..', 'questions')
export type Task = 'code' | 'cli' | 'computer' | 'repair'
export const tasks: Task[] = ['code', 'cli', 'computer', 'repair']

// Mount dependency closures, not /nix/store: it can contain unrelated private sources.
function sandbox(runtime: string, weaved: string): string[] {
  const libraries = execFileSync('ldd', [weaved], { encoding: 'utf8' })
  const roots = new Set([
    runtime,
    ...(`${process.execPath}\n${libraries}`.match(/\/nix\/store\/[^/\s]+/gu) ?? []),
  ])
  const closure = execFileSync('nix-store', ['-qR', ...roots], { encoding: 'utf8' })
    .trim()
    .split('\n')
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

export async function lab(base: string, dir: string, task: Task, runtime: string, port: number) {
  const work = path.join(dir, 'work')
  const source = path.join(questions, task)
  const weaved = path.join(base, 'target/debug/weaved')
  const box = sandbox(runtime, weaved)
  const node = { dir: path.join(dir, 'node'), alias: 'bench' }
  const url = sigilUrl(43800)
  const key = await ensureIdentity(node, weaved, url)
  writeNodeConfig(node, { url, description: 'Project: /work', machine: 'lab' })
  for (const folder of ['work', 'bus', 'submit', 'grading', 'feedback'])
    fs.mkdirSync(path.join(dir, folder))
  fs.chmodSync(path.join(dir, 'feedback'), 0o700)
  const children: ChildProcess[] = []
  function launch(args: string[], log: string) {
    const fd = fs.openSync(path.join(dir, log), 'a')
    try {
      const child = start('bwrap', [...box, ...args], {
        cwd: '/tmp',
        env: { PATH: process.env.PATH },
        stdio: ['ignore', fd, fd],
      })
      children.push(child)
      return child
    } finally {
      fs.closeSync(fd)
    }
  }
  const link = relay(port)
  async function close() {
    await Promise.all(children.map(stop))
    link.close()
  }
  try {
    link.listen(`${dir}/bus/sigil`)
    await once(link, 'listening')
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
    } else if (task === 'repair') {
      fs.cpSync(`${source}/project`, work, { recursive: true })
    } else {
      const seed = task === 'code' ? 'price.mjs' : 'access.log'
      fs.copyFileSync(`${source}/${seed}`, `${work}/${seed}`)
    }
    // No host environment, other projects, desktop sockets, or gateway credentials.
    const worker = launch(
      [
        '--bind',
        work,
        '/work',
        '--ro-bind',
        `${dir}/bus`,
        '/bus',
        '--bind',
        node.dir,
        '/state',
        '--ro-bind',
        `${dir}/feedback`,
        '/feedback',
        '--ro-bind',
        weaved,
        '/weaved',
        '--chdir',
        '/work',
        '/bin/bash',
        '-ec',
        `source /runtime/paths
       socat TCP4-LISTEN:43800,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bus/sigil &
       exec /weaved --config /state/weaved.toml --state-dir /state/state`,
      ],
      'node.log',
    )
    return { work, key, dir, worker, close, box }
  } catch (error) {
    await close()
    throw error
  }
}
export type Lab = Awaited<ReturnType<typeof lab>>

// Never execute a model submission in the runner, or import its other files.
export function checkCode(box: string[], dir: string, submission: string): boolean {
  fs.writeFileSync(`${dir}/grading/price.mjs`, submission)
  fs.copyFileSync(`${questions}/code/check.mjs`, `${dir}/grading/check.mjs`)
  const test = spawnSync(
    'bwrap',
    [...box, '--ro-bind', `${dir}/grading`, '/work', '/bin/node', '/work/check.mjs'],
    {
      env: { PATH: process.env.PATH },
      timeout: 3000,
      killSignal: 'SIGKILL',
      maxBuffer: 16384,
      encoding: 'utf8',
    },
  )
  if (
    test.error &&
    'code' in test.error &&
    (test.error.code === 'ETIMEDOUT' || test.error.code === 'ENOBUFS')
  )
    return false
  if (test.error || (test.status !== 0 && test.stderr.startsWith('bwrap:')))
    throw test.error ?? new Error(test.stderr)
  return test.status === 0 && test.stdout.trim() === '[42.5,50,50.05,90,119.99,28.33]'
}
