import { getClient } from '../lib/db';
import { CollectionJobRepository, CollectionJobRecord } from '../repositories/collection-job.repository';
import { CollectorProvider } from '../collectors/types';
import { RawIngestionService } from './raw-ingestion.service';
import { NormalizedIngestionService } from './normalized-ingestion.service';
import { createJobLogger } from '../lib/logger';

export class JobOrchestratorService {
  private jobRepo: CollectionJobRepository;
  private collector: CollectorProvider;
  private rawIngestion: RawIngestionService;
  private normalizedIngestion: NormalizedIngestionService;

  constructor(
    collector: CollectorProvider,
    jobRepo = new CollectionJobRepository(),
    rawIngestion = new RawIngestionService(),
    normalizedIngestion = new NormalizedIngestionService()
  ) {
    this.collector = collector;
    this.jobRepo = jobRepo;
    this.rawIngestion = rawIngestion;
    this.normalizedIngestion = normalizedIngestion;
  }

  /**
   * Dispatch a pending job to the collector provider.
   */
  async dispatchJob(jobId: string): Promise<CollectionJobRecord> {
    const log = createJobLogger(jobId);
    log.info('job.dispatch.start');

    const job = await this.jobRepo.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    if (job.status !== 'pending') {
      log.warn('job.dispatch.invalid_status', { currentStatus: job.status });
      return job;
    }

    try {
      // Trigger execution via collector provider
      const runResult = await this.collector.startRun({
        sourceType: 'instagram',
        targetIdentifier: job.target_identifier || '',
        jobType: job.job_type,
        params: job.input_params,
        jobId: job.id,
      });

      // Update state to dispatched
      const updatedJob = await this.jobRepo.update(jobId, {
        status: 'dispatched',
        provider: this.collector.provider,
        provider_run_id: runResult.providerRunId,
        started_at: new Date(),
        error_message: null,
      });

      log.info('job.dispatch.success', { providerRunId: runResult.providerRunId });
      return updatedJob;
    } catch (err: any) {
      log.error('job.dispatch.failed', { error: err.message });
      return this.handleJobError(job, err);
    }
  }

  /**
   * Process webhook from collector indicating run completion.
   * Locked with SELECT FOR UPDATE to prevent race conditions on duplicate deliveries.
   */
  async processWebhook(
    providerRunId: string,
    providerStatus: 'SUCCEEDED' | 'FAILED' | 'TIMED-OUT' | 'ABORTED' | string,
    errorMsg?: string
  ): Promise<{ status: string; processed: boolean }> {
    const provider = this.collector.provider;
    
    // Find job by provider reference
    const job = await this.jobRepo.findByProviderRunId(provider, providerRunId);
    if (!job) {
      throw new Error(`No job found for provider ${provider} and runId ${providerRunId}`);
    }

    const log = createJobLogger(job.id, { provider, providerRunId });
    log.info('job.webhook.received', { providerStatus });

    const client = await getClient();
    let lockedJob: CollectionJobRecord | null = null;

    try {
      await client.query('BEGIN');
      
      // Acquire row-level lock
      lockedJob = await this.jobRepo.lockForUpdate(client, job.id);
      if (!lockedJob) {
        throw new Error(`Failed to lock job: ${job.id}`);
      }

      // Check idempotency: If already processing or completed, abort duplicate processing
      if (
        lockedJob.status === 'processing' ||
        lockedJob.status === 'completed' ||
        lockedJob.status === 'failed'
      ) {
        log.warn('job.webhook.ignored_duplicate', { currentStatus: lockedJob.status });
        await client.query('COMMIT');
        return { status: lockedJob.status, processed: false };
      }

      // If collector failed
      if (providerStatus !== 'SUCCEEDED') {
        await client.query('COMMIT'); // Commit lock before handling error (which may trigger retry/update)
        const updated = await this.handleJobError(
          lockedJob,
          new Error(errorMsg || `Collector run failed with status: ${providerStatus}`),
          providerStatus === 'TIMED-OUT' ? 'timeout' : 'provider_failure'
        );
        return { status: updated.status, processed: true };
      }

      // Success flow: Transition immediately to 'processing' to prevent concurrent webhook deliveries
      await client.query(
        `UPDATE collection_jobs SET status = 'processing', error_message = NULL WHERE id = $1`,
        [lockedJob.id]
      );
      await client.query('COMMIT');
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      log.error('job.webhook.lock_failed', { error: err.message });
      throw err;
    } finally {
      client.release();
    }

    // Now, outside of database lock, proceed with full data ingestion (raw + normalized)
    try {
      log.info('job.processing.start_ingestion');

      // 1. Fetch results from provider dataset
      const results = await this.collector.fetchResults(providerRunId);

      // 2. Ingest raw items
      const rawSummary = await this.rawIngestion.ingestRawItems(
        lockedJob.id,
        lockedJob.source_id,
        results.items
      );

      // 3. Ingest normalized items
      const rawPayloadsForIngestion = results.items.map(item => {
        // Mock the structure returned from repository select queries in ingestion
        let externalId: string | null = null;
        let contentType = 'unknown';
        if (item && typeof item === 'object') {
          const rec = item as Record<string, any>;
          if ('id' in rec) externalId = rec.id;
          else if ('shortCode' in rec) externalId = rec.shortCode;

          if ('biography' in rec) contentType = 'profile';
          else if ('shortCode' in rec || 'caption' in rec) contentType = 'post';
          else if ('text' in rec) contentType = 'comment';
        }
        return {
          contentType,
          payload: item,
        };
      });

      const normalizedSummary = await this.normalizedIngestion.ingestJobPayloads(
        lockedJob.id,
        lockedJob.source_id,
        rawPayloadsForIngestion
      );

      // 4. Update job to completed
      const finalJob = await this.jobRepo.update(lockedJob.id, {
        status: 'completed',
        completed_at: new Date(),
        result_summary: {
          rawReceived: rawSummary.totalReceived,
          rawCreated: rawSummary.totalCreated,
          rawSkipped: rawSummary.totalSkipped,
          rawFailed: rawSummary.totalFailed,
          actorsProcessed: normalizedSummary.actorsProcessed,
          contentsProcessed: normalizedSummary.contentsProcessed,
          interactionsProcessed: normalizedSummary.interactionsProcessed,
        },
      });

      log.info('job.processing.completed', { summary: finalJob.result_summary });
      return { status: 'completed', processed: true };
    } catch (err: any) {
      log.error('job.processing.failed', { error: err.message });
      const finalJob = await this.jobRepo.update(lockedJob.id, {
        status: 'failed',
        completed_at: new Date(),
        error_message: `Ingestion failed: ${err.message}`,
      });
      return { status: 'failed', processed: true };
    }
  }

  /**
   * Decide if an error is retryable (timeout, rate limit 429, or 5xx server issues).
   */
  private isRetryable(errorType: string, message: string): boolean {
    const msg = message.toLowerCase();
    return (
      errorType === 'timeout' ||
      msg.includes('timeout') ||
      msg.includes('rate limit') ||
      msg.includes('429') ||
      msg.includes('500') ||
      msg.includes('502') ||
      msg.includes('503') ||
      msg.includes('504')
    );
  }

  /**
   * Handle errors during dispatch or webhook failure.
   * Increments retry count and sets back to pending if retryable, otherwise sets to failed.
   */
  private async handleJobError(
    job: CollectionJobRecord,
    error: Error,
    errorType = 'unknown'
  ): Promise<CollectionJobRecord> {
    const log = createJobLogger(job.id);
    const retryable = this.isRetryable(errorType, error.message);

    if (retryable && job.retry_count < job.max_retries) {
      const nextRetry = job.retry_count + 1;
      log.warn('job.retry.scheduled', { attempt: nextRetry, max: job.max_retries });

      return this.jobRepo.update(job.id, {
        status: 'pending',
        retry_count: nextRetry,
        error_message: `Attempt ${job.retry_count} failed: ${error.message}`,
      });
    }

    // Fatal or exhausted retries
    log.error('job.run.terminated_failed', {
      error: error.message,
      retryCount: job.retry_count,
      maxRetries: job.max_retries,
    });

    return this.jobRepo.update(job.id, {
      status: 'failed',
      completed_at: new Date(),
      error_message: error.message,
    });
  }
}
