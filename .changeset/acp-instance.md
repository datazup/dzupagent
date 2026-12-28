---
"@dzupagent/agent-adapters": minor
---

ACP client: the agent instance record `datazup/acp-agent-instance/v1` with a
strict parser and a canonical digest. `AcpAdapter` now takes
`{ record, expectedDigest, role }` with each execution and refuses it before
any process starts when the digest, the executable's SHA-256 or the role
ceiling do not match. The plain launcher builds the agent's environment from an
allow-list, `HOME` from the record's agent home and the record's `env` entries
(literal settings and pass-through names; credential-looking names are
refused). A record may name a `sessionMode`, set with `session/set_mode` before
any prompt (`ACP_MODE_UNAVAILABLE` when it is not offered or refused).
