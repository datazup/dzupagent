import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultLogger, logError, noopLogger, type FrameworkLogger } from '../error-log.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function captureLogger(): FrameworkLogger & { lines: string[] } {
  const lines: string[] = []
  return {
    lines,
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (message: string) => {
      lines.push(message)
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('defaultLogger', () => {
  it('forwards each level to the matching console method with all arguments', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    defaultLogger.debug('d-msg', 1)
    defaultLogger.info('i-msg', { a: 2 })
    defaultLogger.warn('w-msg')
    defaultLogger.error('e-msg', 'x', 'y')

    expect(debug).toHaveBeenCalledExactlyOnceWith('d-msg', 1)
    expect(info).toHaveBeenCalledExactlyOnceWith('i-msg', { a: 2 })
    expect(warn).toHaveBeenCalledExactlyOnceWith('w-msg')
    expect(error).toHaveBeenCalledExactlyOnceWith('e-msg', 'x', 'y')
  })
})

describe('noopLogger', () => {
  it('writes nothing to the console at any level', () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    )

    noopLogger.debug('d')
    noopLogger.info('i')
    noopLogger.warn('w')
    noopLogger.error('e')

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})

describe('logError', () => {
  it('emits exactly one structured JSON line for an Error and returns the supplied errorId', () => {
    const logger = captureLogger()
    const err = new TypeError('backend exploded')

    const id = logError({
      component: 'mcp-memory-server',
      operation: 'handleToolCall:memory_store',
      error: err,
      errorId: 'fixed-id-1',
      logger,
    })

    expect(id).toBe('fixed-id-1')
    expect(logger.lines).toHaveLength(1)
    const line = JSON.parse(logger.lines[0]!) as Record<string, unknown>
    expect(line).toMatchObject({
      level: 'error',
      component: 'mcp-memory-server',
      operation: 'handleToolCall:memory_store',
      errorId: 'fixed-id-1',
      error: { name: 'TypeError', message: 'backend exploded' },
    })
    expect(typeof line['timestamp']).toBe('string')
    expect(Number.isNaN(Date.parse(line['timestamp'] as string))).toBe(false)
    expect((line['error'] as { stack?: string }).stack).toContain('backend exploded')
  })

  it('generates a fresh UUID errorId when none is supplied', () => {
    const logger = captureLogger()

    const first = logError({ component: 'c', operation: 'o', error: new Error('a'), logger })
    const second = logError({ component: 'c', operation: 'o', error: new Error('a'), logger })

    expect(first).toMatch(UUID_RE)
    expect(second).toMatch(UUID_RE)
    expect(first).not.toBe(second)
    expect(JSON.parse(logger.lines[0]!)).toMatchObject({ errorId: first })
    expect(JSON.parse(logger.lines[1]!)).toMatchObject({ errorId: second })
  })

  it('describes a thrown non-Error value as NonError with its string form and no stack', () => {
    const logger = captureLogger()

    logError({ component: 'c', operation: 'o', error: 42, errorId: 'id', logger })

    const line = JSON.parse(logger.lines[0]!) as { error: Record<string, unknown> }
    expect(line.error).toEqual({ name: 'NonError', message: '42' })
    expect('stack' in line.error).toBe(false)
  })

  it('never throws when the logger sink itself throws', () => {
    const throwing: FrameworkLogger = {
      ...noopLogger,
      error: () => {
        throw new Error('sink down')
      },
    }

    expect(logError({ component: 'c', operation: 'o', error: new Error('x'), errorId: 'still-returned', logger: throwing })).toBe(
      'still-returned',
    )
  })

  it('falls back to defaultLogger (console.error) when no logger is injected', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const id = logError({ component: 'fallback', operation: 'op', error: new Error('boom'), errorId: 'fb-1' })

    expect(id).toBe('fb-1')
    expect(consoleError).toHaveBeenCalledTimes(1)
    const [message] = consoleError.mock.calls[0]!
    expect(JSON.parse(message as string)).toMatchObject({ component: 'fallback', errorId: 'fb-1', error: { message: 'boom' } })
  })
})
