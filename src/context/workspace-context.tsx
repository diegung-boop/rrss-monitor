'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { classifyWorkspaceResponse, type WorkspaceStatus } from './workspace-state';

export interface Organization {
  id: string;
  name: string;
  slug: string;
}

export interface Workspace {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string | null;
}

interface WorkspaceResponse {
  user?: AuthenticatedUser;
  organizations?: Organization[];
  workspaces?: Workspace[];
}

interface WorkspaceContextProps {
  currentOrganization: Organization | null;
  currentWorkspace: Workspace | null;
  organizations: Organization[];
  workspaces: Workspace[];
  user: AuthenticatedUser | null;
  status: WorkspaceStatus;
  error: string | null;
  loading: boolean;
  retry: () => void;
  setWorkspace: (workspaceId: string) => void;
}

const WorkspaceContext = createContext<WorkspaceContextProps | undefined>(undefined);

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [currentOrganization, setCurrentOrganization] = useState<Organization | null>(null);
  const [currentWorkspace, setCurrentWorkspace] = useState<Workspace | null>(null);
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [status, setStatus] = useState<WorkspaceStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    async function fetchWorkspaceData() {
      setStatus('loading');
      setError(null);

      try {
        const res = await fetch('/api/workspaces', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });

        if (res.status === 401) {
          setOrganizations([]);
          setWorkspaces([]);
          setCurrentOrganization(null);
          setCurrentWorkspace(null);
          setUser(null);
          setStatus('unauthenticated');
          router.replace('/login');
          return;
        }

        if (!res.ok) {
          throw new Error(`Workspace request failed with status ${res.status}`);
        }

        const data = await res.json() as WorkspaceResponse;
        const nextOrganizations = data.organizations ?? [];
        const nextWorkspaces = data.workspaces ?? [];

        if (!data.user?.id) {
          throw new Error('Authenticated workspace response omitted the user');
        }

        setUser(data.user);
        setOrganizations(nextOrganizations);
        setWorkspaces(nextWorkspaces);
        setCurrentWorkspace(current => (
          nextWorkspaces.find(workspace => workspace.id === current?.id) ?? nextWorkspaces[0] ?? null
        ));
        setCurrentOrganization(current => (
          nextOrganizations.find(organization => organization.id === current?.id)
          ?? nextOrganizations[0]
          ?? null
        ));
        setStatus(classifyWorkspaceResponse(res.status, nextWorkspaces.length));
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error('Error fetching workspace context:', err);
        setStatus('load_error');
        setError('Não foi possível carregar os workspaces. Tente novamente.');
      }
    }

    void fetchWorkspaceData();
    return () => controller.abort();
  }, [loadVersion, router]);

  const retry = useCallback(() => {
    setLoadVersion(version => version + 1);
  }, []);

  const setWorkspace = (workspaceId: string) => {
    const ws = workspaces.find(w => w.id === workspaceId);
    if (ws) {
      setCurrentWorkspace(ws);
      const org = organizations.find(o => o.id === ws.organization_id);
      if (org) {
        setCurrentOrganization(org);
      }
    }
  };

  return (
    <WorkspaceContext.Provider
      value={{
        currentOrganization,
        currentWorkspace,
        organizations,
        workspaces,
        user,
        status,
        error,
        loading: status === 'loading',
        retry,
        setWorkspace,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  const context = useContext(WorkspaceContext);
  if (context === undefined) {
    throw new Error('useWorkspace must be used within a WorkspaceProvider');
  }
  return context;
}
