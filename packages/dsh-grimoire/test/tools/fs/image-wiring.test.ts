/**
 * The remote image read through the plugin's real wiring.
 *
 * Everything here is composed the way a deployment composes it: the tool is
 * registered into an agent scope by the installer, the node is a real protocol
 * peer on a real socket, the attachment store and the model route are services
 * the plugin looks up (not imports), and `fs/observed` reaches a listener on the
 * host's event plane. That is what proves the seam the unit tests stub out: an
 * agent that was never given a local image tool still reads images from its node
 * through `read ...:img`, the inherited `read_image` stays masked, and the
 * stored result is reported exactly like a remote text read.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]

/** The bytes one test image carries. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

/** An execution naming an image-capable route. */
const EXEC = {
  signal: new AbortController().signal,
  agent: {
    id: 'agent-1',
    session: { requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) },
    options: {},
  },
} as unknown as ToolRunContext

/** The services a deployment mounts for images. */
function imageServices(): Record<string, unknown> {
  return {
    attachments: {
      imageLimits: {
        maxImageBytes: 8 * 1024 * 1024,
        maxMessageImageBytes: 8 * 1024 * 1024,
        maxImageDimension: 8192,
        maxImagePixels: 64_000_000,
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      },
      async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
        return {
          attachmentId: 'att-1',
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 1,
          height: 1,
          ...(input.name === undefined ? {} : { name: input.name }),
        }
      },
    },
    llm: {
      async resolveModelInfo() {
        return { inputModalities: ['text', 'image'] }
      },
    },
  }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('read ...:img installation', () => {
  it('replaces the inherited read, masks read_image, streams from the node, and observes the file', async () => {
    const localRead: ToolDefinition = {
      name: 'read',
      description: 'local text read',
    } as ToolDefinition
    const localImage: ToolDefinition = {
      name: 'read_image',
      description: 'local image tool',
    } as ToolDefinition
    const host = await startPlugin({
      trusted: TRUSTED,
      tools: [localRead, localImage],
      services: imageServices(),
    })
    hosts.push(host)
    const observed: Array<{ target: unknown; observation: unknown }> = []
    host.events.on('fs/observed', (target, observation) => {
      observed.push({ target, observation })
    })

    const holder: { node?: FakeNode } = {}
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request) => {
        holder.node?.send({
          type: 'event',
          id: request.id,
          stream: 'image',
          seq: 0,
          data: Buffer.from(PNG).toString('base64'),
        })
        holder.node?.send({
          type: 'response',
          id: request.id,
          ok: true,
          result: {
            path: '/home/zero/shot.png',
            media_type: 'image/png',
            bytes: PNG.length,
            chunks: 1,
            version: 'v1',
          },
        })
      },
    })
    holder.node = node
    nodes.push(node)
    await node.welcome

    const agent = host.createAgent('agent-1')
    const tool = host.tool(agent.id, 'read')
    if (tool === undefined) throw new Error('the agent scope has no read tool')
    // The inherited `read` is replaced; the inherited image tool is masked, so the
    // merged selector is the only way an image reaches this agent.
    expect(tool).not.toBe(localRead)
    expect(host.tool(agent.id, 'read_image')).toBeUndefined()
    expect(host.tool(agent.id, 'shell')).toBeDefined()

    const value = await tool.execute(
      { file_path: 'res://fs/alpha/abs/home/zero/shot.png:img' },
      EXEC,
    )

    expect(node.requests).toHaveLength(1)
    expect(node.requests[0]?.method).toBe('fs.image')
    expect(node.requests[0]?.params).toEqual({ path: '/home/zero/shot.png' })
    expect(value).toMatchObject({
      path: '/home/zero/shot.png',
      image: { attachmentId: 'att-1', mediaType: 'image/png', bytes: PNG.length, name: 'shot.png' },
    })
    expect(observed).toHaveLength(1)
    expect(observed[0]?.observation).toEqual({ kind: 'present', version: 'v1' })
  })
})
