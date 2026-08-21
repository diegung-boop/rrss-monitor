import React from 'react';

export default function GlobalLoading() {
  return (
    <div 
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '60vh',
        gap: '20px'
      }}
    >
      <div 
        style={{
          width: '40px',
          height: '40px',
          borderRadius: '50%',
          border: '3px solid rgba(255, 255, 255, 0.05)',
          borderTopColor: 'var(--accent-purple)',
          animation: 'spin 1s linear infinite'
        }}
      />
      <span style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
        Retrieving intelligence telemetry...
      </span>
      <style>{`
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
