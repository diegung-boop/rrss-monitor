/**
 * Structured logger with correlation ID support.
 * All logging goes through here for consistent format across the system.
 */

export interface LogContext {
  jobId?: string;
  source?: string;
  target?: string;
  provider?: string;
  [key: string]: unknown;
}

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

function formatEntry(level: LogLevel, event: string, context?: LogContext): string {
  const entry = {
    level,
    event,
    timestamp: new Date().toISOString(),
    ...context,
  };
  return JSON.stringify(entry);
}

export const logger = {
  info(event: string, context?: LogContext): void {
    console.log(formatEntry('info', event, context));
  },

  warn(event: string, context?: LogContext): void {
    console.warn(formatEntry('warn', event, context));
  },

  error(event: string, context?: LogContext): void {
    console.error(formatEntry('error', event, context));
  },

  debug(event: string, context?: LogContext): void {
    if (process.env.NODE_ENV !== 'production') {
      console.debug(formatEntry('debug', event, context));
    }
  },
};

/**
 * Create a child logger with pre-bound context (e.g., jobId).
 * All subsequent calls include the bound fields automatically.
 */
export function createJobLogger(jobId: string, extra?: LogContext) {
  const base: LogContext = { jobId, ...extra };
  return {
    info: (event: string, ctx?: LogContext) => logger.info(event, { ...base, ...ctx }),
    warn: (event: string, ctx?: LogContext) => logger.warn(event, { ...base, ...ctx }),
    error: (event: string, ctx?: LogContext) => logger.error(event, { ...base, ...ctx }),
    debug: (event: string, ctx?: LogContext) => logger.debug(event, { ...base, ...ctx }),
  };
}
