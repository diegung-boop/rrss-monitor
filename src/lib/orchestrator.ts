import { ApifyCollector } from '../collectors/apify/client';
import { JobOrchestratorService } from '../services/job-orchestrator.service';
import { JobLifecycleService } from '../services/job-lifecycle.service';

let orchestrator: JobOrchestratorService | null = null;
let collector: ApifyCollector | null = null;
let lifecycle: JobLifecycleService | null = null;

export function getCollectorInstance(): ApifyCollector {
  if (!collector) {
    collector = new ApifyCollector({ apiToken: process.env.APIFY_API_TOKEN });
  }
  return collector;
}

export function getLifecycleInstance(): JobLifecycleService {
  if (!lifecycle) lifecycle = new JobLifecycleService();
  return lifecycle;
}

export function getOrchestratorInstance(): JobOrchestratorService {
  if (!orchestrator) {
    orchestrator = new JobOrchestratorService(
      getCollectorInstance(),
      undefined,
      undefined,
      undefined,
      getLifecycleInstance()
    );
  }
  return orchestrator;
}
