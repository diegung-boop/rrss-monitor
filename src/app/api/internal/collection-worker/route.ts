import { logger } from '../../../../lib/logger';
import { requireEnv } from '../../../../lib/env';
import { isValidBearerSecret } from '../../../../lib/secret';
import { getCollectionJobWorkerInstance } from '../../../../lib/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 55;

/** Vercel Cron and Supabase Cron call this same authenticated GET endpoint. */
export async function GET(request: Request) {
  let secret: string;
  try {
    secret = requireEnv('CRON_SECRET');
  } catch {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isValidBearerSecret(request.headers.get('authorization'), secret)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const metrics = await getCollectionJobWorkerInstance().runOnce();
    return Response.json({ ok: true, metrics });
  } catch (error) {
    logger.error('collection_worker.route_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return Response.json({ error: 'Collection worker failed' }, { status: 500 });
  }
}
