import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../../lib/auth';
import { query } from '../../../../../../../lib/db';

type SortMode = 'recent' | 'top';
const SORT_MODES: SortMode[] = ['recent', 'top'];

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

export async function GET(
  request: Request,
  { params }: { params: Promise<{ workspaceId: string; contentId: string }> }
) {
  try {
    const { workspaceId, contentId } = await params;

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

    const ownerRes = await query(
      'SELECT 1 FROM contents c JOIN sources s ON s.id = c.source_id WHERE c.id = $1 AND s.workspace_id = $2',
      [contentId, workspaceId]
    );
    if (ownerRes.rows.length === 0) {
      return NextResponse.json({ error: 'Not Found', message: 'Content not found in this workspace.' }, { status: 404 });
    }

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

    const sortKeyExpr = sort === 'top' ? 'i.current_likes' : 'COALESCE(i.published_at, i.first_collected_at)';
    const values: any[] = [contentId];
    const conditions: string[] = ['i.content_id = $1'];

    if (cursor) {
      values.push(cursor.v, cursor.id);
      const castV = sort === 'top' ? '::bigint' : '::timestamptz';
      conditions.push(`(${sortKeyExpr}, i.id) < ($${values.length - 1}${castV}, $${values.length}::uuid)`);
    }

    values.push(limit + 1);
    const limitParamIndex = values.length;

    const sql = `
      SELECT i.id, i.body, i.current_likes, i.published_at, i.first_collected_at,
             i.author_username, i.author_external_id,
             a.id AS actor_id, a.display_name, a.platform_username, a.avatar_url
      FROM interactions i
      LEFT JOIN actors a ON a.id = i.actor_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${sortKeyExpr} DESC, i.id DESC
      LIMIT $${limitParamIndex}
    `;

    const res = await query<any>(sql, values);
    const rows = res.rows;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    const items = pageRows.map((r) => ({
      id: r.id,
      body: r.body,
      current_likes: r.current_likes,
      published_at: r.published_at,
      first_collected_at: r.first_collected_at,
      author: r.actor_id
        ? { id: r.actor_id, display_name: r.display_name, platform_username: r.platform_username, avatar_url: r.avatar_url }
        : null,
      author_username_fallback: r.actor_id ? null : r.author_username || r.author_external_id || null,
    }));

    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1];
      const v = sort === 'top' ? last.current_likes : new Date(last.published_at ?? last.first_collected_at).toISOString();
      nextCursor = encodeCursor({ s: sort, v, id: last.id });
    }

    return NextResponse.json({ items, next_cursor: nextCursor, has_more: hasMore });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/contents/[contentId]/interactions:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
