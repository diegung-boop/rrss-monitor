'use client';

import React from 'react';
import { ShieldAlert } from 'lucide-react';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div 
      className="placeholder-container"
      style={{
        borderColor: 'var(--status-danger)',
        backgroundColor: 'var(--status-danger-bg)'
      }}
    >
      <ShieldAlert size={48} style={{ color: 'var(--status-danger)' }} />
      <h2 className="placeholder-title">Operational Anomaly Detected</h2>
      <p className="placeholder-text" style={{ color: 'var(--text-primary)' }}>
        An unexpected error occurred while communicating with the intelligence node.
      </p>
      {error.message && (
        <code 
          style={{
            fontSize: '12px',
            color: 'var(--text-muted)',
            backgroundColor: 'rgba(0, 0, 0, 0.3)',
            padding: '8px 12px',
            borderRadius: 'var(--radius-sm)',
            maxWidth: '100%',
            overflowX: 'auto',
            textAlign: 'left'
          }}
        >
          {error.message}
        </code>
      )}
      <button 
        className="btn btn-secondary"
        onClick={() => reset()}
        style={{ marginTop: '16px' }}
      >
        Retry Node Connection
      </button>
    </div>
  );
}
