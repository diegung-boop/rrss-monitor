import { getEnv } from './env';
import {
  getCollectorInstance,
  getLifecycleInstance,
  getOrchestratorInstance,
} from './orchestrator';
import { CollectionJobWorkerService } from '../services/collection-job-worker.service';

let worker: CollectionJobWorkerService | null = null;

export function getCollectionJobWorkerInstance(): CollectionJobWorkerService {
  if (!worker) {
    const env = getEnv();
    worker = new CollectionJobWorkerService(
      getCollectorInstance(),
      getLifecycleInstance(),
      getOrchestratorInstance(),
      undefined,
      {
        batchSize: env.COLLECTION_WORKER_BATCH_SIZE,
        maxRunMs: env.COLLECTION_WORKER_MAX_RUN_MS,
      }
    );
  }
  return worker;
}
