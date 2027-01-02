;(() => {
  'use strict'
  // A registration can fire during a future cell, outside its original budget.
  delete globalThis.FinalizationRegistry
  const { defineProperty, freeze } = Object
  const hasOwn = Object.hasOwn
  const isArray = Array.isArray
  const includes = Function.prototype.call.bind(Array.prototype.includes)
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- QuickJS evaluates the bootstrap as a single private expression.
  const stringMethod = (name) => Function.prototype.call.bind(String.prototype[name])
  const startsWith = stringMethod('startsWith')
  const slice = stringMethod('slice')
  const ProxyConstructor = Proxy
  const InvalidInput = TypeError

  /** @param {unknown} args */
  function input(args) {
    if (args === undefined) return { __proto__: null }
    if (args === null || typeof args !== 'object' || isArray(args)) {
      throw new InvalidInput('Tool arguments must be a JSON object')
    }
    return args
  }

  /** @typedef {'global' | 'result' | 'ws' | 'node'} Kind */
  /**
   * @typedef {Record<Kind, string[]> & {
   *   targets: Record<string, string[]>,
   *   tokens: Record<string, string>,
   *   host?: string[],
   *   hostGeneration?: string,
   *   transfer?: boolean,
   *   memory?: string[],
   * }} Methods
   */
  /**
   * @param {(address: string, generation: string) => object} bind
   * @param {(binding: object, method: string, args: object) => Promise<unknown>} call
   * @param {Methods} methods
   */
  function installSdk(bind, call, methods) {
    let active = methods
    /** @param {Kind} kind @param {string} address */
    function methodsFor(kind, address) {
      const targets = active.targets
      if (targets && hasOwn(targets, address)) return targets[address]
      return active[kind] || []
    }
    /** @param {unknown} address */
    function target(address) {
      if (typeof address !== 'string') throw new InvalidInput('Target must be a string')
      const kind =
        address === 'global' || address === 'result'
          ? address
          : address.length > 3 && startsWith(address, 'ws:')
            ? 'ws'
            : address.length > 5 && startsWith(address, 'node:')
              ? 'node'
              : null
      if (kind === null) throw new InvalidInput('Use ws:<name>, node:<name>, global, or result')
      const tokens = active.tokens
      const generation = tokens && hasOwn(tokens, address) ? tokens[address] : ''
      const binding = bind(address, generation)
      const receiver = { __proto__: null }
      let fs
      const names = methodsFor(kind, address)
      for (let i = 0; i < names.length; i++) {
        const method = names[i]
        const invoke = (args) => call(binding, method, input(args))
        if (startsWith(method, 'fs.')) {
          fs ??= { __proto__: null }
          // Trusted method names are sent by the host's catalog.
          fs[slice(method, 3)] = invoke
        } else {
          receiver[method] = invoke
        }
      }
      if (fs) receiver.fs = freeze(fs)
      if (receiver.mcp_tool_call) {
        receiver.mcp = new ProxyConstructor(
          { __proto__: null },
          {
            __proto__: null,
            get(_, server) {
              if (typeof server !== 'string') return undefined
              return new ProxyConstructor(
                { __proto__: null },
                {
                  __proto__: null,
                  get(_tools, tool) {
                    if (typeof tool !== 'string') return undefined
                    return (args) =>
                      call(binding, 'mcp_tool_call', {
                        __proto__: null,
                        server,
                        tool,
                        arguments: input(args),
                      })
                  },
                },
              )
            },
          },
        )
      }
      return freeze(receiver)
    }

    let hostState
    function currentHost() {
      const current = active
      if (hostState !== undefined && hostState.methods === current) return hostState.value
      const generation = typeof current.hostGeneration === 'string' ? current.hostGeneration : ''
      const binding = bind('host', generation)
      const receiver = { __proto__: null }
      const names = current.host || []
      for (let i = 0; i < names.length; i++) {
        const method = names[i]
        if (typeof method !== 'string' || method === 'tools' || method === 'describe') continue
        receiver[method] = (args) => call(binding, method, input(args))
      }
      receiver.tools = (args) => call(binding, 'tools', input(args))
      receiver.describe = (args) => call(binding, 'describe', input(args))
      // An explicit question still gets the controller's typed denial when it is not advertised.
      if (!hasOwn(receiver, 'ask_user_question')) {
        defineProperty(receiver, 'ask_user_question', {
          __proto__: null,
          value: (args) => call(binding, 'ask_user_question', input(args)),
        })
      }
      hostState = { methods: current, value: freeze(receiver) }
      return hostState.value
    }
    let transferBinding
    function transfer(args) {
      if (active.transfer !== true) throw new InvalidInput('transfer is not available')
      if (transferBinding === undefined) transferBinding = bind('transfer', '')
      return call(transferBinding, 'transfer', input(args))
    }
    function currentTransfer() {
      return active.transfer === true ? transfer : undefined
    }
    let transferInstalled = false
    function installTransfer() {
      if (transferInstalled || active.transfer !== true) return
      transferInstalled = true
      defineProperty(globalThis, 'transfer', { __proto__: null, get: currentTransfer })
    }
    let memoryBinding
    const installedMemory = { __proto__: null }
    function installMemory() {
      const names = active.memory || []
      for (let i = 0; i < names.length; i++) {
        const name = names[i]
        if (hasOwn(installedMemory, name)) continue
        const available = () => active.memory !== undefined && includes(active.memory, name)
        const invoke = (args) => {
          if (!available()) throw new InvalidInput(`${name} is not available`)
          if (memoryBinding === undefined) memoryBinding = bind('memory', '')
          return call(memoryBinding, name, input(args))
        }
        defineProperty(globalThis, name, {
          __proto__: null,
          get: () => (available() ? invoke : undefined),
        })
        installedMemory[name] = true
      }
    }
    defineProperty(globalThis, 'target', { __proto__: null, value: target })
    defineProperty(globalThis, 'host', { __proto__: null, get: currentHost })
    installTransfer()
    installMemory()
    /** @param {Methods} next */
    function setMethods(next) {
      active = next
      installTransfer()
      installMemory()
    }
    return setMethods
  }
  return installSdk
})()
