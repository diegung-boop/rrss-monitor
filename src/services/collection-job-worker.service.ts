import { randomUUID } from 'node:crypto';
import type { CollectorProvider, CollectionStatus } from '../collectors/types';
import { logger } from '../lib/logger';
import { CollectionJobWorkerRepository } from '../repositories/collection-job-worker.repository';
import type { DispatchClaim, ProcessingClaim, ProviderReconciliationClaim } from './job-lifecycle.service';
import { JobLifecycleService } from './job-lifecycle.service';
import { JobOrchestratorService } from './job-orchestrator.service';

export interface CollectionJobWorkerOptions {
  batchSize?: number;
  maxRunMs?: number;
  reconcileGraceMs?: number;
  now?: () => Date;
  /** Optional shard scope. Production omits it to process all tenants. */
  workspaceIds?: string[];
}

export interface WorkerRunMetrics {
  runId: string;
  provider: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  dispatch: {
    recovered: number;
    quarantinedAmbiguous: number;
    pendingClaimed: number;
    dispatched: number;
    retryScheduled: number;
    failed: number;
    errors: number;
  };
  reconciliation: {
    claimed: number;
    pending: number;
    running: number;
    completed: number;
    failed: number;
    errors: number;
  };
  processing: {
    claimed: number;
    completed: number;
    partial: number;
    failed: number;
    retryScheduled: number;
    errors: number;
  };
  stoppedForTimeBudget: boolean;
  backlog: Awaited<ReturnType<CollectionJobWorkerRepository['getBacklogMetrics']>>;
}

/** One bounded, overlap-safe worker invocation backed entirely by Postgres. */
export class CollectionJobWorkerService {
  private readonly batchSize: number;
  private readonly maxRunMs: number;
  private readonly reconcileGraceMs: number;
  private readonly now: () => Date;
  private readonly workspaceIds?: string[];

  constructor(
    private readonly collector: CollectorProvider,
    private readonly lifecycle: JobLifecycleService,
    private readonly orchestrator: JobOrchestratorService,
    private readonly workerRepo = new CollectionJobWorkerRepository(),
    options: CollectionJobWorkerOptions = {}
  ) {
    this.batchSize = options.batchSize ?? 3;
    this.maxRunMs = options.maxRunMs ?? 45_000;
    this.reconcileGraceMs = options.reconcileGraceMs ?? 2 * 60_000;
    this.now = options.now ?? (() => new Date());
    this.workspaceIds = options.workspaceIds;
  }

  async runOnce(): Promise<WorkerRunMetrics> {
    const runId = randomUUID();
    const started = this.now();
    const metrics = this.emptyMetrics(runId, started);
    logger.info('collection_worker.run_started', {
      workerRunId: runId,
      provider: this.collector.provider,
      batchSize: this.batchSize,
      maxRunMs: this.maxRunMs,
    });

    const recovery = await this.lifecycle.recoverExpiredDispatching(
      this.collector.provider,
      this.batchSize,
      `worker:${runId}:dispatch-recovery`,
      this.workspaceIds
    );
    metrics.dispatch.recovered = recovery.claims.length;
    metrics.dispatch.quarantinedAmbiguous = recovery.quarantined;
    await this.executeDispatchClaims(recovery.claims, metrics, started);

    if (!this.timeBudgetReached(started, metrics)) {
      const pending = await this.lifecycle.claimDispatchBatch(
        this.collector.provider,
        this.batchSize,
        `worker:${runId}:pending`,
        this.workspaceIds
      );
      metrics.dispatch.pendingClaimed = pending.length;
      await this.executeDispatchClaims(pending, metrics, started);
    }

    if (!this.timeBudgetReached(started, metrics)) {
      const reconciliation = await this.lifecycle.claimProviderReconciliationBatch(
        this.collector.provider,
        this.batchSize,
        `worker:${runId}:reconciliation`,
        this.workspaceIds
      );
      metrics.reconciliation.claimed = reconciliation.length;
      await this.executeReconciliationClaims(reconciliation, metrics, started);
    }

    if (!this.timeBudgetReached(started, metrics)) {
      const processing = await this.lifecycle.claimProcessingBatch(
        this.collector.provider,
        this.batchSize,
        `worker:${runId}:processing`,
        this.workspaceIds
      );
      metrics.processing.claimed = processing.length;
      await this.executeProcessingClaims(processing, metrics, started);
    }

    const finished = this.now();
    metrics.finishedAt = finished.toISOString();
    metrics.durationMs = Math.max(0, finished.getTime() - started.getTime());
    metrics.backlog = await this.workerRepo.getBacklogMetrics(
      this.collector.provider,
      new Date(finished.getTime() - this.reconcileGraceMs),
      this.workspaceIds
    );
    logger.info('collection_worker.run_completed', { ...metrics });
    return metrics;
  }

  private async executeDispatchClaims(
    claims: DispatchClaim[],
    metrics: WorkerRunMetrics,
    started: Date
  ): Promise<void> {
    for (const claim of claims) {
      if (this.timeBudgetReached(started, metrics)) break;
      try {
        const job = await this.orchestrator.dispatchClaim(claim);
        if (job.status === 'dispatched') metrics.dispatch.dispatched += 1;
        else if (job.status === 'pending') metrics.dispatch.retryScheduled += 1;
        else if (job.status === 'failed') metrics.dispatch.failed += 1;
      } catch (error) {
        metrics.dispatch.errors += 1;
        logger.error('collection_worker.dispatch_error', {
          workerRunId: metrics.runId,
          jobId: claim.job.id,
          attemptId: claim.attempt.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async executeReconciliationClaims(
    claims: ProviderReconciliationClaim[],
    metrics: WorkerRunMetrics,
    started: Date
  ): Promise<void> {
    for (const claim of claims) {
      if (this.timeBudgetReached(started, metrics)) break;
      try {
        const status = await this.collector.getStatus(claim.attempt.provider_run_id!);
        await this.applyProviderStatus(claim, status, metrics);
      } catch (error) {
        metrics.reconciliation.errors += 1;
        try {
          const result = await this.lifecycle.handleReconciliationError(
            claim,
            error instanceof Error ? error : new Error(String(error))
          );
          if (result.terminal) metrics.reconciliation.failed += 1;
        } catch (fencingError) {
          logger.warn('collection_worker.reconciliation_stale', {
            workerRunId: metrics.runId,
            jobId: claim.job.id,
            attemptId: claim.attempt.id,
            error: fencingError instanceof Error ? fencingError.message : String(fencingError),
          });
        }
      }
    }
  }

  private async applyProviderStatus(
    claim: ProviderReconciliationClaim,
    status: CollectionStatus,
    metrics: WorkerRunMetrics
  ): Promise<void> {
    if (status === 'pending' || status === 'running') {
      await this.lifecycle.recordProviderActive(claim, status);
      metrics.reconciliation[status] += 1;
      return;
    }

    const webhookStatus = status === 'completed'
      ? 'SUCCEEDED'
      : status === 'timed_out'
        ? 'TIMED-OUT'
        : status.toUpperCase();
    const result = await this.orchestrator.processWebhook(
      claim.attempt.provider_run_id!,
      webhookStatus
    );
    if (result.status === 'completed') metrics.reconciliation.completed += 1;
    else if (result.status === 'partial') metrics.processing.partial += 1;
    else if (result.status === 'failed' || result.status === 'pending') {
      metrics.reconciliation.failed += 1;
    }
  }

  private async executeProcessingClaims(
    claims: ProcessingClaim[],
    metrics: WorkerRunMetrics,
    started: Date
  ): Promise<void> {
    for (const claim of claims) {
      if (this.timeBudgetReached(started, metrics)) break;
      try {
        const result = await this.orchestrator.resumeProcessingClaim(claim);
        if (result.status === 'completed') metrics.processing.completed += 1;
        else if (result.status === 'partial') metrics.processing.partial += 1;
        else if (result.status === 'failed') metrics.processing.failed += 1;
        else if (result.status === 'processing' || result.status === 'pending') {
          metrics.processing.retryScheduled += 1;
        }
      } catch (error) {
        metrics.processing.errors += 1;
        logger.error('collection_worker.processing_error', {
          workerRunId: metrics.runId,
          jobId: claim.job.id,
          attemptId: claim.attempt.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private timeBudgetReached(started: Date, metrics: WorkerRunMetrics): boolean {
    const reached = this.now().getTime() - started.getTime() >= this.maxRunMs;
    if (reached) metrics.stoppedForTimeBudget = true;
    return reached;
  }

  private emptyMetrics(runId: string, started: Date): WorkerRunMetrics {
    return {
      runId,
      provider: this.collector.provider,
      startedAt: started.toISOString(),
      finishedAt: started.toISOString(),
      durationMs: 0,
      dispatch: {
        recovered: 0,
        quarantinedAmbiguous: 0,
        pendingClaimed: 0,
        dispatched: 0,
        retryScheduled: 0,
        failed: 0,
        errors: 0,
      },
      reconciliation: {
        claimed: 0,
        pending: 0,
        running: 0,
        completed: 0,
        failed: 0,
        errors: 0,
      },
      processing: {
        claimed: 0,
        completed: 0,
        partial: 0,
        failed: 0,
        retryScheduled: 0,
        errors: 0,
      },
      stoppedForTimeBudget: false,
      backlog: {
        jobsByStatus: {},
        eligiblePending: 0,
        expiredDispatching: 0,
        eligibleProviderReconciliation: 0,
        eligibleProcessing: 0,
      },
    };
  }
}
