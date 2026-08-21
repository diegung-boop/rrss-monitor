'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { useWorkspace } from '../../../context/workspace-context';
import {
  ArrowLeft,
  Layers,
  AlertTriangle,
  RefreshCw,
  Clock,
  SearchX,
} from 'lucide-react';

interface JobDetail {
  id: string;
  workspace_id: string;
  source_id: string;
  job_type: string;
  status: string;
  target_identifier: string | null;
  input_params: Record<string, any>;
  provider: string | null;
  provider_run_id: string | null;
  result_summary: Record<string, number> | null;
  retry_count: number;
  max_retries: number;
  error_message: string | null;
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  source: { type: string; name: string | null } | null;
  entity: { id: string; name: string; entity_type: string } | null;
  duration_ms: number | null;
  elapsed_ms: number | null;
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

const RESULT_SUMMARY_LABELS: Record<string, string> = {
  rawReceived: 'Raw items received',
  rawCreated: 'Raw items created',
  rawSkipped: 'Raw items skipped',
  rawFailed: 'Raw items failed',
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
        if (res.status === 401 || res.status === 403) throw new Error('Access denied. Please check your workspace authorization.');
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
    if (currentWorkspace?.id) fetchJob(currentWorkspace.id);
  }, [currentWorkspace?.id, fetchJob]);

  if (workspaceLoading || (loading && !job && !notFound && !error)) {
    return (
      <div className="telemetry-loading-container">
        <RefreshCw className="animate-spin" size={40} />
        <p className="loading-text">Loading job...</p>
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

  const isStuckPending = job.status === 'pending' && job.retry_count > 0;
  const resultSummaryEntries = job.result_summary
    ? Object.entries(job.result_summary).filter(([key]) => key in RESULT_SUMMARY_LABELS)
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
          <div className="job-status-cell">
            <span className={`status-badge-mini ${job.status}`}>{job.status}</span>
            {isStuckPending && (
              <span className="job-stuck-indicator" title="No automatic re-dispatch is configured for this workspace.">
                <Clock size={10} /> Awaiting retry {job.retry_count}/{job.max_retries} — no auto-redispatch
              </span>
            )}
          </div>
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
          <span className="job-detail-meta-label">Error</span>
          <div className="job-error-block">{job.error_message}</div>
        </div>
      )}

      <div className="job-technical-footer">
        <span>Job ID: {job.id}</span>
        {job.provider && <span>Provider: {job.provider}</span>}
        {job.provider_run_id && <span>Provider run ID: {job.provider_run_id}</span>}
      </div>
    </div>
  );
}
