export const COLLECTION_JOB_STATUSES = [
  'pending',
  'dispatching',
  'dispatched',
  'running',
  'processing',
  'completed',
  'partial',
  'failed',
] as const;

export type CollectionJobStatus = (typeof COLLECTION_JOB_STATUSES)[number];

export const COLLECTION_JOB_ATTEMPT_STATUSES = [
  'dispatching',
  'dispatched',
  'running',
  'processing',
  'succeeded',
  'partial',
  'failed',
] as const;

export type CollectionJobAttemptStatus = (typeof COLLECTION_JOB_ATTEMPT_STATUSES)[number];

export const ACTIVE_COLLECTION_JOB_STATUSES: readonly CollectionJobStatus[] = [
  'pending',
  'dispatching',
  'dispatched',
  'running',
  'processing',
];

export const TERMINAL_COLLECTION_JOB_STATUSES: readonly CollectionJobStatus[] = [
  'completed',
  'partial',
  'failed',
];

/**
 * max_retries is the number of additional retries, not the total attempt count.
 * For example, max_retries=3 permits one initial attempt plus up to three retries.
 */
export function maximumAttempts(maxRetries: number): number {
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('maxRetries must be a non-negative integer');
  }

  return maxRetries + 1;
}

export interface CollectionJobAttemptRecord {
  id: string;
  collection_job_id: string;
  attempt_number: number;
  status: CollectionJobAttemptStatus;
  /** Nullable in M7-A solely for incomplete legacy backfill. M7-B must set it. */
  provider: string | null;
  provider_run_id: string | null;
  provider_status: string | null;
  processing_stage: string | null;
  next_action_at: Date | null;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
  heartbeat_at: Date | null;
  dispatch_started_at: Date | null;
  dispatched_at: Date | null;
  provider_started_at: Date | null;
  provider_finished_at: Date | null;
  processing_started_at: Date | null;
  completed_at: Date | null;
  processing_retry_count: number;
  failure_stage: string | null;
  failure_code: string | null;
  error_message: string | null;
  retryable: boolean | null;
  result_summary: Record<string, any> | null;
  provider_metadata: Record<string, any>;
  metadata: Record<string, any>;
  created_at: Date;
  updated_at: Date;
}
