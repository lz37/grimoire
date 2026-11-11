import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../harness/context.ts'
import { rootOf } from '../harness/profile.ts'

import { CONTEXT, NODES, STANDARD_ROOT } from './config.ts'

/** A real 2x2 PNG: the image scenario's subject, so the branch decides on bytes. */
export const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP4z8DwHwyBNBAw/AcAR8oI+FuapL4AAAAASUVORK5CYII=',
  'base64',
)

/** The child servers this package ships, spawned by dsh out of a workspace. */
const SERVERS = path.join(PACKAGE_ROOT, 'src', 'servers')

/** Write one file, creating its directory. */
export function put(file: string, body: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

/** Seed the host-local file the standard baseline reads. */
export function seedStandard(): void {
  fs.rmSync(STANDARD_ROOT, { recursive: true, force: true })
  put(path.join(STANDARD_ROOT, 'hello.txt'), 'standard baseline\n')
}

/**
 * The fixture tree both open workspaces share.
 *
 * `src/sample.rs` is the document the LSP scenario asks about: its first line
 * holds an emoji, so a character column and a UTF-16 column disagree. `src/lib.rs`
 * is where the server answers, with the same trick on the other side.
 *
 * The tree also carries the two child-process configurations (`.mcp.json`,
 * `.lsp.json`) a workspace reads out of its own root.
 */
export function seedRoots(traceDir: string): void {
  const a = rootOf(NODES.a)
  const b = rootOf(NODES.b)
  fs.rmSync(a, { recursive: true, force: true })
  fs.rmSync(b, { recursive: true, force: true })

  put(path.join(a, 'hello.txt'), 'hello from node a\n')
  put(path.join(a, 'lines.txt'), 'line-1\nline-2\nline-3\nline-4\nline-5\n')
  put(path.join(a, 'pixel.png'), PIXEL_PNG)
  put(path.join(a, 'sub', 'nested.txt'), 'nested\n')
  put(path.join(a, 'src', 'sample.rs'), '// 😀漢 target\nfn main() {}\n')
  put(path.join(a, 'src', 'lib.rs'), '// 😀x\n')
  put(
    path.join(a, '.mcp.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          e2e: {
            command: CONTEXT.nodeBin,
            args: [path.join(SERVERS, 'mcp.ts'), path.join(traceDir, 'mcp-trace.ndjson')],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  put(
    path.join(a, '.lsp.json'),
    `${JSON.stringify(
      {
        servers: {
          e2e: {
            command: CONTEXT.nodeBin,
            args: [path.join(SERVERS, 'lsp.ts'), path.join(traceDir, 'lsp-trace.ndjson')],
            fileTypes: ['.rs'],
            rootMarkers: [],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  put(path.join(b, 'hello.txt'), 'hello from node b\n')
}
