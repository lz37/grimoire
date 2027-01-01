import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { assertDelegationModelAllowed, CoreError, parseDelegationModel } from 'arcanist'

import { sameCordisIdentity } from '#dsh-grimoire/host/subagent-service'

import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SubagentModelSelectionConfig } from '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
import type { ToolStep } from '@deepseek-ai/dsh-tools'
import type { DelegationModelRequest } from 'arcanist'

const DISCOVERY = 'list_subagent_models'

interface ChildRoute {
  readonly options: AgentOptions | undefined
  dispatch<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** Use the same live route policy as dsh's scoped model discovery. */
export async function prepareChildRoute(
  parent: Agent,
  args: DelegationModelRequest,
  signal: AbortSignal,
  step: ToolStep | undefined,
): Promise<ChildRoute> {
  const { ctx } = parent
  const requested = parseDelegationModel(args)
  const settings: SubagentModelSelectionConfig | undefined = ctx.get('subagentModelSelection')
  const fallback = requested === undefined ? settings?.defaultRoute() : undefined
  const route = requested ?? fallback

  const discovery = requested === undefined ? undefined : ctx.tools.get(DISCOVERY, parent)
  if (
    requested !== undefined &&
    (discovery === undefined ||
      (step !== undefined && (step.agent !== parent || !step.declares(discovery))))
  ) {
    throw new CoreError(
      'target_denied',
      'explicit child model selection requires list_subagent_models in the initiating step',
      { reason: 'child_model_discovery_unavailable' },
    )
  }
  const assertDiscovery = (): void => {
    if (ctx.tools.get(DISCOVERY, parent) !== discovery) {
      throw new CoreError('target_denied', 'child model discovery changed before dispatch', {
        reason: 'child_model_discovery_changed',
      })
    }
  }
  const authorize = (): boolean => {
    if (requested === undefined) return false
    const routes = ctx.get('subagentModelSelection')?.allowedRoutes()
    assertDelegationModelAllowed(requested, routes, parent.model.current())
    return routes !== undefined
  }
  const catalogRoute = authorize()
  const llm = route === undefined ? undefined : ctx.get('llm')
  if (
    route !== undefined &&
    (llm === undefined ||
      ((catalogRoute || fallback !== undefined) &&
        !(await llm.isModelInCatalog(route.provider, route.model))))
  ) {
    signal.throwIfAborted()
    throw new CoreError('target_invalid', 'the selected child model is not available', {
      reason: 'child_model_unavailable',
    })
  }
  signal.throwIfAborted()
  const effort = requested?.reasoningEffort
  return {
    options:
      route === undefined
        ? undefined
        : {
            ...route,
            // dsh merges Agent options over the parent selection. Explicit omission
            // must clear parent effort even when the same provider and model were selected.
            reasoningEffort: effort === undefined ? undefined : ReasoningEffortId(effort),
          },
    async dispatch(start) {
      if (requested === undefined) {
        const current = ctx.get('subagentModelSelection')?.defaultRoute()
        if (current?.provider !== fallback?.provider || current?.model !== fallback?.model) {
          throw new CoreError('target_denied', 'the default child model changed before dispatch')
        }
      } else {
        assertDiscovery()
        if (authorize() !== catalogRoute) {
          throw new CoreError(
            'target_denied',
            'child model selection policy changed before dispatch',
          )
        }
      }
      if (llm !== undefined && !sameCordisIdentity(llm, ctx.get('llm'))) {
        throw new CoreError('upstream_error', 'the LLM service changed before child dispatch')
      }
      if (discovery === undefined) return start(signal)
      // The native manager has asynchronous pre-publication work. Retire its
      // startup signal if a registry update withdraws the discovered entry.
      const retiring = new AbortController()
      const stop = ctx.on('tools/change', () => {
        try {
          assertDiscovery()
        } catch (error) {
          retiring.abort(error)
        }
      })
      try {
        return await start(AbortSignal.any([signal, retiring.signal]))
      } finally {
        stop()
      }
    },
  }
}
