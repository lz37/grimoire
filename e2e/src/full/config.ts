import { createContext } from '../harness/context.ts'

export const CONTEXT = createContext('full')

/** The plugin's WebSocket listener, and dsh's webserver. */
export const PORT = Number(process.env.GRIMOIRE_E2E_PORT ?? 43841)
export const MODEL = process.env.GRIMOIRE_E2E_MODEL ?? 'deepseek-v4.1-flash'

const rawBase = process.env.LITELLM_BASE_URL
/** The gateway key; a missing gateway or key is a refusal to start, not a skipped run. */
export const API_KEY = process.env.LITELLM_API_KEY

if (rawBase === undefined || API_KEY === undefined) {
  console.error('LITELLM_BASE_URL and LITELLM_API_KEY are required')
  process.exit(2)
}

/**
 * The pi-ai provider appends `/v1/messages`, so the profile's base URL must not
 * already end in `/v1` (a `/v1/v1/messages` request 404s).
 */
export const BASE_URL = rawBase.replace(/\/+$/u, '').replace(/\/v1$/u, '')
