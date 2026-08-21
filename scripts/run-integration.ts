/**
 * E2E Integration and Validation Script for Milestone 8.
 * Executes a real collection on Apify, ingests and normalizes the data,
 * and validates database counts and idempotency with a second execution.
 *
 * Usage: npx tsx scripts/run-integration.ts
 */
import { query } from '../src/lib/db.js';
import { ApifyCollector } from '../src/collectors/apify/client.js';
import { CollectionJobRepository } from '../src/repositories/collection-job.repository.js';
import { RawIngestionService } from '../src/services/raw-ingestion.service.js';
import { NormalizedIngestionService } from '../src/services/normalized-ingestion.service.js';
import { JobOrchestratorService } from '../src/services/job-orchestrator.service.js';
import { ActorRepository } from '../src/repositories/actor.repository.js';
import { ContentRepository } from '../src/repositories/content.repository.js';
import { MetricSnapshotRepository } from '../src/repositories/metric-snapshot.repository.js';

const TARGET_PROFILE = '@nasa';
const RESULTS_LIMIT = 2; // Keep it low to be fast and cost-effective

async function main() {
  console.log(`🚀 Starting Milestone 8 E2E Integration Test with profile: ${TARGET_PROFILE}\n`);

  const startTime = Date.now();

  // Initialize all repositories & services
  const jobRepo = new CollectionJobRepository();
  const actorRepo = new ActorRepository();
  const contentRepo = new ContentRepository();
  const metricRepo = new MetricSnapshotRepository();
  const rawIngestion = new RawIngestionService();
  const normalizedIngestion = new NormalizedIngestionService(actorRepo, contentRepo, undefined as any, metricRepo);

  // Use real ApifyCollector (API token is loaded from env)
  const collector = new ApifyCollector();
  const orchestrator = new JobOrchestratorService(collector, jobRepo, rawIngestion, normalizedIngestion);

  // Setup/Resolve core entities in DB (org, workspace, source)
  const orgRes = await query(
    "INSERT INTO organizations (name, slug) VALUES ('NASA Monitoring Org', 'nasa-monitoring') ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id"
  );
  const orgId = orgRes.rows[0].id;

  const wsRes = await query(
    "INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'NASA Workspace', 'nasa-ws') ON CONFLICT (organization_id, slug) DO UPDATE SET name = EXCLUDED.name RETURNING id",
    [orgId]
  );
  const workspaceId = wsRes.rows[0].id;

  const sourceRes = await query(
    "INSERT INTO sources (workspace_id, type, name) VALUES ($1, 'instagram', 'NASA Instagram') ON CONFLICT (workspace_id, type) DO UPDATE SET name = EXCLUDED.name RETURNING id",
    [workspaceId]
  );
  const sourceId = sourceRes.rows[0].id;

  console.log('✓ Database organization and workspace resolved.');

  // =============================================================================
  // RUN 1: First Collection
  // =============================================================================
  console.log('\n--- FIRST COLLECTION RUN ---');
  
  // 1. Create Job
  const job1 = await jobRepo.create({
    workspace_id: workspaceId,
    source_id: sourceId,
    job_type: 'posts',
    target_identifier: TARGET_PROFILE,
    input_params: { resultsLimit: RESULTS_LIMIT },
  });
  console.log(`Created Job 1: ${job1.id} (status: ${job1.status})`);

  // 2. Dispatch to Apify
  const dispatchStart = Date.now();
  const dispatched1 = await orchestrator.dispatchJob(job1.id);
  const dispatchTime = Date.now() - dispatchStart;
  console.log(`Dispatched Job 1. Provider Run ID: ${dispatched1.provider_run_id} (Dispatch took ${dispatchTime}ms)`);

  if (!dispatched1.provider_run_id) {
    throw new Error('Failed to dispatch job 1: missing provider_run_id');
  }

  // 3. Poll Apify status until completed
  console.log('Waiting for Apify Actor to finish scraping...');
  const scrapeStart = Date.now();
  let status = await collector.getStatus(dispatched1.provider_run_id);
  let pollCount = 0;

  while (status === 'pending' || status === 'running') {
    pollCount++;
    console.log(`  [Poll #${pollCount}] Scraper status: ${status} (elapsed: ${Math.round((Date.now() - scrapeStart) / 1000)}s)`);
    await new Promise((resolve) => setTimeout(resolve, 10000));
    status = await collector.getStatus(dispatched1.provider_run_id);
  }

  const scrapeTime = Date.now() - scrapeStart;
  console.log(`Scraper reached terminal status: ${status} (Scraping took ${Math.round(scrapeTime / 1000)}s)`);

  if (status !== 'completed') {
    throw new Error(`Scraper run failed with status: ${status}`);
  }

  // 4. Trigger Webhook processing to run Ingestion and Normalization
  console.log('Processing completion webhook...');
  const processStart = Date.now();
  const webhookResult1 = await orchestrator.processWebhook(dispatched1.provider_run_id, 'SUCCEEDED');
  const processTime = Date.now() - processStart;
  console.log(`Webhook processed successfully! (Ingestion/Normalization took ${processTime}ms)`);

  // 5. Query and report initial database records
  const dbJob1 = await jobRepo.findById(job1.id);
  console.log('\n--- DATABASE STATUS AFTER RUN 1 ---');
  console.log('Job Result Summary:', JSON.stringify(dbJob1?.result_summary, null, 2));

  const { rows: initialActors } = await query('SELECT id, platform_username, display_name, current_followers, first_collected_at, last_collected_at FROM actors WHERE source_id = $1', [sourceId]);
  const { rows: initialContents } = await query('SELECT id, external_id, current_likes, first_collected_at, last_collected_at FROM contents WHERE source_id = $1', [sourceId]);
  const { rows: initialRaws } = await query('SELECT count(*)::int FROM raw_payloads WHERE collection_job_id = $1', [job1.id]);
  const { rows: initialSnapshots } = await query('SELECT id, metric_name, value, previous_value FROM metric_snapshots WHERE source_id = $1', [sourceId]);

  console.log(`Actors table row count: ${initialActors.length}`);
  for (const actor of initialActors) {
    console.log(`  - Actor ID: ${actor.id} | username: ${actor.platform_username} | Followers: ${actor.current_followers}`);
    console.log(`    first_collected_at: ${actor.first_collected_at.toISOString()} | last_collected_at: ${actor.last_collected_at.toISOString()}`);
  }

  console.log(`Contents table row count: ${initialContents.length}`);
  for (const post of initialContents) {
    console.log(`  - Post ID: ${post.id} | External ID: ${post.external_id} | Likes: ${post.current_likes}`);
    console.log(`    first_collected_at: ${post.first_collected_at.toISOString()} | last_collected_at: ${post.last_collected_at.toISOString()}`);
  }

  console.log(`Raw payloads written: ${initialRaws[0].count}`);
  console.log(`Metric snapshots written: ${initialSnapshots.length}`);
  for (const snap of initialSnapshots) {
    console.log(`  - Snap: ${snap.metric_name} | Value: ${snap.value} | Previous: ${snap.previous_value}`);
  }

  // =============================================================================
  // RUN 2: Second Collection (Idempotency and update check)
  // =============================================================================
  console.log('\n--- SECOND COLLECTION RUN ---');
  
  // 1. Create Job 2
  const job2 = await jobRepo.create({
    workspace_id: workspaceId,
    source_id: sourceId,
    job_type: 'posts',
    target_identifier: TARGET_PROFILE,
    input_params: { resultsLimit: RESULTS_LIMIT },
  });
  console.log(`Created Job 2: ${job2.id}`);

  // 2. Dispatch Job 2
  const dispatched2 = await orchestrator.dispatchJob(job2.id);
  console.log(`Dispatched Job 2. Provider Run ID: ${dispatched2.provider_run_id}`);

  if (!dispatched2.provider_run_id) {
    throw new Error('Failed to dispatch job 2');
  }

  // 3. Poll Apify status until completed
  console.log('Waiting for second run...');
  const scrapeStart2 = Date.now();
  let status2 = await collector.getStatus(dispatched2.provider_run_id);
  let pollCount2 = 0;

  while (status2 === 'pending' || status2 === 'running') {
    pollCount2++;
    console.log(`  [Poll #${pollCount2}] Scraper status: ${status2} (elapsed: ${Math.round((Date.now() - scrapeStart2) / 1000)}s)`);
    await new Promise((resolve) => setTimeout(resolve, 10000));
    status2 = await collector.getStatus(dispatched2.provider_run_id);
  }

  console.log(`Second run finished with status: ${status2}`);

  // 4. Process webhook SUCCEEDED
  console.log('Processing second webhook...');
  await orchestrator.processWebhook(dispatched2.provider_run_id, 'SUCCEEDED');

  // 5. Query and report updated database records
  const dbJob2 = await jobRepo.findById(job2.id);
  console.log('\n--- DATABASE STATUS AFTER RUN 2 ---');
  console.log('Job 2 Result Summary:', JSON.stringify(dbJob2?.result_summary, null, 2));

  const { rows: finalActors } = await query('SELECT id, platform_username, display_name, current_followers, first_collected_at, last_collected_at FROM actors WHERE source_id = $1', [sourceId]);
  const { rows: finalContents } = await query('SELECT id, external_id, current_likes, first_collected_at, last_collected_at FROM contents WHERE source_id = $1', [sourceId]);
  const { rows: finalSnapshots } = await query('SELECT id, metric_name, value, previous_value, captured_at FROM metric_snapshots WHERE source_id = $1 ORDER BY captured_at ASC', [sourceId]);

  console.log(`Actors table row count: ${finalActors.length} (Expected: ${initialActors.length})`);
  for (const actor of finalActors) {
    console.log(`  - Actor ID: ${actor.id} | username: ${actor.platform_username}`);
    console.log(`    first_collected_at: ${actor.first_collected_at.toISOString()} | last_collected_at: ${actor.last_collected_at.toISOString()}`);
    
    // Validate last_collected_at updated
    const initialActor = initialActors.find(a => a.id === actor.id);
    if (initialActor) {
      const updated = actor.last_collected_at.getTime() > initialActor.last_collected_at.getTime();
      console.log(`    Is last_collected_at updated? ${updated ? 'YES' : 'NO'}`);
    }
  }

  console.log(`Contents table row count: ${finalContents.length} (Expected: ${initialContents.length} if no new posts were added)`);
  for (const post of finalContents) {
    console.log(`  - Post ID: ${post.id} | External ID: ${post.external_id}`);
    console.log(`    first_collected_at: ${post.first_collected_at.toISOString()} | last_collected_at: ${post.last_collected_at.toISOString()}`);
    
    const initialPost = initialContents.find(p => p.id === post.id);
    if (initialPost) {
      const updated = post.last_collected_at.getTime() > initialPost.last_collected_at.getTime();
      console.log(`    Is last_collected_at updated? ${updated ? 'YES' : 'NO'}`);
    }
  }

  console.log(`Metric snapshots total row count: ${finalSnapshots.length}`);
  for (const snap of finalSnapshots) {
    console.log(`  - Snap: ${snap.metric_name} | Value: ${snap.value} | Previous: ${snap.previous_value} | Captured: ${snap.captured_at.toISOString()}`);
  }

  // 6. Print general metrics
  const totalTime = Date.now() - startTime;
  console.log(`\n🎉 E2E Validation completed in ${Math.round(totalTime / 1000)}s.`);
}

main().catch((err) => {
  console.error('❌ E2E Integration validation failed:', err);
  process.exit(1);
});
