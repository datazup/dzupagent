import { Readable, Writable } from 'node:stream'
import { TransformStream } from 'node:stream/web'
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  MessageTooLargeError,
  PROTOCOL_VERSION,
  RequestError,
  client,
  ndJsonStream,
  type ClientConnection,
  type SessionNotification,
  type StopReason,
} from '@agentclientprotocol/sdk'
import type { AgentCompletedEvent, AgentFailedEvent, AgentStartedEvent, AgentStreamDeltaEvent } from '@dzupagent/adapter-types'
import { AcpError, type AcpErrorCode } from './errors.js'
import { ACP_WORKSPACE, launchRestrictedAcp, type AcpLaunchSpec } from './restricted-launch.js'

const MAX_PROMPT_BYTES = 64 * 1024
const MAX_FRAME_BYTES = 512 * 1024
const MAX_SESSION_WIRE_BYTES = 16 * 1024 * 1024
const MAX_TURN_TEXT_BYTES = 1024 * 1024
const MAX_SESSION_FRAMES = 16_384

type AcpEvent<T> = T & { providerId: 'acp' }
type AcpCompletedEvent = AcpEvent<AgentCompletedEvent> & { stopReason: Exclude<StopReason, 'cancelled'> }
type AcpFailedEvent = AcpEvent<AgentFailedEvent> & { code: AcpErrorCode }
type AcpTerminalEvent = AcpCompletedEvent | AcpFailedEvent
export type AcpExecutionEvent = AcpEvent<AgentStartedEvent | AgentStreamDeltaEvent> | AcpTerminalEvent

export interface AcpSessionOptions {
  setupTimeoutMs?: number
  promptTimeoutMs?: number
  cancellationGraceMs?: number
  sessionTtlMs?: number
  /** Cancels setup and closes the subprocess on Worker shutdown or installation revocation. */
  signal?: AbortSignal
}

export interface AcpTurn {
  prompt: string
  correlationId?: string
  signal?: AbortSignal
}

export type AcpReadiness =
  | { readiness: 'ready'; protocolVersion: 1 }
  | { readiness: 'needs_sign_in' | 'incompatible' | 'unavailable'; code: AcpErrorCode; message: string }

interface ActiveTurn {
  emit: (event: AcpExecutionEvent) => void
  correlationId?: string
  chunks: string[]
  bytes: number
  cancelCode?: 'EXECUTION_CANCELLED' | 'ACP_PROMPT_TIMEOUT'
  cancelTimer?: ReturnType<typeof setTimeout>
}

function boundedMs(configured: number | undefined, fallback: number, limit: number): number {
  const value = configured ?? fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > limit) throw new AcpError('ACP_UNAVAILABLE')
  return value
}

function acpRpcCode(error: unknown, code: number): boolean {
  return error instanceof RequestError && error.code === code
}

/** Creates one disposable session, sends no prompt, and waits for subprocess teardown. */
export async function probeAcpReadiness(
  spec: AcpLaunchSpec,
  options?: Pick<AcpSessionOptions, 'signal' | 'setupTimeoutMs'>,
): Promise<AcpReadiness> {
  try {
    const session = await AcpSession.open(spec, 'acp-readiness-probe', options)
    await session.close()
    return { readiness: 'ready', protocolVersion: PROTOCOL_VERSION }
  } catch (error) {
    const failure = error instanceof AcpError ? error : new AcpError('ACP_UNAVAILABLE')
    const readiness = failure.code === 'ACP_AUTH_REQUIRED' ? 'needs_sign_in'
      : failure.code === 'ACP_INCOMPATIBLE' ? 'incompatible' : 'unavailable'
    return { readiness, code: failure.code, message: failure.message }
  }
}

/** One live ACP session. Never reloads, retries a prompt, or returns the native session ID. */
export class AcpSession {
  readonly closed: Promise<void>
  readonly #child: ReturnType<typeof launchRestrictedAcp>
  readonly #connection: ClientConnection
  readonly #promptTimeoutMs: number
  readonly #cancellationGraceMs: number
  readonly #ttlMs: number
  readonly #sessionId: string
  readonly #lifetimeSignal?: AbortSignal
  #nativeId?: string
  #ttl?: ReturnType<typeof setTimeout>
  #closeError?: AcpError
  #turn?: ActiveTurn
  #prompted = false

  private constructor(spec: AcpLaunchSpec, sessionId: string, options: AcpSessionOptions) {
    this.#sessionId = sessionId
    this.#promptTimeoutMs = boundedMs(options.promptTimeoutMs, 120_000, 900_000)
    this.#cancellationGraceMs = boundedMs(options.cancellationGraceMs, 1_500, 10_000)
    this.#ttlMs = boundedMs(options.sessionTtlMs, 30 * 60_000, 8 * 60 * 60_000)
    this.#lifetimeSignal = options.signal
    this.#child = launchRestrictedAcp(spec)
    this.closed = new Promise(resolve => this.#child.once('close', () => {
      this.#terminate(this.#disconnectError())
      resolve()
    }))
    this.#child.once('exit', () => this.#terminate(this.#disconnectError()))
    this.#child.on('error', () => this.#terminate(this.#disconnectError()))
    this.#child.stdin.on('error', () => this.#terminate(this.#disconnectError()))

    let wireBytes = 0
    let frames = 0
    const input = Readable.toWeb(this.#child.stdout).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        wireBytes += chunk.byteLength
        for (const byte of chunk) if (byte === 10) frames++
        if (wireBytes > MAX_SESSION_WIRE_BYTES || frames > MAX_SESSION_FRAMES) {
          const error = new AcpError('ACP_OUTPUT_LIMIT')
          this.#terminate(error)
          throw error
        }
        controller.enqueue(chunk)
      },
    }))
    this.#connection = client()
      .onRequest(CLIENT_METHODS.session_request_permission, () => ({ outcome: { outcome: 'cancelled' } }))
      .onRequest('*', () => { throw RequestError.methodNotFound('unsupported client callback') })
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => this.#update(params))
      .connect(ndJsonStream(Writable.toWeb(this.#child.stdin), input, { maxMessageBytes: MAX_FRAME_BYTES }))
    this.#connection.signal.addEventListener('abort', () => {
      this.#terminate(this.#connection.signal.reason instanceof MessageTooLargeError
        ? new AcpError('ACP_OUTPUT_LIMIT') : this.#disconnectError())
    }, { once: true })
    this.#lifetimeSignal?.addEventListener('abort', this.#shutdown, { once: true })
  }

  static async open(spec: AcpLaunchSpec, sessionId: string, options: AcpSessionOptions = {}): Promise<AcpSession> {
    if (options.signal?.aborted) throw new AcpError('ACP_UNAVAILABLE')
    const setupMs = boundedMs(options.setupTimeoutMs, 10_000, 60_000)
    const session = new AcpSession(spec, sessionId, options)
    const timer = setTimeout(() => session.#terminate(new AcpError('ACP_UNAVAILABLE')), setupMs)
    try {
      const { agent } = session.#connection
      const result = await agent.request(AGENT_METHODS.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      if (result?.protocolVersion !== PROTOCOL_VERSION) throw new AcpError('ACP_INCOMPATIBLE')
      const created = await agent.request(AGENT_METHODS.session_new, { cwd: ACP_WORKSPACE, mcpServers: [] })
      if (typeof created?.sessionId !== 'string' || !created.sessionId || created.sessionId.length > 4096) {
        throw new AcpError('ACP_INCOMPATIBLE')
      }
      if (session.#closeError) throw session.#closeError
      session.#nativeId = created.sessionId
      session.#ttl = setTimeout(session.#shutdown, session.#ttlMs)
      return session
    } catch (error) {
      const failure = session.#closeError ?? (error instanceof AcpError ? error
        : acpRpcCode(error, RequestError.authRequired().code) ? new AcpError('ACP_AUTH_REQUIRED')
        : error instanceof RequestError && ![-32600, -32601, -32602].includes(error.code)
          ? new AcpError('ACP_UNAVAILABLE') : new AcpError('ACP_INCOMPATIBLE'))
      session.#terminate(failure)
      await session.closed
      throw failure
    } finally {
      clearTimeout(timer)
    }
  }

  get isClosed(): boolean { return this.#closeError !== undefined }

  /** Refuses concurrent prompts rather than queueing them behind a potentially lost turn. */
  async prompt(input: AcpTurn, emit: (event: AcpExecutionEvent) => void): Promise<AcpTerminalEvent> {
    const fields = { providerId: 'acp', sessionId: this.#sessionId, correlationId: input.correlationId } as const
    const fail = (code: AcpErrorCode): AcpFailedEvent => ({
      ...fields, type: 'adapter:failed', code, error: new AcpError(code).message, timestamp: Date.now(),
    })
    const nativeId = this.#nativeId
    let terminal: AcpTerminalEvent
    if (this.isClosed || nativeId === undefined) terminal = fail('ACP_SESSION_LOST')
    else if (this.#turn) terminal = fail('ACP_SESSION_BUSY')
    else if (input.signal?.aborted) terminal = fail('EXECUTION_CANCELLED')
    else if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > MAX_PROMPT_BYTES) terminal = fail('ACP_PROMPT_INVALID')
    else {
      const turn: ActiveTurn = { emit, correlationId: input.correlationId, chunks: [], bytes: 0 }
      this.#turn = turn
      const startedAt = Date.now()
      const timer = setTimeout(() => this.#cancelTurn('ACP_PROMPT_TIMEOUT'), this.#promptTimeoutMs)
      const abort = () => this.cancel()
      input.signal?.addEventListener('abort', abort, { once: true })
      try {
        const pending = this.#connection.agent.request(AGENT_METHODS.session_prompt, {
          sessionId: nativeId, prompt: [{ type: 'text', text: input.prompt }],
        })
        // The request is already queued, so cancellation from the observer cannot overtake it.
        try {
          emit({ ...fields, type: 'adapter:started', timestamp: startedAt, isResume: this.#prompted })
        } catch {
          this.#terminate(new AcpError('ACP_PROMPT_FAILED'))
        }
        this.#prompted = true
        const result = await pending
        if (this.#closeError) throw this.#closeError
        const reason = result?.stopReason
        if (reason !== 'end_turn' && reason !== 'cancelled' && reason !== 'max_tokens' &&
            reason !== 'max_turn_requests' && reason !== 'refusal') throw new AcpError('ACP_PROMPT_FAILED')
        if (turn.cancelCode === 'ACP_PROMPT_TIMEOUT') throw new AcpError('ACP_PROMPT_TIMEOUT')
        if (turn.cancelCode || reason === 'cancelled') terminal = fail('EXECUTION_CANCELLED')
        else terminal = {
          ...fields, type: 'adapter:completed', stopReason: reason, result: turn.chunks.join(''),
          durationMs: Date.now() - startedAt, timestamp: Date.now(),
        }
      } catch (error) {
        const failure = this.#closeError ?? (error instanceof AcpError ? error
          : acpRpcCode(error, RequestError.authRequired().code) ? new AcpError('ACP_AUTH_REQUIRED')
          : acpRpcCode(error, RequestError.resourceNotFound().code) ? new AcpError('ACP_SESSION_LOST')
          : new AcpError('ACP_PROMPT_FAILED'))
        this.#terminate(failure)
        await this.closed
        terminal = fail(failure.code)
      } finally {
        clearTimeout(timer)
        clearTimeout(turn.cancelTimer)
        input.signal?.removeEventListener('abort', abort)
        this.#turn = undefined
      }
    }
    emit(terminal)
    return terminal
  }

  cancel(): void { this.#cancelTurn('EXECUTION_CANCELLED') }

  /** Call on shutdown, expiry, change of revision, or revocation. Idempotent. */
  close(): Promise<void> {
    this.#shutdown()
    return this.closed
  }

  #shutdown = (): void => this.#terminate(this.#disconnectError())

  #disconnectError(): AcpError {
    return new AcpError(this.#nativeId === undefined ? 'ACP_UNAVAILABLE' : 'ACP_SESSION_LOST')
  }

  #terminate(error: AcpError): void {
    if (this.#closeError) return
    this.#closeError = error
    clearTimeout(this.#ttl)
    this.#lifetimeSignal?.removeEventListener('abort', this.#shutdown)
    this.#connection.close(error)
    // The fresh PID namespace and bwrap parent-death chain also kill descendants of the agent.
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill('SIGKILL')
    this.#child.stdin.destroy()
    this.#child.stdout.destroy()
  }

  #cancelTurn(code: NonNullable<ActiveTurn['cancelCode']>): void {
    const turn = this.#turn
    const nativeId = this.#nativeId
    if (!turn || turn.cancelCode || !nativeId || this.isClosed) return
    turn.cancelCode = code
    const failure = new AcpError(code === 'ACP_PROMPT_TIMEOUT' ? code : 'ACP_SESSION_LOST')
    turn.cancelTimer = setTimeout(() => this.#terminate(failure), this.#cancellationGraceMs)
    void this.#connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId: nativeId }).catch(() => {
      if (this.#turn === turn) this.#terminate(failure)
    })
  }

  #update({ sessionId, update }: SessionNotification): void {
    const turn = this.#turn
    if (!turn || turn.cancelCode || this.isClosed || sessionId !== this.#nativeId ||
        update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text' || !update.content.text) return
    turn.bytes += Buffer.byteLength(update.content.text)
    if (turn.bytes > MAX_TURN_TEXT_BYTES) return this.#terminate(new AcpError('ACP_OUTPUT_LIMIT'))
    turn.chunks.push(update.content.text)
    try {
      turn.emit({
        type: 'adapter:stream_delta', providerId: 'acp', content: update.content.text,
        correlationId: turn.correlationId, timestamp: Date.now(),
      })
    } catch {
      this.#terminate(new AcpError('ACP_PROMPT_FAILED'))
    }
  }
}