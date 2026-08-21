import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

interface Cursor {
  v: string;
  id: string;
}

function decodeCursor(raw: string): Cursor {
  const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf-8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.v !== 'string' || typeof parsed.id !== 'string') {
    throw new Error('Malformed cursor payload');
  }
  return parsed as Cursor;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64');
}

const ERROR_PREVIEW_MAX_LEN = 140;

function truncate(text: string | null, max: number): string | null {
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function computeDuration(startedAt: Date | string | null, completedAt: Date | string | null): { duration_ms: number | null; elapsed_ms: number | null } {
  if (!startedAt) return { duration_ms: null, elapsed_ms: null };
  const start = new Date(startedAt).getTime();
  if (completedAt) {
    return { duration_ms: new Date(completedAt).getTime() - start, elapsed_ms: null };
  }
  return { duration_ms: null, elapsed_ms: Date.now() - start };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
) {
  try {
    const { workspaceId } = await params;

    let user;
    try {
      user = await getUserFromRequest(request);
    } catch (authErr: any) {
      return NextResponse.json({ error: 'Unauthorized', message: authErr.message }, { status: 401 });
    }

    const isAuthorized = await checkWorkspaceAuthorization(user.id, workspaceId);
    if (!isAuthorized) {
      return NextResponse.json({ error: 'Forbidden', message: 'You do not have access to this workspace' }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);

    let cursor: Cursor | null = null;
    const cursorParam = searchParams.get('cursor');
    if (cursorParam) {
      try {
        cursor = decodeCursor(cursorParam);
      } catch {
        return NextResponse.json({ error: 'Bad Request', message: 'Invalid cursor.' }, { status: 400 });
      }
    }

    let limit = parseInt(searchParams.get('limit') || '20', 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 20;
    if (limit > 50) limit = 50;

    const status = searchParams.get('status') || null;
    const sourceType = searchParams.get('source') || null;
    const provider = searchParams.get('provider') || null;
    const target = searchParams.get('target') || null;

    const dateFromRaw = searchParams.get('dateFrom');
    const dateToRaw = searchParams.get('dateTo');
    let dateFrom: string | null = null;
    let dateTo: string | null = null;
    if (dateFromRaw) {
      const d = new Date(dateFromRaw);
      if (isNaN(d.getTime())) return NextResponse.json({ error: 'Bad Request', message: 'Invalid dateFrom.' }, { status: 400 });
      dateFrom = d.toISOString();
    }
    if (dateToRaw) {
      const d = new Date(dateToRaw);
      if (isNaN(d.getTime())) return NextResponse.json({ error: 'Bad Request', message: 'Invalid dateTo.' }, { status: 400 });
      dateTo = d.toISOString();
    }

    // Resolve a "source type" filter to a concrete source_id (sources has UNIQUE(workspace_id, type)).
    let sourceIdFilter: string | null = null;
    if (sourceType) {
      const res = await query<{ id: string }>('SELECT id FROM sources WHERE workspace_id = $1 AND type = $2', [workspaceId, sourceType]);
      if (res.rows.length === 0) {
        return NextResponse.json({ items: [], next_cursor: null, has_more: false });
      }
      sourceIdFilter = res.rows[0].id;
    }

    const conditions: string[] = ['j.workspace_id = $1'];
    const values: any[] = [workspaceId];

    if (status) {
      values.push(status);
      conditions.push(`j.status = $${values.length}`);
    }
    if (sourceIdFilter) {
      values.push(sourceIdFilter);
      conditions.push(`j.source_id = $${values.length}`);
    }
    if (provider) {
      values.push(provider);
      conditions.push(`j.provider = $${values.length}`);
    }
    if (target) {
      values.push(target);
      conditions.push(`j.target_identifier = $${values.length}`);
    }
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`j.created_at >= $${values.length}::timestamptz`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`j.created_at <= $${values.length}::timestamptz`);
    }
    if (cursor) {
      values.push(cursor.v, cursor.id);
      conditions.push(`(j.created_at, j.id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
    }

    values.push(limit + 1);
    const limitParamIndex = values.length;

    const sql = `
      SELECT j.id, j.job_type, j.status, j.target_identifier, j.source_id, j.provider,
             j.retry_count, j.max_retries, j.error_message,
             j.created_at, j.started_at, j.completed_at, j.next_attempt_at,
             j.terminal_reason_code, j.result_summary
      FROM collection_jobs j
      WHERE ${conditions.join(' AND ')}
      ORDER BY j.created_at DESC, j.id DESC
      LIMIT $${limitParamIndex}
    `;

    const jobsRes = await query<any>(sql, values);
    const rows = jobsRes.rows;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    const jobIds = pageRows.map((row) => row.id);
    const currentAttemptMap = new Map<string, any>();
    if (jobIds.length > 0) {
      const attemptsRes = await query<any>(`
        SELECT DISTINCT ON (attempt.collection_job_id)
               attempt.collection_job_id,
               attempt.id,
               attempt.attempt_number,
               attempt.status,
               attempt.provider,
               attempt.provider_run_id,
               attempt.provider_status,
               attempt.processing_stage,
               attempt.processing_retry_count,
               attempt.next_action_at,
               attempt.failure_stage,
               attempt.failure_code,
               attempt.retryable,
               attempt.created_at,
               count(*) OVER (PARTITION BY attempt.collection_job_id)::int AS attempt_count
        FROM collection_job_attempts attempt
        WHERE attempt.collection_job_id = ANY($1::uuid[])
        ORDER BY attempt.collection_job_id, attempt.attempt_number DESC
      `, [jobIds]);
      for (const attempt of attemptsRes.rows) {
        currentAttemptMap.set(attempt.collection_job_id, attempt);
      }
    }

    // Resolve source display info + monitored-entity links for the page, in bulk (no N+1).
    const sourceIds = Array.from(new Set(pageRows.map((r) => r.source_id).filter(Boolean)));
    const sourcesMap = new Map<string, { type: string; name: string | null }>();
    if (sourceIds.length > 0) {
      const sres = await query<{ id: string; type: string; name: string | null }>(
        'SELECT id, type, name FROM sources WHERE id = ANY($1)',
        [sourceIds]
      );
      for (const s of sres.rows) sourcesMap.set(s.id, { type: s.type, name: s.name });
    }

    const targets = Array.from(new Set(pageRows.map((r) => r.target_identifier).filter(Boolean)));
    const entityMap = new Map<string, { id: string; name: string; entity_type: string }>();
    if (sourceIds.length > 0 && targets.length > 0) {
      const eres = await query<{ source_id: string; platform_identifier: string; id: string; name: string; entity_type: string }>(
        `SELECT esl.source_id, esl.platform_identifier, me.id, me.name, me.entity_type
         FROM entity_source_links esl
         JOIN monitored_entities me ON me.id = esl.monitored_entity_id
         WHERE esl.source_id = ANY($1) AND esl.platform_identifier = ANY($2)`,
        [sourceIds, targets]
      );
      for (const e of eres.rows) entityMap.set(`${e.source_id}|${e.platform_identifier}`, { id: e.id, name: e.name, entity_type: e.entity_type });
    }

    const items = pageRows.map((r) => {
      const { duration_ms, elapsed_ms } = computeDuration(r.started_at, r.completed_at);
      const summary = r.result_summary;
      const currentAttempt = currentAttemptMap.get(r.id) ?? null;
      return {
        id: r.id,
        job_type: r.job_type,
        status: r.status,
        target_identifier: r.target_identifier,
        source: sourcesMap.has(r.source_id) ? sourcesMap.get(r.source_id) : null,
        provider: r.provider,
        retry_count: r.retry_count,
        max_retries: r.max_retries,
        retry_budget: {
          used: r.retry_count,
          remaining: Math.max(0, r.max_retries - r.retry_count),
          additional_retries: r.max_retries,
          maximum_attempts: r.max_retries + 1,
        },
        next_attempt_at: r.next_attempt_at,
        terminal_reason_code: r.terminal_reason_code,
        attempt_count: currentAttempt?.attempt_count ?? 0,
        current_attempt: currentAttempt
          ? {
              id: currentAttempt.id,
              attempt_number: currentAttempt.attempt_number,
              status: currentAttempt.status,
              provider: currentAttempt.provider,
              provider_run_id: currentAttempt.provider_run_id,
              provider_status: currentAttempt.provider_status,
              processing_stage: currentAttempt.processing_stage,
              processing_retry_count: currentAttempt.processing_retry_count,
              next_action_at: currentAttempt.next_action_at,
              failure_stage: currentAttempt.failure_stage,
              failure_code: currentAttempt.failure_code,
              retryable: currentAttempt.retryable,
              created_at: currentAttempt.created_at,
            }
          : null,
        error_message_preview: truncate(r.error_message, ERROR_PREVIEW_MAX_LEN),
        created_at: r.created_at,
        started_at: r.started_at,
        completed_at: r.completed_at,
        duration_ms,
        elapsed_ms,
        result_summary_totals: summary
          ? { rawReceived: summary.rawReceived, rawCreated: summary.rawCreated, rawSkipped: summary.rawSkipped, rawFailed: summary.rawFailed }
          : null,
        entity: r.target_identifier ? entityMap.get(`${r.source_id}|${r.target_identifier}`) || null : null,
      };
    });

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      nextCursor = encodeCursor({ v: new Date(last.created_at).toISOString(), id: last.id });
    }

    return NextResponse.json({ items, next_cursor: nextCursor, has_more: hasMore });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/jobs:', err);
    return NextResponse.json({ error: 'Internal Server Error', details: err.message }, { status: 500 });
  }
}
