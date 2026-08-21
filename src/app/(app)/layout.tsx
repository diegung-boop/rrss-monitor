import React from 'react';
import { WorkspaceProvider } from '../../context/workspace-context';
import LayoutShell from '../layout-shell';

export default function AuthenticatedAppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <WorkspaceProvider>
      <LayoutShell>{children}</LayoutShell>
    </WorkspaceProvider>
  );
}
