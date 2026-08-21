import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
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
import type { DurableProcessingError } from '../domain/raw-processing';
import { CollectionJobWorkerRepository } from '../repositories/collection-job-worker.repository';

export interface DispatchClaim {
  job: CollectionJobRecord;
  attempt: CollectionJobAttemptRecord;
  leaseToken: string;
}

export interface ProcessingClaim {
  job: CollectionJobRecord;
  attempt: CollectionJobAttemptRecord;
  leaseToken: string;
}

export interface ProcessingRetryResult {
  job: CollectionJobRecord;
  attempt: CollectionJobAttemptRecord;
  retryScheduled: boolean;
}

export interface DispatchRecoveryResult {
  claims: DispatchClaim[];
  quarantined: number;
}

export interface ProviderReconciliationClaim {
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
  processingLeaseMs?: number;
  maxProcessingRetries?: number;
  providerPollIntervalMs?: number;
  providerReconcileGraceMs?: number;
  reconciliationLeaseMs?: number;
  maxReconciliationFailures?: number;
  now?: () => Date;
}

const TERMINAL_ATTEMPT_STATUSES = new Set(['succeeded', 'partial', 'failed']);

export class JobLifecycleService {
  private readonly dispatchLeaseMs: number;
  private readonly processingLeaseMs: number;
  private readonly maxProcessingRetries: number;
  private readonly providerPollIntervalMs: number;
  private readonly providerReconcileGraceMs: number;
  private readonly reconciliationLeaseMs: number;
  private readonly maxReconciliationFailures: number;
  private readonly now: () => Date;
  private readonly workerRepo = new CollectionJobWorkerRepository();

  constructor(
    private readonly jobRepo = new CollectionJobRepository(),
    private readonly attemptRepo = new CollectionJobAttemptRepository(),
    private readonly eventRepo = new CollectionJobEventRepository(),
    options: JobLifecycleOptions = {}
  ) {
    this.dispatchLeaseMs = options.dispatchLeaseMs ?? 2 * 60_000;
    this.processingLeaseMs = options.processingLeaseMs ?? 5 * 60_000;
    this.maxProcessingRetries = options.maxProcessingRetries ?? 3;
    this.providerPollIntervalMs = options.providerPollIntervalMs ?? 60_000;
    this.providerReconcileGraceMs = options.providerReconcileGraceMs ?? 2 * 60_000;
    this.reconciliationLeaseMs = options.reconciliationLeaseMs ?? 60_000;
    this.maxReconciliationFailures = options.maxReconciliationFailures ?? 5;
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

      const claim = await this.claimLockedDispatch(client, job, provider, leaseOwner, this.now());
      await client.query('COMMIT');
      return claim;
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimDispatchBatch(
    provider: string,
    limit: number,
    leaseOwner = `worker-dispatch:${process.pid}:${randomUUID()}`,
    workspaceIds?: string[]
  ): Promise<DispatchClaim[]> {
    if (!provider) throw new Error('A known provider is required before claiming dispatch work');
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const jobs = await this.workerRepo.lockEligiblePendingJobs(
        client,
        provider,
        limit,
        workspaceIds
      );
      const now = this.now();
      const claims: DispatchClaim[] = [];
      for (const job of jobs) {
        const claim = await this.claimLockedDispatch(client, job, provider, leaseOwner, now);
        if (claim) claims.push(claim);
      }
      await client.query('COMMIT');
      return claims;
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
      const lockedJob = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!lockedJob || lockedJob.status !== 'dispatching') {
        throw new StaleLeaseError(claim.attempt.id);
      }
      const attempt = await this.attemptRepo.updateWithDispatchFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: 'dispatched',
          provider_run_id: providerRunId,
          provider_status: 'RUNNING',
          dispatched_at: now,
          next_action_at: new Date(now.getTime() + this.providerPollIntervalMs),
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          heartbeat_at: null,
          provider_metadata: { ...claim.attempt.provider_metadata, ...details },
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);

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

  /** Durable marker separating a safe pre-call crash from ambiguous dispatch. */
  async markDispatchCallStarted(claim: DispatchClaim): Promise<DispatchClaim> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job || job.status !== 'dispatching') throw new StaleLeaseError(claim.attempt.id);
      const attempt = await this.attemptRepo.updateWithDispatchFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          metadata: {
            ...claim.attempt.metadata,
            dispatchCallStartedAt: now.toISOString(),
          },
          heartbeat_at: now,
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: 'attempt.dispatch_call_started',
        eventKey: `attempt:${attempt.id}:dispatch-call-started`,
        stage: 'dispatch',
        fromStatus: 'dispatching',
        toStatus: 'dispatching',
        details: { leaseOwner: attempt.lease_owner },
      }, client);
      await client.query('COMMIT');
      return { job, attempt, leaseToken: claim.leaseToken };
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
      const lockedJob = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!lockedJob) throw new Error(`Job not found: ${claim.job.id}`);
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

  async recoverExpiredDispatching(
    provider: string,
    limit: number,
    leaseOwner = `worker-dispatch-recovery:${process.pid}:${randomUUID()}`,
    workspaceIds?: string[]
  ): Promise<DispatchRecoveryResult> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const candidates = await this.workerRepo.lockExpiredDispatching(
        client,
        provider,
        limit,
        workspaceIds
      );
      const now = this.now();
      const claims: DispatchClaim[] = [];
      let quarantined = 0;
      for (const candidate of candidates) {
        const job = await this.jobRepo.lockForUpdate(client, candidate.jobId);
        const attempt = await this.attemptRepo.lockById(client, candidate.attemptId);
        if (!job || !attempt || job.status !== 'dispatching' || attempt.status !== 'dispatching') {
          continue;
        }

        if (attempt.metadata?.dispatchCallStartedAt) {
          const failedAttempt = await this.attemptRepo.update(client, attempt.id, {
            status: 'failed',
            completed_at: now,
            failure_stage: 'dispatch',
            failure_code: 'dispatch_ambiguous',
            error_message: 'Dispatch worker crashed after the provider call started; automatic redispatch is unsafe',
            retryable: false,
            next_action_at: null,
            lease_owner: null,
            lease_token: null,
            lease_expires_at: null,
            heartbeat_at: null,
          });
          const failedJob = await this.jobRepo.updateWithClient(client, job.id, {
            status: 'failed',
            completed_at: now,
            next_attempt_at: null,
            last_transition_at: now,
            terminal_reason_code: 'dispatch_ambiguous',
            error_message: failedAttempt.error_message,
          });
          await this.eventRepo.insert({
            collectionJobId: job.id,
            attemptId: attempt.id,
            eventType: 'attempt.dispatch_ambiguous_recovered',
            eventKey: `attempt:${attempt.id}:dispatch-ambiguous-recovered`,
            stage: 'dispatch',
            fromStatus: 'dispatching',
            toStatus: failedJob.status,
            details: { dispatchCallStartedAt: attempt.metadata.dispatchCallStartedAt },
          }, client);
          quarantined += 1;
          continue;
        }

        const leaseToken = randomUUID();
        const leaseExpiresAt = new Date(now.getTime() + this.dispatchLeaseMs);
        const recoveredAttempt = await this.attemptRepo.update(client, attempt.id, {
          lease_owner: leaseOwner,
          lease_token: leaseToken,
          lease_expires_at: leaseExpiresAt,
          heartbeat_at: now,
          metadata: {
            ...attempt.metadata,
            dispatchRecoveryCount: Number(attempt.metadata?.dispatchRecoveryCount ?? 0) + 1,
          },
        });
        await this.eventRepo.insert({
          collectionJobId: job.id,
          attemptId: attempt.id,
          eventType: 'attempt.dispatch_claim_recovered',
          eventKey: `attempt:${attempt.id}:dispatch-recovered:${leaseToken}`,
          stage: 'dispatch',
          fromStatus: 'dispatching',
          toStatus: 'dispatching',
          details: { leaseOwner, leaseExpiresAt: leaseExpiresAt.toISOString() },
        }, client);
        claims.push({ job, attempt: recoveredAttempt, leaseToken });
      }
      await client.query('COMMIT');
      return { claims, quarantined };
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimProviderReconciliationBatch(
    provider: string,
    limit: number,
    leaseOwner = `worker-reconciliation:${process.pid}:${randomUUID()}`,
    workspaceIds?: string[]
  ): Promise<ProviderReconciliationClaim[]> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const cutoff = new Date(now.getTime() - this.providerReconcileGraceMs);
      const candidates = await this.workerRepo.lockProviderReconciliation(
        client,
        provider,
        cutoff,
        limit,
        workspaceIds
      );
      const claims: ProviderReconciliationClaim[] = [];
      for (const candidate of candidates) {
        const job = await this.jobRepo.lockForUpdate(client, candidate.jobId);
        const attempt = await this.attemptRepo.lockById(client, candidate.attemptId);
        if (!job || !attempt || !attempt.provider_run_id) continue;
        const leaseToken = randomUUID();
        const leaseExpiresAt = new Date(now.getTime() + this.reconciliationLeaseMs);
        const claimedAttempt = await this.attemptRepo.update(client, attempt.id, {
          lease_owner: leaseOwner,
          lease_token: leaseToken,
          lease_expires_at: leaseExpiresAt,
          heartbeat_at: now,
        });
        await this.eventRepo.insert({
          collectionJobId: job.id,
          attemptId: attempt.id,
          eventType: 'attempt.reconciliation_claimed',
          eventKey: `attempt:${attempt.id}:reconciliation-claimed:${leaseToken}`,
          stage: 'provider_status',
          fromStatus: attempt.status,
          toStatus: attempt.status,
          details: { leaseOwner, leaseExpiresAt: leaseExpiresAt.toISOString() },
        }, client);
        claims.push({ job, attempt: claimedAttempt, leaseToken });
      }
      await client.query('COMMIT');
      return claims;
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordProviderActive(
    claim: ProviderReconciliationClaim,
    providerStatus: 'pending' | 'running'
  ): Promise<CollectionJobRecord> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job || !['dispatched', 'running'].includes(job.status)) {
        throw new StaleLeaseError(claim.attempt.id);
      }
      const remainsRunning = claim.attempt.status === 'running' || providerStatus === 'running';
      const attemptStatus = remainsRunning ? 'running' : 'dispatched';
      const attempt = await this.attemptRepo.updateWithReconciliationFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: attemptStatus,
          provider_status: providerStatus.toUpperCase(),
          provider_started_at: remainsRunning ? (claim.attempt.provider_started_at ?? now) : null,
          next_action_at: new Date(now.getTime() + this.providerPollIntervalMs),
          failure_stage: null,
          failure_code: null,
          error_message: null,
          retryable: null,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          heartbeat_at: null,
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, {
        status: remainsRunning ? 'running' : 'dispatched',
        last_transition_at: remainsRunning && job.status !== 'running' ? now : job.last_transition_at,
        error_message: null,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: remainsRunning ? 'attempt.provider_running' : 'attempt.provider_pending',
        eventKey: `attempt:${attempt.id}:provider-active:${attemptStatus}`,
        stage: 'provider_status',
        fromStatus: claim.attempt.status,
        toStatus: attempt.status,
        details: { providerStatus, nextActionAt: attempt.next_action_at?.toISOString() },
      }, client);
      await client.query('COMMIT');
      return updatedJob;
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async handleReconciliationError(
    claim: ProviderReconciliationClaim,
    error: Error
  ): Promise<{ job: CollectionJobRecord; terminal: boolean }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job) throw new Error(`Job not found: ${claim.job.id}`);
      const failureCount = Number(claim.attempt.metadata?.reconciliationFailureCount ?? 0) + 1;
      const terminal = failureCount > this.maxReconciliationFailures;
      const nextActionAt = terminal ? null : nextAttemptAt(job.id, failureCount, now);
      const attempt = await this.attemptRepo.updateWithReconciliationFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        terminal
          ? {
              status: 'failed',
              completed_at: now,
              failure_stage: 'provider_status',
              failure_code: 'provider_reconciliation_exhausted',
              error_message: error.message,
              retryable: false,
              next_action_at: null,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              heartbeat_at: null,
              metadata: { ...claim.attempt.metadata, reconciliationFailureCount: failureCount },
            }
          : {
              failure_stage: 'provider_status',
              failure_code: 'provider_reconciliation_failed',
              error_message: error.message,
              retryable: true,
              next_action_at: nextActionAt,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              heartbeat_at: null,
              metadata: { ...claim.attempt.metadata, reconciliationFailureCount: failureCount },
            }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, terminal
        ? {
            status: 'failed',
            completed_at: now,
            last_transition_at: now,
            terminal_reason_code: 'provider_reconciliation_exhausted',
            error_message: error.message,
          }
        : {
            error_message: `Provider reconciliation retry ${failureCount}: ${error.message}`,
          });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: terminal ? 'attempt.reconciliation_failed' : 'attempt.reconciliation_retry_scheduled',
        eventKey: `attempt:${attempt.id}:reconciliation-failure:${failureCount}`,
        stage: 'provider_status',
        fromStatus: claim.attempt.status,
        toStatus: updatedJob.status,
        details: {
          error: error.message,
          failureCount,
          maximumFailures: this.maxReconciliationFailures,
          nextActionAt: nextActionAt?.toISOString() ?? null,
        },
      }, client);
      await client.query('COMMIT');
      return { job: updatedJob, terminal };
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
      const locatedAttempt = await this.attemptRepo.findByProviderRunIdWithClient(
        client,
        provider,
        providerRunId
      );
      if (!locatedAttempt) {
        throw new Error(`No attempt found for provider ${provider} and runId ${providerRunId}`);
      }
      // Global lock order is collection_jobs -> collection_job_attempts. RAW FK
      // checks use that order too, avoiding webhook/RAW persistence deadlocks.
      const job = await this.jobRepo.lockForUpdate(client, locatedAttempt.collection_job_id);
      const attempt = await this.attemptRepo.lockById(client, locatedAttempt.id);
      if (
        !attempt
        || attempt.provider !== provider
        || attempt.provider_run_id !== providerRunId
      ) {
        throw new Error(`Attempt identity changed while resolving provider run ${providerRunId}`);
      }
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
        // Ready immediately, while remaining discoverable through the partial
        // next_action index if this request crashes before acquiring processing.
        next_action_at: now,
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

  /** Atomically acquire or recover the lease that serializes durable processing. */
  async claimProcessing(
    attemptId: string,
    leaseOwner = `processing:${process.pid}:${randomUUID()}`
  ): Promise<ProcessingClaim | null> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const leaseToken = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + this.processingLeaseMs);
      const locatedAttempt = await this.attemptRepo.findByIdWithClient(client, attemptId);
      if (!locatedAttempt) {
        await client.query('COMMIT');
        return null;
      }
      const job = await this.jobRepo.lockForUpdate(client, locatedAttempt.collection_job_id);
      if (!job || job.status !== 'processing') {
        await client.query('COMMIT');
        return null;
      }
      const attempt = await this.attemptRepo.claimProcessing(
        client,
        attemptId,
        leaseOwner,
        leaseToken,
        leaseExpiresAt,
        now
      );
      if (!attempt) {
        await client.query('COMMIT');
        return null;
      }
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: 'attempt.processing_claimed',
        eventKey: `attempt:${attempt.id}:processing-claimed:${leaseToken}`,
        stage: 'processing',
        fromStatus: attempt.status,
        toStatus: attempt.status,
        details: {
          leaseOwner,
          leaseExpiresAt: leaseExpiresAt.toISOString(),
          processingRetryCount: attempt.processing_retry_count,
        },
      }, client);
      await client.query('COMMIT');
      return { job, attempt, leaseToken };
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimProcessingBatch(
    provider: string,
    limit: number,
    leaseOwner = `worker-processing:${process.pid}:${randomUUID()}`,
    workspaceIds?: string[]
  ): Promise<ProcessingClaim[]> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const candidates = await this.workerRepo.lockEligibleProcessing(
        client,
        provider,
        limit,
        workspaceIds
      );
      const now = this.now();
      const leaseExpiresAt = new Date(now.getTime() + this.processingLeaseMs);
      const claims: ProcessingClaim[] = [];
      for (const candidate of candidates) {
        const job = await this.jobRepo.lockForUpdate(client, candidate.jobId);
        if (!job || job.status !== 'processing') continue;
        const leaseToken = randomUUID();
        const attempt = await this.attemptRepo.claimProcessing(
          client,
          candidate.attemptId,
          leaseOwner,
          leaseToken,
          leaseExpiresAt,
          now
        );
        if (!attempt) continue;
        await this.eventRepo.insert({
          collectionJobId: job.id,
          attemptId: attempt.id,
          eventType: 'attempt.processing_claimed',
          eventKey: `attempt:${attempt.id}:processing-claimed:${leaseToken}`,
          stage: 'processing',
          fromStatus: attempt.status,
          toStatus: attempt.status,
          details: {
            leaseOwner,
            leaseExpiresAt: leaseExpiresAt.toISOString(),
            processingRetryCount: attempt.processing_retry_count,
            automated: true,
          },
        }, client);
        claims.push({ job, attempt, leaseToken });
      }
      await client.query('COMMIT');
      return claims;
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordRawPersistence(
    claim: ProcessingClaim,
    rawSummary: Record<string, unknown>,
    providerMetadata: Record<string, unknown> = {}
  ): Promise<ProcessingClaim> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job || job.status !== 'processing') throw new StaleLeaseError(claim.attempt.id);
      const attempt = await this.attemptRepo.updateWithProcessingFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          processing_stage: 'raw_persisted',
          provider_metadata: {
            ...claim.attempt.provider_metadata,
            ...providerMetadata,
            rawIngestion: rawSummary,
          },
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      await this.eventRepo.insert({
        collectionJobId: claim.job.id,
        attemptId: attempt.id,
        eventType: 'attempt.raw_persisted',
        eventKey: `attempt:${attempt.id}:raw-persisted`,
        stage: 'raw_persistence',
        fromStatus: attempt.status,
        toStatus: attempt.status,
        details: rawSummary,
      }, client);
      await client.query('COMMIT');
      return { ...claim, attempt };
    } catch (error) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Processing retries reuse the same provider attempt and RAW rows. The limit
   * is additional processing retries: 3 means the initial pass plus 3 replays.
   */
  async scheduleProcessingRetry(
    claim: ProcessingClaim,
    error: DurableProcessingError,
    terminal?: {
      outcome: 'partial' | 'failed';
      resultSummary: Record<string, unknown>;
    }
  ): Promise<ProcessingRetryResult> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job) throw new Error(`Job not found: ${claim.job.id}`);
      const nextRetryCount = claim.attempt.processing_retry_count + 1;
      const retryScheduled = error.retryable && nextRetryCount <= this.maxProcessingRetries;
      const scheduledAt = retryScheduled
        ? nextAttemptAt(job.id, nextRetryCount, now)
        : null;
      const terminalAttemptStatus = terminal?.outcome ?? 'failed';
      const attempt = await this.attemptRepo.updateWithProcessingFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        retryScheduled
          ? {
              processing_retry_count: nextRetryCount,
              processing_stage: error.stage,
              next_action_at: scheduledAt,
              failure_stage: error.stage,
              failure_code: error.code,
              error_message: error.message,
              retryable: true,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              heartbeat_at: null,
            }
          : {
              status: terminalAttemptStatus,
              completed_at: now,
              processing_stage: terminal?.outcome ?? 'failed',
              next_action_at: null,
              failure_stage: error.stage,
              failure_code: error.retryable ? 'processing_retry_budget_exhausted' : error.code,
              error_message: error.message,
              retryable: false,
              result_summary: terminal?.resultSummary ?? null,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              heartbeat_at: null,
            }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, retryScheduled
        ? {
            status: 'processing',
            last_transition_at: now,
            error_message: `Processing retry ${nextRetryCount} scheduled: ${error.message}`,
          }
        : {
            status: terminal?.outcome ?? 'failed',
            completed_at: now,
            next_attempt_at: null,
            last_transition_at: now,
            terminal_reason_code: error.retryable
              ? 'processing_retry_budget_exhausted'
              : error.code,
            error_message: error.message,
            result_summary: terminal?.resultSummary ?? null,
          });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: retryScheduled
          ? 'attempt.processing_retry_scheduled'
          : `attempt.processing_${terminal?.outcome ?? 'failed'}`,
        eventKey: `attempt:${attempt.id}:processing-retry:${nextRetryCount}:${retryScheduled ? 'scheduled' : 'failed'}`,
        stage: error.stage,
        fromStatus: 'processing',
        toStatus: updatedJob.status,
        details: {
          code: error.code,
          retryable: error.retryable,
          processingRetryCount: retryScheduled ? nextRetryCount : claim.attempt.processing_retry_count,
          maximumProcessingRetries: this.maxProcessingRetries,
          nextActionAt: scheduledAt?.toISOString() ?? null,
          resultSummary: retryScheduled ? null : terminal?.resultSummary ?? null,
        },
      }, client);
      await client.query('COMMIT');
      return { job: updatedJob, attempt, retryScheduled };
    } catch (caught) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw caught;
    } finally {
      client.release();
    }
  }

  async finishDurableProcessing(
    claim: ProcessingClaim,
    outcome: 'completed' | 'partial' | 'failed',
    resultSummary: Record<string, unknown>,
    error?: DurableProcessingError
  ): Promise<CollectionJobRecord> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const attemptStatus = outcome === 'completed' ? 'succeeded' : outcome;
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job || job.status !== 'processing') throw new StaleLeaseError(claim.attempt.id);
      const attempt = await this.attemptRepo.updateWithProcessingFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: attemptStatus,
          completed_at: now,
          processing_stage: outcome,
          next_action_at: null,
          failure_stage: outcome === 'completed' ? null : (error?.stage ?? 'normalization'),
          failure_code: outcome === 'completed' ? null : (error?.code ?? `processing_${outcome}`),
          error_message: outcome === 'completed' ? null : (error?.message ?? `Processing ${outcome}`),
          retryable: outcome === 'completed' ? null : false,
          result_summary: resultSummary,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          heartbeat_at: null,
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, {
        status: outcome,
        completed_at: now,
        next_attempt_at: null,
        last_transition_at: now,
        terminal_reason_code: outcome === 'completed' ? null : attempt.failure_code,
        error_message: outcome === 'completed' ? null : attempt.error_message,
        result_summary: resultSummary,
      });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: outcome === 'completed' ? 'attempt.completed' : `attempt.${outcome}`,
        eventKey: `attempt:${attempt.id}:processing:${outcome}`,
        stage: 'processing',
        fromStatus: 'processing',
        toStatus: outcome,
        details: { resultSummary, error: error?.message ?? null },
      }, client);
      await client.query('COMMIT');
      return updatedJob;
    } catch (caught) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw caught;
    } finally {
      client.release();
    }
  }

  /** Empty profile output is a retryable provider contract failure (new attempt). */
  async failProfileContract(
    claim: ProcessingClaim,
    error: DurableProcessingError
  ): Promise<CollectionJobRecord> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const job = await this.jobRepo.lockForUpdate(client, claim.job.id);
      if (!job) throw new Error(`Job not found: ${claim.job.id}`);
      const scheduleRetry = claim.attempt.attempt_number <= job.max_retries;
      const scheduledAt = scheduleRetry
        ? nextAttemptAt(job.id, claim.attempt.attempt_number, now)
        : null;
      const attempt = await this.attemptRepo.updateWithProcessingFence(
        client,
        claim.attempt.id,
        claim.leaseToken,
        {
          status: 'failed',
          completed_at: now,
          processing_stage: 'contract',
          next_action_at: scheduledAt,
          failure_stage: 'contract',
          failure_code: error.code,
          error_message: error.message,
          retryable: scheduleRetry,
          lease_owner: null,
          lease_token: null,
          lease_expires_at: null,
          heartbeat_at: null,
        }
      );
      if (!attempt) throw new StaleLeaseError(claim.attempt.id);
      const updatedJob = await this.jobRepo.updateWithClient(client, job.id, scheduleRetry
        ? {
            status: 'pending',
            retry_count: claim.attempt.attempt_number,
            next_attempt_at: scheduledAt,
            completed_at: null,
            last_transition_at: now,
            terminal_reason_code: null,
            error_message: error.message,
          }
        : {
            status: 'failed',
            next_attempt_at: null,
            completed_at: now,
            last_transition_at: now,
            terminal_reason_code: 'retry_budget_exhausted',
            error_message: error.message,
          });
      await this.eventRepo.insert({
        collectionJobId: job.id,
        attemptId: attempt.id,
        eventType: scheduleRetry ? 'attempt.retry_scheduled' : 'attempt.contract_failed',
        eventKey: `attempt:${attempt.id}:profile-empty`,
        stage: 'contract',
        fromStatus: 'processing',
        toStatus: updatedJob.status,
        details: { nextAttemptAt: scheduledAt?.toISOString() ?? null },
      }, client);
      await client.query('COMMIT');
      return updatedJob;
    } catch (caught) {
      await client.query('ROLLBACK').catch((): undefined => undefined);
      throw caught;
    } finally {
      client.release();
    }
  }

  private async claimLockedDispatch(
    client: PoolClient,
    job: CollectionJobRecord,
    provider: string,
    leaseOwner: string,
    now: Date
  ): Promise<DispatchClaim | null> {
    if (
      job.status !== 'pending'
      || (job.next_attempt_at && new Date(job.next_attempt_at).getTime() > now.getTime())
    ) {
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
    return { job: updatedJob, attempt, leaseToken };
  }

}
