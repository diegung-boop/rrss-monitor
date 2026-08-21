'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkspace } from '../../../context/workspace-context';
import {
  Users,
  Plus,
  Edit,
  Trash2,
  Play,
  AlertTriangle,
  Loader2,
  X,
  RefreshCw,
} from 'lucide-react';
import {
  createWorkspaceJobPoller,
  type PollingJobReference,
  type WorkspaceJobPoller,
} from '../../../lib/workspace-job-poller';

interface SourceLink {
  id: string;
  source_id: string;
  platform_identifier: string;
  actor_id: string | null;
  collection_config: Record<string, any>;
  is_active: boolean;
  last_job?: {
    id: string;
    status: string;
    completed_at: string | null;
    error_message: string | null;
    result_summary: Record<string, any> | null;
  } | null;
}

interface MonitoredEntity {
  id: string;
  entity_type: 'person' | 'organization' | 'media_outlet' | 'topic' | 'keyword' | string;
  name: string;
  description: string | null;
  is_active: boolean;
  metadata: Record<string, any>;
  created_at: string;
  updated_at: string;
  source_links: SourceLink[];
}

export default function MonitoredEntitiesPage() {
  const { currentWorkspace, loading: workspaceLoading } = useWorkspace();
  const [entities, setEntities] = useState<MonitoredEntity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pollingLimitReached, setPollingLimitReached] = useState(false);
  const pollerRef = useRef<WorkspaceJobPoller | null>(null);
  const loadedWorkspaceRef = useRef<string | null>(null);

  // Form State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingEntity, setEditingEntity] = useState<MonitoredEntity | null>(null);
  const [formData, setFormData] = useState({
    name: '',
    entity_type: 'person',
    description: '',
    is_active: true,
    instagram_handle: ''
  });
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const fetchEntities = useCallback(async (
    workspaceId: string,
    options: { signal?: AbortSignal; background?: boolean } = {}
  ) => {
    try {
      if (!options.background) setLoading(true);
      setError(null);
      const res = await fetch(`/api/workspaces/${workspaceId}/monitored-entities`, {
        signal: options.signal,
      });
      if (!res.ok) {
        throw new Error('Failed to retrieve monitored entities.');
      }
      const data = await res.json();
      loadedWorkspaceRef.current = workspaceId;
      setEntities(data.entities || []);
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      console.error(err);
      setError(err.message || 'An error occurred while loading entities.');
    } finally {
      if (!options.background && !options.signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const workspaceId = currentWorkspace?.id;
    pollerRef.current?.stop();
    pollerRef.current = null;
    loadedWorkspaceRef.current = null;
    setEntities([]);
    setPollingLimitReached(false);
    if (!workspaceId) {
      setLoading(false);
      return;
    }

    const initialLoad = new AbortController();
    const poller = createWorkspaceJobPoller({
      workspaceId,
      fetchJob: async (activeWorkspaceId, jobId, signal) => {
        const res = await fetch(`/api/workspaces/${activeWorkspaceId}/jobs/${jobId}`, { signal });
        if (!res.ok) throw new Error(`Job polling failed with status ${res.status}`);
        const data = await res.json();
        return data.job;
      },
      onJobUpdate: (reference, job) => {
        setEntities((previous) => previous.map((entity) => {
          if (entity.id !== reference.entityId) return entity;
          return {
            ...entity,
            source_links: entity.source_links.map((link) => (
              link.id === reference.linkId ? { ...link, last_job: job as SourceLink['last_job'] } : link
            )),
          };
        }));
      },
      onPollError: (reference, pollError) => {
        console.error(`Error polling job ${reference.jobId}:`, pollError);
      },
      onLimitReached: () => setPollingLimitReached(true),
    });
    pollerRef.current = poller;
    void fetchEntities(workspaceId, { signal: initialLoad.signal });

    return () => {
      initialLoad.abort();
      poller.stop();
      if (pollerRef.current === poller) pollerRef.current = null;
    };
  }, [currentWorkspace?.id, fetchEntities]);

  useEffect(() => {
    if (!currentWorkspace?.id || loadedWorkspaceRef.current !== currentWorkspace.id) return;
    const activeJobs: PollingJobReference[] = [];
    for (const entity of entities) {
      for (const link of entity.source_links) {
        const job = link.last_job;
        if (job && ['pending', 'dispatching', 'dispatched', 'running', 'processing'].includes(job.status)) {
          activeJobs.push({ jobId: job.id, entityId: entity.id, linkId: link.id });
        }
      }
    }
    if (activeJobs.length === 0) setPollingLimitReached(false);
    pollerRef.current?.replaceJobs(activeJobs);
  }, [currentWorkspace?.id, entities]);

  const handleOpenCreateModal = () => {
    setEditingEntity(null);
    setFormData({
      name: '',
      entity_type: 'person',
      description: '',
      is_active: true,
      instagram_handle: ''
    });
    setFormError(null);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (entity: MonitoredEntity) => {
    setEditingEntity(entity);
    const instagramLink = entity.source_links.find(l => l.platform_identifier !== '');
    setFormData({
      name: entity.name,
      entity_type: entity.entity_type,
      description: entity.description || '',
      is_active: entity.is_active,
      instagram_handle: instagramLink ? instagramLink.platform_identifier : ''
    });
    setFormError(null);
    setIsModalOpen(true);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentWorkspace) return;
    
    if (!formData.name.trim()) {
      setFormError('Entity Name is required.');
      return;
    }

    try {
      setFormSubmitting(true);
      setFormError(null);
      
      const url = editingEntity 
        ? `/api/workspaces/${currentWorkspace.id}/monitored-entities/${editingEntity.id}`
        : `/api/workspaces/${currentWorkspace.id}/monitored-entities`;
      
      const method = editingEntity ? 'PUT' : 'POST';
      
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData)
      });

      if (!res.ok) {
        const errorJson = await res.json();
        throw new Error(errorJson.message || 'Operation failed.');
      }

      setIsModalOpen(false);
      fetchEntities(currentWorkspace.id);
    } catch (err: any) {
      console.error(err);
      setFormError(err.message || 'An error occurred during submission.');
    } finally {
      setFormSubmitting(false);
    }
  };

  const handleToggleActive = async (entity: MonitoredEntity) => {
    if (!currentWorkspace) return;
    try {
      const instagramLink = entity.source_links.find(l => l.platform_identifier !== '');
      const res = await fetch(`/api/workspaces/${currentWorkspace.id}/monitored-entities/${entity.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: entity.name,
          entity_type: entity.entity_type,
          description: entity.description,
          is_active: !entity.is_active,
          instagram_handle: instagramLink ? instagramLink.platform_identifier : ''
        })
      });

      if (!res.ok) {
        throw new Error('Failed to toggle active status.');
      }
      
      // Update local state directly for speedy switch
      setEntities(prev => prev.map(e => e.id === entity.id ? { ...e, is_active: !e.is_active } : e));
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleDeleteEntity = async (entityId: string) => {
    if (!currentWorkspace) return;
    if (!confirm('Are you sure you want to delete this monitored subject? This deletes all platform source linkages.')) return;
    
    try {
      const res = await fetch(`/api/workspaces/${currentWorkspace.id}/monitored-entities/${entityId}`, {
        method: 'DELETE'
      });

      if (!res.ok) {
        throw new Error('Failed to delete monitored entity.');
      }

      fetchEntities(currentWorkspace.id);
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleTriggerCollection = async (entityId: string, linkId: string) => {
    if (!currentWorkspace) return;
    
    try {
      const res = await fetch(`/api/workspaces/${currentWorkspace.id}/monitored-entities/${entityId}/collect`, {
        method: 'POST'
      });

      if (!res.ok) {
        const errorJson = await res.json();
        throw new Error(errorJson.message || 'Failed to dispatch manual collection.');
      }

      const data = await res.json();
      const jobId = data.job_id;
      const jobStatus = data.status;

      // Update state immediately with in-progress last job
      setEntities(prev => prev.map(entity => {
        if (entity.id !== entityId) return entity;
        return {
          ...entity,
          source_links: entity.source_links.map(link => {
            if (link.id !== linkId) return link;
            return {
              ...link,
              last_job: {
                id: jobId,
                status: jobStatus,
                completed_at: null as string | null,
                error_message: null as string | null,
                result_summary: null as Record<string, any> | null
              }
            };
          })
        };
      }));

    } catch (err: any) {
      alert(err.message);
    }
  };

  if (workspaceLoading || (loading && entities.length === 0)) {
    return (
      <div className="telemetry-loading-container">
        <Loader2 className="animate-spin text-purple" size={40} />
        <p className="loading-text">Loading monitored entities and source profiles...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="error-boundary-card">
        <AlertTriangle className="error-icon" size={48} />
        <h3 className="error-title">Database Retrieval Error</h3>
        <p className="error-message">{error}</p>
        {currentWorkspace?.id && (
          <button 
            className="retry-button" 
            onClick={() => fetchEntities(currentWorkspace.id)}
          >
            Retry Loading Entities
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="monitored-entities-wrapper">
      
      {/* Page Header Area */}
      <div className="entities-page-header">
        <div>
          <h1 className="entities-page-title">Monitored Subjects</h1>
          <p className="entities-page-description">
            Configure real-world individuals, brands, and organizations and connect their platform profiles.
          </p>
        </div>
        <button className="create-entity-btn" onClick={handleOpenCreateModal}>
          <Plus size={18} /> Add Subject Entity
        </button>
      </div>

      {pollingLimitReached && (
        <div className="polling-limit-banner" role="status">
          <div>
            <strong>Live status updates paused</strong>
            <span>The foreground polling limit was reached. Background job execution continues normally.</span>
          </div>
          <button
            className="btn btn-secondary"
            onClick={() => {
              setPollingLimitReached(false);
              pollerRef.current?.restart();
            }}
          >
            <RefreshCw size={14} /> Resume updates
          </button>
        </div>
      )}

      {/* Main Table/List */}
      {entities.length === 0 ? (
        <div className="placeholder-container border-dashed">
          <Users className="placeholder-icon text-muted" size={48} />
          <h3 className="placeholder-title">No monitored subjects found</h3>
          <p className="placeholder-text">
            Start by adding a real-world person or organisation, and link their social profiles to ingest metric highlights.
          </p>
          <button className="create-entity-btn mt-4" onClick={handleOpenCreateModal}>
            <Plus size={18} /> Create Subject
          </button>
        </div>
      ) : (
        <div className="entities-table-card">
          <div className="table-responsive">
            <table className="monitored-table">
              <thead>
                <tr>
                  <th>Subject Details</th>
                  <th>Classification</th>
                  <th>Linkages</th>
                  <th>Last Extraction Run</th>
                  <th>Active status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {entities.map((entity) => {
                  const instagramLink = entity.source_links.find(l => l.platform_identifier !== '');
                  const lastJob = instagramLink?.last_job;
                  const isJobActive = lastJob && ['pending', 'dispatching', 'dispatched', 'running', 'processing'].includes(lastJob.status);

                  return (
                    <tr key={entity.id} className={!entity.is_active ? 'row-deactivated' : ''}>
                      {/* Name & Desc */}
                      <td>
                        <div className="subject-details-cell">
                          <span className="subject-name font-bold">{entity.name}</span>
                          {entity.description && (
                            <span className="subject-desc truncate-text-max text-muted">
                              {entity.description}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Type Badge */}
                      <td>
                        <span className={`type-badge type-${entity.entity_type}`}>
                          {entity.entity_type.replace('_', ' ')}
                        </span>
                      </td>

                      {/* Platform Link */}
                      <td>
                        {instagramLink ? (
                          <div className="platform-link-cell">
                            <span className="platform-username">
                              @{instagramLink.platform_identifier}
                            </span>
                            {!instagramLink.is_active && (
                              <span className="link-badge-deactivated">disabled</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted italic text-xs">No channels connected</span>
                        )}
                      </td>

                      {/* Last Collection Run */}
                      <td>
                        {instagramLink && lastJob ? (
                          <div className="last-run-cell">
                            <div className="run-status-row">
                              <span className={`status-badge-mini ${lastJob.status}`}>
                                {isJobActive && <Loader2 size={10} className="animate-spin mr-1 inline" />}
                                {lastJob.status}
                              </span>
                            </div>
                            {lastJob.completed_at && (
                              <span className="run-time text-xs text-muted">
                                {new Date(lastJob.completed_at).toLocaleString([], {
                                  month: 'short',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit'
                                })}
                              </span>
                            )}
                            {lastJob.error_message && (
                              <span className="run-error text-xs text-red" title={lastJob.error_message}>
                                {lastJob.error_message.length > 30 
                                  ? `${lastJob.error_message.substring(0, 30)}...`
                                  : lastJob.error_message
                                }
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>

                      {/* Active Status Switch */}
                      <td>
                        <label className="toggle-switch-wrapper">
                          <input 
                            type="checkbox"
                            checked={entity.is_active}
                            onChange={() => handleToggleActive(entity)}
                          />
                          <span className="toggle-switch-slider"></span>
                        </label>
                      </td>

                      {/* Actions */}
                      <td>
                        <div className="action-buttons-cell">
                          {/* Manual Collection Trigger */}
                          {instagramLink && instagramLink.is_active && entity.is_active && (
                            <button 
                              className={`collect-trigger-btn ${isJobActive ? 'btn-disabled' : ''}`}
                              disabled={!!isJobActive}
                              onClick={() => handleTriggerCollection(entity.id, instagramLink.id)}
                              title="Start manual collection now"
                            >
                              {isJobActive ? <Loader2 className="animate-spin" size={14} /> : <Play size={14} />}
                            </button>
                          )}

                          {/* Edit Subject */}
                          <button 
                            className="edit-entity-action-btn"
                            onClick={() => handleOpenEditModal(entity)}
                            title="Edit subject profile"
                          >
                            <Edit size={14} />
                          </button>

                          {/* Delete Subject */}
                          <button 
                            className="delete-entity-action-btn"
                            onClick={() => handleDeleteEntity(entity.id)}
                            title="Delete subject profile"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Creation and Edition Modal Form */}
      {isModalOpen && (
        <div className="modal-backdrop-overlay">
          <div className="modal-content-card">
            
            {/* Modal Header */}
            <div className="modal-header-row">
              <h2 className="modal-title-text font-bold">
                {editingEntity ? `Edit Subject Profile` : `Create Subject Profile`}
              </h2>
              <button className="modal-close-btn" onClick={() => setIsModalOpen(false)}>
                <X size={20} />
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleFormSubmit} className="modal-form-wrapper">
              
              {formError && (
                <div className="form-error-banner">
                  <AlertTriangle size={16} />
                  <span>{formError}</span>
                </div>
              )}

              {/* Name */}
              <div className="form-group-item">
                <label className="form-input-label">Subject Name *</label>
                <input 
                  type="text"
                  className="form-text-input"
                  placeholder="E.g., NASA, Cristiano Ronaldo, BBC News"
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  disabled={formSubmitting}
                  required
                />
              </div>

              {/* Classification Type */}
              <div className="form-group-item">
                <label className="form-input-label">Classification Type *</label>
                <select 
                  className="form-select-input"
                  value={formData.entity_type}
                  onChange={(e) => setFormData({ ...formData, entity_type: e.target.value })}
                  disabled={formSubmitting}
                >
                  <option value="person">Person (Influencer, Leader)</option>
                  <option value="organization">Organization (Brand, Government)</option>
                  <option value="media_outlet">Media Outlet (Newspaper, TV Channel)</option>
                  <option value="topic">Topic (Interest Category)</option>
                  <option value="keyword">Keyword (Specific Phrase Tracker)</option>
                </select>
              </div>

              {/* Description */}
              <div className="form-group-item">
                <label className="form-input-label">Short Description</label>
                <textarea 
                  className="form-textarea-input"
                  placeholder="Provide background context or internal roles..."
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  disabled={formSubmitting}
                  rows={3}
                />
              </div>

              {/* Instagram Handle linkage */}
              <div className="form-group-item">
                <label className="form-input-label">Instagram Profile Username or URL</label>
                <input 
                  type="text"
                  className="form-text-input"
                  placeholder="E.g., @nasa, nasa, or profile URL"
                  value={formData.instagram_handle}
                  onChange={(e) => setFormData({ ...formData, instagram_handle: e.target.value })}
                  disabled={formSubmitting}
                />
                <span className="form-helper-text text-xs text-muted">
                  Accepts usernames or absolute URLs. Cleaned and normalized dynamically on submit.
                </span>
              </div>

              {/* Modal Actions Footer */}
              <div className="modal-actions-footer">
                <button 
                  type="button" 
                  className="modal-cancel-action-btn"
                  onClick={() => setIsModalOpen(false)}
                  disabled={formSubmitting}
                >
                  Cancel
                </button>
                <button 
                  type="submit" 
                  className="modal-submit-action-btn"
                  disabled={formSubmitting}
                >
                  {formSubmitting ? (
                    <>
                      <Loader2 className="animate-spin mr-2 inline" size={16} /> Saving...
                    </>
                  ) : (
                    'Save Subject'
                  )}
                </button>
              </div>

            </form>
          </div>
        </div>
      )}

    </div>
  );
}
