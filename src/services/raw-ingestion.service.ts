import { RawPayloadRepository, RawPayloadInput } from '../repositories/raw-payload.repository';
import { detectApifyItemType } from '../connectors/instagram/schemas';
import { logger } from '../lib/logger';
import { rawDedupeKey } from '../domain/raw-processing';

export interface IngestionResult {
  jobId: string;
  attemptId: string;
  sourceId: string;
  totalReceived: number;
  totalCreated: number;
  totalSkipped: number; // Duplicates in the same job
  totalFailed: number;
  errors: { externalId: string | null; error: string }[];
}

export class RawIngestionService {
  private repository: RawPayloadRepository;

  constructor(repository: RawPayloadRepository = new RawPayloadRepository()) {
    this.repository = repository;
  }

  /**
   * Process and ingest raw items collected from a provider.
   *
   * @param jobId The collection job ID
   * @param sourceId The source ID (e.g., source representing Instagram)
   * @param items Raw payloads returned by the collector provider
   */
  async ingestRawItems(
    jobId: string,
    attemptId: string,
    sourceId: string,
    items: unknown[]
  ): Promise<IngestionResult> {
    logger.info('raw_ingestion.start', { jobId, attemptId, sourceId, itemCount: items.length });

    const inputs: RawPayloadInput[] = items.map((item): RawPayloadInput => {
      if (typeof item !== 'object' || item === null) {
        const payload = { raw: item };
        return {
          collectionJobId: jobId,
          collectionJobAttemptId: attemptId,
          sourceId,
          externalId: null,
          dedupeKey: rawDedupeKey(null, payload),
          contentType: 'unknown' as const,
          payload,
        };
      }

      const record = item as Record<string, any>;
      
      // Detect the content type (profile, post, comment) using schemas heuristic
      const contentType = detectApifyItemType(record);

      // Determine external ID based on type
      let externalId: string | null = null;
      if ('id' in record && typeof record.id === 'string') {
        externalId = record.id;
      } else if ('shortCode' in record && typeof record.shortCode === 'string') {
        externalId = record.shortCode;
      }

      return {
        collectionJobId: jobId,
        collectionJobAttemptId: attemptId,
        sourceId,
        externalId,
        dedupeKey: rawDedupeKey(externalId, record),
        contentType,
        payload: record,
      };
    });

    const summary = await this.repository.saveBatch(inputs);

    logger.info('raw_ingestion.complete', {
      jobId,
      attemptId,
      sourceId,
      received: items.length,
      created: summary.insertedCount,
      skipped: summary.skippedCount,
      failed: summary.failedCount,
    });

    return {
      jobId,
      attemptId,
      sourceId,
      totalReceived: items.length,
      totalCreated: summary.insertedCount,
      totalSkipped: summary.skippedCount,
      totalFailed: summary.failedCount,
      errors: summary.errors,
    };
  }
}
