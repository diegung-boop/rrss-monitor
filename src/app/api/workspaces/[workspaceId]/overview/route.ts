import { NextResponse } from 'next/server';
import { getUserFromRequest, checkWorkspaceAuthorization } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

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

    // 3. Telemetry queries execution inside the authorized workspace context

    // Metric A: Active monitored entities count
    const activeEntitiesRes = await query<{ count: string }>(
      'SELECT COUNT(id) AS count FROM monitored_entities WHERE workspace_id = $1 AND is_active = true',
      [workspaceId]
    );
    const monitoredEntitiesCount = parseInt(activeEntitiesRes.rows[0]?.count || '0', 10);

    // Metric B: Connected sources count
    const connectedSourcesRes = await query<{ count: string }>(
      'SELECT COUNT(id) AS count FROM sources WHERE workspace_id = $1 AND is_active = true',
      [workspaceId]
    );
    const connectedSourcesCount = parseInt(connectedSourcesRes.rows[0]?.count || '0', 10);

    // Metric C: Collected content in the last 24h & preceding 24h period comparison
    const content24hRes = await query<{ count: string }>(
      `SELECT COUNT(id) AS count FROM contents 
       WHERE source_id IN (SELECT id FROM sources WHERE workspace_id = $1)
         AND first_collected_at >= NOW() - INTERVAL '24 hours'`,
      [workspaceId]
    );
    const collectedContent24h = parseInt(content24hRes.rows[0]?.count || '0', 10);

    const contentPreceding24hRes = await query<{ count: string }>(
      `SELECT COUNT(id) AS count FROM contents 
       WHERE source_id IN (SELECT id FROM sources WHERE workspace_id = $1)
         AND first_collected_at >= NOW() - INTERVAL '48 hours'
         AND first_collected_at < NOW() - INTERVAL '24 hours'`,
      [workspaceId]
    );
    const collectedContentPreceding24h = parseInt(contentPreceding24hRes.rows[0]?.count || '0', 10);

    // Verify if we have sufficient historical telemetry for period comparison
    const earliestContentRes = await query<{ earliest: Date | null }>(
      `SELECT MIN(first_collected_at) AS earliest FROM contents 
       WHERE source_id IN (SELECT id FROM sources WHERE workspace_id = $1)`,
      [workspaceId]
    );
    const earliestCollected = earliestContentRes.rows[0]?.earliest;
    
    // History is sufficient only if we have telemetry captured more than 24 hours ago
    const hasSufficientHistory = earliestCollected 
      ? new Date(earliestCollected).getTime() < Date.now() - (24 * 60 * 60 * 1000)
      : false;

    // Metric D: Recent collector jobs status (last 10 jobs)
    const recentJobsRes = await query<any>(
      `SELECT id, job_type, status, target_identifier, created_at, completed_at, error_message
       FROM collection_jobs
       WHERE workspace_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [workspaceId]
    );
    const recentJobs = recentJobsRes.rows;

    // Metric E: Actor follower growth delta in the last 7 days (relative to NOW() - 7 days baseline)
    const actorGrowthRes = await query<any>(
      `WITH latest_snapshots AS (
         SELECT DISTINCT ON (entity_id)
           entity_id,
           value as last_value,
           captured_at as last_captured_at
         FROM metric_snapshots s
         JOIN sources src ON s.source_id = src.id
         WHERE src.workspace_id = $1 
           AND s.entity_type = 'actor' 
           AND s.metric_name = 'followers'
         ORDER BY entity_id, captured_at DESC
       ),
       baseline_snapshots AS (
         SELECT DISTINCT ON (entity_id)
           entity_id,
           value as baseline_value,
           captured_at as baseline_captured_at
         FROM metric_snapshots s
         JOIN sources src ON s.source_id = src.id
         WHERE src.workspace_id = $1 
           AND s.entity_type = 'actor' 
           AND s.metric_name = 'followers'
           AND s.captured_at <= NOW() - INTERVAL '7 days'
         ORDER BY entity_id, captured_at DESC
       )
       SELECT 
         a.id as actor_id,
         a.display_name,
         a.platform_username,
         a.avatar_url,
         ls.last_value,
         bs.baseline_value,
         (ls.last_value - bs.baseline_value) as growth_delta,
         CASE 
           WHEN bs.baseline_value > 0 THEN ROUND(((ls.last_value - bs.baseline_value)::numeric / bs.baseline_value) * 100, 2)
           ELSE 0
         END as growth_percentage
       FROM actors a
       JOIN latest_snapshots ls ON a.id = ls.entity_id
       JOIN baseline_snapshots bs ON a.id = bs.entity_id
       WHERE ls.last_captured_at > bs.baseline_captured_at
       ORDER BY growth_delta DESC
       LIMIT 5`,
      [workspaceId]
    );
    const actorGrowth = actorGrowthRes.rows.map(r => ({
      ...r,
      growth_delta: parseInt(r.growth_delta || '0', 10),
      growth_percentage: parseFloat(r.growth_percentage || '0')
    }));

    // Metric F: Top Engagement Content collected in the workspace (top 5 posts by likes + comments)
    const topEngagementRes = await query<any>(
      `SELECT 
         c.id,
         c.external_id,
         c.content_type,
         c.url,
         c.body,
         c.media_type,
         c.media_urls,
         c.current_likes,
         c.current_comments_count,
         c.current_views,
         c.published_at,
         a.display_name as author_name,
         a.platform_username as author_username,
         a.avatar_url as author_avatar
       FROM contents c
       JOIN actors a ON c.actor_id = a.id
       WHERE c.source_id IN (SELECT id FROM sources WHERE workspace_id = $1)
       ORDER BY (c.current_likes + c.current_comments_count) DESC
       LIMIT 5`,
      [workspaceId]
    );
    const topEngagementContent = topEngagementRes.rows;

    return NextResponse.json({
      monitoredEntitiesCount,
      connectedSourcesCount,
      collectedContent24h,
      collectedContentPreceding24h,
      hasSufficientHistory,
      recentJobs,
      actorGrowth,
      topEngagementContent
    });
  } catch (err: any) {
    console.error('API Error in /api/workspaces/[workspaceId]/overview:', err);
    return NextResponse.json(
      { error: 'Internal Server Error', details: err.message },
      { status: 500 }
    );
  }
}
