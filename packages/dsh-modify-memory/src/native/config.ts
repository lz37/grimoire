import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import Schema from '@deepseek-ai/schemastery'

import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'

interface ModelConfig {
  id: string
  /** Exact model reported by the upstream endpoint when it differs from the request id. */
  responseModel?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEfforts?: string[]
  images?: boolean
}

export interface Config {
  provider: string
  baseURL: string
  /** Trusted account/tenant identity. Change this when changing authorization domains. */
  authorizationDomain: string
  protocol?: 'responses' | 'codex'
  apiKeyEnv?: string
  /** Host-owned credential reference containing one authorized accessToken/accountId snapshot. */
  codexAuthEnv?: string
  models: ModelConfig[]
  compactThreshold?: number
  allowExplicitCompaction?: boolean
}

const name = Schema.string().min(1)
const tokens = Schema.number().min(1).max(Number.MAX_SAFE_INTEGER).step(1)

export const Config: Schema<Config> = Schema.object({
  provider: name.required(),
  baseURL: name.required(),
  authorizationDomain: name.required(),
  protocol: Schema.union(['responses', 'codex']),
  apiKeyEnv: name,
  codexAuthEnv: name,
  models: Schema.array(
    Schema.object({
      id: name.required(),
      responseModel: name,
      contextWindow: tokens,
      maxOutputTokens: tokens,
      reasoningEfforts: Schema.array(name),
      images: Schema.boolean(),
    }),
  )
    .min(1)
    .required(),
  compactThreshold: tokens,
  allowExplicitCompaction: Schema.boolean(),
})

export interface Route {
  readonly protocol: 'responses' | 'codex'
  readonly provider: string
  readonly model: string
  readonly responseModel: string
  readonly endpoint: string
  readonly authorizationDomain: string
  readonly credential?: string
  readonly accountId?: string
}

export interface NativeModel {
  readonly route: Route
  readonly info: LlmResolvedModelInfo
}

function baseURL(value: string): URL {
  const url = URL.parse(value)
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) {
    throw new Error(
      'Native Responses requires an HTTPS base URL (HTTP is allowed on loopback) without credentials, query or fragment.',
    )
  }
  url.pathname = url.pathname.replace(/\/+$/u, '') + '/'
  return url
}

export function resolveConfig(config: Config): {
  models: ReadonlyMap<string, NativeModel>
  credential?: CredentialRef
} {
  const endpoint = new URL('responses', baseURL(config.baseURL)).href
  if (
    config.authorizationDomain.trim() !== config.authorizationDomain ||
    !config.authorizationDomain.trim()
  ) {
    throw new Error('Native Responses requires a stable, nonempty authorizationDomain.')
  }
  const protocol = config.protocol ?? 'responses'
  if (
    protocol === 'codex' &&
    (config.codexAuthEnv === undefined ||
      config.apiKeyEnv !== undefined ||
      config.compactThreshold !== undefined)
  ) {
    throw new Error(
      'Codex requires codexAuthEnv and does not accept an API key or a Responses compaction threshold.',
    )
  }
  if (protocol === 'responses' && config.codexAuthEnv !== undefined) {
    throw new Error('codexAuthEnv requires the explicit Codex protocol.')
  }
  const ref = protocol === 'codex' ? config.codexAuthEnv : config.apiKeyEnv
  const credential = ref === undefined ? undefined : credentialRef(ref)
  const models = new Map<string, NativeModel>()
  for (const entry of config.models) {
    const { id, contextWindow, maxOutputTokens, reasoningEfforts } = entry
    if (models.has(id)) throw new Error('Native Responses model ids must be unique.')
    if (protocol === 'codex' && maxOutputTokens !== undefined) {
      throw new Error('Codex does not support a maxOutputTokens override.')
    }
    if (
      contextWindow !== undefined &&
      (config.compactThreshold ?? 0) + (maxOutputTokens ?? 0) >= contextWindow
    ) {
      throw new Error(
        'Native Responses requires space below the context limit for its threshold and output budget.',
      )
    }
    models.set(id, {
      route: {
        protocol,
        provider: config.provider,
        model: id,
        responseModel: entry.responseModel ?? id,
        endpoint,
        authorizationDomain: config.authorizationDomain,
        ...(credential === undefined ? {} : { credential }),
      },
      info: {
        provider: config.provider,
        id,
        name: id,
        inputModalities: entry.images === true ? ['text', 'image'] : ['text'],
        systemPromptUpdate: 'in-history',
        ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
        ...(maxOutputTokens === undefined ? {} : { defaultMaxTokens: maxOutputTokens }),
        ...(reasoningEfforts === undefined || reasoningEfforts.length === 0
          ? {}
          : {
              reasoning: {
                efforts: reasoningEfforts.map((effort) => ({
                  id: ReasoningEffortId(effort),
                  name: effort,
                })),
              },
            }),
      },
    })
  }
  return { models, ...(credential === undefined ? {} : { credential }) }
}

export function sameRoute(left: Route, right: Route): boolean {
  return (
    left.protocol === right.protocol &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.responseModel === right.responseModel &&
    left.endpoint === right.endpoint &&
    left.authorizationDomain === right.authorizationDomain &&
    left.credential === right.credential &&
    left.accountId === right.accountId
  )
}
