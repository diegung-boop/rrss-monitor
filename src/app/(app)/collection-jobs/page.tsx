'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { useWorkspace } from '../../../context/workspace-context';
import {
  Database,
  Layers,
  AlertTriangle,
  RefreshCw,
  Clock,
  History,
} from 'lucide-react';
import {
  formatAttemptPosition,
  formatLifecycleLabel,
  formatRetryBudget,
  type RetryBudgetView,
} from '../../../lib/job-lifecycle-view';

interface CurrentAttempt {
  id: string;
  attempt_number: number;
  status: string;
  provider: string | null;
  provider_run_id: string | null;
  provider_status: string | null;
  processing_stage: string | null;
  processing_retry_count: number;
  next_action_at: string | null;
  failure_stage: string | null;
  failure_code: string | null;
  retryable: boolean | null;
  created_at: string;
}

interface JobItem {
  id: string;
  job_type: string;
  status: string;
  target_identifier: string | null;
  source: { type: string; name: string | null } | null;
  provider: string | null;
  retry_count: number;
  max_retries: number;
  retry_budget: RetryBudgetView;
  next_attempt_at: string | null;
  terminal_reason_code: string | null;
  attempt_count: number;
  current_attempt: CurrentAttempt | null;
  error_message_preview: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  elapsed_ms: number | null;
  result_summary_totals: { rawReceived: number; rawCreated: number; rawSkipped: number; rawFailed: number } | null;
  entity: { id: string; name: string; entity_type: string } | null;
}

interface JobsResponse {
  items: JobItem[];
  next_cursor: string | null;
  has_more: boolean;
}

interface FilterOptions {
  statuses: string[];
  sources: Array<{ type: string; name: string | null }>;
  providers: string[];
  targets: string[];
}

interface JobFilters {
  status: string;
  source: string;
  provider: string;
  target: string;
  dateFrom: string;
  dateTo: string;
}

const DEFAULT_FILTERS: JobFilters = { status: '', source: '', provider: '', target: '', dateFrom: '', dateTo: '' };

function parseFiltersFromSearchParams(sp: URLSearchParams): JobFilters {
  return {
    status: sp.get('status') || '',
    source: sp.get('source') || '',
    provider: sp.get('provider') || '',
    target: sp.get('target') || '',
    dateFrom: sp.get('dateFrom') || '',
    dateTo: sp.get('dateTo') || '',
  };
}

function buildQueryString(filters: JobFilters, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.source) params.set('source', filters.source);
  if (filters.provider) params.set('provider', filters.provider);
  if (filters.target) params.set('target', filters.target);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function DurationCell({ job }: { job: JobItem }) {
  if (job.duration_ms !== null) {
    return <span className="job-duration-text">{formatDuration(job.duration_ms)}</span>;
  }
  if (job.elapsed_ms !== null) {
    return <span className="job-duration-text">{formatDuration(job.elapsed_ms)} so far</span>;
  }
  return <span className="job-duration-text muted">—</span>;
}

function NextAction({ job }: { job: JobItem }) {
  const next = job.next_attempt_at ?? job.current_attempt?.next_action_at;
  if (!next) return <span className="job-lifecycle-secondary">No action scheduled</span>;
  const timestamp = new Date(next);
  const eligible = timestamp.getTime() <= Date.now();
  return (
    <span className="job-next-action">
      <Clock size={11} />
      {eligible
        ? 'Eligible now'
        : `Next ${timestamp.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`}
    </span>
  );
}

export default function CollectionJobsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();

  const [filters, setFilters] = useState<JobFilters>(() => parseFiltersFromSearchParams(searchParams));
  const [filterOptions, setFilterOptions] = useState<FilterOptions | null>(null);

  const [items, setItems] = useState<JobItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchFirstPage = useCallback(async (workspaceId: string, currentFilters: JobFilters) => {
    try {
      setLoading(true);
      setError(null);
      const qs = buildQueryString(currentFilters, null);
      const res = await fetch(`/api/workspaces/${workspaceId}/jobs?${qs}`);
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) throw new Error('Access denied. Please check your workspace authorization.');
        throw new Error('Failed to load collection jobs.');
      }
      const data: JobsResponse = await res.json();
      setItems(data.items);
      setNextCursor(data.next_cursor);
      setHasMore(data.has_more);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading collection jobs.');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchNextPage = async () => {
    if (!currentWorkspace?.id || !nextCursor || loadingMore) return;
    try {
      setLoadingMore(true);
      const qs = buildQueryString(filters, nextCursor);
      const res = await fetch(`/api/workspaces/${currentWorkspace.id}/jobs?${qs}`);
      if (!res.ok) throw new Error('Failed to load more jobs.');
      const data: JobsResponse = await res.json();
      setItems((prev) => [...prev, ...data.items]);
      setNextCursor(data.next_cursor);
      setHasMore(data.has_more);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading more jobs.');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!currentWorkspace?.id) return;
    fetch(`/api/workspaces/${currentWorkspace.id}/jobs/filters`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setFilterOptions(data))
      .catch(() => setFilterOptions(null));
  }, [currentWorkspace?.id]);

  useEffect(() => {
    if (currentWorkspace?.id) fetchFirstPage(currentWorkspace.id, filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentWorkspace?.id, filters, fetchFirstPage]);

  useEffect(() => {
    const qs = buildQueryString(filters, null);
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  const updateFilter = (key: keyof JobFilters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  if (workspaceLoading || (loading && items.length === 0 && !error)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Loading collection jobs...</p>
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

  if (error && items.length === 0) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Collection Jobs Failure</h3>
        <p className="error-message">{error}</p>
        <button className="retry-button" onClick={() => fetchFirstPage(currentWorkspace.id, filters)}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="jobs-wrapper">
      <div className="feed-filter-bar">
        <div className="form-group-item">
          <label className="form-input-label">Status</label>
          <select className="form-select-input" value={filters.status} onChange={(e) => updateFilter('status', e.target.value)}>
            <option value="">All statuses</option>
            {filterOptions?.statuses.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Source</label>
          <select className="form-select-input" value={filters.source} onChange={(e) => updateFilter('source', e.target.value)}>
            <option value="">All sources</option>
            {filterOptions?.sources.map((s) => (
              <option key={s.type} value={s.type}>{s.name || s.type}</option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Provider</label>
          <select className="form-select-input" value={filters.provider} onChange={(e) => updateFilter('provider', e.target.value)}>
            <option value="">All providers</option>
            {filterOptions?.providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>

        <div className="form-group-item">
          <label className="form-input-label">Target</label>
          <select className="form-select-input" value={filters.target} onChange={(e) => updateFilter('target', e.target.value)}>
            <option value="">All targets</option>
            {filterOptions?.targets.map((t) => (
              <option key={t} value={t}>{t}</option>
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

        <div className="feed-filter-actions">
          <button className="btn btn-secondary" onClick={() => setFilters(DEFAULT_FILTERS)}>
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
          <Database className="placeholder-icon" size={48} />
          <h3 className="placeholder-title">No Collection Jobs Found</h3>
          <p className="placeholder-text">No collection jobs match the current filters for this workspace.</p>
        </div>
      ) : (
        <div className="jobs-table-card">
          <div className="table-responsive">
            <table className="monitored-table">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Target</th>
                  <th>Current attempt</th>
                  <th>Retry lifecycle</th>
                  <th>Source / Provider</th>
                  <th>Duration</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {items.map((job) => (
                  <tr key={job.id} className="jobs-table-row-clickable" onClick={() => router.push(`/collection-jobs/${job.id}`)}>
                    <td>
                      <div className="job-status-cell">
                        <span className={`status-badge-mini ${job.status}`}>{job.status}</span>
                        {job.terminal_reason_code && (
                          <span className="job-lifecycle-secondary">
                            {formatLifecycleLabel(job.terminal_reason_code)}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="job-target-cell">
                        <span className="table-cell-bold truncate-text-max">{job.target_identifier || '—'}</span>
                        {job.entity && <span className="job-target-entity-link">{job.entity.name}</span>}
                      </div>
                    </td>
                    <td>
                      {job.current_attempt ? (
                        <div className="job-attempt-cell">
                          <span className="table-cell-bold">
                            {formatAttemptPosition(
                              job.current_attempt.attempt_number,
                              job.retry_budget.maximum_attempts
                            )}
                          </span>
                          <span className={`status-badge-mini ${job.current_attempt.status}`}>
                            {job.current_attempt.status}
                          </span>
                          {job.current_attempt.processing_stage && (
                            <span className="job-lifecycle-secondary">
                              {formatLifecycleLabel(job.current_attempt.processing_stage)}
                            </span>
                          )}
                          {job.current_attempt.provider_run_id && (
                            <span className="job-provider-run" title={job.current_attempt.provider_run_id}>
                              Run {job.current_attempt.provider_run_id}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="job-lifecycle-secondary">No attempt recorded</span>
                      )}
                    </td>
                    <td>
                      <div className="job-attempt-cell">
                        <span className="job-retry-budget">
                          <History size={11} /> {formatRetryBudget(job.retry_budget)}
                        </span>
                        <NextAction job={job} />
                      </div>
                    </td>
                    <td>
                      <div className="job-target-cell">
                        <span>{job.source ? (job.source.name || job.source.type) : '—'}</span>
                        {job.provider && <span className="job-provider-text">via {job.provider}</span>}
                      </div>
                    </td>
                    <td>
                      <DurationCell job={job} />
                    </td>
                    <td>{new Date(job.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
