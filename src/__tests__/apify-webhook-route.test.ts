import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { query } from '../lib/db';
import { POST as apifyWebhook } from '../app/api/webhooks/apify/route';
import { CollectionJobRepository } from '../repositories/collection-job.repository';
import { ApifyCollector } from '../collectors/apify/client';

const WEBHOOK_SECRET = 'test-webhook-secret-999';

describe('Apify Webhook Route', () => {
  vi.setConfig({ testTimeout: 30_000 });
  let orgId: string;
  let workspaceId: string;
  let sourceId: string;

  const jobRepo = new CollectionJobRepository();

  beforeAll(async () => {
    process.env.APIFY_WEBHOOK_SECRET = WEBHOOK_SECRET;

    const orgRes = await query("INSERT INTO organizations (name, slug) VALUES ('Test Org Webhook', 'org-webhook') RETURNING id");
    orgId = orgRes.rows[0].id;
    const wsRes = await query("INSERT INTO workspaces (organization_id, name, slug) VALUES ($1, 'Workspace Webhook', 'ws-webhook') RETURNING id", [orgId]);
    workspaceId = wsRes.rows[0].id;
    const sourceRes = await query(
      "INSERT INTO sources (workspace_id, type, config) VALUES ($1, 'instagram', '{}') RETURNING id",
      [workspaceId]
    );
    sourceId = sourceRes.rows[0].id;
  });

  afterAll(async () => {
    await query('DELETE FROM organizations WHERE id = $1', [orgId]);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  async function createDispatchedJob(targetIdentifier: string, providerRunId: string) {
    const job = await jobRepo.create({
      workspace_id: workspaceId,
      source_id: sourceId,
      job_type: 'posts',
      target_identifier: targetIdentifier,
    });
    const dispatched = await jobRepo.update(job.id, {
      status: 'dispatched',
      provider: 'apify',
      provider_run_id: providerRunId,
    });
    await query(`
      INSERT INTO collection_job_attempts (
        collection_job_id, attempt_number, status, provider, provider_run_id, dispatched_at
      ) VALUES ($1, 1, 'dispatched', 'apify', $2, now())
    `, [job.id, providerRunId]);
    return dispatched;
  }

  function webhookRequest(actorRunId: string, status: string, secret: string | null = WEBHOOK_SECRET) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (secret !== null) headers['x-webhook-secret'] = secret;

    return new Request('http://localhost/api/webhooks/apify', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        eventType: `ACTOR.RUN.${status}`,
        eventData: { actorId: 'apify/instagram-scraper', actorRunId },
        resource: { id: actorRunId, status },
        createdAt: new Date().toISOString(),
      }),
    });
  }

  it('processes a valid webhook and marks the job completed', async () => {
    const runId = 'run-webhook-valid-1';
    await createDispatchedJob('valid_target', runId);

    const fetchResultsSpy = vi.spyOn(ApifyCollector.prototype, 'fetchResults').mockResolvedValueOnce({
      provider: 'apify',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'post_wh_1', shortCode: 'WH1', caption: 'hi', ownerId: 'user_wh', ownerUsername: 'user_wh' }],
    });

    const res = await apifyWebhook(webhookRequest(runId, 'SUCCEEDED'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('completed');
    expect(body.processed).toBe(true);
    expect(fetchResultsSpy).toHaveBeenCalledTimes(1);

    const { rows } = await query('SELECT status FROM collection_jobs WHERE provider_run_id = $1', [runId]);
    expect(rows[0].status).toBe('completed');
  });

  it('rejects a webhook with a missing or invalid secret', async () => {
    const runId = 'run-webhook-badsecret-1';
    await createDispatchedJob('badsecret_target', runId);
    const fetchResultsSpy = vi.spyOn(ApifyCollector.prototype, 'fetchResults');

    const resMissing = await apifyWebhook(webhookRequest(runId, 'SUCCEEDED', null));
    expect(resMissing.status).toBe(401);

    const resWrong = await apifyWebhook(webhookRequest(runId, 'SUCCEEDED', 'wrong-secret'));
    expect(resWrong.status).toBe(401);

    expect(fetchResultsSpy).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown provider_run_id', async () => {
    const res = await apifyWebhook(webhookRequest('run-does-not-exist', 'SUCCEEDED'));
    expect(res.status).toBe(404);
  });

  it('ignores a duplicate webhook delivery for the same run', async () => {
    const runId = 'run-webhook-dup-1';
    await createDispatchedJob('dup_target', runId);

    const fetchResultsSpy = vi.spyOn(ApifyCollector.prototype, 'fetchResults').mockResolvedValue({
      provider: 'apify',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'post_wh_dup_1', shortCode: 'WHDUP1', caption: 'hi', ownerId: 'user_wh_dup', ownerUsername: 'user_wh_dup' }],
    });

    const res1 = await apifyWebhook(webhookRequest(runId, 'SUCCEEDED'));
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.processed).toBe(true);

    const res2 = await apifyWebhook(webhookRequest(runId, 'SUCCEEDED'));
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(body2.processed).toBe(false);

    expect(fetchResultsSpy).toHaveBeenCalledTimes(1);
  });

  it('processes concurrent webhook deliveries for the same run exactly once', async () => {
    const runId = 'run-webhook-concurrent-1';
    await createDispatchedJob('concurrent_target', runId);

    const fetchResultsSpy = vi.spyOn(ApifyCollector.prototype, 'fetchResults').mockResolvedValue({
      provider: 'apify',
      providerRunId: runId,
      status: 'completed',
      itemCount: 1,
      items: [{ id: 'post_wh_conc_1', shortCode: 'WHCONC1', caption: 'hi', ownerId: 'user_wh_conc', ownerUsername: 'user_wh_conc' }],
    });

    const responses = await Promise.all([
      apifyWebhook(webhookRequest(runId, 'SUCCEEDED')),
      apifyWebhook(webhookRequest(runId, 'SUCCEEDED')),
      apifyWebhook(webhookRequest(runId, 'SUCCEEDED')),
    ]);

    for (const res of responses) expect(res.status).toBe(200);
    const bodies = await Promise.all(responses.map((r) => r.json()));

    const processedCount = bodies.filter((b) => b.processed === true).length;
    const ignoredCount = bodies.filter((b) => b.processed === false).length;
    expect(processedCount).toBe(1);
    expect(ignoredCount).toBe(2);
    expect(fetchResultsSpy).toHaveBeenCalledTimes(1);
  });

  it('transitions the job to failed when Apify reports a failed run', async () => {
    const runId = 'run-webhook-failed-1';
    await createDispatchedJob('failed_target', runId);
    const fetchResultsSpy = vi.spyOn(ApifyCollector.prototype, 'fetchResults');

    const res = await apifyWebhook(webhookRequest(runId, 'FAILED'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('failed');
    expect(fetchResultsSpy).not.toHaveBeenCalled();

    const { rows } = await query('SELECT status FROM collection_jobs WHERE provider_run_id = $1', [runId]);
    expect(rows[0].status).toBe('failed');
  });
});
