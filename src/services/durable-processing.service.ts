import type { ProcessingClaim } from './job-lifecycle.service';
import { JobLifecycleService } from './job-lifecycle.service';
import {
  RawPayloadRepository,
  type RawPayloadRecord,
} from '../repositories/raw-payload.repository';
import { NormalizedIngestionService } from './normalized-ingestion.service';
import {
  DurableProcessingError,
  normalizeProcessingError,
} from '../domain/raw-processing';
import { createJobLogger } from '../lib/logger';

interface PersistedRawFailure {
  rawId: string;
  dedupeKey: string;
  contentType: string;
  stage: string;
  code: string;
  retryable: boolean;
  message: string;
}

export interface DurableProcessingResult {
  status: string;
  retryScheduled: boolean;
  resultSummary: Record<string, unknown> | null;
}

export class DurableProcessingService {
  constructor(
    private readonly lifecycle: JobLifecycleService,
    private readonly rawRepo = new RawPayloadRepository(),
    private readonly normalizedIngestion = new NormalizedIngestionService()
  ) {}

  async processClaim(claim: ProcessingClaim): Promise<DurableProcessingResult> {
    const log = createJobLogger(claim.job.id, { attemptId: claim.attempt.id });
    let raws = await this.rawRepo.findByAttemptId(claim.attempt.id);

    if (raws.length === 0 && claim.job.job_type === 'profile') {
      const error = new DurableProcessingError(
        'Profile collection returned no RAW items',
        'profile_result_empty',
        'contract',
        true
      );
      const job = await this.lifecycle.failProfileContract(claim, error);
      return { status: job.status, retryScheduled: job.status === 'pending', resultSummary: null };
    }

    let snapshotsProcessed = 0;
    const currentFailures: PersistedRawFailure[] = [];
    for (const raw of raws) {
      if (raw.is_processed) continue;
      const started = await this.rawRepo.beginProcessing(raw.id, claim.attempt.id);
      if (!started) continue;
      try {
        const result = await this.normalizedIngestion.ingestRawPayload(
          claim.job.id,
          claim.job.source_id,
          { contentType: raw.content_type, payload: raw.payload }
        );
        snapshotsProcessed += result.snapshotsProcessed;
        await this.rawRepo.markProcessed(raw.id, claim.attempt.id);
      } catch (error) {
        const failure = normalizeProcessingError(error, 'normalization');
        const persisted: PersistedRawFailure = {
          rawId: raw.id,
          dedupeKey: raw.dedupe_key,
          contentType: raw.content_type,
          stage: failure.stage,
          code: failure.code,
          retryable: failure.retryable,
          message: failure.message,
        };
        await this.rawRepo.markFailed(raw.id, claim.attempt.id, JSON.stringify(persisted));
        currentFailures.push(persisted);
        log.error('job.processing.raw_failed', { ...persisted });
      }
    }

    raws = await this.rawRepo.findByAttemptId(claim.attempt.id);
    const failures = raws
      .filter((raw) => !raw.is_processed)
      .map((raw) => this.parseFailure(raw))
      .slice(0, 100);
    const successful = raws.filter((raw) => raw.is_processed);
    const resultSummary = this.buildSummary(claim, raws, successful, failures, snapshotsProcessed);

    if (failures.length === 0) {
      const job = await this.lifecycle.finishDurableProcessing(
        claim,
        'completed',
        resultSummary
      );
      return { status: job.status, retryScheduled: false, resultSummary };
    }

    const firstRetryable = failures.find((failure) => failure.retryable);
    const terminalOutcome = successful.length > 0 ? 'partial' : 'failed';
    if (firstRetryable) {
      const retry = await this.lifecycle.scheduleProcessingRetry(
        claim,
        new DurableProcessingError(
          firstRetryable.message,
          firstRetryable.code,
          firstRetryable.stage as DurableProcessingError['stage'],
          true
        ),
        { outcome: terminalOutcome, resultSummary }
      );
      return {
        status: retry.job.status,
        retryScheduled: retry.retryScheduled,
        resultSummary: retry.retryScheduled ? null : resultSummary,
      };
    }

    const first = currentFailures[0] ?? failures[0];
    const error = new DurableProcessingError(
      first.message,
      first.code,
      first.stage as DurableProcessingError['stage'],
      false
    );
    const job = await this.lifecycle.finishDurableProcessing(
      claim,
      terminalOutcome,
      resultSummary,
      error
    );
    return { status: job.status, retryScheduled: false, resultSummary };
  }

  private parseFailure(raw: RawPayloadRecord): PersistedRawFailure {
    try {
      const parsed = JSON.parse(raw.processing_error || '{}') as Partial<PersistedRawFailure>;
      if (parsed.code && parsed.stage && typeof parsed.retryable === 'boolean') {
        return {
          rawId: raw.id,
          dedupeKey: raw.dedupe_key,
          contentType: raw.content_type,
          stage: parsed.stage,
          code: parsed.code,
          retryable: parsed.retryable,
          message: parsed.message || raw.processing_error || 'RAW processing failed',
        };
      }
    } catch {
      // Legacy/plain errors are conservatively retryable.
    }
    return {
      rawId: raw.id,
      dedupeKey: raw.dedupe_key,
      contentType: raw.content_type,
      stage: 'normalization_persistence',
      code: 'raw_processing_failed',
      retryable: true,
      message: raw.processing_error || 'RAW processing did not finish',
    };
  }

  private buildSummary(
    claim: ProcessingClaim,
    raws: RawPayloadRecord[],
    successful: RawPayloadRecord[],
    failures: PersistedRawFailure[],
    snapshotsProcessed: number
  ): Record<string, unknown> {
    const ingestion = claim.attempt.provider_metadata?.rawIngestion ?? {};
    const count = (key: string, fallback: number): number => {
      const value = ingestion[key];
      return typeof value === 'number' ? value : fallback;
    };
    const rawReceived = count('totalReceived', raws.length);
    const rawCreated = Math.max(count('totalCreated', raws.length), raws.length);
    const rawFailed = count('totalFailed', 0);
    const rawSkipped = Math.max(rawReceived - rawCreated - rawFailed, 0);
    return {
      schemaVersion: 2,
      // Legacy-compatible keys retained for APIs/UI written before M7-C.
      rawReceived,
      rawCreated,
      rawSkipped,
      rawFailed,
      actorsProcessed: successful.filter((raw) => raw.content_type === 'profile').length,
      contentsProcessed: successful.filter((raw) => raw.content_type === 'post').length,
      interactionsProcessed: successful.filter((raw) => raw.content_type === 'comment').length,
      // Durable processing detail.
      rawProcessed: successful.length,
      rawProcessingFailed: failures.length,
      processingRetries: claim.attempt.processing_retry_count,
      snapshotsProcessed,
      errors: failures,
    };
  }
}
