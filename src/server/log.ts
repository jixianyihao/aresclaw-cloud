import pino from 'pino'

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
  [/\b(rest:https?:\/\/|https?:\/\/)[^@\s/]+@/gi, '$1[redacted]@'],
  [/\b(w3-sso|acaccess|__Host-ac-oauth|ac-oauth)=[^;\s,]+/gi, '$1=[redacted]'],
  [/\b(e2b-traffic-access-token|x-ares-token|x-api-key|x-access-token)\s*[:=]\s*[^&\s;,]+/gi, '$1=[redacted]'],
  [/\bac_mp_[A-Za-z0-9._-]{8,}/g, 'ac_mp_[redacted]'],
  [/\b(token|access_token|refresh_token|client_secret|password|api[_-]?key|secret)=([^&\s;,]+)/gi, '$1=[redacted]'],
  [/([?&](?:token|code|secret|password|key)=)[^&\s]+/gi, '$1[redacted]'],
]

export function redactSecretText(input: string): string {
  let out = input
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out.length > 320 ? out.slice(0, 320) + '…' : out
}

const logger = pino(
  {
    level: process.env.ARES_LOG_LEVEL || 'info',
    base: undefined,
    messageKey: 'event',
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
  },
  process.stderr,
)

function buildBindings(fields?: Record<string, unknown>, err?: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      out[key] = typeof value === 'string' ? redactSecretText(value) : value
    }
  }
  if (err !== undefined) {
    const raw = err instanceof Error ? err.message : String(err)
    out.err = redactSecretText(raw)
  }
  return out
}

export function logWarn(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  logger.warn(buildBindings(fields, err), event)
}

export function logError(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  logger.error(buildBindings(fields, err), event)
}
