import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runOnce = vi.fn();

vi.mock('../lib/worker', () => ({
  getCollectionJobWorkerInstance: () => ({ runOnce }),
}));

import { GET } from '../app/api/internal/collection-worker/route';

describe('internal collection worker route', () => {
  const secret = 'm7-d-cron-secret-for-tests';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = secret;
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  it('rejects missing and incorrect bearer credentials', async () => {
    const missing = await GET(new Request('http://localhost/api/internal/collection-worker'));
    const invalid = await GET(new Request('http://localhost/api/internal/collection-worker', {
      headers: { authorization: 'Bearer incorrect-secret' },
    }));

    expect(missing.status).toBe(401);
    expect(invalid.status).toBe(401);
    expect(runOnce).not.toHaveBeenCalled();
  });

  it('runs one bounded worker invocation with the valid CRON_SECRET', async () => {
    runOnce.mockResolvedValueOnce({ runId: 'worker-run-1', durationMs: 42 });
    const response = await GET(new Request('http://localhost/api/internal/collection-worker', {
      headers: { authorization: `Bearer ${secret}` },
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      metrics: { runId: 'worker-run-1', durationMs: 42 },
    });
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it('returns a generic server error when the worker fails', async () => {
    runOnce.mockRejectedValueOnce(new Error('database unavailable'));
    const response = await GET(new Request('http://localhost/api/internal/collection-worker', {
      headers: { authorization: `Bearer ${secret}` },
    }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Collection worker failed' });
  });
});
