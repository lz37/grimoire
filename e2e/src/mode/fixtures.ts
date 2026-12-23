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

/** A long line that folds at 240 graphemes, with the last 15 past that cut. */
export const LONG_LINE = `long-${'x'.repeat(250)}`

/** The mixed-ending, no-final-newline, literal-marker document s3 reads. */
export const EDGE_LINES = ['first-crlf', '↳literal', LONG_LINE] as const
export const EDGE_CONTENT = `${EDGE_LINES[0]}\r\n${EDGE_LINES[1]}\r\n${EDGE_LINES[2]}`

/** A document longer than the default 2000-folded-line page. */
export const MANY_LINES = Array.from(
  { length: 2005 },
  (_, index) => `row-${String(index + 1).padStart(4, '0')}`,
)
export const MANY_CONTENT = `${MANY_LINES.join('\n')}\n`

/** Same basename twice plus a punctuation-bearing path for search/read/edit. */
export const PUNCT_FILE = 'notes/中文 空:星*|.txt'
export const SAME_NOTE = 'notes/同名.txt'
export const SAME_SOURCE = 'src/同名.txt'

/** Observation and cross-Agent fixtures used by s1. */
export const BLIND_FILE = 'blind.txt'
export const RECREATE_FILE = 'recreate.txt'
export const CROSS_FILE = 'cross.txt'
export const SHARED_FILE = 'shared.txt'
export const SYMLINK_TARGET_A = 'alias-target-a.txt'
export const SYMLINK_TARGET_B = 'alias-target-b.txt'
export const SYMLINK_LINK = 'alias-link.txt'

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
  put(path.join(a, 'edges.txt'), EDGE_CONTENT)
  put(path.join(a, 'many.txt'), MANY_CONTENT)
  put(path.join(a, PUNCT_FILE), 'needle: 中文 alpha\r\nsecond needle\r\n')
  put(path.join(a, SAME_NOTE), 'needle notes\n')
  put(path.join(a, SAME_SOURCE), 'needle src\n')
  put(path.join(a, BLIND_FILE), 'blind-v1\n')
  put(path.join(a, RECREATE_FILE), 'recreate-v1\n')
  put(path.join(a, CROSS_FILE), 'cross-v1\n')
  put(path.join(a, SHARED_FILE), 'shared-v1\n')
  put(path.join(a, SYMLINK_TARGET_A), 'alias-a-v1\n')
  put(path.join(a, SYMLINK_TARGET_B), 'alias-b-v1\n')
  fs.symlinkSync(SYMLINK_TARGET_A, path.join(a, SYMLINK_LINK), 'file')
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
