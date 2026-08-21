import { RawPayloadRepository, RawPayloadInput } from '../repositories/raw-payload.repository';
import { detectApifyItemType } from '../connectors/instagram/schemas';
import { logger } from '../lib/logger';

export interface IngestionResult {
  jobId: string;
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
    sourceId: string,
    items: unknown[]
  ): Promise<IngestionResult> {
    logger.info('raw_ingestion.start', { jobId, sourceId, itemCount: items.length });

    const inputs: RawPayloadInput[] = items.map((item) => {
      if (typeof item !== 'object' || item === null) {
        return {
          collectionJobId: jobId,
          sourceId,
          externalId: null,
          contentType: 'unknown' as const,
          payload: { raw: item },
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
        sourceId,
        externalId,
        contentType,
        payload: record,
      };
    });

    const summary = await this.repository.saveBatch(inputs);

    logger.info('raw_ingestion.complete', {
      jobId,
      sourceId,
      received: items.length,
      created: summary.insertedCount,
      skipped: summary.skippedCount,
      failed: summary.failedCount,
    });

    return {
      jobId,
      sourceId,
      totalReceived: items.length,
      totalCreated: summary.insertedCount,
      totalSkipped: summary.skippedCount,
      totalFailed: summary.failedCount,
      errors: summary.errors,
    };
  }
}
