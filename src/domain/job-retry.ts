const DEFAULT_BASE_DELAY_MS = 30_000;
const DEFAULT_MAX_DELAY_MS = 30 * 60_000;

function stableJitterFactor(key: string): number {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const unit = (hash >>> 0) / 0xffffffff;
  return 0.8 + unit * 0.4;
}

/** Exponential backoff with deterministic ±20% jitter for a logical job. */
export function retryDelayMs(
  jobId: string,
  retryNumber: number,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS
): number {
  if (!Number.isInteger(retryNumber) || retryNumber < 1) {
    throw new RangeError('retryNumber must be a positive integer');
  }

  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** (retryNumber - 1)));
  return Math.round(exponential * stableJitterFactor(`${jobId}:${retryNumber}`));
}

export function nextAttemptAt(jobId: string, retryNumber: number, now = new Date()): Date {
  return new Date(now.getTime() + retryDelayMs(jobId, retryNumber));
}
