'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useWorkspace } from '../../../../context/workspace-context';
import {
  ArrowLeft,
  Layers,
  AlertTriangle,
  RefreshCw,
  ExternalLink,
  PlayCircle,
  Clock,
  ArrowUpRight,
  ArrowDownRight,
  SearchX,
} from 'lucide-react';

type CommentSort = 'recent' | 'top';

interface MetricHistory {
  hasSufficientHistory: boolean;
  current: number | null;
  points: Array<{ captured_at: string; value: number }>;
}

interface ContentDetail {
  id: string;
  content_type: string | null;
  url: string | null;
  body: string | null;
  media_type: string | null;
  media_urls: string[];
  current_likes: number;
  current_comments_count: number;
  current_views: number | null;
  current_shares: number | null;
  published_at: string | null;
  first_collected_at: string;
  author: { id: string; display_name: string | null; platform_username: string | null; avatar_url: string | null };
  source: { type: string; name: string | null };
  metrics_history: { likes: MetricHistory; comments_count: MetricHistory; views: MetricHistory };
}

interface CommentItem {
  id: string;
  body: string | null;
  current_likes: number;
  published_at: string | null;
  first_collected_at: string;
  author: { id: string; display_name: string | null; platform_username: string | null; avatar_url: string | null } | null;
  author_username_fallback: string | null;
}

interface CommentsResponse {
  items: CommentItem[];
  next_cursor: string | null;
  has_more: boolean;
}

function timestampLabel(item: { published_at: string | null; first_collected_at: string }): { text: string; collectedFallback: boolean } {
  if (item.published_at) {
    return { text: new Date(item.published_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), collectedFallback: false };
  }
  return { text: new Date(item.first_collected_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), collectedFallback: true };
}

function MetricHistoryChip({ label, icon, data }: { label: string; icon: string; data: MetricHistory }) {
  if (data.current === null) return null;
  const delta = data.hasSufficientHistory ? data.points[data.points.length - 1].value - data.points[0].value : null;
  return (
    <div className="metric-history-chip">
      <span className="interaction-badge">
        {icon} {data.current.toLocaleString()} {label}
      </span>
      {data.hasSufficientHistory && delta !== null ? (
        <span className={`growth-badge ${delta >= 0 ? 'positive' : 'negative'}`}>
          {delta >= 0 ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
          {Math.abs(delta).toLocaleString()} since first tracked
        </span>
      ) : (
        <span className="growth-badge neutral">
          <Clock size={12} /> Insufficient historical data
        </span>
      )}
    </div>
  );
}

export default function ContentDetailPage() {
  const params = useParams<{ contentId: string }>();
  const contentId = params.contentId;
  const router = useRouter();
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();

  const [content, setContent] = useState<ContentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [commentSort, setCommentSort] = useState<CommentSort>('recent');
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [commentsCursor, setCommentsCursor] = useState<string | null>(null);
  const [commentsHasMore, setCommentsHasMore] = useState(false);
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [commentsLoadingMore, setCommentsLoadingMore] = useState(false);

  const fetchContent = useCallback(async (workspaceId: string) => {
    try {
      setLoading(true);
      setError(null);
      setNotFound(false);
      const res = await fetch(`/api/workspaces/${workspaceId}/contents/${contentId}`);
      if (res.status === 404) {
        setNotFound(true);
        return;
      }
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new Error('Access denied. Please check your workspace authorization.');
        }
        throw new Error('Failed to load this content.');
      }
      const data: ContentDetail = await res.json();
      setContent(data);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading this content.');
    } finally {
      setLoading(false);
    }
  }, [contentId]);

  const fetchFirstCommentsPage = useCallback(async (workspaceId: string, sort: CommentSort) => {
    try {
      setCommentsLoading(true);
      const res = await fetch(`/api/workspaces/${workspaceId}/contents/${contentId}/interactions?sort=${sort}`);
      if (!res.ok) throw new Error('Failed to load comments.');
      const data: CommentsResponse = await res.json();
      setComments(data.items);
      setCommentsCursor(data.next_cursor);
      setCommentsHasMore(data.has_more);
    } catch (err) {
      console.error(err);
    } finally {
      setCommentsLoading(false);
    }
  }, [contentId]);

  const fetchNextCommentsPage = async () => {
    if (!currentWorkspace?.id || !commentsCursor || commentsLoadingMore) return;
    try {
      setCommentsLoadingMore(true);
      const res = await fetch(
        `/api/workspaces/${currentWorkspace.id}/contents/${contentId}/interactions?sort=${commentSort}&cursor=${encodeURIComponent(commentsCursor)}`
      );
      if (!res.ok) throw new Error('Failed to load more comments.');
      const data: CommentsResponse = await res.json();
      setComments((prev) => [...prev, ...data.items]);
      setCommentsCursor(data.next_cursor);
      setCommentsHasMore(data.has_more);
    } catch (err) {
      console.error(err);
    } finally {
      setCommentsLoadingMore(false);
    }
  };

  useEffect(() => {
    if (currentWorkspace?.id) fetchContent(currentWorkspace.id);
  }, [currentWorkspace?.id, fetchContent]);

  useEffect(() => {
    if (currentWorkspace?.id && content) fetchFirstCommentsPage(currentWorkspace.id, commentSort);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentWorkspace?.id, content, commentSort, fetchFirstCommentsPage]);

  if (workspaceLoading || (loading && !content && !notFound && !error)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Loading content...</p>
      </div>
    );
  }

  if (!currentWorkspace) {
    return (
      <div className="placeholder-container">
        <Layers className="placeholder-icon" size={48} />
        <h3 className="placeholder-title">No Active Workspace Selected</h3>
        <p className="placeholder-text">Please select a workspace from the header navigation.</p>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="placeholder-container">
        <SearchX className="placeholder-icon" size={48} />
        <h3 className="placeholder-title">Content Not Found</h3>
        <p className="placeholder-text">This content doesn't exist in this workspace, or you don't have access to it.</p>
        <button className="btn btn-secondary" onClick={() => router.push('/feed')}>
          <ArrowLeft size={14} /> Back to Feed
        </button>
      </div>
    );
  }

  if (error || !content) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Content Load Failure</h3>
        <p className="error-message">{error}</p>
        <button className="retry-button" onClick={() => fetchContent(currentWorkspace.id)}>
          Retry
        </button>
      </div>
    );
  }

  const ts = timestampLabel(content);
  const authorLabel = content.author.display_name || content.author.platform_username || 'Unknown';

  return (
    <div className="content-detail-wrapper">
      <button className="btn btn-secondary content-detail-back-btn" onClick={() => router.back()}>
        <ArrowLeft size={14} /> Back to Feed
      </button>

      <div className="feed-item-card content-detail-card">
        <div className="feed-item-header">
          <div className="item-author-profile">
            <div className="item-author-avatar">
              {content.author.avatar_url ? (
                <img src={content.author.avatar_url} alt={authorLabel} />
              ) : (
                <div className="actor-avatar-fallback">{authorLabel.charAt(0).toUpperCase()}</div>
              )}
            </div>
            <div className="item-author-meta">
              <span className="item-author-name">{authorLabel}</span>
              {content.author.platform_username && <span className="item-publish-date">@{content.author.platform_username}</span>}
            </div>
          </div>

          <div className="feed-item-header-right">
            <div className="feed-item-header-badges">
              <span className="feed-item-source-badge">{content.source.type}</span>
              {content.content_type && <span className="feed-item-content-type-badge">{content.content_type}</span>}
              {content.url && (
                <a href={content.url} target="_blank" rel="noopener noreferrer" className="item-external-link" title="Open original content">
                  <ExternalLink size={14} />
                </a>
              )}
            </div>
            <span className="feed-item-timestamp">
              {ts.collectedFallback && <Clock size={10} style={{ verticalAlign: 'middle', marginRight: 4 }} />}
              {ts.collectedFallback ? `Collected ${ts.text}` : ts.text}
            </span>
          </div>
        </div>

        {content.body ? <p className="feed-item-body-text">{content.body}</p> : <p className="feed-item-body-empty">No text content</p>}

        {content.media_urls.length > 0 && (
          <div className="content-detail-media-gallery">
            {content.media_urls.map((url, idx) =>
              content.media_type === 'video' ? (
                <div key={idx} className="feed-item-video-placeholder">
                  <PlayCircle size={20} />
                  Video content — open original to view
                </div>
              ) : (
                <img key={idx} src={url} alt="" />
              )
            )}
          </div>
        )}

        <div className="content-detail-metrics-row">
          <MetricHistoryChip label="likes" icon="❤️" data={content.metrics_history.likes} />
          <MetricHistoryChip label="comments" icon="💬" data={content.metrics_history.comments_count} />
          <MetricHistoryChip label="views" icon="👁️" data={content.metrics_history.views} />
          {content.current_shares !== null && <span className="interaction-badge">🔁 {content.current_shares.toLocaleString()} shares</span>}
        </div>
      </div>

      <div className="comments-section">
        <div className="section-card-header comments-section-header">
          <h3 className="section-title">Comments</h3>
          <div className="form-group-item comments-sort-select">
            <select className="form-select-input" value={commentSort} onChange={(e) => setCommentSort(e.target.value as CommentSort)}>
              <option value="recent">Most recent</option>
              <option value="top">Most liked</option>
            </select>
          </div>
        </div>

        {commentsLoading && comments.length === 0 ? (
          <div className="empty-state-inner">
            <RefreshCw className="animate-spin" size={20} />
            <p>Loading comments...</p>
          </div>
        ) : comments.length === 0 ? (
          <div className="empty-state-inner">
            <p>No comments collected for this content yet.</p>
          </div>
        ) : (
          <div className="comments-list">
            {comments.map((c) => {
              const cts = timestampLabel(c);
              const cAuthorLabel = c.author?.display_name || c.author?.platform_username || c.author_username_fallback || 'Unknown';
              return (
                <div key={c.id} className="comment-card">
                  <div className="item-author-profile">
                    <div className="item-author-avatar">
                      {c.author?.avatar_url ? (
                        <img src={c.author.avatar_url} alt={cAuthorLabel} />
                      ) : (
                        <div className="actor-avatar-fallback">{cAuthorLabel.charAt(0).toUpperCase()}</div>
                      )}
                    </div>
                    <div className="item-author-meta">
                      <span className="item-author-name">{cAuthorLabel}</span>
                      <span className="item-publish-date">
                        {cts.collectedFallback ? `Collected ${cts.text}` : cts.text}
                      </span>
                    </div>
                  </div>
                  <p className="feed-item-body-text">{c.body || <em className="feed-item-body-empty">No text</em>}</p>
                  <span className="interaction-badge">❤️ {c.current_likes.toLocaleString()} likes</span>
                </div>
              );
            })}
          </div>
        )}

        {commentsHasMore && (
          <div className="feed-pagination">
            <button className="btn btn-secondary" onClick={fetchNextCommentsPage} disabled={commentsLoadingMore}>
              {commentsLoadingMore ? 'Loading...' : 'Load more comments'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
