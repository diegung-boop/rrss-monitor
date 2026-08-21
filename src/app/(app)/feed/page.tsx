'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { useWorkspace } from '../../../context/workspace-context';
import {
  Rss,
  Layers,
  AlertTriangle,
  RefreshCw,
  Search,
  ExternalLink,
  PlayCircle,
  Clock,
} from 'lucide-react';

type SortMode = 'recent' | 'oldest' | 'engagement';

interface FeedItem {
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
  author: {
    id: string;
    display_name: string | null;
    platform_username: string | null;
    avatar_url: string | null;
  };
  source: { type: string; name: string | null } | null;
}

interface FeedResponse {
  items: FeedItem[];
  next_cursor: string | null;
  has_more: boolean;
}

interface FilterOptions {
  sources: Array<{ type: string; name: string | null }>;
  contentTypes: string[];
  monitoredEntities: Array<{ id: string; name: string; entity_type: string }>;
  actors: Array<{ id: string; display_name: string | null; platform_username: string | null; source_type: string }>;
}

interface FeedFilters {
  sort: SortMode;
  dateFrom: string;
  dateTo: string;
  source: string;
  entityId: string;
  actorId: string;
  contentType: string;
}

const DEFAULT_FILTERS: FeedFilters = {
  sort: 'recent',
  dateFrom: '',
  dateTo: '',
  source: '',
  entityId: '',
  actorId: '',
  contentType: '',
};

function buildQueryString(filters: FeedFilters, q: string, cursor: string | null): string {
  const params = new URLSearchParams();
  params.set('sort', filters.sort);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (filters.source) params.set('source', filters.source);
  if (filters.entityId) params.set('entityId', filters.entityId);
  if (filters.actorId) params.set('actorId', filters.actorId);
  if (filters.contentType) params.set('contentType', filters.contentType);
  if (q.trim()) params.set('q', q.trim());
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

function timestampLabel(item: FeedItem): { text: string; collectedFallback: boolean } {
  if (item.published_at) {
    return { text: new Date(item.published_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), collectedFallback: false };
  }
  return { text: new Date(item.first_collected_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), collectedFallback: true };
}

function parseFiltersFromSearchParams(sp: URLSearchParams): FeedFilters {
  return {
    sort: (sp.get('sort') as SortMode) || 'recent',
    dateFrom: sp.get('dateFrom') || '',
    dateTo: sp.get('dateTo') || '',
    source: sp.get('source') || '',
    entityId: sp.get('entityId') || '',
    actorId: sp.get('actorId') || '',
    contentType: sp.get('contentType') || '',
  };
}

export default function FeedPage() {
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const [filters, setFilters] = useState<FeedFilters>(() => parseFiltersFromSearchParams(searchParams));
  const [qInput, setQInput] = useState(() => searchParams.get('q') || '');
  const [q, setQ] = useState(() => searchParams.get('q') || '');

  const [filterOptions, setFilterOptions] = useState<FilterOptions | null>(null);

  const [items, setItems] = useState<FeedItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Debounce the free-text search box so we don't fire a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setQ(qInput), 400);
    return () => clearTimeout(t);
  }, [qInput]);

  const fetchFirstPage = useCallback(
    async (workspaceId: string, currentFilters: FeedFilters, currentQ: string) => {
      try {
        setLoading(true);
        setError(null);
        const qs = buildQueryString(currentFilters, currentQ, null);
        const res = await fetch(`/api/workspaces/${workspaceId}/feed?${qs}`);
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            throw new Error('Access denied. Please check your workspace authorization.');
          }
          throw new Error('Failed to load the unified feed.');
        }
        const data: FeedResponse = await res.json();
        setItems(data.items);
        setNextCursor(data.next_cursor);
        setHasMore(data.has_more);
      } catch (err: any) {
        console.error(err);
        setError(err.message || 'An error occurred while loading the feed.');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const fetchNextPage = async () => {
    if (!currentWorkspace?.id || !nextCursor || loadingMore) return;
    try {
      setLoadingMore(true);
      const qs = buildQueryString(filters, q, nextCursor);
      const res = await fetch(`/api/workspaces/${currentWorkspace.id}/feed?${qs}`);
      if (!res.ok) throw new Error('Failed to load more feed items.');
      const data: FeedResponse = await res.json();
      setItems((prev) => [...prev, ...data.items]);
      setNextCursor(data.next_cursor);
      setHasMore(data.has_more);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading more items.');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!currentWorkspace?.id) return;
    fetch(`/api/workspaces/${currentWorkspace.id}/feed/filters`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setFilterOptions(data))
      .catch(() => setFilterOptions(null));
  }, [currentWorkspace?.id]);

  useEffect(() => {
    if (currentWorkspace?.id) {
      fetchFirstPage(currentWorkspace.id, filters, q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentWorkspace?.id, filters, q, fetchFirstPage]);

  // Mirror filters/search (not the pagination cursor) into the URL so that navigating to a
  // content detail page and back restores the exact filtered view via router.back().
  useEffect(() => {
    const qs = buildQueryString(filters, q, null);
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, q]);

  const updateFilter = (key: keyof FeedFilters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  if (workspaceLoading || (loading && items.length === 0 && !error)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Loading the unified feed...</p>
      </div>
    );
  }

  if (!currentWorkspace) {
    return (
      <div className="placeholder-container">
        <Layers className="placeholder-icon" size={48} />
        <h3 className="placeholder-title">No Active Workspace Selected</h3>
        <p className="placeholder-text">Please select a workspace from the header navigation to view its unified feed.</p>
      </div>
    );
  }

  if (error && items.length === 0) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Feed Failure</h3>
        <p className="error-message">{error}</p>
        <button className="retry-button" onClick={() => fetchFirstPage(currentWorkspace.id, filters, q)}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="feed-wrapper">
      <div className="feed-filter-bar">
        <div className="form-group-item">
          <label className="form-input-label">Sort by</label>
          <select className="form-select-input" value={filters.sort} onChange={(e) => updateFilter('sort', e.target.value)}>
            <option value="recent">Most recent</option>
            <option value="oldest">Oldest first</option>
            <option value="engagement">Highest engagement</option>
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Source</label>
          <select className="form-select-input" value={filters.source} onChange={(e) => updateFilter('source', e.target.value)}>
            <option value="">All sources</option>
            {filterOptions?.sources.map((s) => (
              <option key={s.type} value={s.type}>
                {s.name || s.type}
              </option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Monitored entity</label>
          <select
            className="form-select-input"
            value={filters.entityId}
            onChange={(e) => {
              updateFilter('entityId', e.target.value);
              updateFilter('actorId', '');
            }}
          >
            <option value="">All entities</option>
            {filterOptions?.monitoredEntities.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Actor / profile</label>
          <select
            className="form-select-input"
            value={filters.actorId}
            onChange={(e) => {
              updateFilter('actorId', e.target.value);
              updateFilter('entityId', '');
            }}
          >
            <option value="">All actors</option>
            {filterOptions?.actors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name || a.platform_username || a.id} ({a.source_type})
              </option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Content type</label>
          <select className="form-select-input" value={filters.contentType} onChange={(e) => updateFilter('contentType', e.target.value)}>
            <option value="">All types</option>
            {filterOptions?.contentTypes.map((ct) => (
              <option key={ct} value={ct}>
                {ct}
              </option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">From</label>
          <input type="date" className="form-text-input" value={filters.dateFrom} onChange={(e) => updateFilter('dateFrom', e.target.value)} />
        </div>

        <div className="form-group-item">
          <label className="form-input-label">To</label>
          <input type="date" className="form-text-input" value={filters.dateTo} onChange={(e) => updateFilter('dateTo', e.target.value)} />
        </div>

        <div className="form-group-item wide">
          <label className="form-input-label">Search text</label>
          <div style={{ position: 'relative' }}>
            <Search size={14} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input
              type="text"
              className="form-text-input"
              style={{ paddingLeft: 32 }}
              placeholder="Search content body..."
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
            />
          </div>
        </div>

        <div className="feed-filter-actions">
          <button className="btn btn-secondary" onClick={() => { setFilters(DEFAULT_FILTERS); setQInput(''); }}>
            Clear filters
          </button>
        </div>
      </div>

      {error && items.length > 0 && (
        <div className="form-error-banner">
          <AlertTriangle size={16} />
          {error}
        </div>
      )}

      {items.length === 0 && !loading ? (
        <div className="placeholder-container">
          <Rss className="placeholder-icon" size={48} />
          <h3 className="placeholder-title">No content found</h3>
          <p className="placeholder-text">No collected content matches the current filters for this workspace.</p>
        </div>
      ) : (
        <div className="feed-items-list">
          {items.map((item) => {
            const ts = timestampLabel(item);
            const authorLabel = item.author.display_name || item.author.platform_username || 'Unknown';
            return (
              <div
                key={item.id}
                className="feed-item-card"
                role="button"
                tabIndex={0}
                onClick={() => router.push(`/feed/${item.id}`)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    router.push(`/feed/${item.id}`);
                  }
                }}
              >
                <div className="feed-item-header">
                  <div className="item-author-profile">
                    <div className="item-author-avatar">
                      {item.author.avatar_url ? (
                        <img src={item.author.avatar_url} alt={authorLabel} />
                      ) : (
                        <div className="actor-avatar-fallback">{authorLabel.charAt(0).toUpperCase()}</div>
                      )}
                    </div>
                    <div className="item-author-meta">
                      <span className="item-author-name">{authorLabel}</span>
                      {item.author.platform_username && <span className="item-publish-date">@{item.author.platform_username}</span>}
                    </div>
                  </div>

                  <div className="feed-item-header-right">
                    <div className="feed-item-header-badges">
                      {item.source && <span className="feed-item-source-badge">{item.source.type}</span>}
                      {item.content_type && <span className="feed-item-content-type-badge">{item.content_type}</span>}
                      {item.url && (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="item-external-link"
                          title="Open original content"
                          onClick={(e) => e.stopPropagation()}
                        >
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

                {item.body ? (
                  <p className="feed-item-body-text">{item.body}</p>
                ) : (
                  <p className="feed-item-body-empty">No text content</p>
                )}

                {item.media_urls.length > 0 && (
                  <div className="feed-item-media">
                    {item.media_type === 'video' ? (
                      <div className="feed-item-video-placeholder">
                        <PlayCircle size={20} />
                        Video content — open original to view
                      </div>
                    ) : (
                      <img src={item.media_urls[0]} alt="" />
                    )}
                  </div>
                )}

                <div className="feed-item-footer">
                  <div className="feed-item-metrics">
                    <span className="interaction-badge">❤️ {item.current_likes.toLocaleString()} likes</span>
                    <span className="interaction-badge">💬 {item.current_comments_count.toLocaleString()} comments</span>
                    {item.current_views !== null && (
                      <span className="interaction-badge">👁️ {item.current_views.toLocaleString()} views</span>
                    )}
                    {item.current_shares !== null && (
                      <span className="interaction-badge">🔁 {item.current_shares.toLocaleString()} shares</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hasMore && (
        <div className="feed-pagination">
          <button className="btn btn-secondary" onClick={fetchNextPage} disabled={loadingMore}>
            {loadingMore ? 'Loading...' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  );
}
