// A minimal ACP agent for the round 14 tests (no network, no model). Usage: node mini-agent.mjs <mode>
import readline from 'node:readline'
const mode = process.argv[2] ?? 'ok'
const send = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`)
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    if (mode === 'init-auth') return send({ id: m.id, error: { code: -32000, message: 'auth' } })
    if (mode === 'init-empty') return send({ id: m.id, result: {} })
    if (mode === 'init-string-version') return send({ id: m.id, result: { protocolVersion: '1' } })
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  }
  if (m.method === 'session/new') {
    if (mode === 'new-long-id') return send({ id: m.id, result: { sessionId: 'x'.repeat(5000) } })
    if (mode === 'new-invalid-params') return send({ id: m.id, error: { code: -32602, message: 'bad' } })
    if (mode === 'new-big') return send({ id: m.id, result: { sessionId: 'n1', blob: 'x'.repeat(600 * 1024) } })
    return send({ id: m.id, result: { sessionId: 'n1' } })
  }
})
