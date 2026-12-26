import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForgeError } from '@dzupagent/core'

import { BaseCliAdapter } from '../base/base-cli-adapter.js'
import { ClaudeCliAdapter } from '../claude/claude-cli-adapter.js'
import { CrushAdapter } from '../crush/crush-adapter.js'
import { GeminiCLIAdapter } from '../gemini/gemini-adapter.js'
import { GooseAdapter } from '../goose/goose-adapter.js'
import { QwenAdapter } from '../qwen/qwen-adapter.js'
import type { AgentEvent, AgentInput } from '../types.js'
import { getProcessHelperMocks } from './test-helpers.js'

vi.mock('../utils/process-helpers.js', () => ({
  isBinaryAvailable: vi.fn(),
  spawnAndStreamJsonl: vi.fn(),
}))

class MinimalCliAdapter extends BaseCliAdapter {
  constructor() {
    super('gemini')
  }

  protected getBinaryName(): string {
    return 'test-bin'
  }

  protected buildArgs(input: AgentInput): string[] {
    return ['--prompt', input.prompt]
  }

  protected mapProviderEvent(record: Record<string, unknown>, sessionId: string): AgentEvent | undefined {
    if (record['type'] === 'completed') {
      return {
        type: 'adapter:completed',
        providerId: this.providerId,
        sessionId,
        result: String(record['result'] ?? ''),
        durationMs: 0,
        timestamp: Date.now(),
      }
    }
    if (record['type'] === 'message') {
      return {
        type: 'adapter:message',
        providerId: this.providerId,
        role: 'assistant' as const,
        content: String(record['content'] ?? ''),
        timestamp: Date.now(),
      }
    }
    return undefined
  }
}

interface Drained {
  readonly events: AgentEvent[]
  readonly thrown: unknown
}

/** Collects every event and keeps what the generator throws after them. */
async function drain(stream: AsyncGenerator<AgentEvent, void, undefined>): Promise<Drained> {
  const events: AgentEvent[] = []
  let thrown: unknown
  try {
    for await (const event of stream) events.push(event)
  } catch (error) {
    thrown = error
  }
  return { events, thrown }
}

function expectMissingFinalEventFailure(result: Drained): void {
  const failed = result.events.filter((event) => event.type === 'adapter:failed')
  expect(result.events.filter((event) => event.type === 'adapter:completed')).toHaveLength(0)
  expect(failed).toHaveLength(1)
  expect(failed[0]).toMatchObject({ type: 'adapter:failed', code: 'ADAPTER_EXECUTION_FAILED' })
  expect((failed[0] as { error: string }).error).toMatch(/without a final event/)
  expect(result.events.at(-1)?.type).toBe('adapter:failed')
  // The existing rethrow rule answers "rethrow" for every ForgeError.
  expect(ForgeError.is(result.thrown)).toBe(true)
  expect(result.thrown).toMatchObject({
    code: 'ADAPTER_EXECUTION_FAILED',
    recoverable: false,
    context: expect.objectContaining({ reason: 'native_terminal_missing' }),
  })
}

const hermeticCwd = mkdtempSync(join(tmpdir(), 'missing-terminal-cwd-'))
afterAll(() => rmSync(hermeticCwd, { recursive: true, force: true }))

describe('a CLI stream that ends with no final event', () => {
  const { mockIsBinaryAvailable, mockSpawnAndStreamJsonl } = getProcessHelperMocks()

  beforeEach(() => {
    vi.clearAllMocks()
    mockIsBinaryAvailable.mockResolvedValue(true)
  })

  describe('is a failure, not an empty success', () => {
    it('base adapter: a stream with a message and no final record fails', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'message', content: 'partial output' }
      })
      const result = await drain(new MinimalCliAdapter().execute({ prompt: 'work', correlationId: 'corr-1' }))
      expect(result.events.map((event) => event.type)).toEqual([
        'adapter:started',
        'adapter:message',
        'adapter:failed',
      ])
      expectMissingFinalEventFailure(result)
      expect(result.events.at(-1)).toMatchObject({ providerId: 'gemini', correlationId: 'corr-1' })
    })

    it('base adapter: a stream with no record at all fails', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        // The process wrote nothing and exited with code 0.
      })
      const result = await drain(new MinimalCliAdapter().execute({ prompt: 'work' }))
      expect(result.events.map((event) => event.type)).toEqual(['adapter:started', 'adapter:failed'])
      expectMissingFinalEventFailure(result)
    })

    it('Qwen adapter: a stream with no result record fails', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'message', content: 'still running' }
      })
      expectMissingFinalEventFailure(await drain(new QwenAdapter().execute({ prompt: 'x' })))
    })

    it('Gemini CLI adapter: a stream with no result record fails', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'message', content: 'still running' }
      })
      expectMissingFinalEventFailure(await drain(new GeminiCLIAdapter().execute({ prompt: 'x' })))
    })

    it('Claude CLI adapter: a stream that stops after the init record fails', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'native-session-1' }
      })
      const result = await drain(new ClaudeCliAdapter().execute({ prompt: 'x' }))
      expect(mockSpawnAndStreamJsonl).toHaveBeenCalledOnce()
      expectMissingFinalEventFailure(result)
    })
  })

  describe('leaves a final event that was sent as it is', () => {
    it('base adapter: a completed record with an empty result stays a completion', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'completed', result: '' }
      })
      const result = await drain(new MinimalCliAdapter().execute({ prompt: 'work' }))
      expect(result.thrown).toBeUndefined()
      expect(result.events.map((event) => event.type)).toEqual(['adapter:started', 'adapter:completed'])
      expect(result.events.at(-1)).toMatchObject({ result: '' })
    })

    it('Goose, text mode: an empty text result is a completion with an empty result', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'text_result', content: '', duration_ms: 3 }
      })
      const result = await drain(new GooseAdapter({ cliProvider: 'ollama', model: 'qwen3' }).execute({
        prompt: 'x',
        policyContext: { activePolicy: { sandboxMode: 'full-access', approvalRequired: false } },
      }))
      expect(result.thrown).toBeUndefined()
      expect(result.events.map((event) => event.type)).toEqual(['adapter:started', 'adapter:completed'])
      expect(result.events.at(-1)).toMatchObject({ providerId: 'goose', result: '' })
      expect(mockSpawnAndStreamJsonl.mock.calls[0]?.[2]?.stdoutMode).toBe('text')
    })

    it('Crush, text mode: an empty text result is a completion with an empty result', async () => {
      mockSpawnAndStreamJsonl.mockImplementation(async function* () {
        yield { type: 'text_result', content: '' }
      })
      const result = await drain(new CrushAdapter({ workingDirectory: hermeticCwd }).execute({ prompt: 'x' }))
      expect(result.thrown).toBeUndefined()
      expect(result.events.map((event) => event.type)).toEqual(['adapter:started', 'adapter:completed'])
      expect(result.events.at(-1)).toMatchObject({ providerId: 'crush', result: '' })
      expect(mockSpawnAndStreamJsonl.mock.calls[0]?.[2]?.stdoutMode).toBe('text')
    })
  })
})
