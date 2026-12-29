import React, { useState, useCallback, useEffect } from 'react';
import { type ProFeature, getFeatureLabel, onUpgradeRequest } from '../hooks/useProGate';
import type { LicenseActivationResult } from '../../shared/types';

const FREE_FEATURES = [
  'Real-time session monitoring',
  'Session management',
  'Alerts (read-only)',
  'Claude Code support',
];

const PRO_FEATURES_LIST = [
  'Everything in Free',
  'Terminal intervention',
  'macOS notifications',
  'Multi-tool overview for Claude Code, Codex, Cursor, and Copilot',
  'Session reports and insights',
  'Plan tracking and deviation alerts',
  'Rules as Markdown',
  'Floating pill UI',
  'Command safety gate',
];

type ModalState = 'pricing' | 'license-input' | 'checkout' | 'success';

export function UpgradeModal() {
  const [visible, setVisible] = useState(false);
  const [feature, setFeature] = useState<ProFeature | null>(null);
  const [modalState, setModalState] = useState<ModalState>('pricing');
  const [keyInput, setKeyInput] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    return onUpgradeRequest((f) => {
      setFeature(f);
      setVisible(true);
      setModalState('pricing');
      setError('');
      setKeyInput('');
    });
  }, []);

  const handleClose = useCallback(() => {
    setVisible(false);
    setFeature(null);
    setError('');
    setKeyInput('');
    setLoading(false);
  }, []);

  const handleActivateKey = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const result: LicenseActivationResult = await window.singularity.license.activate(keyInput.trim());
      if (result.success) {
        setModalState('success');
      } else {
        setError(result.error || 'Invalid license key');
      }
    } catch {
      setError('Activation failed');
    } finally {
      setLoading(false);
    }
  }, [keyInput]);

  const handleBuyNow = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const order = await window.singularity.payment.createOrder();
      setModalState('checkout');

      // Load Razorpay checkout script
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = () => {
        const rzp = new (window as any).Razorpay({
          key: order.keyId,
          order_id: order.orderId,
          amount: order.amount,
          currency: order.currency,
          name: 'Singularity',
          description: 'Pro License',
          theme: { color: '#10B981' },
          handler: async (response: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
            try {
              const verify = await window.singularity.payment.verifyPayment(
                response.razorpay_order_id,
                response.razorpay_payment_id,
                response.razorpay_signature,
              );
              if (verify.success) {
                setModalState('success');
              } else {
                setError(verify.error || 'Payment verification failed');
                setModalState('pricing');
              }
            } catch {
              setError('Payment verification failed');
              setModalState('pricing');
            }
          },
          modal: {
            ondismiss: () => {
              setModalState('pricing');
              setLoading(false);
            },
          },
        });
        rzp.open();
      };
      script.onerror = () => {
        setError('Failed to load payment gateway. Check your internet connection.');
        setModalState('pricing');
        setLoading(false);
      };
      document.head.appendChild(script);
    } catch {
      setError('Failed to create order. Check your internet connection.');
      setModalState('pricing');
      setLoading(false);
    }
  }, []);

  if (!visible) return null;

  return (
    <div style={styles.overlay} onClick={handleClose}>
      <div style={styles.card} onClick={(e) => e.stopPropagation()}>
        {/* Close button */}
        <button style={styles.closeBtn} onClick={handleClose}>×</button>

        {modalState === 'success' ? (
          <div style={styles.successContainer}>
            <div style={styles.successIcon}>✓</div>
            <h2 style={styles.heading}>Welcome to Pro!</h2>
            <p style={styles.subtext}>All Pro features are now unlocked. Restart may be needed for some features.</p>
            <button style={styles.primaryBtn} onClick={handleClose}>
              Get Started
            </button>
          </div>
        ) : modalState === 'license-input' ? (
          <div>
            <h2 style={styles.heading}>Enter License Key</h2>
            <p style={styles.subtext}>Paste your license key below to activate Pro.</p>
            <input
              type="text"
              value={keyInput}
              onChange={(e) => { setKeyInput(e.target.value); setError(''); }}
              placeholder="SIN-PRO-XXXXXX-XXXXXX-XXXXXX-XXXXXX"
              style={styles.input}
              autoFocus
            />
            {error && <div style={styles.error}>{error}</div>}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button
                style={styles.secondaryBtn}
                onClick={() => { setModalState('pricing'); setError(''); }}
              >
                Back
              </button>
              <button
                style={{ ...styles.primaryBtn, flex: 1, opacity: loading || !keyInput.trim() ? 0.5 : 1 }}
                onClick={handleActivateKey}
                disabled={loading || !keyInput.trim()}
              >
                {loading ? 'Activating...' : 'Activate'}
              </button>
            </div>
          </div>
        ) : modalState === 'checkout' ? (
          <div style={styles.successContainer}>
            <div style={{ ...styles.successIcon, background: 'var(--bg-tertiary)' }}>💳</div>
            <h2 style={styles.heading}>Processing Payment...</h2>
            <p style={styles.subtext}>Complete your purchase in the Razorpay window.</p>
          </div>
        ) : (
          <>
            <h2 style={styles.heading}>Upgrade to Pro</h2>
            {feature && (
              <p style={styles.featureCallout}>
                {getFeatureLabel(feature)} is a Pro feature
              </p>
            )}

            {/* Pricing columns */}
            <div style={styles.columns}>
              {/* Free column */}
              <div style={styles.column}>
                <div style={styles.planName}>Free</div>
                <div style={styles.price}>$0</div>
                <ul style={styles.featureList}>
                  {FREE_FEATURES.map((f) => (
                    <li key={f} style={styles.featureItem}>
                      <span style={styles.checkMuted}>✓</span> {f}
                    </li>
                  ))}
                </ul>
              </div>

              {/* Pro column */}
              <div style={{ ...styles.column, ...styles.proColumn }}>
                <div style={styles.planName}>Pro</div>
                <div style={styles.price}>$20 <span style={styles.priceLabel}>one-time</span></div>
                <ul style={styles.featureList}>
                  {PRO_FEATURES_LIST.map((f) => (
                    <li key={f} style={styles.featureItem}>
                      <span style={styles.checkAccent}>✓</span> {f}
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {error && <div style={styles.error}>{error}</div>}

            <button
              style={{ ...styles.primaryBtn, width: '100%', marginTop: 16, opacity: loading ? 0.5 : 1 }}
              onClick={handleBuyNow}
              disabled={loading}
            >
              {loading ? 'Loading...' : 'Upgrade for $20'}
            </button>
            <button
              style={styles.linkBtn}
              onClick={() => setModalState('license-input')}
            >
              I have a license key
            </button>
          </>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  overlay: {
    position: 'fixed',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    background: 'rgba(0, 0, 0, 0.7)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
  },
  card: {
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-lg, 12px)',
    padding: 32,
    maxWidth: 540,
    width: '90%',
    position: 'relative',
    maxHeight: '90vh',
    overflowY: 'auto',
  },
  closeBtn: {
    position: 'absolute',
    top: 12,
    right: 12,
    background: 'none',
    border: 'none',
    color: 'var(--text-muted)',
    fontSize: 20,
    cursor: 'pointer',
    padding: '4px 8px',
    lineHeight: 1,
  },
  heading: {
    fontFamily: 'var(--font-heading, "Space Grotesk", sans-serif)',
    fontSize: 22,
    fontWeight: 700,
    color: 'var(--accent, #10B981)',
    margin: '0 0 4px',
  },
  featureCallout: {
    fontSize: 13,
    color: 'var(--text-secondary)',
    margin: '0 0 20px',
  },
  columns: {
    display: 'flex',
    gap: 16,
  },
  column: {
    flex: 1,
    background: 'var(--bg-tertiary)',
    borderRadius: 'var(--radius-md, 8px)',
    padding: 16,
    border: '1px solid var(--border)',
  },
  proColumn: {
    borderColor: 'var(--accent, #10B981)',
  },
  planName: {
    fontFamily: 'var(--font-heading, "Space Grotesk", sans-serif)',
    fontSize: 15,
    fontWeight: 600,
    color: 'var(--text-primary)',
    marginBottom: 4,
  },
  price: {
    fontSize: 24,
    fontWeight: 700,
    color: 'var(--text-primary)',
    marginBottom: 12,
  },
  priceLabel: {
    fontSize: 12,
    fontWeight: 400,
    color: 'var(--text-muted)',
  },
  featureList: {
    listStyle: 'none',
    padding: 0,
    margin: 0,
  },
  featureItem: {
    fontSize: 12,
    color: 'var(--text-secondary)',
    padding: '3px 0',
    display: 'flex',
    gap: 6,
    alignItems: 'flex-start',
  },
  checkMuted: {
    color: 'var(--text-muted)',
    flexShrink: 0,
  },
  checkAccent: {
    color: 'var(--accent, #10B981)',
    flexShrink: 0,
  },
  primaryBtn: {
    background: 'var(--accent, #10B981)',
    color: '#fff',
    border: 'none',
    borderRadius: 'var(--radius-md, 8px)',
    padding: '10px 20px',
    fontSize: 14,
    fontWeight: 600,
    cursor: 'pointer',
    fontFamily: 'var(--font-heading, "Space Grotesk", sans-serif)',
  },
  secondaryBtn: {
    background: 'var(--bg-tertiary)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-md, 8px)',
    padding: '10px 20px',
    fontSize: 14,
    cursor: 'pointer',
  },
  linkBtn: {
    background: 'none',
    border: 'none',
    color: 'var(--text-muted)',
    fontSize: 12,
    cursor: 'pointer',
    textDecoration: 'underline',
    display: 'block',
    margin: '12px auto 0',
    padding: 0,
  },
  input: {
    width: '100%',
    fontFamily: 'var(--font-mono, "JetBrains Mono", monospace)',
    fontSize: 12,
    padding: '10px 12px',
    background: 'var(--bg-tertiary)',
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius-sm, 6px)',
    color: 'var(--text-primary)',
    boxSizing: 'border-box' as const,
    marginTop: 12,
  },
  error: {
    fontSize: 12,
    color: 'var(--error, #ef4444)',
    marginTop: 8,
  },
  successContainer: {
    textAlign: 'center' as const,
    padding: '20px 0',
  },
  successIcon: {
    width: 56,
    height: 56,
    borderRadius: '50%',
    background: 'var(--accent, #10B981)',
    color: '#fff',
    fontSize: 28,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    margin: '0 auto 16px',
  },
  subtext: {
    fontSize: 13,
    color: 'var(--text-secondary)',
    margin: '8px 0 20px',
  },
};
