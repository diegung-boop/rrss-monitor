'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useWorkspace } from '../../../../context/workspace-context';
import {
  ArrowLeft,
  Layers,
  AlertTriangle,
  RefreshCw,
  SearchX,
  History,
  Workflow,
  Clock,
} from 'lucide-react';
import {
  formatAttemptPosition,
  formatEventLabel,
  formatLifecycleLabel,
  formatRetryBudget,
  type RetryBudgetView,
} from '../../../../lib/job-lifecycle-view';

interface JobAttempt {
  id: string;
  attempt_number: number;
  status: string;
  provider: string | null;
  provider_run_id: string | null;
  provider_status: string | null;
  processing_stage: string | null;
  next_action_at: string | null;
  dispatch_started_at: string | null;
  dispatched_at: string | null;
  provider_started_at: string | null;
  provider_finished_at: string | null;
  processing_started_at: string | null;
  completed_at: string | null;
  processing_retry_count: number;
  failure_stage: string | null;
  failure_code: string | null;
  error_message: string | null;
  retryable: boolean | null;
  result_summary: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

interface JobEvent {
  id: string;
  attempt_id: string | null;
  event_type: string;
  stage: string | null;
  from_status: string | null;
  to_status: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

interface JobDetail {
  id: string;
  workspace_id: string;
  source_id: string;
  job_type: string;
  status: string;
  target_identifier: string | null;
  input_params: Record<string, unknown>;
  provider: string | null;
  provider_run_id: string | null;
  result_summary: Record<string, unknown> | null;
  retry_count: number;
  max_retries: number;
  retry_budget: RetryBudgetView;
  next_attempt_at: string | null;
  last_transition_at: string;
  terminal_reason_code: string | null;
  error_message: string | null;
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  source: { type: string; name: string | null } | null;
  entity: { id: string; name: string; entity_type: string } | null;
  duration_ms: number | null;
  elapsed_ms: number | null;
  attempt_count: number;
  current_attempt: JobAttempt | null;
  attempts: JobAttempt[];
  events: JobEvent[];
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

function formatTimestamp(ts: string | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function formatEventDetails(details: Record<string, unknown>): string | null {
  const preferred = [
    'errorCode',
    'error',
    'providerStatus',
    'nextAttemptAt',
    'nextActionAt',
    'failureCount',
    'retryable',
  ];
  const parts = preferred.flatMap((key) => {
    const value = details[key];
    if (value === null || value === undefined || typeof value === 'object') return [];
    return [`${formatLifecycleLabel(key)}: ${String(value)}`];
  });
  return parts.length > 0 ? parts.join(' · ') : null;
}

const RESULT_SUMMARY_LABELS: Record<string, string> = {
  rawReceived: 'Raw items received',
  rawCreated: 'Raw items created',
  rawSkipped: 'Raw items skipped',
  rawFailed: 'Raw items failed',
  rawProcessed: 'Raw items processed',
  rawProcessingFailed: 'Raw processing failures',
  processingRetries: 'Processing retries',
  snapshotsProcessed: 'Snapshots processed',
  actorsProcessed: 'Actors processed',
  contentsProcessed: 'Contents processed',
  interactionsProcessed: 'Interactions processed',
};

export default function CollectionJobDetailPage() {
  const params = useParams<{ jobId: string }>();
  const jobId = params.jobId;
  const router = useRouter();
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();

  const [job, setJob] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchJob = useCallback(async (workspaceId: string) => {
    try {
      setLoading(true);
      setError(null);
      setNotFound(false);
      const res = await fetch(`/api/workspaces/${workspaceId}/jobs/${jobId}`);
      if (res.status === 404) {
        setNotFound(true);
        return;
      }
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new Error('Access denied. Please check your workspace authorization.');
        }
        throw new Error('Failed to load this collection job.');
      }
      const data = await res.json();
      setJob(data.job);
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred while loading this collection job.');
    } finally {
      setLoading(false);
    }
  }, [jobId]);

  useEffect(() => {
    setJob(null);
    if (currentWorkspace?.id) void fetchJob(currentWorkspace.id);
  }, [currentWorkspace?.id, fetchJob]);

  if (workspaceLoading || (loading && !job && !notFound && !error)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Loading job lifecycle...</p>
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
        <h3 className="placeholder-title">Job Not Found</h3>
        <p className="placeholder-text">This collection job doesn't exist in this workspace, or you don't have access to it.</p>
        <button className="btn btn-secondary" onClick={() => router.push('/collection-jobs')}>
          <ArrowLeft size={14} /> Back to Collection Jobs
        </button>
      </div>
    );
  }

  if (error || !job) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Job Load Failure</h3>
        <p className="error-message">{error}</p>
        <button className="retry-button" onClick={() => fetchJob(currentWorkspace.id)}>
          Retry
        </button>
      </div>
    );
  }

  const resultSummaryEntries = job.result_summary
    ? Object.entries(job.result_summary).filter(([key, value]) => (
        key in RESULT_SUMMARY_LABELS && typeof value === 'number'
      )) as Array<[string, number]>
    : [];

  return (
    <div className="job-detail-wrapper">
      <button className="btn btn-secondary content-detail-back-btn" onClick={() => router.back()}>
        <ArrowLeft size={14} /> Back to Collection Jobs
      </button>

      <div className="job-detail-header-card">
        <div className="job-detail-title-row">
          <div>
            <div className="job-detail-target">{job.target_identifier || 'No target'}</div>
            {job.entity && <span className="job-target-entity-link">{job.entity.name}</span>}
          </div>
          <span className={`status-badge-mini ${job.status}`}>{job.status}</span>
        </div>

        <div className="job-lifecycle-summary">
          <span><History size={13} /> {formatRetryBudget(job.retry_budget)}</span>
          <span>{job.attempt_count} attempt{job.attempt_count === 1 ? '' : 's'} recorded</span>
          {job.next_attempt_at && (
            <span><Clock size={13} /> Next retry {formatTimestamp(job.next_attempt_at)}</span>
          )}
          {job.terminal_reason_code && (
            <span>Reason: {formatLifecycleLabel(job.terminal_reason_code)}</span>
          )}
        </div>

        <div className="job-detail-meta-grid">
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Source</span>
            <span className="job-detail-meta-value">{job.source ? (job.source.name || job.source.type) : '—'}</span>
          </div>
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Job type</span>
            <span className="job-detail-meta-value">{job.job_type}</span>
          </div>
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Created</span>
            <span className="job-detail-meta-value">{formatTimestamp(job.created_at)}</span>
          </div>
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Started</span>
            <span className="job-detail-meta-value">{formatTimestamp(job.started_at)}</span>
          </div>
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Completed</span>
            <span className="job-detail-meta-value">{formatTimestamp(job.completed_at)}</span>
          </div>
          <div className="job-detail-meta-item">
            <span className="job-detail-meta-label">Duration</span>
            <span className="job-detail-meta-value">
              {job.duration_ms !== null
                ? formatDuration(job.duration_ms)
                : job.elapsed_ms !== null
                  ? `${formatDuration(job.elapsed_ms)} so far`
                  : '—'}
            </span>
          </div>
        </div>
      </div>

      {job.current_attempt && (
        <div className="job-detail-header-card job-current-attempt-card">
          <div className="job-section-heading">
            <div>
              <span className="job-detail-meta-label">Current attempt</span>
              <h2>{formatAttemptPosition(
                job.current_attempt.attempt_number,
                job.retry_budget.maximum_attempts
              )}</h2>
            </div>
            <span className={`status-badge-mini ${job.current_attempt.status}`}>
              {job.current_attempt.status}
            </span>
          </div>
          <div className="job-detail-meta-grid">
            <div className="job-detail-meta-item">
              <span className="job-detail-meta-label">Processing stage</span>
              <span className="job-detail-meta-value">
                {formatLifecycleLabel(job.current_attempt.processing_stage)}
              </span>
            </div>
            <div className="job-detail-meta-item">
              <span className="job-detail-meta-label">Provider status</span>
              <span className="job-detail-meta-value">
                {formatLifecycleLabel(job.current_attempt.provider_status)}
              </span>
            </div>
            <div className="job-detail-meta-item">
              <span className="job-detail-meta-label">Processing retries</span>
              <span className="job-detail-meta-value">{job.current_attempt.processing_retry_count}</span>
            </div>
            <div className="job-detail-meta-item">
              <span className="job-detail-meta-label">Next action</span>
              <span className="job-detail-meta-value">{formatTimestamp(job.current_attempt.next_action_at)}</span>
            </div>
          </div>
        </div>
      )}

      {resultSummaryEntries.length > 0 && (
        <div className="job-detail-header-card">
          <span className="job-detail-meta-label">Result summary</span>
          <div className="job-result-summary-grid">
            {resultSummaryEntries.map(([key, value]) => (
              <div key={key} className="job-result-summary-item">
                <span className="job-result-summary-value">{value.toLocaleString()}</span>
                <span className="job-result-summary-label">{RESULT_SUMMARY_LABELS[key]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {job.error_message && (
        <div className="job-detail-header-card">
          <span className="job-detail-meta-label">Latest job error</span>
          <div className="job-error-block">{job.error_message}</div>
        </div>
      )}

      <div className="job-detail-header-card">
        <div className="job-section-heading">
          <div>
            <span className="job-detail-meta-label">Execution history</span>
            <h2>Attempts</h2>
          </div>
          <History size={18} />
        </div>
        {job.attempts.length === 0 ? (
          <p className="job-empty-history">No attempt history was recorded for this legacy job.</p>
        ) : (
          <div className="job-attempt-history">
            {job.attempts.map((attempt) => (
              <article key={attempt.id} className="job-attempt-history-card">
                <div className="job-section-heading">
                  <div>
                    <strong>{formatAttemptPosition(
                      attempt.attempt_number,
                      job.retry_budget.maximum_attempts
                    )}</strong>
                    <span className="job-lifecycle-secondary">Created {formatTimestamp(attempt.created_at)}</span>
                  </div>
                  <span className={`status-badge-mini ${attempt.status}`}>{attempt.status}</span>
                </div>
                <div className="job-attempt-facts">
                  <span><b>Provider</b>{attempt.provider || 'Unknown (legacy)'}</span>
                  <span><b>Provider run</b><code>{attempt.provider_run_id || 'Not created'}</code></span>
                  <span><b>Provider status</b>{formatLifecycleLabel(attempt.provider_status)}</span>
                  <span><b>Processing stage</b>{formatLifecycleLabel(attempt.processing_stage)}</span>
                  <span><b>Processing retries</b>{attempt.processing_retry_count}</span>
                  <span><b>Completed</b>{formatTimestamp(attempt.completed_at)}</span>
                  {attempt.next_action_at && <span><b>Next action</b>{formatTimestamp(attempt.next_action_at)}</span>}
                  {attempt.failure_stage && <span><b>Failure stage</b>{formatLifecycleLabel(attempt.failure_stage)}</span>}
                </div>
                {(attempt.failure_code || attempt.error_message) && (
                  <div className="job-attempt-error">
                    <strong>{formatLifecycleLabel(attempt.failure_code)}</strong>
                    {attempt.error_message && <span>{attempt.error_message}</span>}
                    {attempt.retryable !== null && (
                      <span>{attempt.retryable ? 'Retry was allowed' : 'Terminal failure'}</span>
                    )}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>

      <div className="job-detail-header-card">
        <div className="job-section-heading">
          <div>
            <span className="job-detail-meta-label">Immutable audit stream</span>
            <h2>Lifecycle timeline</h2>
          </div>
          <Workflow size={18} />
        </div>
        {job.events.length === 0 ? (
          <p className="job-empty-history">No lifecycle events were recorded for this legacy job.</p>
        ) : (
          <ol className="job-event-timeline">
            {job.events.map((event) => {
              const attempt = job.attempts.find((candidate) => candidate.id === event.attempt_id);
              const detail = formatEventDetails(event.details);
              return (
                <li key={event.id}>
                  <span className="job-event-dot" aria-hidden />
                  <div className="job-event-content">
                    <div className="job-event-heading">
                      <strong>{formatEventLabel(event.event_type)}</strong>
                      <time>{formatTimestamp(event.created_at)}</time>
                    </div>
                    <div className="job-event-meta">
                      {attempt && <span>Attempt {attempt.attempt_number}</span>}
                      {event.stage && <span>{formatLifecycleLabel(event.stage)}</span>}
                      {(event.from_status || event.to_status) && (
                        <span>{formatLifecycleLabel(event.from_status)} → {formatLifecycleLabel(event.to_status)}</span>
                      )}
                    </div>
                    {detail && <p>{detail}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="job-technical-footer">
        <span>Job ID: {job.id}</span>
        {job.provider && <span>Latest provider: {job.provider}</span>}
        {job.provider_run_id && <span>Latest provider run: {job.provider_run_id}</span>}
      </div>
    </div>
  );
}
