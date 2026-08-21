import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../../lib/auth';
import { query } from '../../../../../../lib/db';
import { MetricSnapshotRepository } from '../../../../../../repositories/metric-snapshot.repository';

const CONTENT_METRICS = ['likes', 'comments_count', 'views'] as const;
type ContentMetric = (typeof CONTENT_METRICS)[number];

const metricRepo = new MetricSnapshotRepository();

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

    // Fetching by content_id AND workspace_id in the same query both validates ownership
    // (0 rows -> not found or belongs to another tenant) and fetches everything needed.
    const contentRes = await query<any>(
      `SELECT c.id, c.content_type, c.url, c.body, c.media_type, c.media_urls,
              c.current_likes, c.current_comments_count, c.current_views, c.current_shares,
              c.published_at, c.first_collected_at,
              a.id AS actor_id, a.display_name, a.platform_username, a.avatar_url,
              s.type AS source_type, s.name AS source_name
       FROM contents c
       JOIN actors a ON a.id = c.actor_id
       JOIN sources s ON s.id = c.source_id
       WHERE c.id = $1 AND s.workspace_id = $2`,
      [contentId, workspaceId]
    );

    if (contentRes.rows.length === 0) {
      return NextResponse.json({ error: 'Not Found', message: 'Content not found in this workspace.' }, { status: 404 });
    }
    const c = contentRes.rows[0];

    const snapshots = await metricRepo.findByEntity('content', contentId);
    const grouped: Record<ContentMetric, Array<{ captured_at: Date; value: number }>> = {
      likes: [],
      comments_count: [],
      views: [],
    };
    for (const snap of snapshots) {
      if ((CONTENT_METRICS as readonly string[]).includes(snap.metric_name as string)) {
        grouped[snap.metric_name as ContentMetric].push({ captured_at: snap.captured_at, value: snap.value });
      }
    }

    const currentByMetric: Record<ContentMetric, number | null> = {
      likes: c.current_likes,
      comments_count: c.current_comments_count,
      views: c.current_views,
    };

    const metricsHistory: Record<ContentMetric, { hasSufficientHistory: boolean; current: number | null; points: Array<{ captured_at: Date; value: number }> }> = {
      likes: { hasSufficientHistory: false, current: null, points: [] },
      comments_count: { hasSufficientHistory: false, current: null, points: [] },
      views: { hasSufficientHistory: false, current: null, points: [] },
    };
    for (const metric of CONTENT_METRICS) {
      metricsHistory[metric] = {
        hasSufficientHistory: grouped[metric].length >= 2,
        current: currentByMetric[metric],
        points: grouped[metric],
      };
    }

    return NextResponse.json({
      id: c.id,
      content_type: c.content_type,
      url: c.url,
      body: c.body,
      media_type: c.media_type,
      media_urls: c.media_urls,
      current_likes: c.current_likes,
      current_comments_count: c.current_comments_count,
      current_views: c.current_views,
      current_shares: c.current_shares,
      published_at: c.published_at,
      first_collected_at: c.first_collected_at,
      author: {
        id: c.actor_id,
        display_name: c.display_name,
        platform_username: c.platform_username,
        avatar_url: c.avatar_url,
      },
      source: { type: c.source_type, name: c.source_name },
      metrics_history: metricsHistory,
    });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/contents/[contentId]:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
