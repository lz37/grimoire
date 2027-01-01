import { randomUUID } from 'node:crypto'

import { CoreError } from 'arcanist'
import { classify, CommandUsageError, TARGETCALL } from 'magehand'
import {
  CAPABILITY_COMMAND_BRIDGE,
  decodeCommandNotice,
  describeError,
  MAX_COMMAND_CLIENTS,
  MAX_FRAME_BYTES,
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

import type { ResourceCatalogFactory } from '#dsh-grimoire/host/command-resources'
import type { CommandContext } from '#dsh-grimoire/host/command-scope'

interface Channel extends ShellChannel {
  readonly link: SigilLink
  readonly call: CommandContext
  readonly currentOwner: () => boolean
  readonly scope: CommandScope
  readonly initial?: MageHand
  /** Requests can arrive before the authenticated shell.start response. */
  job?: Promise<string | undefined>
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
  readonly #resources: ResourceCatalogFactory

  constructor(
    core: Arcanist,
    hub: SigilHub,
    concurrency: number,
    resources: ResourceCatalogFactory,
  ) {
    this.#core = core
    this.#hub = hub
    this.#concurrency = concurrency
    this.#resources = resources
    this.#off = [
      hub.onNotify((link, notice) => {
        const message = decodeCommandNotice(notice)
        if (!message) return
        const channel = this.#channels.get(message.data.channel)
        if (channel?.link !== link) return
        if (message.kind === NOTIFY_COMMAND_CHANNEL_CLOSED) {
          channel.close(false)
          return
        }
        if (!channel.currentOwner()) {
          channel.close()
          return
        }
        if (message.kind === NOTIFY_COMMAND_CANCELLED) {
          channel.active.get(message.data.id)?.abort()
          return
        }
        // The node allocates these counters under its outbound queue lock.
        if (!/^\d{1,20}$/u.test(message.data.id)) return
        const id = BigInt(message.data.id)
        if (id <= channel.lastRequest) return
        channel.lastRequest = id
        if (channel.active.size >= MAX_COMMAND_CLIENTS) {
          channel.close()
          return
        }
        const controller = new AbortController()
        channel.active.set(message.data.id, controller)
        void this.#reply(
          channel,
          message.data,
          AbortSignal.any([channel.call.signal, controller.signal]),
        )
          .catch((error: unknown) => {
            if (!channel.call.signal.aborted && !controller.signal.aborted)
              channel.call.log(`${TARGETCALL}: unable to send reply: ${describeError(error)}`)
          })
          .finally(() => channel.active.delete(message.data.id))
      }),
      hub.onClosed((link) => {
        for (const channel of this.#channels.values()) if (channel.link === link) channel.close()
      }),
    ]
  }

  async open(
    parent: CallContext,
    target: Scope,
    background: boolean,
    currentOwner: () => boolean,
  ): Promise<ShellChannel | undefined> {
    const meta = this.#hub.registry.findByName(target.node)
    if (!meta?.capabilities.includes(CAPABILITY_COMMAND_BRIDGE)) return undefined
    const link = this.#hub.linkFor(meta.node_id)
    if (!link) return undefined
    const lifetime = new AbortController()
    const scope = new CommandScope(
      this.#core,
      parent.agentId,
      target,
      () =>
        !lifetime.signal.aborted &&
        currentOwner() &&
        this.#hub.linkFor(meta.node_id) === link &&
        this.#hub.registry.findByName(target.node)?.node_id === meta.node_id,
      this.#resources,
    )
    const budget = programBudget(lifetime.signal, this.#concurrency)
    const call: CommandContext = {
      agentId: parent.agentId,
      agentInstance: parent.agentInstance,
      execution: parent.execution,
      hostContext: parent.hostContext,
      signal: lifetime.signal,
      log: parent.log,
      bridge: {
        budget,
        checkOrigin: () => scope.check(),
        shellTarget: target.workspace ? `ws:${target.workspace}` : `node:${target.node}`,
      },
    }
    let initial: MageHand | undefined
    // Ordinary shell commands and the canonical CLI still work without aliases.
    try {
      initial = await scope.catalog({
        ...call,
        signal: AbortSignal.any([parent.signal, lifetime.signal, AbortSignal.timeout(2_000)]),
      })
    } catch (error) {
      parent.log(`${TARGETCALL}: command aliases unavailable: ${describeError(error)}`)
    }
    try {
      if (parent.signal.aborted) {
        throw new CoreError('cancelled', 'Shell cancelled before command channel admission', {
          dispatched: false,
        })
      }
      scope.check()
    } catch (error) {
      lifetime.abort()
      budget.close()
      throw error
    }
    const channel = randomUUID()
    const registration = background ? Promise.withResolvers<string | undefined>() : undefined
    const cancelStart = () => session.close()
    const session: Channel = {
      commands: { channel, names: initial?.names ?? [] },
      lastRequest: -1n,
      active: new Map(),
      link,
      scope,
      call,
      currentOwner,
      initial,
      job: registration?.promise,
      bindJob: (id: string) => {
        parent.signal.removeEventListener('abort', cancelStart)
        if (registration) registration.resolve(id)
        else session.job = Promise.resolve(id)
      },
      close: (revoke = true) => {
        if (!this.#channels.delete(channel)) return
        parent.signal.removeEventListener('abort', cancelStart)
        registration?.resolve(undefined)
        lifetime.abort()
        budget.close()
        if (revoke && this.#hub.linkFor(meta.node_id) === link) {
          void link
            .request(METHOD_COMMAND_REVOKE, { channel }, { deadlineMs: 10_000 })
            .catch((error: unknown) =>
              call.log(`${TARGETCALL}: unable to revoke channel: ${describeError(error)}`),
            )
        }
      },
    }
    this.#channels.set(channel, session)
    parent.signal.addEventListener('abort', cancelStart, { once: true })
    return session
  }

  async #reply(session: Channel, request: CommandRequest, signal: AbortSignal): Promise<void> {
    const { channel, id, command, args } = request
    const { link, scope, initial } = session
    const job = session.job === undefined ? undefined : await session.job
    if (signal.aborted) return
    const call = { ...session.call, signal }
    let result
    try {
      const route = classify(command, args)
      if (route.kind === 'alias' && initial === undefined) {
        throw new CommandUsageError(`No alias snapshot for this shell; use ${TARGETCALL} mcp`)
      }
      const catalog = await scope.catalog(call, route, initial)
      result = await catalog.execute(command, args, (entry, input) =>
        scope.invoke(call, entry, input, job),
      )
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_FRAME_BYTES - 1024)
        throw new Error('Command output exceeds the transport frame limit')
    } catch (error) {
      result = {
        stdout: '',
        stderr: `${TARGETCALL}: ${describeError(error)}\n`,
        exit_code: error instanceof CommandUsageError ? 2 : 1,
      }
    }
    if (!signal.aborted && this.#channels.get(channel) === session) {
      if (!session.currentOwner()) {
        session.close()
        return
      }
      await link.request(
        METHOD_COMMAND_REPLY,
        { channel, id, ...result },
        { deadlineMs: 10_000, signal: call.signal },
      )
    }
  }

  retire(owner: string, disposed?: object): void {
    for (const session of this.#channels.values()) {
      if (session.call.agentId !== owner) continue
      if (disposed === session.call.agentInstance || !session.currentOwner()) session.close()
    }
  }

  dispose(): void {
    for (const off of this.#off) off()
    for (const session of this.#channels.values()) session.close()
  }
}
