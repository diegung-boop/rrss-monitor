'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useWorkspace } from '../../context/workspace-context';
import { 
  Users, 
  Rss, 
  Layers, 
  Activity, 
  TrendingUp, 
  AlertTriangle, 
  CheckCircle, 
  Clock, 
  RefreshCw,
  ArrowUpRight,
  ArrowDownRight,
  Sparkles,
  ExternalLink
} from 'lucide-react';

interface TelemetryOverview {
  monitoredEntitiesCount: number;
  connectedSourcesCount: number;
  collectedContent24h: number;
  collectedContentPreceding24h: number;
  hasSufficientHistory: boolean;
  recentJobs: Array<{
    id: string;
    job_type: string;
    status: string;
    target_identifier: string;
    created_at: string;
    completed_at: string | null;
    error_message: string | null;
  }>;
  actorGrowth: Array<{
    actor_id: string;
    display_name: string | null;
    platform_username: string;
    avatar_url: string | null;
    last_value: number;
    baseline_value: number;
    growth_delta: number;
    growth_percentage: number;
  }>;
  topEngagementContent: Array<{
    id: string;
    content_type: string;
    url: string | null;
    body: string | null;
    current_likes: number;
    current_comments_count: number;
    current_views: number | null;
    published_at: string;
    author_name: string | null;
    author_username: string;
    author_avatar: string | null;
  }>;
}

export default function OverviewPage() {
  const router = useRouter();
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();
  const [data, setData] = useState<TelemetryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchOverview = async (workspaceId: string) => {
    try {
      setLoading(true);
      setError(null);
      
      const res = await fetch(`/api/workspaces/${workspaceId}/overview`);
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new Error('Access denied. Please check your workspace authorization.');
        }
        throw new Error('Failed to fetch workspace overview telemetry.');
      }
      
      const json = await res.json();
      setData(json);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading dashboard telemetry.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (currentWorkspace?.id) {
      fetchOverview(currentWorkspace.id);
    }
  }, [currentWorkspace?.id]);

  if (workspaceLoading || (loading && !data)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Retrieving workspace telemetry insights...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Overview Telemetry Failure</h3>
        <p className="error-message">{error}</p>
        {currentWorkspace?.id && (
          <button 
            className="retry-button" 
            onClick={() => fetchOverview(currentWorkspace.id)}
          >
            Retry Telemetry Fetch
          </button>
        )}
      </div>
    );
  }

  if (!currentWorkspace) {
    return (
      <div className="placeholder-container">
        <Layers className="placeholder-icon" size={48} />
        <h3 className="placeholder-title">No Active Workspace Selected</h3>
        <p className="placeholder-text">Please select a workspace from the header navigation to view system highlights.</p>
      </div>
    );
  }

  // Calculate stats for collection jobs (success rate depends strictly on terminal runs: completed vs failed)
  const recentJobsList = data?.recentJobs || [];
  const terminalJobs = recentJobsList.filter(j => ['completed', 'failed'].includes(j.status));
  const completedJobsCount = terminalJobs.filter(j => j.status === 'completed').length;
  const failedJobsCount = terminalJobs.filter(j => j.status === 'failed').length;
  const runningJobsCount = recentJobsList.filter(j => ['running', 'processing', 'dispatched', 'pending'].includes(j.status)).length;
  
  const totalTerminalJobs = terminalJobs.length;
  const jobSuccessRate = totalTerminalJobs > 0 
    ? Math.round((completedJobsCount / totalTerminalJobs) * 100) 
    : null;

  // Calculate 24h content growth delta
  const count24h = data?.collectedContent24h || 0;
  const countPreceding24h = data?.collectedContentPreceding24h || 0;
  const hasHistory = data?.hasSufficientHistory || false;
  
  let percentageGrowth = 0;
  let isPositiveGrowth = true;
  if (hasHistory && countPreceding24h > 0) {
    percentageGrowth = Math.round(((count24h - countPreceding24h) / countPreceding24h) * 100);
    isPositiveGrowth = percentageGrowth >= 0;
  } else if (hasHistory && countPreceding24h === 0 && count24h > 0) {
    percentageGrowth = 100;
    isPositiveGrowth = true;
  }

  return (
    <div className="overview-dashboard-wrapper">
      
      {/* 1. Main Telemetry Cards Grid */}
      <div className="overview-metrics-grid">
        
        {/* Card 1: Monitored Entities */}
        <div className="metric-glass-card">
          <div className="metric-header">
            <span className="metric-label">Monitored Subjects</span>
            <div className="metric-icon-wrapper purple-glow">
              <Users size={20} />
            </div>
          </div>
          <div className="metric-value">{data?.monitoredEntitiesCount || 0}</div>
          <div className="metric-subtext">Active entities defined in workspace</div>
        </div>

        {/* Card 2: Connected Channels */}
        <div className="metric-glass-card">
          <div className="metric-header">
            <span className="metric-label">Active Channels</span>
            <div className="metric-icon-wrapper cyan-glow">
              <Rss size={20} />
            </div>
          </div>
          <div className="metric-value">{data?.connectedSourcesCount || 0}</div>
          <div className="metric-subtext">Connected platform source endpoints</div>
        </div>

        {/* Card 3: Ingested Content (24h) */}
        <div className="metric-glass-card">
          <div className="metric-header">
            <span className="metric-label">Ingested Items (24h)</span>
            <div className="metric-icon-wrapper green-glow">
              <Activity size={20} />
            </div>
          </div>
          <div className="metric-value">{count24h}</div>
          <div className="metric-growth-indicator">
            {hasHistory ? (
              <span className={`growth-badge ${isPositiveGrowth ? 'positive' : 'negative'}`}>
                {isPositiveGrowth ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
                {Math.abs(percentageGrowth)}% vs yesterday
              </span>
            ) : (
              <span className="growth-badge neutral">
                <Clock size={12} /> Insufficient historical data
              </span>
            )}
          </div>
        </div>

        {/* Card 4: Collector Success Rate */}
        <div className="metric-glass-card">
          <div className="metric-header">
            <span className="metric-label">Job Success Rate</span>
            <div className="metric-icon-wrapper gold-glow">
              <CheckCircle size={20} />
            </div>
          </div>
          <div className="metric-value">
            {jobSuccessRate !== null ? `${jobSuccessRate}%` : 'N/A'}
          </div>
          <div className="metric-subtext">
            {totalTerminalJobs > 0 
              ? `Based on the last ${totalTerminalJobs} terminal runs`
              : 'No completed or failed runs yet'
            }
          </div>
        </div>

      </div>

      {/* 2. Detailed Intelligence Section */}
      <div className="intelligence-flex-grid">
        
        {/* Column A: Pipeline Jobs and Subject Growth */}
        <div className="intelligence-column-left">
          
          {/* Section A.1: Collection Jobs Health */}
          <div className="dashboard-section-card">
            <div className="section-card-header">
              <h3 className="section-title">Collector Health Logs</h3>
              <div className="status-overview-row">
                {runningJobsCount > 0 && <span className="status-badge running">{runningJobsCount} active</span>}
                {failedJobsCount > 0 && <span className="status-badge failed">{failedJobsCount} failed</span>}
              </div>
            </div>
            
            {recentJobsList.length === 0 ? (
              <div className="empty-state-inner">
                <Clock size={32} />
                <p>No collection runs logged. Ingested profiles will dispatch status updates here.</p>
              </div>
            ) : (
              <div className="table-responsive">
                <table className="telemetry-table">
                  <thead>
                    <tr>
                      <th>Job Target</th>
                      <th>Type</th>
                      <th>Started At</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentJobsList.slice(0, 5).map((job) => (
                      <tr key={job.id}>
                        <td className="table-cell-bold truncate-text-max">{job.target_identifier || 'Platform link'}</td>
                        <td><span className="job-type-label">{job.job_type}</span></td>
                        <td>{new Date(job.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</td>
                        <td>
                          <span className={`status-badge-mini ${job.status}`}>
                            {job.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Section A.2: Subject Delta Growth */}
          <div className="dashboard-section-card">
            <div className="section-card-header">
              <h3 className="section-title">Follower Growth Deltas (Last 7d)</h3>
              <TrendingUp size={18} className="purple-accent" />
            </div>

            {(!data?.actorGrowth || data.actorGrowth.length === 0) ? (
              <div className="empty-state-inner">
                <Clock size={32} />
                <p>No growth trends detected. Run multiple collections over time to chart followers delta changes.</p>
              </div>
            ) : (
              <div className="growth-list">
                {data.actorGrowth.map((actor) => (
                  <div key={actor.actor_id} className="growth-list-item">
                    <div className="actor-profile-info">
                      <div className="actor-avatar-wrapper">
                        {actor.avatar_url ? (
                          <img src={actor.avatar_url} alt={actor.display_name || actor.platform_username} />
                        ) : (
                          <div className="actor-avatar-fallback">
                            {(actor.display_name || actor.platform_username).charAt(0).toUpperCase()}
                          </div>
                        )}
                      </div>
                      <div className="actor-names">
                        <div className="actor-display-name">{actor.display_name || actor.platform_username}</div>
                        <div className="actor-username">@{actor.platform_username}</div>
                      </div>
                    </div>
                    <div className="growth-values">
                      <div className="growth-delta-number">+{actor.growth_delta.toLocaleString()}</div>
                      <div className="growth-pct-number">+{actor.growth_percentage}%</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>

        {/* Column B: Top Engagement Highlights */}
        <div className="intelligence-column-right">
          
          <div className="dashboard-section-card full-height">
            <div className="section-card-header">
              <h3 className="section-title">Top Engagement Content</h3>
              <Sparkles size={18} className="gold-accent" />
            </div>

            {(!data?.topEngagementContent || data.topEngagementContent.length === 0) ? (
              <div className="empty-state-inner">
                <Clock size={32} />
                <p>No contents ingested. Run a profile/post collector dispatch to view trending engagement stats.</p>
              </div>
            ) : (
              <div className="trending-highlights-list">
                {data.topEngagementContent.map((item) => (
                  <div
                    key={item.id}
                    className="trending-item-card"
                    role="button"
                    tabIndex={0}
                    style={{ cursor: 'pointer' }}
                    onClick={() => router.push(`/feed/${item.id}`)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        router.push(`/feed/${item.id}`);
                      }
                    }}
                  >
                    <div className="trending-item-header">
                      <div className="item-author-profile">
                        <div className="item-author-avatar">
                          {item.author_avatar ? (
                            <img src={item.author_avatar} alt={item.author_name || item.author_username} />
                          ) : (
                            <div className="actor-avatar-fallback">
                              {(item.author_name || item.author_username).charAt(0).toUpperCase()}
                            </div>
                          )}
                        </div>
                        <div className="item-author-meta">
                          <span className="item-author-name">{item.author_name || item.author_username}</span>
                          <span className="item-publish-date">
                            {new Date(item.published_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                          </span>
                        </div>
                      </div>
                      
                      {item.url && (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="item-external-link"
                          title="Open original post link"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <ExternalLink size={14} />
                        </a>
                      )}
                    </div>

                    <div className="trending-item-body">
                      {item.body 
                        ? (item.body.length > 180 ? `${item.body.substring(0, 180)}...` : item.body)
                        : <em className="text-muted">No text caption content</em>
                      }
                    </div>

                    <div className="trending-item-footer">
                      <span className="interaction-badge font-bold">
                        ❤️ {item.current_likes.toLocaleString()} likes
                      </span>
                      <span className="interaction-badge font-bold">
                        💬 {item.current_comments_count.toLocaleString()} comments
                      </span>
                      {item.current_views !== null && item.current_views !== undefined && (
                        <span className="interaction-badge font-bold">
                          👁️ {item.current_views.toLocaleString()} views
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>

      </div>

    </div>
  );
}
