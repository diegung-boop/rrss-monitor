import { createHash } from 'node:crypto';

export type RawContentType = 'profile' | 'post' | 'comment' | 'unknown';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)])
    );
  }
  return value === undefined ? null : value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** Attempt-scoped RAW identity, including payload-only provider records. */
export function rawDedupeKey(
  externalId: string | null,
  payload: Record<string, unknown>
): string {
  if (externalId !== null) return `external:${externalId}`;
  return `payload:${createHash('sha256').update(canonicalJson(payload)).digest('hex')}`;
}

export type ProcessingFailureStage =
  | 'provider_results'
  | 'raw_persistence'
  | 'normalization'
  | 'normalization_persistence'
  | 'metric_snapshots'
  | 'contract';

export class DurableProcessingError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly stage: ProcessingFailureStage,
    readonly retryable: boolean,
    options: { cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'DurableProcessingError';
  }
}

export function normalizeProcessingError(
  error: unknown,
  fallbackStage: ProcessingFailureStage
): DurableProcessingError {
  if (error instanceof DurableProcessingError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new DurableProcessingError(
    message,
    `${fallbackStage}_failed`,
    fallbackStage,
    true,
    { cause: error }
  );
}
