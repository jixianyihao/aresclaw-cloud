const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
  [/\b(w3-sso|acaccess|__Host-ac-oauth|ac-oauth)=[^;\s,]+/gi, '$1=[redacted]'],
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

function formatError(err: unknown): string | undefined {
  if (err === undefined) return undefined
  const raw = err instanceof Error ? err.message : String(err)
  return redactSecretText(raw)
}

function writeLog(level: 'warn' | 'error', event: string, fields?: Record<string, unknown>, err?: unknown): void {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(fields ?? {}),
  }
  const message = formatError(err)
  if (message) entry.err = message
  const line = JSON.stringify(entry)
  if (level === 'error') console.error(line)
  else console.warn(line)
}

export function logWarn(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  writeLog('warn', event, fields, err)
}

export function logError(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  writeLog('error', event, fields, err)
}
