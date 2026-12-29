import pino from 'pino'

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
  const out: Record<string, unknown> = fields ? { ...fields } : {}
  if (err !== undefined) {
    out.err = err instanceof Error ? err.message : String(err)
  }
  return out
}

export function logWarn(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  logger.warn(buildBindings(fields, err), event)
}

export function logError(event: string, fields?: Record<string, unknown>, err?: unknown): void {
  logger.error(buildBindings(fields, err), event)
}
