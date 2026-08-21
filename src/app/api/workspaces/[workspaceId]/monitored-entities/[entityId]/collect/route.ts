import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../../lib/auth';
import { query, getClient } from '../../../../../../../lib/db';
import { getOrchestratorInstance } from '../../../../../../../lib/orchestrator';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string; entityId: string }> }
) {
  try {
    const { workspaceId, entityId } = await params;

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

    // 3. Retrieve entity and check active status
    const entityRes = await query(
      'SELECT id, is_active FROM monitored_entities WHERE id = $1 AND workspace_id = $2',
      [entityId, workspaceId]
    );
    if (entityRes.rows.length === 0) {
      return NextResponse.json(
        { error: 'Not Found', message: 'Monitored entity not found in this workspace.' },
        { status: 404 }
      );
    }
    const entity = entityRes.rows[0];
    if (!entity.is_active) {
      return NextResponse.json(
        { error: 'Bad Request', message: 'Cannot dispatch collection for a deactivated monitored entity.' },
        { status: 400 }
      );
    }

    // 4. Find active Instagram link for this entity
    const sourceLinkRes = await query(
      `SELECT id, source_id, platform_identifier 
       FROM entity_source_links 
       WHERE monitored_entity_id = $1 AND is_active = true 
       LIMIT 1`,
      [entityId]
    );

    if (sourceLinkRes.rows.length === 0) {
      return NextResponse.json(
        { error: 'Bad Request', message: 'Entity has no active Instagram presence linked.' },
        { status: 400 }
      );
    }

    const { source_id: sourceId, platform_identifier: platformIdentifier } = sourceLinkRes.rows[0];

    if (!platformIdentifier || platformIdentifier.trim() === '') {
      return NextResponse.json(
        { error: 'Bad Request', message: 'Linked profile handle is empty or invalid.' },
        { status: 400 }
      );
    }

    // 5. Atomic Lock and Check/Insert Job Record using advisory locks
    const client = await getClient();
    let jobRecord = null;
    try {
      await client.query('BEGIN');

      // Acquire exclusive transaction advisory lock for combination of workspace-source and target identifier
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [`${workspaceId}-${sourceId}`, platformIdentifier]
      );

      // Check if active collection job is currently executing for the same target
      const activeJobRes = await client.query(
        `SELECT id, status FROM collection_jobs 
         WHERE workspace_id = $1 
           AND source_id = $2 
           AND target_identifier = $3 
           AND status IN ('pending', 'dispatching', 'dispatched', 'running', 'processing')
         LIMIT 1`,
         [workspaceId, sourceId, platformIdentifier]
      );

      if (activeJobRes.rows.length > 0) {
        await client.query('COMMIT');
        return NextResponse.json({
          job_id: activeJobRes.rows[0].id,
          status: activeJobRes.rows[0].status,
          message: 'A collection job for this profile is already in progress.'
        }, { status: 202 });
      }

      // Create new pending job in DB
      const newJobRes = await client.query(
        `INSERT INTO collection_jobs (
           workspace_id,
           source_id,
           job_type,
           status,
           target_identifier,
           input_params
         ) VALUES ($1, $2, 'profile', 'pending', $3, '{}')
         RETURNING *`,
        [workspaceId, sourceId, platformIdentifier]
      );
      jobRecord = newJobRes.rows[0];

      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    // 6. Await dispatch of job (accepts Apify run start, returns run ID)
    const orchestrator = getOrchestratorInstance();
    const dispatchedJob = await orchestrator.dispatchJob(jobRecord.id);

    if (dispatchedJob.status === 'failed') {
      return NextResponse.json({
        error: 'Bad Gateway',
        message: dispatchedJob.error_message || 'Apify scraper run request failed.'
      }, { status: 502 });
    }

    return NextResponse.json(
      { 
        job_id: dispatchedJob.id, 
        status: dispatchedJob.status 
      }, 
      { status: 202 }
    );

  } catch (err: any) {
    console.error('API Error in POST /api/monitored-entities/[entityId]/collect:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
