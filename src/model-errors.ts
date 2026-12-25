// Provider text may include prompts, addresses and credentials. Only these
// local categories may be shown in the activity log.
const codes = [
  'model_not_configured', 'model_unavailable', 'model_auth', 'model_forbidden', 'model_quota',
  'model_rate_limit', 'model_network', 'model_server', 'model_timeout', 'model_rejected',
  'model_input_limit', 'model_output_limit', 'model_error', 'model_changed', 'model_cancelled',
  'incomplete_response', 'model_image_unsupported', 'model_tool_limit', 'model_tool_failed',
] as const
export const modelErrorCodes: ReadonlySet<string> = new Set(codes)
type ModelErrorCode = typeof codes[number]

type Failure = { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown }

// DSH carries the same failure on thrown LlmErrors and terminal error chunks.
// Prefer structured facts. Some adapters have only a generic code for missing
// provider setup, so recognize that diagnostic without copying any of its text.
export function modelErrorCode(error: unknown): ModelErrorCode {
  try {
    return classify(error as Failure & { failure?: Failure })
  } catch {
    // Even a throwing property getter on a foreign error must stay local.
    return 'model_error'
  }
}

function classify(outer: Failure & { failure?: Failure }): ModelErrorCode {
  const cause = outer?.failure ?? outer
  const code = typeof cause?.code === 'string' ? cause.code.toUpperCase() : ''
  const status = cause?.status ?? cause?.statusCode
  if (['MISSING_CREDENTIAL', 'NO_CREDENTIAL_STORE', 'NO_ADAPTER', 'INVALID_CONFIG', 'PROVIDER_NOT_CONFIGURED'].includes(code))
    return 'model_not_configured'
  if (['UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'MODEL_NOT_FOUND'].includes(code)) return 'model_unavailable'
  if (['QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_QUOTA'].includes(code) || status === 402) return 'model_quota'
  if (status === 403 || code === 'FORBIDDEN' || code === 'PERMISSION_DENIED') return 'model_forbidden'
  if (status === 401 || ['AUTH', 'UNAUTHORIZED', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID'].includes(code))
    return 'model_auth'
  // Some adapters report exhausted credits as a generic error or a 429.
  const message = typeof cause === 'string' ? cause : cause?.message
  if (typeof message === 'string' && /^you have no credits remaining\b/i.test(message)) return 'model_quota'
  if (status === 429 || code === 'RATE_LIMIT') return 'model_rate_limit'
  if (status === 413 || code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'CONTEXT_LENGTH_EXCEEDED')
    return 'model_input_limit'
  if (status === 408 || status === 504 || code === 'TIMEOUT' || code === 'ETIMEDOUT') return 'model_timeout'
  if (code === 'SERVER' || (typeof status === 'number' && status >= 500 && status < 600)) return 'model_server'
  if (['TRANSPORT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'model_network'
  if (['EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'STREAM_CLOSED', 'ABORTED'].includes(code)) return 'incomplete_response'
  if (status === 400 || ['INVALID_REQUEST', 'CONTENT_REFUSED', 'UNSUPPORTED_CONTENT', 'UNSUPPORTED_OPTION',
    'UNSUPPORTED_REASONING_EFFORT'].includes(code)) return 'model_rejected'
  if (typeof message === 'string' && /^(?:provider is not configured|missing (?:api key|credentials?))\b/i.test(message))
    return 'model_not_configured'
  return 'model_error'
}
