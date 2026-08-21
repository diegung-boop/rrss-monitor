import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getEnv } from '../../../../lib/env';
import { getOrchestratorInstance } from '../../../../lib/orchestrator';

/**
 * Minimal shape of Apify's webhook payload. We only need eventData.actorRunId and
 * resource.status — everything else is passed through untouched.
 * @see https://docs.apify.com/integrations/webhooks/actions
 */
const ApifyWebhookPayloadSchema = z.object({
  eventData: z.object({
    actorRunId: z.string().min(1),
  }).passthrough(),
  resource: z.object({
    status: z.string().min(1),
  }).passthrough(),
}).passthrough();

function isValidSecret(receivedHeader: string | null, expectedSecret: string | undefined): boolean {
  if (!receivedHeader || !expectedSecret) return false;

  const received = Buffer.from(receivedHeader);
  const expected = Buffer.from(expectedSecret);
  if (received.length !== expected.length) return false;

  return crypto.timingSafeEqual(received, expected);
}

/**
 * Thin HTTP adapter for Apify's webhook. All idempotency and ingestion logic
 * lives in JobOrchestratorService.processWebhook — this route only authenticates
 * the request, extracts the two fields it needs, and delegates.
 */
export async function POST(request: Request) {
  const receivedSecret = request.headers.get('x-webhook-secret');
  if (!isValidSecret(receivedSecret, getEnv().APIFY_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized', message: 'Invalid or missing webhook secret.' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Bad Request', message: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = ApifyWebhookPayloadSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Bad Request', message: 'Payload missing eventData.actorRunId or resource.status.' }, { status: 400 });
  }

  const { actorRunId } = parsed.data.eventData;
  const { status: providerStatus } = parsed.data.resource;

  try {
    const orchestrator = getOrchestratorInstance();
    const result = await orchestrator.processWebhook(actorRunId, providerStatus);
    return NextResponse.json(result, { status: 200 });
  } catch (err: any) {
    if (typeof err?.message === 'string' && err.message.startsWith('No attempt found for provider')) {
      return NextResponse.json({ error: 'Not Found', message: err.message }, { status: 404 });
    }

    console.error('API Error in POST /api/webhooks/apify:', err);
    return NextResponse.json({ error: 'Internal Server Error', details: err?.message }, { status: 500 });
  }
}
