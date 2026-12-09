import { createServer } from 'node:net'
import { chmod, copyFile, mkdir, mkdtemp, open as openFile, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcpSession, probeAcpReadiness, type AcpExecutionEvent, type AcpLaunchSpec } from './index.js'

describe.skipIf(process.platform !== 'linux')('ACP v1 over a restricted stdio subprocess', () => {
  let dir: string
  let spec: AcpLaunchSpec
  let outside: string
  let sessions: AcpSession[]
  const literal = '$(touch /workspace/shell-ran)'

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'acp-test-'))
    sessions = []
    const [agentRoot, workspaceRoot, agentHome, workerState] = ['agent', 'work', 'home', 'worker'].map(name => join(dir, name))
    await Promise.all([agentRoot, workspaceRoot, agentHome, workerState].map(path => mkdir(path!)))
    outside = join(workerState!, 'key')
    const executablePath = join(agentRoot!, 'agent.mjs')
    await copyFile(new URL('./__fixtures__/agent.mjs', import.meta.url), executablePath)
    await chmod(executablePath, 0o700)
    await writeFile(outside, 'WORKER-ONLY')
    await writeFile(join(agentHome!, 'vendor-sign-in'), 'fixture-agent-only')
    await symlink(outside, join(workspaceRoot!, 'outside-link'))
    vi.stubEnv('ACP_TEST_WORKER_SECRET', 'not-for-agent')
    spec = {
      executablePath, argv: ['live', outside, '0', literal],
      profile: { agentRoot: agentRoot!, workspaceRoot: workspaceRoot!, agentHome: agentHome!, protectedPaths: [workerState!] },
    }
  })

  afterEach(async () => {
    await Promise.all(sessions.map(session => session.close()))
    await rm(dir, { recursive: true, force: true })
  })

  const requests = async () => (await readFile(join(spec.profile.workspaceRoot, 'requests'), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line))

  async function open(options?: Parameters<typeof AcpSession.open>[2]) {
    const session = await AcpSession.open(spec, 'agents-local-session', options)
    sessions.push(session)
    return session
  }

  it('probes by negotiating v1 and opening a disposable session without prompting or authenticating', async () => {
    await expect(probeAcpReadiness(spec)).resolves.toEqual({ readiness: 'ready', protocolVersion: 1 })
    expect(await requests()).toEqual([
      { method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } },
      { method: 'session/new', params: { cwd: '/workspace', mcpServers: [] } },
    ])
  })

  it.each([
    ['v2', 'incompatible', 'ACP_INCOMPATIBLE'],
    ['wrong-protocol', 'incompatible', 'ACP_INCOMPATIBLE'],
    ['auth', 'needs_sign_in', 'ACP_AUTH_REQUIRED'],
    ['broken', 'unavailable', 'ACP_UNAVAILABLE'],
    ['exits', 'unavailable', 'ACP_UNAVAILABLE'],
    ['init-hangs', 'unavailable', 'ACP_UNAVAILABLE'],
    ['new-hangs', 'unavailable', 'ACP_UNAVAILABLE'],
  ])('classifies %s without exposing vendor diagnostics', async (mode, readiness, code) => {
    spec.argv = [mode]
    const result = await probeAcpReadiness(spec, { setupTimeoutMs: 1500 })
    expect(result).toMatchObject({ readiness, code })
    expect(JSON.stringify(result)).not.toContain('PRIVATE-PROVIDER-DIAGNOSTIC')
    expect((await requests()).map(request => request.method)).toEqual(
      ['v2', 'init-hangs'].includes(mode) ? ['initialize'] : ['initialize', 'session/new'],
    )
  })

  it('streams only active-session assistant text, preserves context, and keeps the native ID private', async () => {
    const session = await open()
    const first: AcpExecutionEvent[] = []
    const second: AcpExecutionEvent[] = []
    await session.prompt({ prompt: 'first', correlationId: 'turn-one' }, event => first.push(event))
    expect(first).toMatchObject([
      { type: 'adapter:started', providerId: 'acp', sessionId: 'agents-local-session', isResume: false, correlationId: 'turn-one' },
      { type: 'adapter:stream_delta', content: 'first:', correlationId: 'turn-one' },
      { type: 'adapter:stream_delta', content: '🙂', correlationId: 'turn-one' },
      { type: 'adapter:completed', sessionId: 'agents-local-session', result: 'first:🙂', stopReason: 'end_turn' },
    ])
    await session.prompt({ prompt: 'follow' }, event => second.push(event))
    expect(second[0]).toMatchObject({ type: 'adapter:started', isResume: true })
    expect(second.at(-1)).toMatchObject({ type: 'adapter:completed', result: 'first:🙂', stopReason: 'end_turn' })
    expect(JSON.stringify([first, second])).not.toContain('PRIVATE-NATIVE-ID')
    expect((await requests()).map(request => request.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/prompt'])
  })

  it.each(['max_tokens', 'max_turn_requests', 'refusal'])('preserves the v1 stop reason %s', async stopReason => {
    const session = await open()
    await expect(session.prompt({ prompt: stopReason }, () => {})).resolves.toMatchObject({
      type: 'adapter:completed', stopReason,
    })
  })

  it('rejects concurrent prompts and relays cancellation without replacing a cooperative session', async () => {
    const session = await open()
    const controller = new AbortController()
    const events: AcpExecutionEvent[] = []
    const running = session.prompt({ prompt: 'wait', signal: controller.signal }, event => {
      events.push(event)
      if (event.type === 'adapter:stream_delta') controller.abort()
    })
    await expect(session.prompt({ prompt: 'must-not-send' }, () => {})).resolves.toMatchObject({ code: 'ACP_SESSION_BUSY' })
    await expect(running).resolves.toMatchObject({ type: 'adapter:failed', code: 'EXECUTION_CANCELLED' })
    expect(events.map(event => event.type)).toEqual(['adapter:started', 'adapter:stream_delta', 'adapter:failed'])
    await expect(session.prompt({ prompt: 'follow' }, () => {})).resolves.toMatchObject({ type: 'adapter:completed' })
    expect((await requests()).map(request => request.method)).toEqual([
      'initialize', 'session/new', 'session/prompt', 'session/cancel', 'session/prompt',
    ])
  })

  it('ignores pre-aborted turns and closes an unresponsive turn at its own deadline', async () => {
    const session = await open({ promptTimeoutMs: 400, cancellationGraceMs: 200 })
    await expect(session.prompt({ prompt: 'pre-aborted', signal: AbortSignal.abort() }, () => {}))
      .resolves.toMatchObject({ code: 'EXECUTION_CANCELLED' })
    await expect(session.prompt({ prompt: 'silent' }, () => {})).resolves.toMatchObject({ code: 'ACP_PROMPT_TIMEOUT' })
    expect(session.isClosed).toBe(true)
    expect((await requests()).map(request => request.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel'])
  })

  it('kills an agent that ignores cancel and its detached descendant, and refuses to replay a follow-up', async () => {
    spec.argv = ['ignore-cancel']
    const session = await open({ cancellationGraceMs: 400 })
    const running = session.prompt({ prompt: 'silent' }, () => {})
    await vi.waitFor(() => readFile(join(spec.profile.workspaceRoot, 'descendant-ready'), 'utf8'))
    session.cancel()
    await expect(running).resolves.toMatchObject({ code: 'ACP_SESSION_LOST', error: expect.stringMatching(/Start a new Agents session/) })
    await expect(session.prompt({ prompt: 'follow' }, () => {})).resolves.toMatchObject({ code: 'ACP_SESSION_LOST' })
    await delay(1850)
    await expect(readFile(join(spec.profile.workspaceRoot, 'descendant-survived'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await requests()).map(request => request.method)).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel'])
  })

  it.each([
    ['die', 'ACP_SESSION_LOST'], ['oversize', 'ACP_OUTPUT_LIMIT'],
    ['oversize-frame', 'ACP_OUTPUT_LIMIT'], ['invalid-stop', 'ACP_PROMPT_FAILED'],
  ])(
    'invalidates the live session on %s', async (prompt, code) => {
      const session = await open()
      await expect(session.prompt({ prompt }, () => {})).resolves.toMatchObject({ code })
      expect(session.isClosed).toBe(true)
      await expect(session.prompt({ prompt: 'follow' }, () => {})).resolves.toMatchObject({ code: 'ACP_SESSION_LOST' })
    },
  )

  it('closes idle expiry and aborts an in-flight prompt on revocation', async () => {
    const expiring = await open({ sessionTtlMs: 450 })
    await expiring.closed
    expect(expiring.isClosed).toBe(true)
    const controller = new AbortController()
    const session = await open({ signal: controller.signal })
    await expect(session.prompt({ prompt: 'wait' }, event => {
      if (event.type === 'adapter:stream_delta') controller.abort()
    })).resolves.toMatchObject({ code: 'ACP_SESSION_LOST' })
    expect(session.isClosed).toBe(true)
  })

  it('denies all privileged client callbacks even when the agent requests them', async () => {
    const session = await open()
    await expect(session.prompt({ prompt: 'callbacks' }, () => {})).resolves.toMatchObject({
      type: 'adapter:completed', result: JSON.stringify({
        permission: 'cancelled', read: -32601, write: -32601, terminal: -32601, unknown: -32601,
      }),
    })
    await expect(readFile(outside, 'utf8')).resolves.toBe('WORKER-ONLY')
  })

  it('restricts files, descriptors, environment and networking, and passes arguments literally', async () => {
    const server = createServer(socket => socket.destroy())
    const unix = createServer(socket => socket.destroy())
    const directory = await openFile(spec.profile.workspaceRoot)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      // The FD path avoids sockaddr_un's 108-byte filesystem path limit.
      await new Promise<void>((resolve, reject) => unix.once('error', reject).listen(`/proc/self/fd/${directory.fd}/listener`, resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected fixture TCP listener')
      spec.argv = ['live', outside, String(address.port), literal]
      const session = await open()
      const final = await session.prompt({ prompt: 'inspect' }, () => {})
      if (final.type !== 'adapter:completed') throw new Error(final.error)
      expect(JSON.parse(final.result)).toEqual({
        env: { HOME: '/agent-home', LANG: 'C.UTF-8', PATH: '/agent/bin:/usr/bin', PWD: '/workspace', TMPDIR: '/tmp' },
        cwd: '/workspace',
        credential: 'fixture-agent-only', outside: false, outsideLink: false, readOnly: true,
        reachable: false, unixReachable: false, openDirFds: [], literal, shellRan: false,
      })
    } finally {
      await Promise.all([server, unix].map(listener => new Promise<void>(resolve => listener.close(() => resolve()))))
      await directory.close()
    }
  })

  it('fails closed before executing when the profile exposes protected paths or requests unavailable networking', async () => {
    const unavailability = { readiness: 'unavailable', code: 'ACP_ISOLATION_UNAVAILABLE' }
    const alias = join(dir, 'worker-link')
    await symlink(spec.profile.protectedPaths[0]!, alias)
    await expect(probeAcpReadiness({ ...spec, profile: { ...spec.profile, agentHome: alias } })).resolves.toMatchObject(unavailability)
    await expect(probeAcpReadiness({ ...spec, profile: { ...spec.profile, workspaceRoot: dir } })).resolves.toMatchObject(unavailability)
    await expect(probeAcpReadiness({
      ...spec, profile: { ...spec.profile, network: { namespacePath: '/proc/self/ns/net' } },
    })).resolves.toMatchObject(unavailability)
    await expect(requests()).rejects.toMatchObject({ code: 'ENOENT' })
  })
})