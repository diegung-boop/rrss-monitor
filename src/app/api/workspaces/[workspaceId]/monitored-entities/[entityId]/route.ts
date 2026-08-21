import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../lib/auth';
import { query, getClient } from '../../../../../../lib/db';
import { normalizeInstagramHandle } from '../../../../../../lib/normalization';

export async function GET(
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

    // 3. Fetch single monitored entity and confirm it belongs to this workspace
    const entityRes = await query<any>(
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
       WHERE me.id = $1 AND me.workspace_id = $2`,
      [entityId, workspaceId]
    );

    if (entityRes.rows.length === 0) {
      return NextResponse.json(
        { error: 'Not Found', message: 'Monitored entity not found in this workspace.' },
        { status: 404 }
      );
    }

    const entity = entityRes.rows[0];
    entity.source_links = entity.source_links || [];

    return NextResponse.json({ entity });
  } catch (err: any) {
    console.error('API Error in GET /api/monitored-entities/[entityId]:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}

export async function PUT(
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

    // 3. Confirm entity exists in workspace
    const entityCheck = await query(
      'SELECT id FROM monitored_entities WHERE id = $1 AND workspace_id = $2',
      [entityId, workspaceId]
    );
    if (entityCheck.rows.length === 0) {
      return NextResponse.json(
        { error: 'Not Found', message: 'Monitored entity not found in this workspace.' },
        { status: 404 }
      );
    }

    // 4. Parse input payload
    const body = await request.json();
    const { name, entity_type, description, is_active, instagram_handle } = body;

    if (!name || !entity_type) {
      return NextResponse.json(
        { error: 'Bad Request', message: 'Name and entity_type are required fields.' },
        { status: 400 }
      );
    }

    const client = await getClient();
    try {
      await client.query('BEGIN');

      // Update basic fields
      const updateRes = await client.query(
        `UPDATE monitored_entities
         SET name = $1, entity_type = $2, description = $3, is_active = $4, updated_at = now()
         WHERE id = $5 AND workspace_id = $6
         RETURNING *`,
        [name, entity_type, description || null, is_active ?? true, entityId, workspaceId]
      );
      const entity = updateRes.rows[0];

      // Retrieve existing sources configuration
      const sourceRes = await client.query(
        `INSERT INTO sources (workspace_id, type, config)
         VALUES ($1, 'instagram', '{"actorId": "apify/instagram-scraper"}')
         ON CONFLICT (workspace_id, type) DO UPDATE SET config = EXCLUDED.config
         RETURNING id`,
        [workspaceId]
      );
      const sourceId = sourceRes.rows[0].id;

      // Manage dynamic platform link
      const existingLinkRes = await client.query(
        `SELECT id, platform_identifier FROM entity_source_links 
         WHERE monitored_entity_id = $1 AND source_id = $2`,
        [entityId, sourceId]
      );

      const hasInstagramHandle = instagram_handle && instagram_handle.trim() !== '';

      if (hasInstagramHandle) {
        const normalizedHandle = normalizeInstagramHandle(instagram_handle);
        if (normalizedHandle === '') {
          throw new Error('Invalid Instagram handle structure');
        }

        // Check unique handle constraint across workspace
        const uniqueCheck = await client.query(
          `SELECT id FROM entity_source_links 
           WHERE source_id = $1 AND platform_identifier = $2 AND monitored_entity_id <> $3`,
          [sourceId, normalizedHandle, entityId]
        );
        if (uniqueCheck.rows.length > 0) {
          throw new Error(`Instagram profile '${normalizedHandle}' is already linked to another monitored entity in this workspace.`);
        }

        if (existingLinkRes.rows.length > 0) {
          // Update handle
          await client.query(
            `UPDATE entity_source_links 
             SET platform_identifier = $1, is_active = true, updated_at = now()
             WHERE id = $2`,
            [normalizedHandle, existingLinkRes.rows[0].id]
          );
        } else {
          // Create new link
          await client.query(
            `INSERT INTO entity_source_links (monitored_entity_id, source_id, platform_identifier, is_active)
             VALUES ($1, $2, $3, true)`,
            [entityId, sourceId, normalizedHandle]
          );
        }
      } else {
        // If handle is empty/removed, deactivate the link
        if (existingLinkRes.rows.length > 0) {
          await client.query(
            `UPDATE entity_source_links 
             SET is_active = false, updated_at = now() 
             WHERE id = $1`,
            [existingLinkRes.rows[0].id]
          );
        }
      }

      await client.query('COMMIT');

      // Fetch the updated entity structure with links
      const finalRes = await query<any>(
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
               'is_active', esl.is_active
             ))
             FROM entity_source_links esl
             WHERE esl.monitored_entity_id = me.id
           ) as source_links
         FROM monitored_entities me
         WHERE me.id = $1`,
        [entityId]
      );
      
      const updatedEntity = finalRes.rows[0];
      updatedEntity.source_links = updatedEntity.source_links || [];

      return NextResponse.json({ entity: updatedEntity });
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
    console.error('API Error in PUT /api/monitored-entities/[entityId]:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}

export async function DELETE(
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

    // 3. Perform delete
    const deleteRes = await query(
      'DELETE FROM monitored_entities WHERE id = $1 AND workspace_id = $2 RETURNING id',
      [entityId, workspaceId]
    );

    if (deleteRes.rows.length === 0) {
      return NextResponse.json(
        { error: 'Not Found', message: 'Monitored entity not found in this workspace.' },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, deleted_id: entityId });
  } catch (err: any) {
    console.error('API Error in DELETE /api/monitored-entities/[entityId]:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
