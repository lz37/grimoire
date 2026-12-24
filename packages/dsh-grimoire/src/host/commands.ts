import { randomUUID } from 'node:crypto'

import { CoreError } from 'arcanist'
import { TOOLCALL } from 'magehand'
import {
  CAPABILITY_COMMAND_BRIDGE,
  decodeCommandNotice,
  describeError,
  MAX_COMMAND_CLIENTS,
  MAX_FRAME_BYTES,
  MAX_PROGRAM_BYTES,
  METHOD_COMMAND_REPLY,
  METHOD_COMMAND_REVOKE,
  NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_CHANNEL_CLOSED,
} from 'sigil'

import { CommandScope } from '#dsh-grimoire/host/command-scope'
import { programBudget } from '#dsh-grimoire/kernel/budget'

import type { Arcanist, CallContext, Scope, ShellChannel } from 'arcanist'
import type { MageHand } from 'magehand'
import type { CommandRequest, SigilHub, SigilLink } from 'sigil'

interface Channel extends ShellChannel {
  readonly link: SigilLink
  readonly call: CallContext
  readonly scope: CommandScope
  readonly initial?: MageHand
  readonly active: Map<string, AbortController>
  lastRequest: bigint
  close(revoke?: boolean): void
}

/** No agent identity, node alias or arbitrary target is accepted from a command. */
export class ShellCommands {
  readonly #hub: SigilHub
  readonly #core: Arcanist
  readonly #channels = new Map<string, Channel>()
  readonly #off: Array<() => void>
  readonly #concurrency: number

  constructor(core: Arcanist, hub: SigilHub, concurrency: number) {
    this.#core = core
    this.#hub = hub
    this.#concurrency = concurrency
    this.#off = [
      hub.onNotify((link, notice) => {
        const message = decodeCommandNotice(notice)
        if (!message) return
        const channel = this.#channels.get(message.data.channel)
        if (channel?.link !== link) return
        if (message.kind === NOTIFY_COMMAND_CHANNEL_CLOSED) return channel.close(false)
        if (message.kind === NOTIFY_COMMAND_CANCELLED) {
          channel.active.get(message.data.id)?.abort()
          return
        }
        // The node allocates these counters under its outbound queue lock.
        if (!/^\d{1,20}$/u.test(message.data.id)) return
        const id = BigInt(message.data.id)
        if (id <= channel.lastRequest) return
        channel.lastRequest = id
        if (channel.active.size >= MAX_COMMAND_CLIENTS) return channel.close()
        const controller = new AbortController()
        channel.active.set(message.data.id, controller)
        void this.#reply(
          channel,
          message.data,
          AbortSignal.any([channel.call.signal, controller.signal]),
        )
          .catch((error: unknown) => {
            if (!channel.call.signal.aborted && !controller.signal.aborted)
              channel.call.log(`${TOOLCALL}: unable to send reply: ${describeError(error)}`)
          })
          .finally(() => channel.active.delete(message.data.id))
      }),
      hub.onClosed((link) => {
        for (const channel of this.#channels.values()) if (channel.link === link) channel.close()
      }),
    ]
  }

  async open(parent: CallContext, target: Scope): Promise<ShellChannel | undefined> {
    const meta = this.#hub.registry.findByName(target.node)
    if (!meta?.capabilities.includes(CAPABILITY_COMMAND_BRIDGE)) return undefined
    const link = this.#hub.linkFor(meta.node_id)
    if (!link) return undefined
    const scope = new CommandScope(
      this.#core,
      target,
      () => this.#hub.linkFor(meta.node_id) === link,
    )
    const lifetime = new AbortController()
    const budget = programBudget(lifetime.signal, this.#concurrency)
    const call: CallContext = {
      agentId: parent.agentId,
      signal: lifetime.signal,
      log: parent.log,
      program: { budget, maxBytes: MAX_PROGRAM_BYTES, checkOrigin: () => scope.check() },
    }
    let initial: MageHand | undefined
    // Ordinary shell commands and the canonical CLI still work without aliases.
    try {
      initial = await scope.catalog({
        ...call,
        signal: AbortSignal.any([parent.signal, lifetime.signal, AbortSignal.timeout(2_000)]),
      })
    } catch (error) {
      parent.log(`${TOOLCALL}: command aliases unavailable: ${describeError(error)}`)
    }
    if (parent.signal.aborted || this.#hub.linkFor(meta.node_id) !== link) {
      lifetime.abort()
      budget.close()
      throw new CoreError('cancelled', 'Shell cancelled before command channel admission', {
        dispatched: false,
      })
    }
    const channel = randomUUID()
    const session: Channel = {
      commands: { channel, names: initial?.names ?? [] },
      lastRequest: -1n,
      active: new Map(),
      link,
      scope,
      call,
      initial,
      close: (revoke = true) => {
        if (!this.#channels.delete(channel)) return
        lifetime.abort()
        budget.close()
        if (revoke && this.#hub.linkFor(meta.node_id) === link) {
          void link
            .request(METHOD_COMMAND_REVOKE, { channel }, { deadlineMs: 10_000 })
            .catch((error: unknown) =>
              call.log(`${TOOLCALL}: unable to revoke channel: ${describeError(error)}`),
            )
        }
      },
    }
    this.#channels.set(channel, session)
    return session
  }

  async #reply(session: Channel, request: CommandRequest, signal: AbortSignal): Promise<void> {
    const { channel, id, command, args } = request
    const { link, scope, initial } = session
    const call = { ...session.call, signal }
    let result
    try {
      const catalog = await scope.catalog(call, initial)
      if (command !== TOOLCALL && !initial)
        throw new Error(`No alias snapshot for this shell; use ${TOOLCALL} mcp`)
      result = await catalog.execute(command, args, (entry, input) =>
        scope.invoke(call, entry, input),
      )
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_FRAME_BYTES - 1024)
        throw new Error('Command output exceeds the transport frame limit')
    } catch (error) {
      result = { stdout: '', stderr: `${TOOLCALL}: ${describeError(error)}\n`, exit_code: 1 }
    }
    if (!signal.aborted && this.#channels.get(channel) === session) {
      await link.request(
        METHOD_COMMAND_REPLY,
        { channel, id, ...result },
        { deadlineMs: 10_000, signal: call.signal },
      )
    }
  }

  remove(owner: string): void {
    for (const session of this.#channels.values())
      if (session.call.agentId === owner) session.close()
  }

  dispose(): void {
    for (const off of this.#off) off()
    for (const session of this.#channels.values()) session.close()
  }
}
