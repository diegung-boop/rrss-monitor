import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../lib/auth';
import { query, getClient } from '../../../../../lib/db';
import { normalizeInstagramHandle } from '../../../../../lib/normalization';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
) {
  try {
    const { workspaceId } = await params;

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

    // 3. Fetch all monitored entities with their source links and last collection status
    const entitiesRes = await query<any>(
      `SELECT 
         me.id,
         me.entity_type,
         me.name,
         me.description,
         me.is_active,
         me.metadata,
         me.created_at,
         me.updated_at,
         (
           SELECT json_agg(json_build_object(
             'id', esl.id,
             'source_id', esl.source_id,
             'platform_identifier', esl.platform_identifier,
             'actor_id', esl.actor_id,
             'collection_config', esl.collection_config,
             'is_active', esl.is_active,
             'last_job', (
               SELECT json_build_object(
                 'id', cj.id,
                 'status', cj.status,
                 'completed_at', cj.completed_at,
                 'error_message', cj.error_message,
                 'result_summary', cj.result_summary
               )
               FROM collection_jobs cj
               WHERE cj.workspace_id = me.workspace_id 
                 AND cj.source_id = esl.source_id 
                 AND cj.target_identifier = esl.platform_identifier
               ORDER BY cj.created_at DESC
               LIMIT 1
             )
           ))
           FROM entity_source_links esl
           WHERE esl.monitored_entity_id = me.id
         ) as source_links
       FROM monitored_entities me
       WHERE me.workspace_id = $1
       ORDER BY me.name ASC`,
      [workspaceId]
    );

    const entities = entitiesRes.rows.map(r => ({
      ...r,
      source_links: r.source_links || []
    }));

    return NextResponse.json({ entities });
  } catch (err: any) {
    console.error('API Error in GET /api/monitored-entities:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string }> }
) {
  try {
    const { workspaceId } = await params;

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

    // 3. Parse input arguments
    const body = await request.json();
    const { name, entity_type, description, is_active = true, instagram_handle } = body;

    if (!name || !entity_type) {
      return NextResponse.json(
        { error: 'Bad Request', message: 'Name and entity_type are required fields.' },
        { status: 400 }
      );
    }

    // 4. Run insertion transaction
    const client = await getClient();
    try {
      await client.query('BEGIN');

      // Create monitored entity
      const entityRes = await client.query(
        `INSERT INTO monitored_entities (workspace_id, entity_type, name, description, is_active)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [workspaceId, entity_type, name, description || null, is_active]
      );
      const entity = entityRes.rows[0];

      let sourceLink = null;
      if (instagram_handle && instagram_handle.trim() !== '') {
        const normalizedHandle = normalizeInstagramHandle(instagram_handle);

        if (normalizedHandle === '') {
          throw new Error('Invalid Instagram handle structure');
        }

        // Find or create Instagram source for this workspace
        const sourceRes = await client.query(
          `INSERT INTO sources (workspace_id, type, config)
           VALUES ($1, 'instagram', '{"actorId": "apify/instagram-scraper"}')
           ON CONFLICT (workspace_id, type) DO UPDATE SET config = EXCLUDED.config
           RETURNING id`,
          [workspaceId]
        );
        const sourceId = sourceRes.rows[0].id;

        // Check if there is already an active source link for this target username in the workspace
        const checkLinkRes = await client.query(
          `SELECT 1 FROM entity_source_links 
           WHERE source_id = $1 AND platform_identifier = $2`,
          [sourceId, normalizedHandle]
        );

        if (checkLinkRes.rows.length > 0) {
          throw new Error(`Instagram profile '${normalizedHandle}' is already linked to another monitored entity in this workspace.`);
        }

        // Create source link
        const linkRes = await client.query(
          `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active)
           VALUES ($1, $2, $3, true)
           RETURNING *`,
          [entity.id, sourceId, normalizedHandle]
        );
        sourceLink = linkRes.rows[0];
      }

      await client.query('COMMIT');

      return NextResponse.json(
        { 
          entity: {
            ...entity,
            source_links: sourceLink ? [sourceLink] : []
          }
        },
        { status: 201 }
      );
    } catch (txErr: any) {
      await client.query('ROLLBACK');
      return NextResponse.json(
        { error: 'Bad Request', message: txErr.message },
        { status: 400 }
      );
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.error('API Error in POST /api/monitored-entities:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
