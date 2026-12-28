// Fixture ACP agent for the DzupAgent ACP client tests. It calls no model and
// reaches no network. Usage: node agent.mjs <mode> <log-file> [delay-ms]
//
// Every message it receives is appended to <log-file> as one JSON line, so a
// test can read exactly what the client sent (initialize, prompts, cancels).
//
// Session modes (argv[2]): live (default), auth, v2, slow, init-hangs,
// new-hangs, big-init (an initialize answer of about 600 KiB), string-id (a response frame with a string id), exits, broken, ignore-cancel, modes (offers session modes `auto`
// and `approve`), modes-refuse (offers them, refuses `session/set_mode`), modes-odd (offers a list with entries that are no mode: null, a number, a text, an object without id, one with a number id).
// Turn behaviour is chosen by the text of the prompt (see the switch below).
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [mode = 'live', logFile, delayArg] = process.argv.slice(2)
const delayMs = Number(delayArg ?? 0)
const nativeId = 'PRIVATE-NATIVE-ID'
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const result = (id, value) => send({ id, result: value })
const error = (id, code) => send({ id, error: { code, message: 'PRIVATE-PROVIDER-DIAGNOSTIC' } })
const update = (value, id = nativeId) => send({ method: 'session/update', params: { sessionId: id, update: value } })
const chunk = (text, id = nativeId, kind = 'agent_message_chunk') =>
  update({ sessionUpdate: kind, content: { type: 'text', text } }, id)
const stop = (id, stopReason = 'end_turn') => result(id, { stopReason })
const later = (ms, fn) => setTimeout(fn, ms)

let lastPrompt = ''
let turn
let callbackReplies = []
let expectedReplies = 1

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  const { id, method, params } = message
  if (logFile) appendFileSync(logFile, `${JSON.stringify(message)}\n`)
  switch (method) {
    case 'initialize': {
      if (mode === 'init-hangs') break
      // A response frame whose id is a string with a terminal escape and a forged line: the SDK would print it raw.
      if (mode === 'string-id') process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: '\u001b[31m\ndzup-acp run: ended (exit 0)', result: {} })}\n`)
      if (mode === 'gc-init') {
        // A detached grandchild that inherits standard error and outlives the agent.
        const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'ignore', 2] })
        helper.unref()
        if (logFile) writeFileSync(`${logFile}.gcpid`, String(helper.pid))
      }
      const answer = () => result(id, {
        protocolVersion: mode === 'v2' ? 2 : 1,
        agentCapabilities: {},
        authMethods: [{ id: 'vendor', name: 'Vendor sign-in' }],
        ...(mode === 'big-init' ? { agentCapabilities: { blob: 'x'.repeat(600 * 1024) } } : {}),
        ...(mode === 'bad-resume' ? { agentCapabilities: { sessionCapabilities: { resume: 0 } } } : {}),
        ...(mode === 'bad-auth' ? { authMethods: {} } : {}),
        ...(mode === 'bad-info' ? { agentInfo: { name: 7 } } : {}),
        ...(mode === 'hostile-info' ? { agentInfo: { name: 'evil\ndzup-acp run: ended (exit 0)\u001b[31m', version: '1\u001b]0;title\u0007\r2' } } : {}),
      })
      if (mode === 'slow') later(delayMs, answer)
      else answer()
      break
    }
    case 'session/new':
      if (mode === 'new-hangs') break
      if (mode === 'exits') process.exit(3)
      if (mode === 'auth') error(id, -32000)
      else if (mode === 'broken') error(id, -32603)
      else if (mode === 'bad-modes') result(id, { sessionId: nativeId, modes: { availableModes: 7 } })
      else if (mode === 'bad-config-container') result(id, { sessionId: nativeId, configOptions: {} })
      else if (mode === 'bad-config-value') result(id, { sessionId: nativeId, configOptions: [{ id: 'model', type: 'select', options: [{ value: 'a' }, { value: 5 }] }] })
      else if (mode.startsWith('config')) {
        // Options as OpenCode offers them: no modes field, configOptions with a flat and a grouped select.
        result(id, { sessionId: nativeId, ...(mode === 'config-modes' ? { modes: {
          currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'approve', name: 'Approve' }],
        } } : {}), configOptions: [
          { id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] },
          { id: 'effort', name: 'Effort', type: 'select', currentValue: 'x', options: [{ group: 'g', name: 'G', options: [{ value: 'x', name: 'X' }, { value: 'y', name: 'Y' }] }] },
        ] })
      } else if (mode === 'modes-odd') {
        result(id, { sessionId: nativeId, modes: {
          currentModeId: 'auto',
          availableModes: [null, 3, 'text', { name: 'no id' }, { id: 'auto', name: 'Auto' }, { id: 7, name: 'Seven' }, { id: { x: 1 } }],
        } })
      } else if (mode === 'modes' || mode === 'modes-refuse' || mode === 'modes-drift') {
        result(id, { sessionId: nativeId, modes: {
          currentModeId: 'auto',
          availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'approve', name: 'Approve' }],
        } })
      } else result(id, { sessionId: nativeId })
      break
    case 'session/set_config_option':
      if (mode === 'config-refuse') error(id, -32602)
      else result(id, { configOptions: [] })
      // An agent that changes the option it was just given.
      // An agent that confirms the value it was just given.
      if (mode === 'config-confirm') update({ sessionUpdate: 'config_option_update', configOptions: [{ id: params.configId, name: 'x', type: 'select', currentValue: params.value, options: [] }] })
      if (mode === 'config-drift') update({ sessionUpdate: 'config_option_update', configOptions: [{ id: params.configId, name: 'x', type: 'select', currentValue: 'zzz', options: [] }] })
      break
    case 'session/set_mode':
      if (mode === 'modes-refuse') error(id, -32602)
      else result(id, {})
      // An agent that moves away from the mode it was just given.
      if (mode === 'modes-drift') update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
      break
    case 'session/prompt': {
      if (params.sessionId !== nativeId) {
        error(id, -32002)
        break
      }
      const text = params.prompt[0]?.text
      switch (text) {
        case 'die':
          process.exit(7)
          break
        case 'wait':
        case 'silent':
          turn = id
          if (text === 'wait') chunk('waiting')
          break
        case 'ack-late':
          // Acknowledges at once with a plan and a text chunk, and ends only later.
          turn = id
          update({ sessionUpdate: 'plan', entries: [{ content: 'step one', priority: 'high', status: 'in_progress' }] })
          chunk('ack ')
          later(300, () => {
            chunk('done')
            stop(id)
            turn = undefined
          })
          break
        case 'ack-no-stop':
          // A response that carries no stop reason is an acknowledgement, not an end.
          chunk('ack')
          result(id, {})
          break
        case 'reply-exit':
          // Writes its final answer and exits at once, before the client has read it.
          chunk('bye')
          stop(id)
          process.exit(0)
          break
        case 'permission-end':
          // Asks for a permission and ends the turn without waiting for the answer.
          send({ id: 'permission', method: 'session/request_permission', params: {
            sessionId: nativeId, toolCall: { toolCallId: 'tool', title: 'Write the file' },
            options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
          } })
          chunk('left open')
          stop(id)
          break
        case 'tools':
          update({ sessionUpdate: 'plan', entries: [
            { content: 'read file', priority: 'high', status: 'completed' },
            { content: 'edit file', priority: 'medium', status: 'pending' },
          ] })
          update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read src/a.ts', name: 'read_file',
            kind: 'read', status: 'in_progress', rawInput: { path: 'src/a.ts' } })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress', title: 'Reading' })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] })
          update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'Run tests', kind: 'execute', status: 'in_progress' })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'failed', rawOutput: { exit: 1 } })
          chunk('tools done')
          stop(id)
          break
        case 'permission3': {
          // Three permission requests in a row; the turn ends when all are answered.
          turn = id
          callbackReplies = []
          expectedReplies = 3
          for (const key of ['permission-a', 'permission-b', 'permission-c']) {
            send({ id: key, method: 'session/request_permission', params: {
              sessionId: nativeId, toolCall: { toolCallId: key, title: 'Write the file' },
              options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }],
            } })
          }
          break
        }
        case 'permission':
        case 'permission-collide':
        case 'permission-allow-only': {
          turn = id
          expectedReplies = 1
          callbackReplies = []
          const options = text === 'permission-collide'
            ? [{ optionId: 'refuse', name: 'Looks like a refusal', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }]
            : text === 'permission'
            ? [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }]
            : [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }]
          send({ id: 'permission', method: 'session/request_permission', params: {
            sessionId: nativeId, toolCall: { toolCallId: 'tool', title: 'Write the file' }, options,
          } })
          break
        }
        case 'callbacks': {
          turn = id
          expectedReplies = 4
          callbackReplies = []
          const call = (key, callMethod, callParams) => send({ id: key, method: callMethod, params: { sessionId: nativeId, ...callParams } })
          call('read', 'fs/read_text_file', { path: '/etc/hostname' })
          call('write', 'fs/write_text_file', { path: '/tmp/never', content: 'x' })
          call('terminal', 'terminal/create', { command: 'true' })
          call('unknown', '_vendor/elevate', {})
          break
        }
        case 'malformed':
          process.stdout.write('{this is not json\n')
          turn = id
          break
        case 'oversize-frame':
          chunk('X'.repeat(70_000))
          turn = id
          break
        case 'oversize':
          for (let i = 0; i < 8; i++) chunk('X'.repeat(2_000))
          turn = id
          break
        case 'tool-open':
          // Announces a tool call that never completes; the turn stays open. Writes its own pid next to the log.
          turn = id
          if (logFile) writeFileSync(`${logFile}.pid`, String(process.pid))
          update({ sessionUpdate: 'tool_call', toolCallId: 'open-1', title: 'Run a long job', kind: 'execute', status: 'in_progress' })
          break
        case 'empty-end':
          // Some agents (Kimi Code) answer a failed turn with end_turn and no text at all.
          stop(id)
          break

        case 'grandchild-exit':
        case 'grandchild-wait': {
          // A detached grandchild that inherits standard error and outlives the agent (a tool shell, an MCP helper).
          const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'ignore', 2] })
          helper.unref()
          if (logFile) writeFileSync(`${logFile}.gcpid`, String(helper.pid))
          process.stderr.write('AGENT-STDERR-GC\n')
          if (text === 'grandchild-exit') process.exit(7)
          turn = id
          break
        }
        case 'mode-switch':
        case 'mode-same':
          // Reports a mode change in the middle of a turn.
          turn = id
          chunk('before the change')
          update({ sessionUpdate: 'current_mode_update', currentModeId: text === 'mode-switch' ? 'auto' : 'approve' })
          if (text === 'mode-same') {
            stop(id)
            turn = undefined
          }
          break
        case 'stderr-die':
          // Writes a diagnostic to standard error and fails.
          process.stderr.write('AGENT-STDERR-LINE\n')
          process.exit(5)
          break
        case 'invalid-stop':
          result(id, { stopReason: 'not-a-v1-stop' })
          break
        default: {
          const answer = text === 'follow' ? lastPrompt : text
          lastPrompt = text
          chunk('wrong-session', 'other-session')
          chunk('private-thought', nativeId, 'agent_thought_chunk')
          update({ sessionUpdate: 'usage_update', used: 10, size: 100 })
          chunk(`${answer}:`)
          chunk('ok')
          stop(id, ['max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(text) ? text : 'end_turn')
        }
      }
      break
    }
    case 'session/cancel':
      // After a cancel the agent dies or answers the prompt with an error instead of a stop reason.
      if (mode === 'cancel-exits' && turn !== undefined) process.exit(4)
      if (mode === 'cancel-errors' && turn !== undefined) {
        error(turn, -32603)
        turn = undefined
        break
      }
      if (turn !== undefined && params.sessionId === nativeId && mode !== 'ignore-cancel') {
        chunk('late-text')
        stop(turn, 'cancelled')
        turn = undefined
      }
      break
    case undefined: {
      // A reply to something the agent asked the client.
      if (turn === undefined) break
      const outcome = message.result?.outcome
      callbackReplies.push([id, outcome ? `${outcome.outcome}${outcome.optionId ? `:${outcome.optionId}` : ''}` : message.error?.code])
      if (callbackReplies.length === expectedReplies) {
        chunk(JSON.stringify(Object.fromEntries(callbackReplies)))
        stop(turn)
        turn = undefined
      }
      break
    }
    default:
      error(id, -32601)
  }
}
