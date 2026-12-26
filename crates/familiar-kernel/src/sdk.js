;(() => {
  'use strict'
  // A registration can fire during a future cell, outside its original budget.
  delete globalThis.FinalizationRegistry
  const { defineProperty, freeze } = Object
  const hasOwn = Object.hasOwn
  const isArray = Array.isArray
  const stringMethod = (name) => Function.prototype.call.bind(String.prototype[name])
  const startsWith = stringMethod('startsWith')
  const slice = stringMethod('slice')
  const ProxyConstructor = Proxy
  const InvalidInput = TypeError

  function input(args) {
    if (args === undefined) return { __proto__: null }
    if (args === null || typeof args !== 'object' || isArray(args)) {
      throw new InvalidInput('Tool arguments must be a JSON object')
    }
    return args
  }

  return function installSdk(bind, call, methods) {
    let active = methods
    function methodsFor(kind, address) {
      const targets = active.targets
      if (targets && hasOwn(targets, address)) return targets[address]
      return active[kind] || []
    }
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

    defineProperty(globalThis, 'target', { __proto__: null, value: target })
    return function setMethods(next) {
      active = next
    }
  }
})()
