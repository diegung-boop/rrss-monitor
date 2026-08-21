import { ApifyCollector } from '../collectors/apify/client';
import { JobOrchestratorService } from '../services/job-orchestrator.service';

let orchestrator: JobOrchestratorService | null = null;

export function getOrchestratorInstance(): JobOrchestratorService {
  if (!orchestrator) {
    const collector = new ApifyCollector({
      apiToken: process.env.APIFY_API_TOKEN,
    });
    orchestrator = new JobOrchestratorService(collector);
  }
  return orchestrator;
}
