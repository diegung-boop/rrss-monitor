import {
  CollectionJobRepository,
  type CollectionJobRecord,
} from '../repositories/collection-job.repository';
import type { CollectorProvider } from '../collectors/types';
import { RawIngestionService } from './raw-ingestion.service';
import { NormalizedIngestionService } from './normalized-ingestion.service';
import { JobLifecycleService } from './job-lifecycle.service';
import { normalizeDispatchError } from '../domain/provider-errors';
import { createJobLogger } from '../lib/logger';

export class JobOrchestratorService {
  private readonly lifecycle: JobLifecycleService;

  constructor(
    private readonly collector: CollectorProvider,
    private readonly jobRepo = new CollectionJobRepository(),
    private readonly rawIngestion = new RawIngestionService(),
    private readonly normalizedIngestion = new NormalizedIngestionService(),
    lifecycle?: JobLifecycleService
  ) {
    this.lifecycle = lifecycle ?? new JobLifecycleService(jobRepo);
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

    try {
      const runResult = await this.collector.startRun({
        sourceType: 'instagram',
        targetIdentifier: claim.job.target_identifier || '',
        jobType: claim.job.job_type,
        params: claim.job.input_params,
        attemptId: claim.attempt.id,
      });

      const dispatchedJob = await this.lifecycle.markDispatched(
        claim,
        runResult.providerRunId,
        { providerResponseProvider: runResult.provider }
      );
      log.info('job.dispatch.success', {
        attemptId: claim.attempt.id,
        attemptNumber: claim.attempt.attempt_number,
        providerRunId: runResult.providerRunId,
      });
      return dispatchedJob;
    } catch (error) {
      const providerError = normalizeDispatchError(error);
      log.error('job.dispatch.failed', {
        attemptId: claim.attempt.id,
        error: providerError.message,
        errorCode: providerError.code,
        dispatchOutcome: providerError.dispatchOutcome,
      });
      return this.lifecycle.handleDispatchError(claim, providerError);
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

    try {
      log.info('job.processing.start_ingestion');
      const results = await this.collector.fetchResults(providerRunId);
      const rawSummary = await this.rawIngestion.ingestRawItems(
        transition.job.id,
        transition.job.source_id,
        results.items
      );

      const rawPayloadsForIngestion = results.items.map((item) => {
        let contentType = 'unknown';
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          if ('biography' in record) contentType = 'profile';
          else if ('shortCode' in record || 'caption' in record) contentType = 'post';
          else if ('text' in record) contentType = 'comment';
        }
        return { contentType, payload: item };
      });

      const normalizedSummary = await this.normalizedIngestion.ingestJobPayloads(
        transition.job.id,
        transition.job.source_id,
        rawPayloadsForIngestion
      );
      const resultSummary = {
        rawReceived: rawSummary.totalReceived,
        rawCreated: rawSummary.totalCreated,
        rawSkipped: rawSummary.totalSkipped,
        rawFailed: rawSummary.totalFailed,
        actorsProcessed: normalizedSummary.actorsProcessed,
        contentsProcessed: normalizedSummary.contentsProcessed,
        interactionsProcessed: normalizedSummary.interactionsProcessed,
      };
      const finalJob = await this.lifecycle.completeProcessing(
        transition.attempt.id,
        resultSummary
      );
      log.info('job.processing.completed', { summary: finalJob.result_summary });
      return { status: finalJob.status, processed: true };
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      log.error('job.processing.failed', { error: normalizedError.message });
      const finalJob = await this.lifecycle.failProcessing(
        transition.attempt.id,
        normalizedError
      );
      return { status: finalJob.status, processed: true };
    }
  }
}
