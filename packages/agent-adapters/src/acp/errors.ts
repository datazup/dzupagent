const messages = {
  ACP_ISOLATION_UNAVAILABLE: 'The restricted ACP runtime could not be prepared. Check the local runtime profile.',
  ACP_UNAVAILABLE: 'The ACP agent did not start or respond inside its restricted runtime.',
  ACP_INCOMPATIBLE: 'The agent did not negotiate ACP v1 and open a compatible session.',
  ACP_AUTH_REQUIRED: 'Sign in to the ACP agent locally using its restricted runtime profile.',
  ACP_SESSION_LOST: 'The live ACP session is no longer available. Start a new Agents session.',
  ACP_SESSION_BUSY: 'Another prompt is already running in this ACP session.',
  ACP_PROMPT_INVALID: 'The ACP prompt must contain text and fit within the input limit.',
  ACP_OUTPUT_LIMIT: 'The ACP agent exceeded an output limit. Start a new Agents session.',
  ACP_PROMPT_FAILED: 'The ACP prompt failed. Start a new Agents session.',
  ACP_PROMPT_TIMEOUT: 'The ACP prompt timed out. Start a new Agents session.',
  EXECUTION_CANCELLED: 'The ACP prompt was cancelled.',
} as const

export type AcpErrorCode = keyof typeof messages

export class AcpError extends Error {
  constructor(readonly code: AcpErrorCode) {
    super(messages[code])
    this.name = 'AcpError'
  }
}