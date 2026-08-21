import React from 'react';
import { WorkspaceProvider } from '../context/workspace-context';
import LayoutShell from './layout-shell';
import './globals.css';

export const metadata = {
  title: 'Sentinela — Social & Media Intelligence Platform',
  description: 'Source-agnostic digital media intelligence dashboard',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <WorkspaceProvider>
          <LayoutShell>
            {children}
          </LayoutShell>
        </WorkspaceProvider>
      </body>
    </html>
  );
}
