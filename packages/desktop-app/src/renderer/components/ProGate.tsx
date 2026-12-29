import React from 'react';
import { useProGate, type ProFeature, getFeatureLabel } from '../hooks/useProGate';

interface ProGateProps {
  feature: ProFeature;
  children: React.ReactNode;
  /** 'blur' renders children with blur overlay, 'disable' renders children with disabled state */
  mode?: 'blur' | 'disable';
}

/**
 * Wraps a component with a Pro feature gate.
 * In 'blur' mode: renders children blurred with an upgrade overlay.
 * In 'disable' mode: just passes isPro=false context (for inline use).
 */
export function ProGate({ feature, children, mode = 'blur' }: ProGateProps) {
  const { canUse, showUpgrade } = useProGate();

  if (canUse(feature)) {
    return <>{children}</>;
  }

  if (mode === 'blur') {
    return (
      <div style={{ position: 'relative', width: '100%', height: '100%', minHeight: 200 }}>
        <div style={{ filter: 'blur(4px)', pointerEvents: 'none', opacity: 0.6 }}>
          {children}
        </div>
        <div style={overlayStyles}>
          <div style={lockIconStyle}>🔒</div>
          <div style={overlayTitle}>{getFeatureLabel(feature)}</div>
          <div style={overlaySubtext}>This is a Pro feature</div>
          <button style={upgradeBtn} onClick={() => showUpgrade(feature)}>
            Upgrade to Pro
          </button>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}

const overlayStyles: React.CSSProperties = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  zIndex: 10,
};

const lockIconStyle: React.CSSProperties = {
  fontSize: 32,
  marginBottom: 4,
};

const overlayTitle: React.CSSProperties = {
  fontFamily: 'var(--font-heading, "Space Grotesk", sans-serif)',
  fontSize: 16,
  fontWeight: 600,
  color: 'var(--text-primary)',
};

const overlaySubtext: React.CSSProperties = {
  fontSize: 12,
  color: 'var(--text-muted)',
};

const upgradeBtn: React.CSSProperties = {
  background: 'var(--accent, #10B981)',
  color: '#fff',
  border: 'none',
  borderRadius: 'var(--radius-md, 8px)',
  padding: '8px 20px',
  fontSize: 13,
  fontWeight: 600,
  cursor: 'pointer',
  marginTop: 8,
  fontFamily: 'var(--font-heading, "Space Grotesk", sans-serif)',
};
