import { randomUUID } from 'node:crypto';
import { getClient } from '../lib/db';
import { maximumAttempts, type CollectionJobAttemptRecord } from '../domain/job-lifecycle';
import { nextAttemptAt } from '../domain/job-retry';
import {
  ProviderError,
  StaleLeaseError,
  providerWebhookError,
} from '../domain/provider-errors';
import {
  CollectionJobRepository,
  type CollectionJobRecord,
} from '../repositories/collection-job.repository';
import { CollectionJobAttemptRepository } from '../repositories/collection-job-attempt.repository';
import { CollectionJobEventRepository } from '../repositories/collection-job-event.repository';

export interface DispatchClaim {
  job: CollectionJobRecord;
  attempt: CollectionJobAttemptRecord;
  leaseToken: string;
}

export type WebhookTransition =
  | {
      kind: 'process';
      job: CollectionJobRecord;
      attempt: CollectionJobAttemptRecord;
      processed: true;
    }
  | {
      kind: 'failed';
      job: CollectionJobRecord;
      attempt: CollectionJobAttemptRecord;
      processed: true;
    }
  | {
      kind: 'ignored';
      job: CollectionJobRecord;
      attempt: CollectionJobAttemptRecord;
      processed: false;
      reason: 'duplicate' | 'late' | 'conflict';
    };

export interface JobLifecycleOptions {
  dispatchLeaseMs?: number;
  now?: () => Date;
}

const TERMINAL_ATTEMPT_STATUSES = new Set(['succeeded', 'partial', 'failed']);

export class JobLifecycleService {
  private readonly dispatchLeaseMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly jobRepo = new CollectionJobRepository(),
    private readonly attemptRepo = new CollectionJobAttemptRepository(),
    private readonly eventRepo = new CollectionJobEventRepository(),
    options: JobLifecycleOptions = {}
  ) {
    this.dispatchLeaseMs = options.dispatchLeaseMs ?? 2 * 60_000;
    this.now = options.now ?? (() => new Date());
  }

  async claimDispatch(
    jobId: string,
    provider: string,
    leaseOwner = `dispatch:${process.pid}:${randomUUID()}`
  ): Promise<DispatchClaim | null> {
    if (!provider) throw new Error('A known provider is required before claiming a dispatch');

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const job = await this.jobRepo.lockForUpdate(client, jobId);
      if (!job) throw new Error(`Job not found: ${jobId}`);

      const now = this.now();
      if (
        job.status !== 'pending'
        || (job.next_attempt_at && new Date(job.next_attempt_at).getTime() > now.getTime())
      ) {
        await client.query('COMMIT');
        return null;
      }

      const attemptNumber = await this.attemptRepo.nextAttemptNumber(client, job.id);
      if (attemptNumber > maximumAttempts(job.max_retries)) {
        const failedJob = await this.jobRepo.updateWithClient(client, job.id, {
          status: 'failed',
          completed_at: now,
          last_transition_at: now,
          terminal_reason_code: 'retry_budget_exhausted',
          next_attempt_at: null,
          error_message: 'Retry budget exhausted before dispatch claim',
        });
        await this.eventRepo.insert({
          collectionJobId: job.id,
          eventType: 'job.retry_budget_exhausted',
          eventKey: `job:${job.id}:retry-budget-exhausted`,
          stage: 'dispatch',
          fromStatus: job.status,
          toStatus: failedJob.status,
          details: { attemptNumber, maximumAttempts: maximumAttempts(job.max_retries) },
        }, client);
        await client.query('COMMIT');
        return null;
      }

      const leaseToken = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + this.dispatchLeaseMs);
      const attempt = await this.attemptRepo.create(client, {
        collectionJobId: job.id,
        attemptNumber,
        status: 'dispatching',
        provider,
        leaseOwner,
        leaseToken,
        leaseExpiresAt,
        dispatchStartedAt: now,
      });
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, {
        status: 'dispatching',
        provider,
        provider_run_id: null,
        next_attempt_at: null,
        started_at: job.started_at ?? now,
        completed_at: null,
        last_transition_at: now,
        terminal_reason_code: null,
        error_message: null,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: 'attempt.dispatch_claimed',
        eventKey: `attempt:${attempt.id}:dispatch-claimed`,
        stage: 'dispatch',
        fromStatus: job.status,
        toStatus: updatedJob.status,
        details: {
          attemptNumber,
          provider,
          leaseOwner,
          leaseExpiresAt: leaseExpiresAt.toISOString(),
        },
      }, client);
      await client.query('COMMIT');
      return { job: updatedJob, attempt, leaseToken };
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markDispatched(
    claim: DispatchClaim,
    providerRunId: string,
    details: Record<string, unknown> = {}
  ): Promise<CollectionJobRecord> {
    if (!providerRunId) throw new Error('providerRunId is required to finalize dispatch');
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const attempt = await this.attemptRepo.updateWithDispatchFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: 'dispatched',
          provider_run_id: providerRunId,
          provider_status: 'RUNNING',
          dispatched_at: now,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          heartbeat_at: null,
          provider_metadata: details,
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);

      const lockedJob = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!lockedJob || lockedJob.status !== 'dispatching') {
        throw new StaleLeaseError(claim.attempt.id);
      }
      const job = await this.jobRepo.updateWithClient(client, claim.job.id, {
        status: 'dispatched',
        provider: attempt.provider,
        provider_run_id: providerRunId,
        last_transition_at: now,
        error_message: null,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: 'attempt.dispatched',
        eventKey: `attempt:${attempt.id}:dispatched`,
        stage: 'dispatch',
        fromStatus: 'dispatching',
        toStatus: 'dispatched',
        details: { providerRunId, ...details },
      }, client);
      await client.query('COMMIT');
      return job;
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async handleDispatchError(
    claim: DispatchClaim,
    error: ProviderError
  ): Promise<CollectionJobRecord> {
    if (error.dispatchOutcome === 'created' && error.providerRunId) {
      return this.markDispatched(claim, error.providerRunId, {
        dispatchAmbiguous: true,
        providerErrorCode: error.code,
      });
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const lockedAttempt = await this.attemptRepo.lockById(client, claim.attempt.id);
      if (
        !lockedAttempt
        || lockedAttempt.status !== 'dispatching'
        || lockedAttempt.lease_token !== claim.leaseToken
        || !lockedAttempt.lease_expires_at
        || new Date(lockedAttempt.lease_expires_at).getTime() <= now.getTime()
      ) {
        throw new StaleLeaseError(claim.attempt.id);
      }
      const lockedJob = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!lockedJob) throw new Error(`Job not found: ${claim.job.id}`);

      const safeToRetry = error.dispatchOutcome === 'not_created' && error.retryable;
      const retryAvailable = claim.attempt.attempt_number <= lockedJob.max_retries;
      const scheduleRetry = safeToRetry && retryAvailable;
      const retryNumber = claim.attempt.attempt_number;
      const scheduledAt = scheduleRetry ? nextAttemptAt(lockedJob.id, retryNumber, now) : null;
      const ambiguous = error.dispatchOutcome !== 'not_created';

      const attempt = await this.attemptRepo.updateWithDispatchFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: 'failed',
          completed_at: now,
          failure_stage: 'dispatch',
          failure_code: ambiguous ? 'dispatch_ambiguous' : error.code,
          error_message: error.message,
          retryable: scheduleRetry,
          next_action_at: scheduledAt,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          provider_metadata: {
            dispatchOutcome: error.dispatchOutcome,
            reportedRetryable: error.retryable,
          },
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);

      const job = await this.jobRepo.updateWithClient(client, lockedJob.id, scheduleRetry
        ? {
            status: 'pending',
            retry_count: retryNumber,
            next_attempt_at: scheduledAt,
            last_transition_at: now,
            completed_at: null,
            terminal_reason_code: null,
            error_message: `Attempt ${attempt.attempt_number} failed: ${error.message}`,
          }
        : {
            status: 'failed',
            next_attempt_at: null,
            last_transition_at: now,
            completed_at: now,
            terminal_reason_code: ambiguous
              ? 'dispatch_ambiguous'
              : (safeToRetry ? 'retry_budget_exhausted' : error.code),
            error_message: error.message,
          });

      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: scheduleRetry ? 'attempt.retry_scheduled' : 'attempt.dispatch_failed',
        eventKey: `attempt:${attempt.id}:dispatch-failed`,
        stage: 'dispatch',
        fromStatus: 'dispatching',
        toStatus: job.status,
        details: {
          errorCode: error.code,
          retryable: error.retryable,
          dispatchOutcome: error.dispatchOutcome,
          nextAttemptAt: scheduledAt?.toISOString() ?? null,
        },
      }, client);
      await client.query('COMMIT');
      return job;
    } catch (caught) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw caught;
    } finally {
      client.release();
    }
  }

  async handleWebhook(
    provider: string,
    providerRunId: string,
    providerStatus: string,
    errorMessage?: string
  ): Promise<WebhookTransition> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const attempt = await this.attemptRepo.lockByProviderRunId(
        client,
        provider,
        providerRunId
      );
      if (!attempt) {
        throw new Error(`No attempt found for provider ${provider} and runId ${providerRunId}`);
      }
      const job = await this.jobRepo.lockForUpdate(client, attempt.collection_job_id);
      if (!job) throw new Error(`Job not found for attempt ${attempt.id}`);

      const normalizedStatus = providerStatus.toUpperCase();
      const incomingSuccess = normalizedStatus === 'SUCCEEDED';
      const existingSuccess = attempt.provider_status?.toUpperCase() === 'SUCCEEDED'
        || attempt.status === 'succeeded'
        || attempt.status === 'partial';
      const isTerminal = TERMINAL_ATTEMPT_STATUSES.has(attempt.status);
      const alreadyProcessing = attempt.status === 'processing';

      if (isTerminal || alreadyProcessing) {
        const sameOutcome = incomingSuccess
          ? existingSuccess || alreadyProcessing
          : (!existingSuccess && attempt.status === 'failed');
        const reason: 'duplicate' | 'late' | 'conflict' = sameOutcome
          ? 'duplicate'
          : (isTerminal ? 'late' : 'conflict');
        await this.eventRepo.insert({
          collectionJobId: job.id,
          attemptId: attempt.id,
          eventType: `webhook.${reason}`,
          eventKey: `attempt:${attempt.id}:webhook:${normalizedStatus}:${reason}`,
          stage: 'webhook',
          fromStatus: attempt.status,
          toStatus: attempt.status,
          details: { providerStatus: normalizedStatus, existingProviderStatus: attempt.provider_status },
        }, client);
        await client.query('COMMIT');
        return { kind: 'ignored', job, attempt, processed: false, reason };
      }

      const now = this.now();
      if (!incomingSuccess) {
        const providerError = providerWebhookError(normalizedStatus, errorMessage);
        const retryAvailable = attempt.attempt_number <= job.max_retries;
        const scheduleRetry = providerError.retryable && retryAvailable;
        const retryNumber = attempt.attempt_number;
        const scheduledAt = scheduleRetry ? nextAttemptAt(job.id, retryNumber, now) : null;
        const failedAttempt = await this.attemptRepo.update(client, attempt.id, {
          status: 'failed',
          provider_status: normalizedStatus,
          provider_finished_at: now,
          completed_at: now,
          failure_stage: 'provider',
          failure_code: providerError.code,
          error_message: providerError.message,
          retryable: scheduleRetry,
          next_action_at: scheduledAt,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
        });
        const failedJob = await this.jobRepo.updateWithClient(client, job.id, scheduleRetry
          ? {
              status: 'pending',
              retry_count: retryNumber,
              next_attempt_at: scheduledAt,
              last_transition_at: now,
              completed_at: null,
              terminal_reason_code: null,
              error_message: `Attempt ${attempt.attempt_number} failed: ${providerError.message}`,
            }
          : {
              status: 'failed',
              next_attempt_at: null,
              last_transition_at: now,
              completed_at: now,
              terminal_reason_code: retryAvailable
                ? providerError.code
                : 'retry_budget_exhausted',
              error_message: providerError.message,
            });
        await this.eventRepo.insert({
          collectionJobId: job.id,
          attemptId: attempt.id,
          eventType: scheduleRetry ? 'attempt.retry_scheduled' : 'attempt.provider_failed',
          eventKey: `attempt:${attempt.id}:webhook:${normalizedStatus}`,
          stage: 'provider',
          fromStatus: attempt.status,
          toStatus: failedJob.status,
          details: {
            providerStatus: normalizedStatus,
            retryable: providerError.retryable,
            nextAttemptAt: scheduledAt?.toISOString() ?? null,
          },
        }, client);
        await client.query('COMMIT');
        return { kind: 'failed', job: failedJob, attempt: failedAttempt, processed: true };
      }

      const processingAttempt = await this.attemptRepo.update(client, attempt.id, {
        status: 'processing',
        provider_status: normalizedStatus,
        provider_finished_at: now,
        processing_started_at: attempt.processing_started_at ?? now,
        processing_stage: 'legacy_ingestion',
        lease_owner: null,
        lease_token: null,
        lease_expires_at: null,
      });
      const processingJob = await this.jobRepo.updateWithClient(client, job.id, {
        status: 'processing',
        last_transition_at: now,
        error_message: null,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: 'webhook.succeeded_accepted',
        eventKey: `attempt:${attempt.id}:webhook:SUCCEEDED`,
        stage: 'provider',
        fromStatus: attempt.status,
        toStatus: processingAttempt.status,
        details: { providerStatus: normalizedStatus },
      }, client);
      await client.query('COMMIT');
      return { kind: 'process', job: processingJob, attempt: processingAttempt, processed: true };
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async completeProcessing(
    attemptId: string,
    resultSummary: Record<string, unknown>
  ): Promise<CollectionJobRecord> {
    return this.finishProcessing(attemptId, 'succeeded', resultSummary);
  }

  async failProcessing(attemptId: string, error: Error): Promise<CollectionJobRecord> {
    return this.finishProcessing(attemptId, 'failed', null, error);
  }

  private async finishProcessing(
    attemptId: string,
    status: 'succeeded' | 'failed',
    resultSummary: Record<string, unknown> | null,
    error?: Error
  ): Promise<CollectionJobRecord> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const attempt = await this.attemptRepo.lockById(client, attemptId);
      if (!attempt) throw new Error(`Attempt not found: ${attemptId}`);
      const job = await this.jobRepo.lockForUpdate(client, attempt.collection_job_id);
      if (!job) throw new Error(`Job not found for attempt: ${attemptId}`);
      if (attempt.status !== 'processing') {
        await client.query('COMMIT');
        return job;
      }

      const now = this.now();
      const finalAttempt = await this.attemptRepo.update(client, attempt.id, {
        status,
        completed_at: now,
        processing_stage: status === 'succeeded' ? 'completed' : 'failed',
        failure_stage: status === 'failed' ? 'processing' : null,
        failure_code: status === 'failed' ? 'processing_legacy_failure' : null,
        error_message: error?.message ?? null,
        retryable: status === 'failed' ? false : null,
        result_summary: resultSummary,
      });
      const finalJob = await this.jobRepo.updateWithClient(client, job.id, {
        status: status === 'succeeded' ? 'completed' : 'failed',
        completed_at: now,
        last_transition_at: now,
        next_attempt_at: null,
        terminal_reason_code: status === 'failed' ? 'processing_legacy_failure' : null,
        error_message: error ? `Ingestion failed: ${error.message}` : null,
        result_summary: resultSummary,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: status === 'succeeded' ? 'attempt.completed' : 'attempt.processing_failed',
        eventKey: `attempt:${attempt.id}:processing:${status}`,
        stage: 'processing',
        fromStatus: attempt.status,
        toStatus: finalAttempt.status,
        details: error ? { error: error.message } : { resultSummary },
      }, client);
      await client.query('COMMIT');
      return finalJob;
    } catch (caught) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw caught;
    } finally {
      client.release();
    }
  }
}
