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
      return NextResponse.json(
        { error: 'Unauthorized', message: authErr.message },
        { status: 401 }
      );
    }

    const isAuthorized = await checkWorkspaceAuthorization(user.id, workspaceId);
    if (!isAuthorized) {
      return NextResponse.json(
        { error: 'Forbidden', message: 'You do not have access to this workspace' },
        { status: 403 }
      );
    }

    const sourcesRes = await query<{ type: string; name: string | null }>(
      'SELECT type, name FROM sources WHERE workspace_id = $1 AND is_active = true ORDER BY type',
      [workspaceId]
    );

    const contentTypesRes = await query<{ content_type: string }>(
      `SELECT DISTINCT content_type FROM contents
       WHERE source_id IN (SELECT id FROM sources WHERE workspace_id = $1)
         AND content_type IS NOT NULL
       ORDER BY content_type`,
      [workspaceId]
    );

    const monitoredEntitiesRes = await query<{ id: string; name: string; entity_type: string }>(
      'SELECT id, name, entity_type FROM monitored_entities WHERE workspace_id = $1 AND is_active = true ORDER BY name',
      [workspaceId]
    );

    const actorsRes = await query<{ id: string; display_name: string | null; platform_username: string | null; source_type: string }>(
      `SELECT a.id, a.display_name, a.platform_username, s.type AS source_type
       FROM actors a
       JOIN sources s ON s.id = a.source_id
       WHERE s.workspace_id = $1
       ORDER BY a.display_name NULLS LAST, a.platform_username`,
      [workspaceId]
    );

    return NextResponse.json({
      sources: sourcesRes.rows,
      contentTypes: contentTypesRes.rows.map((r) => r.content_type),
      monitoredEntities: monitoredEntitiesRes.rows,
      actors: actorsRes.rows,
    });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/feed/filters:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
