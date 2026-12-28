---
"@dzupagent/adapter-types": minor
"@dzupagent/agent-adapters": minor
---

Add an experimental ACP (Agent Client Protocol) v1 client adapter at
`@dzupagent/agent-adapters/acp`: `AcpAdapter` implements `AgentCLIAdapter`
over `@agentclientprotocol/sdk`, takes the agent instance with each execution,
and has no default launcher (the host passes one through the `AcpLauncher`
port). A turn ends only with a stop reason. The client declares no file and no
terminal capability, passes no MCP server, never loads or resumes an agent
session and never re-sends a prompt after a lost process. Permission requests
are refused for the `reviewer` role and surfaced as
`adapter:interaction_required` for `interactive`. `adapter:interaction_required`
gains one optional `options` field that carries the choices of a permission
request. `acp` joins `AdapterProviderId` and the provider catalog as an
unqualified provider; it is in none of the run-time allow-lists.
`execute()` refuses caller controls it cannot apply (`ACP_INPUT_UNSUPPORTED`),
closes its session after one turn by default and holds at most four live
sessions.
