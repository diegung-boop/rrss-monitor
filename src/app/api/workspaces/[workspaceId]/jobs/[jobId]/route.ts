import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../lib/auth';
import { query } from '../../../../../../lib/db';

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
  { params }: { params: Promise<{ workspaceId: string; jobId: string }> }
) {
  try {
    const { workspaceId, jobId } = await params;

    // 1. Authenticate user from the request
    let user;
    try {
      user = await getUserFromRequest(request);
    } catch (authErr: any) {
      return NextResponse.json(
        { error: 'Unauthorized', message: authErr.message },
        { status: 401 }
      );
    }

    // 2. Validate workspace authorization (cross-tenant protection)
    const isAuthorized = await checkWorkspaceAuthorization(user.id, workspaceId);
    if (!isAuthorized) {
      return NextResponse.json(
        { error: 'Forbidden', message: 'User is not authorized to access this workspace.' },
        { status: 403 }
      );
    }

    // 3. Retrieve job from DB
    const jobRes = await query(
      'SELECT * FROM collection_jobs WHERE id = $1 AND workspace_id = $2',
      [jobId, workspaceId]
    );

    if (jobRes.rows.length === 0) {
      return NextResponse.json(
        { error: 'Not Found', message: 'Collection job not found in this workspace.' },
        { status: 404 }
      );
    }

    const job = jobRes.rows[0];

    const [sourceRes, entityRes, attemptsRes, eventsRes] = await Promise.all([
      job.source_id
        ? query<{ type: string; name: string | null }>(
            'SELECT type, name FROM sources WHERE id = $1',
            [job.source_id]
          )
        : Promise.resolve({ rows: [] } as any),
      job.source_id && job.target_identifier
        ? query<{ id: string; name: string; entity_type: string }>(
            `SELECT me.id, me.name, me.entity_type
             FROM entity_source_links esl
             JOIN monitored_entities me ON me.id = esl.monitored_entity_id
             WHERE esl.source_id = $1 AND esl.platform_identifier = $2`,
            [job.source_id, job.target_identifier]
          )
        : Promise.resolve({ rows: [] } as any),
      query(`
        SELECT id,
               attempt_number,
               status,
               provider,
               provider_run_id,
               provider_status,
               processing_stage,
               next_action_at,
               dispatch_started_at,
               dispatched_at,
               provider_started_at,
               provider_finished_at,
               processing_started_at,
               completed_at,
               processing_retry_count,
               failure_stage,
               failure_code,
               error_message,
               retryable,
               result_summary,
               created_at,
               updated_at
        FROM collection_job_attempts
        WHERE collection_job_id = $1
        ORDER BY attempt_number DESC
      `, [job.id]),
      query(`
        SELECT id,
               attempt_id,
               event_type,
               stage,
               from_status,
               to_status,
               details,
               created_at
        FROM collection_job_events
        WHERE collection_job_id = $1
        ORDER BY created_at, id
      `, [job.id]),
    ]);

    const source = sourceRes.rows[0] || null;
    const entity = entityRes.rows[0] || null;
    const attempts = attemptsRes.rows;
    const events = eventsRes.rows;

    const { duration_ms, elapsed_ms } = computeDuration(job.started_at, job.completed_at);

    return NextResponse.json({
      job: {
        ...job,
        source,
        entity,
        duration_ms,
        elapsed_ms,
        attempt_count: attempts.length,
        current_attempt: attempts[0] ?? null,
        attempts,
        events,
        retry_budget: {
          used: job.retry_count,
          remaining: Math.max(0, job.max_retries - job.retry_count),
          additional_retries: job.max_retries,
          maximum_attempts: job.max_retries + 1,
        },
      },
    });
  } catch (err: any) {
    console.error('API Error in GET /api/jobs/[jobId]:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
