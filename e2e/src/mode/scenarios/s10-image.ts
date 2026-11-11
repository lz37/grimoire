import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { CONTEXT, NODES, ROOT_A } from '../config.ts'
import { PIXEL_PNG } from '../fixtures.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s10Image: Scenario = {
  id: 's10-image',
  task: 'image read',
  nodes: ['a'],
  steps: [
    { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
    { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
    { tool: 'read', args: { path: 'pixel.png', mode: 'img' } },
    { text: 'image read complete' },
  ],
  check({ rows, logDir }) {
    const [, , image] = rows
    const checks: Check[] = []
    checks.push([
      image.status === 'completed' &&
        image.result.includes('<type>image</type>') &&
        /image\/png image, 2x2 px, \d+ bytes/u.test(image.result),
      `read mode img returns the image envelope: ${image.status} ${image.result.slice(0, 200)}`,
    ])
    // Three independent facts, in the order the bytes travel: the store kept
    // exactly what the node streamed, and the model received an image block
    // whose reference names that stored attachment (dsh projects a block for a
    // text-only route as a handle carrying the attachment digest).
    const digest = createHash('sha256').update(PIXEL_PNG).digest('hex')
    const object = path.join(
      CONTEXT.dshHome,
      'attachments',
      'v1',
      'objects',
      digest.slice(0, 2),
      digest,
    )
    checks.push([
      fs.existsSync(object) && fs.readFileSync(object).equals(PIXEL_PNG),
      `the attachment store holds the exact node bytes at ${object}`,
    ])
    const bodies = fs
      .readdirSync(logDir)
      .filter((name) => /-request-\d+\.json$/u.test(name))
      .map((name) => fs.readFileSync(path.join(logDir, name), 'utf8'))
    checks.push([
      bodies.some((body) => body.includes(`attachment sha256:${digest.slice(0, 8)}`)),
      'the model received an image block naming the stored attachment',
    ])
    return checks
  },
}
