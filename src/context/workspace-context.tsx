'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';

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

interface WorkspaceContextProps {
  currentOrganization: Organization | null;
  currentWorkspace: Workspace | null;
  organizations: Organization[];
  workspaces: Workspace[];
  loading: boolean;
  setWorkspace: (workspaceId: string) => void;
}

const WorkspaceContext = createContext<WorkspaceContextProps | undefined>(undefined);

export function WorkspaceProvider({ children }: { children: React.ReactNode }) {
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [currentOrganization, setCurrentOrganization] = useState<Organization | null>(null);
  const [currentWorkspace, setCurrentWorkspace] = useState<Workspace | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function fetchWorkspaceData() {
      try {
        const res = await fetch('/api/workspaces');
        if (!res.ok) {
          throw new Error('Failed to fetch workspaces');
        }
        const data = await res.json();
        
        setOrganizations(data.organizations || []);
        setWorkspaces(data.workspaces || []);

        if (data.organizations?.length > 0) {
          setCurrentOrganization(data.organizations[0]);
        }
        if (data.workspaces?.length > 0) {
          setCurrentWorkspace(data.workspaces[0]);
        }
      } catch (err) {
        console.error('Error fetching workspace context:', err);
      } finally {
        setLoading(false);
      }
    }

    fetchWorkspaceData();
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
        loading,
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
