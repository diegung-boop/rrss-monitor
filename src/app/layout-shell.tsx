'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { 
  LayoutDashboard, 
  Rss, 
  Users, 
  Database, 
  Menu, 
  X, 
  ChevronDown, 
  ShieldAlert
} from 'lucide-react';
import { useWorkspace } from '../context/workspace-context';

export default function LayoutShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { currentWorkspace, workspaces, setWorkspace, loading } = useWorkspace();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [showWorkspaceDropdown, setShowWorkspaceDropdown] = useState(false);

  const menuItems = [
    { name: 'Overview', path: '/overview', icon: LayoutDashboard },
    { name: 'Unified Feed', path: '/feed', icon: Rss },
    { name: 'Monitored Entities', path: '/monitored-entities', icon: Users },
    { name: 'Collection Jobs', path: '/collection-jobs', icon: Database },
  ];

  const handleWorkspaceChange = (id: string) => {
    setWorkspace(id);
    setShowWorkspaceDropdown(false);
  };

  return (
    <div className="app-container">
      {/* Sidebar Navigation */}
      <aside className={`sidebar ${mobileMenuOpen ? 'open' : ''}`}>
        <div className="sidebar-logo">
          <div className="logo-icon">S</div>
          <span className="logo-text">Sentinela</span>
          <button 
            className="mobile-close-btn"
            style={{
              display: 'none',
              background: 'none',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              marginLeft: 'auto'
            }}
            onClick={() => setMobileMenuOpen(false)}
          >
            <X size={20} />
          </button>
        </div>

        <nav className="sidebar-menu">
          {menuItems.map((item) => {
            const isActive = pathname === item.path || (item.path === '/overview' && pathname === '/');
            const Icon = item.icon;
            return (
              <Link 
                key={item.path} 
                href={item.path}
                className={`menu-item ${isActive ? 'active' : ''}`}
                onClick={() => setMobileMenuOpen(false)}
              >
                <Icon size={18} />
                <span>{item.name}</span>
              </Link>
            );
          })}
        </nav>

        <div className="sidebar-footer">
          <div>Sentinela v1.0.0</div>
          <div>Social & Media Intelligence</div>
        </div>
      </aside>

      {/* Main Wrapper */}
      <div className="main-wrapper">
        {/* Header */}
        <header className="app-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <button 
              className="mobile-menu-btn"
              style={{
                display: 'none',
                background: 'none',
                border: 'none',
                color: 'var(--text-primary)',
                cursor: 'pointer'
              }}
              onClick={() => setMobileMenuOpen(true)}
            >
              <Menu size={24} />
            </button>
            <div className="header-title-section">
              <span className="header-title">
                {pathname === '/overview' || pathname === '/' ? 'System Overview' : ''}
                {pathname === '/feed' ? 'Unified Activity Feed' : ''}
                {pathname === '/monitored-entities' ? 'Monitored Entities' : ''}
                {pathname === '/collection-jobs' ? 'Collection Jobs & Health' : ''}
                {pathname.startsWith('/content/') ? 'Content Analysis' : ''}
              </span>
              <span className="header-subtitle">
                {pathname === '/overview' || pathname === '/' ? 'Global platform metrics and operational status' : ''}
                {pathname === '/feed' ? 'Real-time timeline across all public channels' : ''}
                {pathname === '/monitored-entities' ? 'Configure real-world subjects and source accounts' : ''}
                {pathname === '/collection-jobs' ? 'Operational health of the ingestion pipeline' : ''}
                {pathname.startsWith('/content/') ? 'Detailed telemetry, historical snapshots, and metadata' : ''}
              </span>
            </div>
          </div>

          <div className="header-actions">
            {/* Workspace Selector */}
            <div style={{ position: 'relative' }}>
              <div 
                className="workspace-selector"
                onClick={() => setShowWorkspaceDropdown(!showWorkspaceDropdown)}
              >
                <span>{loading ? 'Loading workspace...' : currentWorkspace?.name || 'No Workspace Selected'}</span>
                <ChevronDown size={14} style={{ opacity: 0.7 }} />
              </div>

              {showWorkspaceDropdown && workspaces.length > 0 && (
                <div 
                  className="glass"
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 8px)',
                    right: 0,
                    width: '220px',
                    borderRadius: 'var(--radius-md)',
                    overflow: 'hidden',
                    zIndex: 200,
                    boxShadow: '0 10px 25px rgba(0,0,0,0.5)'
                  }}
                >
                  {workspaces.map((ws) => (
                    <div
                      key={ws.id}
                      onClick={() => handleWorkspaceChange(ws.id)}
                      style={{
                        padding: '12px 16px',
                        cursor: 'pointer',
                        fontSize: '13px',
                        color: currentWorkspace?.id === ws.id ? 'var(--accent-purple)' : 'var(--text-primary)',
                        backgroundColor: currentWorkspace?.id === ws.id ? 'rgba(255,255,255,0.03)' : 'transparent',
                        transition: 'background-color 0.2s'
                      }}
                      onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.05)')}
                      onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = currentWorkspace?.id === ws.id ? 'rgba(255,255,255,0.03)' : 'transparent')}
                    >
                      {ws.name}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* User Profile */}
            <div className="user-profile">
              <div className="user-avatar">OP</div>
              <span className="user-name">Agent Operational</span>
            </div>
          </div>
        </header>

        {/* Page Content */}
        <main className="page-container">
          {children}
        </main>
      </div>
    </div>
  );
}
