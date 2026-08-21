/**
 * ApifyCollector — CollectorProvider implementation using the Apify platform.
 *
 * Wraps the apify-client SDK. The rest of the system never imports apify-client directly.
 * Credentials come exclusively from environment variables.
 */
import { ApifyClient } from 'apify-client';
import { logger } from '../../lib/logger';
import type {
  CollectorProvider,
  CollectionRequest,
  CollectionResult,
  CollectionStatus,
  StartRunResult,
} from '../types';
import { ProviderError, normalizeDispatchError } from '../../domain/provider-errors';

// Map Apify run statuses to our generic status
const STATUS_MAP: Record<string, CollectionStatus> = {
  'READY': 'pending',
  'RUNNING': 'running',
  'SUCCEEDED': 'completed',
  'FAILED': 'failed',
  'TIMED-OUT': 'timed_out',
  'ABORTED': 'aborted',
  'ABORTING': 'aborted',
};

/**
 * Default Apify actor IDs per source type.
 * Can be overridden via source config.
 */
const DEFAULT_ACTORS: Record<string, string> = {
  instagram: 'apify/instagram-scraper',
};

/**
 * Maps our generic jobType to Apify's resultsType.
 */
const JOB_TYPE_TO_RESULTS_TYPE: Record<string, string> = {
  posts: 'posts',
  profile: 'details',
  comments: 'comments',
  full: 'posts',  // 'full' collects posts with parent data
};

export interface ApifyCollectorOptions {
  /** Apify API token. If not provided, reads from APIFY_API_TOKEN env var. */
  apiToken?: string;

  /** Override the default actor ID for a source type. */
  actorOverrides?: Record<string, string>;

  /** Max time to wait for a run to complete (ms). Default: 5 minutes. */
  maxWaitMs?: number;

  /** Polling interval when waiting for completion (ms). Default: 5 seconds. */
  pollIntervalMs?: number;

  /** Public base URL used to build the webhook callback URL. If not provided, reads from APP_BASE_URL env var. */
  appBaseUrl?: string;

  /** Secret injected into the webhook callback headers. If not provided, reads from APIFY_WEBHOOK_SECRET env var. */
  webhookSecret?: string;
}

/** Run-terminal event types we ask Apify to notify us about. */
const WEBHOOK_EVENT_TYPES = [
  'ACTOR.RUN.SUCCEEDED',
  'ACTOR.RUN.FAILED',
  'ACTOR.RUN.ABORTED',
  'ACTOR.RUN.TIMED_OUT',
] as const;

export class ApifyCollector implements CollectorProvider {
  readonly provider = 'apify' as const;
  private client: ApifyClient;
  private actorOverrides: Record<string, string>;
  private maxWaitMs: number;
  private pollIntervalMs: number;
  private appBaseUrl?: string;
  private webhookSecret?: string;

  constructor(options: ApifyCollectorOptions = {}) {
    const token = options.apiToken ?? process.env.APIFY_API_TOKEN;
    if (!token) {
      throw new Error('Apify API token not provided. Set APIFY_API_TOKEN or pass apiToken option.');
    }

    this.client = new ApifyClient({ token });
    this.actorOverrides = options.actorOverrides ?? {};
    this.maxWaitMs = options.maxWaitMs ?? 5 * 60 * 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.appBaseUrl = options.appBaseUrl ?? process.env.APP_BASE_URL;
    this.webhookSecret = options.webhookSecret ?? process.env.APIFY_WEBHOOK_SECRET;
  }

  /**
   * Resolve the Apify actor ID for a given source type.
   */
  private getActorId(sourceType: string): string {
    const actorId = this.actorOverrides[sourceType] ?? DEFAULT_ACTORS[sourceType];
    if (!actorId) {
      throw new Error(`No Apify actor configured for source type: ${sourceType}`);
    }
    return actorId;
  }

  /**
   * Build Apify actor input from our generic CollectionRequest.
   */
  private buildInput(request: CollectionRequest): Record<string, unknown> {
    const resultsType = JOB_TYPE_TO_RESULTS_TYPE[request.jobType] ?? 'posts';
    const identifier = request.targetIdentifier.replace(/^@/, '');
    const directUrl = `https://www.instagram.com/${identifier}/`;

    return {
      directUrls: [directUrl],
      resultsType,
      resultsLimit: request.params?.resultsLimit ?? 50,
      addParentData: request.jobType === 'full' || request.jobType === 'posts',
      ...this.extractPassthroughParams(request.params),
    };
  }

  /**
   * Extract provider-specific params, excluding our known generic params.
   */
  private extractPassthroughParams(params?: Record<string, unknown>): Record<string, unknown> {
    if (!params) return {};
    const { resultsLimit, ...rest } = params;
    return rest;
  }

  /**
   * Build the ad-hoc webhook definition so Apify calls us back on run completion.
   * Required for the async startRun flow — without it, dispatched jobs never leave 'dispatched'.
   */
  private buildWebhooks(attemptId?: string) {
    if (!this.appBaseUrl || !this.webhookSecret) {
      throw new Error(
        'Cannot dispatch an async Apify run without webhook configuration. Set APP_BASE_URL and APIFY_WEBHOOK_SECRET (or pass appBaseUrl/webhookSecret options).'
      );
    }

    return [
      {
        eventTypes: WEBHOOK_EVENT_TYPES,
        requestUrl: `${this.appBaseUrl.replace(/\/$/, '')}/api/webhooks/apify`,
        headersTemplate: JSON.stringify({ 'x-webhook-secret': this.webhookSecret }),
        ...(attemptId ? { idempotencyKey: attemptId } : {}),
      },
    ];
  }

  async startRun(request: CollectionRequest): Promise<StartRunResult> {
    let actorId: string;
    let input: Record<string, unknown>;
    let webhooks: ReturnType<ApifyCollector['buildWebhooks']>;

    try {
      actorId = this.getActorId(request.sourceType);
      input = this.buildInput(request);
      webhooks = this.buildWebhooks(request.attemptId);
    } catch (error) {
      throw new ProviderError(error instanceof Error ? error.message : String(error), {
        code: 'dispatch_configuration_invalid',
        retryable: false,
        stage: 'dispatch',
        dispatchOutcome: 'not_created',
        cause: error,
      });
    }

    logger.info('apify.run.starting', {
      provider: this.provider,
      source: request.sourceType,
      target: request.targetIdentifier,
      actorId,
    });

    let run;
    try {
      run = await this.client.actor(actorId).call(input, {
        waitSecs: 0,  // Don't wait — return immediately
        webhooks,
      });
    } catch (error) {
      throw normalizeDispatchError(error);
    }

    if (!run?.id) {
      throw new ProviderError('Provider accepted dispatch but returned no run ID', {
        code: 'dispatch_response_missing_run_id',
        retryable: false,
        stage: 'dispatch',
        dispatchOutcome: 'created',
      });
    }

    logger.info('apify.run.started', {
      provider: this.provider,
      providerRunId: run.id,
      target: request.targetIdentifier,
    });

    return {
      provider: this.provider,
      providerRunId: run.id,
    };
  }

  async getStatus(providerRunId: string): Promise<CollectionStatus> {
    const run = await this.client.run(providerRunId).get();
    if (!run) {
      throw new Error(`Apify run not found: ${providerRunId}`);
    }

    const status = STATUS_MAP[run.status] ?? 'running';
    return status;
  }

  async fetchResults(providerRunId: string): Promise<CollectionResult> {
    const run = await this.client.run(providerRunId).get();
    if (!run) {
      throw new Error(`Apify run not found: ${providerRunId}`);
    }

    const status = STATUS_MAP[run.status] ?? 'failed';

    if (status !== 'completed') {
      return {
        provider: this.provider,
        providerRunId,
        status,
        items: [],
        itemCount: 0,
        errorMessage: `Run ended with status: ${run.status}`,
        metadata: {
          apifyStatus: run.status,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        },
      };
    }

    const datasetId = run.defaultDatasetId;
    const { items } = await this.client.dataset(datasetId).listItems();

    logger.info('apify.results.fetched', {
      provider: this.provider,
      providerRunId,
      itemCount: items.length,
    });

    return {
      provider: this.provider,
      providerRunId,
      status: 'completed',
      items,
      itemCount: items.length,
      metadata: {
        datasetId,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        stats: run.stats,
      },
    };
  }

  async collect(request: CollectionRequest): Promise<CollectionResult> {
    const actorId = this.getActorId(request.sourceType);
    const input = this.buildInput(request);

    logger.info('apify.collect.starting', {
      provider: this.provider,
      source: request.sourceType,
      target: request.targetIdentifier,
      actorId,
    });

    // Use call() which waits for completion
    const timeoutSecs = Math.ceil(this.maxWaitMs / 1000);
    const run = await this.client.actor(actorId).call(input, {
      waitSecs: timeoutSecs,
    });

    const status = STATUS_MAP[run.status] ?? 'failed';

    if (status !== 'completed') {
      logger.error('apify.collect.failed', {
        provider: this.provider,
        providerRunId: run.id,
        apifyStatus: run.status,
        target: request.targetIdentifier,
      });

      return {
        provider: this.provider,
        providerRunId: run.id,
        status,
        items: [],
        itemCount: 0,
        errorMessage: `Run ended with status: ${run.status}`,
      };
    }

    // Fetch dataset items
    const datasetId = run.defaultDatasetId;
    const { items } = await this.client.dataset(datasetId).listItems();

    logger.info('apify.collect.completed', {
      provider: this.provider,
      providerRunId: run.id,
      itemCount: items.length,
      target: request.targetIdentifier,
    });

    return {
      provider: this.provider,
      providerRunId: run.id,
      status: 'completed',
      items,
      itemCount: items.length,
      metadata: {
        datasetId,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        stats: run.stats,
      },
    };
  }
}
