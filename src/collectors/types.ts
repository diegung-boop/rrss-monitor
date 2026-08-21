/**
 * CollectorProvider — Generic interface for data collection providers.
 *
 * Any provider (Apify, BrightData, custom scraper) implements this interface.
 * The rest of the system never talks to a specific provider directly.
 */

/**
 * What we want to collect.
 */
export interface CollectionRequest {
  /** Platform type: 'instagram', 'facebook', etc. */
  sourceType: string;

  /** Target identifier: username, URL, or hashtag */
  targetIdentifier: string;

  /** What to collect: 'posts', 'profile', 'comments', 'full' */
  jobType: string;

  /** Our internal collection_jobs.id, used as a webhook idempotency key by providers that support it. */
  jobId?: string;

  /** Provider-agnostic parameters */
  params?: {
    /** Maximum number of items to collect */
    resultsLimit?: number;
    /** Additional provider-specific options (passed through) */
    [key: string]: unknown;
  };
}

/**
 * Result of starting a collection (async flow).
 */
export interface StartRunResult {
  /** Provider name: 'apify', 'brightdata', etc. */
  provider: string;

  /** Provider's unique run ID for tracking */
  providerRunId: string;
}

/**
 * Status of a running collection.
 */
export type CollectionStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'aborted';

/**
 * Result of a completed collection.
 */
export interface CollectionResult {
  /** Provider name */
  provider: string;

  /** Provider's run ID */
  providerRunId: string;

  /** Final status */
  status: CollectionStatus;

  /** Collected items (raw provider format) */
  items: unknown[];

  /** Total items returned */
  itemCount: number;

  /** Provider-specific metadata (costs, timing, etc.) */
  metadata?: Record<string, unknown>;

  /** Error message if failed */
  errorMessage?: string;
}

/**
 * The interface every collection provider must implement.
 */
export interface CollectorProvider {
  /** Provider identifier */
  readonly provider: string;

  /**
   * Start an async collection run.
   * Used with webhook flow: start → webhook notifies completion → fetchResults.
   */
  startRun(request: CollectionRequest): Promise<StartRunResult>;

  /**
   * Check the status of a running collection.
   */
  getStatus(providerRunId: string): Promise<CollectionStatus>;

  /**
   * Fetch results from a completed run.
   * Should only be called after status is 'completed'.
   */
  fetchResults(providerRunId: string): Promise<CollectionResult>;

  /**
   * Convenience: start a run, wait for completion, and return results.
   * Blocks until the run finishes. Use for testing or simple flows.
   */
  collect(request: CollectionRequest): Promise<CollectionResult>;
}
