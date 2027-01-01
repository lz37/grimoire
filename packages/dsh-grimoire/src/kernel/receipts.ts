import { describeError } from 'sigil'

import { PROGRAM_INLINE_BYTES, storeProgramOutput } from '#dsh-grimoire/result/index'

import type { Arcanist, CallContext, ProgramResultPublication } from 'arcanist'

import type { ForegroundResultStream, HostResultProvider } from '#dsh-grimoire/result/index'

/** One run's framed body and host-only access to its storage and index. */
export class RunOutput {
  readonly #core: Pick<Arcanist, 'registerProgramResult'>
  readonly #provider?: HostResultProvider
  readonly #call: CallContext
  #stream?: ForegroundResultStream
  #received = 0
  #prefix = ''

  constructor(
    core: Pick<Arcanist, 'registerProgramResult'>,
    call: CallContext,
    provider?: HostResultProvider,
  ) {
    this.#core = core
    this.#call = call
    this.#provider = provider
  }

  get received(): { readonly bytes: number; readonly prefix: string } | undefined {
    return this.#received === 0 ? undefined : { bytes: this.#received, prefix: this.#prefix }
  }

  /** Large returns cross the process boundary in chunks; retain only a preview in JS. */
  append(text: string): void {
    let bytes: Uint8Array | undefined
    try {
      if (this.#received === 0)
        this.#stream = this.#provider?.foreground(this.#call.agentId, PROGRAM_INLINE_BYTES)
      if (this.#stream !== undefined) {
        bytes = Buffer.from(text)
        this.#stream.write(bytes)
      }
    } catch (error) {
      this.#stream?.release()
      this.#stream = undefined
      this.#call.log(`code_mode: output stream failed: ${describeError(error)}`)
    }
    if (this.#received < PROGRAM_INLINE_BYTES) this.#prefix += text
    this.#received += bytes?.byteLength ?? Buffer.byteLength(text)
  }

  publish(
    text: string,
    complete: boolean,
    inlineBytes?: number,
  ): ProgramResultPublication | undefined {
    const source = this.#received === 0 ? text : this.#stream
    if (this.#provider === undefined || source === undefined) return undefined
    try {
      const body = storeProgramOutput(
        this.#provider,
        this.#call.agentId,
        source,
        complete,
        inlineBytes,
      )
      if (body === undefined) return undefined
      const path = this.#core.registerProgramResult(this.#call.agentId, body.id, body)
      return path === undefined ? undefined : { path, body }
    } catch (error) {
      this.#call.log(`code_mode: unable to store output: ${describeError(error)}`)
    } finally {
      // storeProgramOutput owns the stream handle once called.
      this.#stream = undefined
    }
    return undefined
  }
}
