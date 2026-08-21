export type ProviderErrorStage = 'dispatch' | 'status' | 'results';
export type DispatchOutcome = 'not_created' | 'created' | 'unknown';

export interface ProviderErrorOptions {
  code: string;
  retryable: boolean;
  stage: ProviderErrorStage;
  dispatchOutcome?: DispatchOutcome;
  providerRunId?: string;
  cause?: unknown;
}

/** Structured provider failure used by lifecycle decisions and audit events. */
export class ProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly stage: ProviderErrorStage;
  readonly dispatchOutcome: DispatchOutcome;
  readonly providerRunId?: string;

  constructor(message: string, options: ProviderErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.stage = options.stage;
    this.dispatchOutcome = options.dispatchOutcome ?? 'unknown';
    this.providerRunId = options.providerRunId;
  }
}

export class StaleLeaseError extends Error {
  constructor(attemptId: string) {
    super(`Dispatch lease is stale or no longer owns attempt ${attemptId}`);
    this.name = 'StaleLeaseError';
  }
}

function messageLooksRetryable(message: string): boolean {
  const normalized = message.toLowerCase();
  return [
    'timeout',
    'timed out',
    'rate limit',
    '429',
    '500',
    '502',
    '503',
    '504',
    'econnreset',
    'econnrefused',
    'network',
  ].some((fragment) => normalized.includes(fragment));
}

/**
 * Unknown thrown values are conservative: the request may have reached the
 * provider, so they are never automatically redispatched even if transient.
 */
export function normalizeDispatchError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;

  const message = error instanceof Error ? error.message : String(error);
  return new ProviderError(message, {
    code: 'dispatch_outcome_unknown',
    retryable: messageLooksRetryable(message),
    stage: 'dispatch',
    dispatchOutcome: 'unknown',
    cause: error,
  });
}

export function providerWebhookError(providerStatus: string, message?: string): ProviderError {
  const normalizedStatus = providerStatus.toUpperCase();
  const errorMessage = message || `Collector run failed with status: ${providerStatus}`;
  const retryable = normalizedStatus === 'TIMED-OUT' || messageLooksRetryable(errorMessage);

  return new ProviderError(errorMessage, {
    code: normalizedStatus === 'TIMED-OUT'
      ? 'provider_timed_out'
      : `provider_${normalizedStatus.toLowerCase().replaceAll('-', '_')}`,
    retryable,
    stage: 'status',
    dispatchOutcome: 'created',
  });
}
