const messages = {
  ACP_LAUNCHER_REQUIRED: 'The ACP adapter has no default launcher. The host must pass one.',
  ACP_INSTANCE_INVALID: 'The ACP agent instance must name an absolute executable path, fixed arguments and a role.',
  ACP_OPTION_INVALID: 'An ACP session option is outside its allowed range.',
  ACP_INPUT_UNSUPPORTED: 'The ACP adapter does not support this input field.',
  ACP_SESSION_LIMIT: 'The ACP adapter already holds its maximum number of live sessions.',
  ACP_CONFIG_UNAVAILABLE: 'The ACP agent does not offer, or refused, a configuration option the instance requires.',
  ACP_MODE_UNAVAILABLE: 'The ACP agent does not offer, or refused, the session mode the instance requires.',
  ACP_CWD_REQUIRED: 'An ACP execution needs an absolute working directory.',
  ACP_UNAVAILABLE: 'The ACP agent did not start or respond.',
  ACP_SETUP_TIMEOUT: 'The ACP agent did not finish set-up within its set-up timeout.',
  ACP_INCOMPATIBLE: 'The agent did not open a compatible ACP v1 session.',
  ACP_PROTOCOL_VERSION: 'The agent answered an ACP protocol version other than 1.',
  ACP_AUTH_REQUIRED: 'Sign in to the ACP agent in its own home, then start a new session.',
  ACP_SESSION_LOST: 'The live ACP session is no longer available. Start a new session.',
  ACP_SESSION_BUSY: 'Another prompt is already running in this ACP session.',
  ACP_PROMPT_INVALID: 'The ACP prompt must contain text and fit within the input limit.',
  ACP_FRAME_INVALID: 'The ACP agent sent a frame that is not valid JSON-RPC. Start a new session.',
  ACP_OUTPUT_LIMIT: 'The ACP agent exceeded an output limit. Start a new session.',
  ACP_PROMPT_FAILED: 'The ACP prompt failed. Start a new session.',
  ACP_PROMPT_TIMEOUT: 'The ACP prompt timed out. Start a new session.',
  EXECUTION_CANCELLED: 'The ACP prompt was cancelled.',
} as const

export type AcpErrorCode = keyof typeof messages

/** Failure of an ACP session. The message never carries vendor diagnostics. */
export class AcpError extends Error {
  /** `detail` names the refused setting (ids and values the record chose, never vendor text). It is not part of `message`. */
  constructor(readonly code: AcpErrorCode, readonly detail?: string) {
    super(messages[code])
    this.name = 'AcpError'
  }
}
