import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

type SortMode = 'recent' | 'oldest' | 'engagement';
const SORT_MODES: SortMode[] = ['recent', 'oldest', 'engagement'];

interface Cursor {
  s: SortMode;
  v: string | number;
  id: string;
}

function decodeCursor(raw: string): Cursor {
  const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf-8'));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !SORT_MODES.includes(parsed.s) ||
    (typeof parsed.v !== 'string' && typeof parsed.v !== 'number') ||
    typeof parsed.id !== 'string'
  ) {
    throw new Error('Malformed cursor payload');
  }
  return parsed as Cursor;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64');
}

function effectiveTime(row: { published_at: Date | string | null; first_collected_at: Date | string }): string {
  const v = row.published_at ?? row.first_collected_at;
  return new Date(v as any).toISOString();
}

function engagementScore(row: { current_likes: number; current_comments_count: number }): number {
  return (row.current_likes || 0) + (row.current_comments_count || 0);
}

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

    // 2. Validate workspace authorization
    const isAuthorized = await checkWorkspaceAuthorization(user.id, workspaceId);
    if (!isAuthorized) {
      return NextResponse.json(
        { error: 'Forbidden', message: 'You do not have access to this workspace' },
        { status: 403 }
      );
    }

    // 3. Parse & validate query params
    const { searchParams } = new URL(request.url);

    const sortParam = searchParams.get('sort') || 'recent';
    if (!SORT_MODES.includes(sortParam as SortMode)) {
      return NextResponse.json(
        { error: 'Bad Request', message: `Invalid sort value. Must be one of: ${SORT_MODES.join(', ')}` },
        { status: 400 }
      );
    }
    const sort = sortParam as SortMode;

    let cursor: Cursor | null = null;
    const cursorParam = searchParams.get('cursor');
    if (cursorParam) {
      try {
        cursor = decodeCursor(cursorParam);
      } catch {
        return NextResponse.json({ error: 'Bad Request', message: 'Invalid cursor.' }, { status: 400 });
      }
      if (cursor.s !== sort) {
        return NextResponse.json(
          { error: 'Bad Request', message: 'Cursor does not match the requested sort order.' },
          { status: 400 }
        );
      }
    }

    let limit = parseInt(searchParams.get('limit') || '20', 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 20;
    if (limit > 50) limit = 50;

    const sourceType = searchParams.get('source') || null;
    const contentType = searchParams.get('contentType') || null;
    const entityId = searchParams.get('entityId') || null;
    const actorId = searchParams.get('actorId') || null;
    const q = (searchParams.get('q') || '').trim() || null;

    const dateFromRaw = searchParams.get('dateFrom');
    const dateToRaw = searchParams.get('dateTo');
    let dateFrom: string | null = null;
    let dateTo: string | null = null;
    if (dateFromRaw) {
      const d = new Date(dateFromRaw);
      if (isNaN(d.getTime())) {
        return NextResponse.json({ error: 'Bad Request', message: 'Invalid dateFrom.' }, { status: 400 });
      }
      dateFrom = d.toISOString();
    }
    if (dateToRaw) {
      const d = new Date(dateToRaw);
      if (isNaN(d.getTime())) {
        return NextResponse.json({ error: 'Bad Request', message: 'Invalid dateTo.' }, { status: 400 });
      }
      dateTo = d.toISOString();
    }

    // 4. Validate identity filters belong to this workspace (explicit, testable cross-tenant guard)
    if (entityId) {
      const res = await query('SELECT 1 FROM monitored_entities WHERE id = $1 AND workspace_id = $2', [entityId, workspaceId]);
      if (res.rows.length === 0) {
        return NextResponse.json({ error: 'Not Found', message: 'Monitored entity not found in this workspace.' }, { status: 404 });
      }
    }
    if (actorId) {
      const res = await query(
        'SELECT 1 FROM actors a JOIN sources s ON s.id = a.source_id WHERE a.id = $1 AND s.workspace_id = $2',
        [actorId, workspaceId]
      );
      if (res.rows.length === 0) {
        return NextResponse.json({ error: 'Not Found', message: 'Actor not found in this workspace.' }, { status: 404 });
      }
    }

    // 5. Resolve the workspace's source_ids up front (0-few rows) so the main query can
    //    filter contents.source_id = ANY(...) directly instead of joining sources inline.
    const sourcesRes = await query<{ id: string; type: string; name: string | null }>(
      `SELECT id, type, name FROM sources WHERE workspace_id = $1 AND is_active = true${sourceType ? ' AND type = $2' : ''}`,
      sourceType ? [workspaceId, sourceType] : [workspaceId]
    );
    const sourcesMap = new Map(sourcesRes.rows.map((s) => [s.id, s]));
    const sourceIds = sourcesRes.rows.map((s) => s.id);

    if (sourceIds.length === 0) {
      return NextResponse.json({ items: [], next_cursor: null, has_more: false });
    }

    // 6. Resolve monitored entity -> actors via platform identity (entity_source_links.actor_id
    //    is never populated anywhere in the ingestion pipeline, see plan notes), unless actorId
    //    was given directly (more specific, takes precedence).
    let actorIds: string[] | null = null;
    if (actorId) {
      actorIds = [actorId];
    } else if (entityId) {
      const resolved = await query<{ actor_id: string }>(
        `SELECT DISTINCT a.id AS actor_id
         FROM entity_source_links esl
         JOIN actors a ON a.source_id = esl.source_id AND LOWER(a.platform_username) = esl.platform_identifier
         WHERE esl.monitored_entity_id = $1 AND esl.is_active = true`,
        [entityId]
      );
      actorIds = resolved.rows.map((r) => r.actor_id);
      if (actorIds.length === 0) {
        return NextResponse.json({ items: [], next_cursor: null, has_more: false });
      }
    }

    // 7. Build the main content query.
    // Deliberate: use a scalar "= $1" instead of "= ANY($1)" when there's exactly one source_id
    // (true for every workspace today, since sources has UNIQUE(workspace_id, type) and only
    // Instagram exists). Verified via EXPLAIN ANALYZE against realistic multi-tenant data that
    // Postgres will NOT use idx_contents_source_effective_time / idx_contents_source_engagement
    // to provide pre-sorted, LIMIT-terminated output when the source_id predicate is wrapped in
    // ANY(array) — even for a single-element array, it falls back to a Bitmap Scan + full Sort
    // over every matching row. With a plain scalar equality the same indexes are used via a
    // forward/backward Index Scan that stops right at LIMIT. The ANY(array) form is kept as the
    // fallback for a future multi-source workspace, where it still uses source_id as an index
    // filter condition (bounded by matching rows, not a full table scan) even though it can't
    // avoid the Sort in that case.
    const conditions: string[] = [sourceIds.length === 1 ? 'c.source_id = $1' : 'c.source_id = ANY($1)'];
    const values: any[] = [sourceIds.length === 1 ? sourceIds[0] : sourceIds];

    if (actorIds) {
      values.push(actorIds);
      conditions.push(`c.actor_id = ANY($${values.length})`);
    }
    if (contentType) {
      values.push(contentType);
      conditions.push(`c.content_type = $${values.length}`);
    }
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`COALESCE(c.published_at, c.first_collected_at) >= $${values.length}::timestamptz`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`COALESCE(c.published_at, c.first_collected_at) <= $${values.length}::timestamptz`);
    }
    if (q) {
      values.push(q);
      conditions.push(`to_tsvector('portuguese', coalesce(c.body, '')) @@ plainto_tsquery('portuguese', $${values.length})`);
    }

    const sortKeyExpr = sort === 'engagement' ? '(c.current_likes + c.current_comments_count)' : 'COALESCE(c.published_at, c.first_collected_at)';
    const direction = sort === 'oldest' ? 'ASC' : 'DESC';
    const compareOp = sort === 'oldest' ? '>' : '<';

    if (cursor) {
      values.push(cursor.v);
      values.push(cursor.id);
      const castV = sort === 'engagement' ? '::bigint' : '::timestamptz';
      conditions.push(`(${sortKeyExpr}, c.id) ${compareOp} ($${values.length - 1}${castV}, $${values.length}::uuid)`);
    }

    values.push(limit + 1);
    const limitParamIndex = values.length;

    const sql = `
      SELECT c.id, c.content_type, c.url, c.body, c.media_type, c.media_urls,
             c.current_likes, c.current_comments_count, c.current_views, c.current_shares,
             c.published_at, c.first_collected_at, c.source_id,
             a.id AS actor_id, a.display_name, a.platform_username, a.avatar_url
      FROM contents c
      JOIN actors a ON a.id = c.actor_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${sortKeyExpr} ${direction}, c.id ${direction}
      LIMIT $${limitParamIndex}
    `;

    const contentRes = await query<any>(sql, values);
    const rows = contentRes.rows;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    const items = pageRows.map((r) => ({
      id: r.id,
      content_type: r.content_type,
      url: r.url,
      body: r.body,
      media_type: r.media_type,
      media_urls: r.media_urls,
      current_likes: r.current_likes,
      current_comments_count: r.current_comments_count,
      current_views: r.current_views,
      current_shares: r.current_shares,
      published_at: r.published_at,
      first_collected_at: r.first_collected_at,
      author: {
        id: r.actor_id,
        display_name: r.display_name,
        platform_username: r.platform_username,
        avatar_url: r.avatar_url,
      },
      source: sourcesMap.has(r.source_id)
        ? { type: sourcesMap.get(r.source_id)!.type, name: sourcesMap.get(r.source_id)!.name }
        : null,
    }));

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      const v = sort === 'engagement' ? engagementScore(last) : effectiveTime(last);
      nextCursor = encodeCursor({ s: sort, v, id: last.id });
    }

    return NextResponse.json({ items, next_cursor: nextCursor, has_more: hasMore });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/feed:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
