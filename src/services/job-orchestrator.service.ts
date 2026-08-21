import {
  CollectionJobRepository,
  type CollectionJobRecord,
} from '../repositories/collection-job.repository';
import type { CollectorProvider } from '../collectors/types';
import { RawIngestionService } from './raw-ingestion.service';
import { NormalizedIngestionService } from './normalized-ingestion.service';
import {
  JobLifecycleService,
  type DispatchClaim,
  type ProcessingClaim,
} from './job-lifecycle.service';
import { normalizeDispatchError } from '../domain/provider-errors';
import {
  DurableProcessingError,
  normalizeProcessingError,
} from '../domain/raw-processing';
import { DurableProcessingService } from './durable-processing.service';
import { CollectionJobAttemptRepository } from '../repositories/collection-job-attempt.repository';
import { createJobLogger } from '../lib/logger';

export class JobOrchestratorService {
  private readonly lifecycle: JobLifecycleService;
  private readonly durableProcessing: DurableProcessingService;

  constructor(
    private readonly collector: CollectorProvider,
    private readonly jobRepo = new CollectionJobRepository(),
    private readonly rawIngestion = new RawIngestionService(),
    private readonly normalizedIngestion = new NormalizedIngestionService(),
    lifecycle?: JobLifecycleService,
    durableProcessing?: DurableProcessingService
  ) {
    this.lifecycle = lifecycle ?? new JobLifecycleService(jobRepo);
    this.durableProcessing = durableProcessing
      ?? new DurableProcessingService(this.lifecycle, undefined, normalizedIngestion);
  }

  /** Atomically claim a pending job, create its attempt, then call the provider. */
  async dispatchJob(jobId: string): Promise<CollectionJobRecord> {
    const log = createJobLogger(jobId);
    log.info('job.dispatch.start');

    const existingJob = await this.jobRepo.findById(jobId);
    if (!existingJob) throw new Error(`Job not found: ${jobId}`);

    const claim = await this.lifecycle.claimDispatch(jobId, this.collector.provider);
    if (!claim) {
      const currentJob = await this.jobRepo.findById(jobId);
      if (!currentJob) throw new Error(`Job not found after dispatch claim: ${jobId}`);
      log.warn('job.dispatch.not_claimed', {
        currentStatus: currentJob.status,
        nextAttemptAt: currentJob.next_attempt_at,
      });
      return currentJob;
    }

    return this.dispatchClaim(claim);
  }

  /** Execute a pre-claimed attempt; used by both manual dispatch and workers. */
  async dispatchClaim(claim: DispatchClaim): Promise<CollectionJobRecord> {
    const log = createJobLogger(claim.job.id);
    const startedClaim = await this.lifecycle.markDispatchCallStarted(claim);

    try {
      const runResult = await this.collector.startRun({
        sourceType: 'instagram',
        targetIdentifier: startedClaim.job.target_identifier || '',
        jobType: startedClaim.job.job_type,
        params: startedClaim.job.input_params,
        attemptId: startedClaim.attempt.id,
      });

      const dispatchedJob = await this.lifecycle.markDispatched(
        startedClaim,
        runResult.providerRunId,
        { providerResponseProvider: runResult.provider }
      );
      log.info('job.dispatch.success', {
        attemptId: startedClaim.attempt.id,
        attemptNumber: startedClaim.attempt.attempt_number,
        providerRunId: runResult.providerRunId,
      });
      return dispatchedJob;
    } catch (error) {
      const providerError = normalizeDispatchError(error);
      log.error('job.dispatch.failed', {
        attemptId: startedClaim.attempt.id,
        error: providerError.message,
        errorCode: providerError.code,
        dispatchOutcome: providerError.dispatchOutcome,
      });
      return this.lifecycle.handleDispatchError(startedClaim, providerError);
    }
  }

  /** Resolve and lock the immutable attempt before accepting any provider webhook. */
  async processWebhook(
    providerRunId: string,
    providerStatus: 'SUCCEEDED' | 'FAILED' | 'TIMED-OUT' | 'ABORTED' | string,
    errorMsg?: string
  ): Promise<{ status: string; processed: boolean; reason?: string }> {
    const transition = await this.lifecycle.handleWebhook(
      this.collector.provider,
      providerRunId,
      providerStatus,
      errorMsg
    );
    const log = createJobLogger(transition.job.id, {
      attemptId: transition.attempt.id,
      provider: this.collector.provider,
      providerRunId,
    });
    log.info('job.webhook.received', { providerStatus, transition: transition.kind });

    if (transition.kind === 'ignored') {
      log.warn('job.webhook.ignored', { reason: transition.reason });
      return {
        status: transition.job.status,
        processed: false,
        reason: transition.reason,
      };
    }
    if (transition.kind === 'failed') {
      return { status: transition.job.status, processed: true };
    }

    return this.resumeProcessing(transition.attempt.id);
  }

  /** Resume a SUCCEEDED provider attempt exclusively from persisted state. */
  async resumeProcessing(
    attemptId: string
  ): Promise<{ status: string; processed: boolean; reason?: string }> {
    let claim = await this.lifecycle.claimProcessing(attemptId);
    if (!claim) {
      const attempt = await new CollectionJobAttemptRepository().findById(attemptId);
      const attemptJob = attempt
        ? await this.jobRepo.findById(attempt.collection_job_id)
        : null;
      return {
        status: attemptJob?.status ?? 'processing',
        processed: false,
        reason: 'processing_not_eligible_or_already_claimed',
      };
    }

    return this.resumeProcessingClaim(claim);
  }

  async resumeProcessingClaim(
    initialClaim: ProcessingClaim
  ): Promise<{ status: string; processed: boolean; reason?: string }> {
    let claim = initialClaim;
    const log = createJobLogger(claim.job.id, {
      attemptId: claim.attempt.id,
      provider: claim.attempt.provider,
      providerRunId: claim.attempt.provider_run_id,
    });
    try {
      if (!claim.attempt.provider_metadata?.rawIngestion) {
        if (!claim.attempt.provider_run_id) {
          throw new DurableProcessingError(
            'Processing attempt has no provider_run_id',
            'provider_run_id_missing',
            'provider_results',
            false
          );
        }
        log.info('job.processing.fetch_results');
        const results = await this.collector.fetchResults(claim.attempt.provider_run_id);
        if (results.status !== 'completed') {
          throw new DurableProcessingError(
            `Provider results are not completed (status=${results.status})`,
            'provider_results_not_completed',
            'provider_results',
            true
          );
        }
        const rawSummary = await this.rawIngestion.ingestRawItems(
          claim.job.id,
          claim.attempt.id,
          claim.job.source_id,
          results.items
        );
        if (rawSummary.totalFailed > 0) {
          throw new DurableProcessingError(
            `Failed to persist ${rawSummary.totalFailed} of ${rawSummary.totalReceived} RAW items`,
            'raw_persistence_partial_failure',
            'raw_persistence',
            true
          );
        }
        claim = await this.lifecycle.recordRawPersistence(
          claim,
          { ...rawSummary },
          results.metadata ?? {}
        );
      }

      const result = await this.durableProcessing.processClaim(claim);
      log.info('job.processing.finished', {
        status: result.status,
        retryScheduled: result.retryScheduled,
        resultSummary: result.resultSummary,
      });
      return { status: result.status, processed: true };
    } catch (error) {
      const processingError = normalizeProcessingError(error, 'provider_results');
      log.error('job.processing.retryable_failure', {
        stage: processingError.stage,
        code: processingError.code,
        retryable: processingError.retryable,
        error: processingError.message,
      });
      const retry = await this.lifecycle.scheduleProcessingRetry(claim, processingError);
      return {
        status: retry.job.status,
        processed: true,
        reason: retry.retryScheduled ? 'processing_retry_scheduled' : 'processing_failed',
      };
    }
  }
}
