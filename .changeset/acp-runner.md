---
"@dzupagent/agent-adapters": minor
---

Add the `dzup-acp` program to `@dzupagent/agent-adapters` as one self-contained
ESM file (`bin: dzup-acp`, `dist-bin/dzup-acp.mjs`, Node 18 or newer):
`dzup-acp probe` sends `initialize` (and, on request, `session/new`) to an
agent instance and writes what the agent said about itself;
`dzup-acp run` drives one prompt to its end and writes a
`datazup/lane-result/v1` result with the instance digest, the stop reason, the
caller's containment statement and an exit code that tells ended, cancelled,
timed out, failed and refused before start apart. The library exports
`probeAcpInstance` and `summarizeInitialize`.
