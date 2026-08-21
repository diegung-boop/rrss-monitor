import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../lib/auth';
import { query } from '../../../../../../lib/db';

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

    const statusesRes = await query<{ status: string }>(
      'SELECT DISTINCT status FROM collection_jobs WHERE workspace_id = $1 ORDER BY status',
      [workspaceId]
    );

    const sourcesRes = await query<{ type: string; name: string | null }>(
      `SELECT DISTINCT s.type, s.name
       FROM collection_jobs j
       JOIN sources s ON s.id = j.source_id
       WHERE j.workspace_id = $1
       ORDER BY s.type`,
      [workspaceId]
    );

    const providersRes = await query<{ provider: string }>(
      `SELECT DISTINCT provider FROM collection_jobs WHERE workspace_id = $1 AND provider IS NOT NULL ORDER BY provider`,
      [workspaceId]
    );

    const targetsRes = await query<{ target_identifier: string }>(
      `SELECT DISTINCT target_identifier FROM collection_jobs WHERE workspace_id = $1 AND target_identifier IS NOT NULL ORDER BY target_identifier`,
      [workspaceId]
    );

    return NextResponse.json({
      statuses: statusesRes.rows.map((r) => r.status),
      sources: sourcesRes.rows,
      providers: providersRes.rows.map((r) => r.provider),
      targets: targetsRes.rows.map((r) => r.target_identifier),
    });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/jobs/filters:', err);
    return NextResponse.json({ error: 'Internal Server Error', details: err.message }, { status: 500 });
  }
}
