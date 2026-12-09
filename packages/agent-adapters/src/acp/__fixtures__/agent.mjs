#!/usr/bin/node
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

const [mode, outside, port, literal] = process.argv.slice(2)
const sessionId = 'PRIVATE-NATIVE-ID'
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const result = (id, value) => send({ id, result: value })
const error = (id, code) => send({ id, error: { code, message: 'PRIVATE-PROVIDER-DIAGNOSTIC' } })
const chunk = (text, id = sessionId, sessionUpdate = 'agent_message_chunk') => send({
  method: 'session/update', params: { sessionId: id, update: { sessionUpdate, content: { type: 'text', text } } },
})
let lastPrompt = ''
let turn
let callbackReplies = []

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  const { id, method, params } = message
  if (method) appendFileSync('/workspace/requests', `${JSON.stringify({ method, params })}\n`)
  switch (method) {
    case 'initialize':
      if (mode === 'init-hangs') break
      result(id, {
        protocolVersion: mode === 'v2' ? 2 : 1,
        authMethods: [{ id: 'vendor', name: 'Vendor sign-in' }],
      })
      break
    case 'session/new':
      if (mode === 'new-hangs') break
      if (mode === 'exits') process.exit(3)
      if (mode === 'auth') error(id, -32000)
      else if (mode === 'wrong-protocol') error(id, -32601)
      else if (mode === 'broken') error(id, -32603)
      else result(id, { sessionId })
      break
    case 'session/prompt': {
      if (params.sessionId !== sessionId) {
        error(id, -32002)
        break
      }
      const text = params.prompt[0]?.text
      if (text === 'die') process.exit(7)
      if (text === 'silent' || text === 'wait') {
        turn = id
        if (text === 'silent') {
          const child = spawn('/usr/bin/node', ['-e', `
            const fs = require('node:fs');
            fs.writeFileSync('/workspace/descendant-ready', 'started');
            setTimeout(() => fs.writeFileSync('/workspace/descendant-survived', 'yes'), 1800);
          `], { detached: true, stdio: 'ignore' })
          child.unref()
        }
        chunk('waiting')
        break
      }
      if (text === 'callbacks') {
        turn = id
        callbackReplies = []
        const call = (key, method, params) => send({ id: key, method, params: { sessionId, ...params } })
        call('permission', 'session/request_permission', {
          toolCall: { toolCallId: 'tool', title: 'Read worker state' },
          options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
        })
        call('read', 'fs/read_text_file', { path: outside })
        call('write', 'fs/write_text_file', { path: outside, content: 'overwrite' })
        call('terminal', 'terminal/create', { command: 'true' })
        call('unknown', '_vendor/elevate', {})
        break
      }
      if (text === 'inspect') {
        const canConnect = address => new Promise(resolve => {
          try {
            const socket = createConnection({ ...address, timeout: 400 })
            socket.once('connect', () => { socket.destroy(); resolve(true) })
            socket.once('error', () => resolve(false))
            socket.once('timeout', () => { socket.destroy(); resolve(false) })
          } catch { resolve(false) }
        })
        const reachable = await canConnect({ port: Number(port), host: '127.0.0.1' })
        const unixReachable = await canConnect({ path: '/workspace/listener' })
        let readOnly = false
        try { writeFileSync('/agent/agent.mjs', 'mutated') } catch { readOnly = true }
        const openDirFds = readdirSync('/proc/self/fd').flatMap(fd => {
          try { return [readlinkSync(`/proc/self/fd/${fd}`)] } catch { return [] }
        }).filter(target => ['/agent', '/workspace', '/agent-home'].includes(target) || target.includes('/acp-test-'))
        chunk(JSON.stringify({
          env: process.env, cwd: process.cwd(),
          credential: readFileSync('/agent-home/vendor-sign-in', 'utf8'),
          outside: existsSync(outside), outsideLink: existsSync('/workspace/outside-link'),
          readOnly, reachable, unixReachable, openDirFds,
          literal, shellRan: existsSync('/workspace/shell-ran'),
        }))
        breakWithStop(id)
        break
      }
      if (text === 'oversize') {
        for (let i = 0; i < 8; i++) chunk('X'.repeat(200_000))
        break
      }
      if (text === 'oversize-frame') {
        chunk('X'.repeat(550_000))
        break
      }
      if (text === 'invalid-stop') {
        result(id, { stopReason: 'not-a-v1-stop' })
        break
      }
      const answer = text === 'follow' ? lastPrompt : text
      lastPrompt = text
      chunk('wrong-session', 'other-session')
      chunk('private-thought', sessionId, 'agent_thought_chunk')
      chunk(`${answer}:`)
      chunk('🙂')
      breakWithStop(id, ['max_tokens', 'max_turn_requests', 'refusal'].includes(text) ? text : 'end_turn')
      break
    }
    case 'session/cancel':
      if (turn !== undefined && params.sessionId === sessionId && mode !== 'ignore-cancel') {
        chunk('late-text')
        breakWithStop(turn, 'cancelled')
        turn = undefined
      }
      break
    case undefined:
      if (turn === undefined) break
      callbackReplies.push([id, message.result?.outcome?.outcome ?? message.error?.code])
      if (callbackReplies.length === 5) {
        chunk(JSON.stringify(Object.fromEntries(callbackReplies)))
        breakWithStop(turn)
        turn = undefined
      }
      break
    default:
      error(id, -32601)
  }
}

function breakWithStop(id, stopReason = 'end_turn') {
  result(id, { stopReason })
}