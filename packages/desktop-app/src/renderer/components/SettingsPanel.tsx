import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useApp } from '../context/AppContext';
import type { Settings, LLMStatusData, ModelCatalogEntry, LicenseStatusData, UpdateStatusData } from '../../shared/types';
import { useProGate } from '../hooks/useProGate';
import { ToolConnectionsPanel } from './ToolConnectionsPanel';

function AccessibilityStatus() {
  const [hasAccess, setHasAccess] = useState<boolean | null>(null);

  useEffect(() => {
    window.singularity.accessibility.check().then(setHasAccess);
  }, []);

  const handleRequest = useCallback(async () => {
    await window.singularity.accessibility.request();
    // Re-check after a short delay (user may need to toggle in System Settings)
    setTimeout(async () => {
      const result = await window.singularity.accessibility.check();
      setHasAccess(result);
    }, 1000);
  }, []);

  if (hasAccess === null) return null;

  return (
    <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', justifyContent: 'space-between' }}>
        <span>Accessibility</span>
        <span className={hasAccess ? 'text-success' : 'text-danger'}>
          {hasAccess ? 'Granted' : 'Not granted'}
        </span>
      </div>
      {!hasAccess && (
        <div>
          <button className="btn btn-sm btn-primary" onClick={handleRequest} style={{ marginTop: 4 }}>
            Grant Permission
          </button>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            Required for auto-intervention. Opens System Settings → Privacy → Accessibility.
          </div>
        </div>
      )}
    </div>
  );
}

type ActionState = 'idle' | 'running' | 'success' | 'error';

function LLMSection({
  llmStatus,
  onRefresh,
  dispatch,
}: {
  llmStatus: LLMStatusData | null;
  onRefresh: () => Promise<void>;
  dispatch: ReturnType<typeof useApp>['dispatch'];
}) {
  const [action, setAction] = useState<ActionState>('idle');
  const [actionLabel, setActionLabel] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);

  const refreshModels = useCallback(async () => {
    try {
      const list = await window.singularity.llm.getAvailableModels();
      setModels(list);
    } catch { /* not critical */ }
  }, []);

  useEffect(() => {
    refreshModels();
  }, [refreshModels]);

  const runAction = useCallback(async (label: string, fn: () => Promise<{ success: boolean; error?: string }>) => {
    setAction('running');
    setActionLabel(label);
    setErrorMsg(null);
    try {
      const result = await fn();
      if (result.success) {
        setAction('success');
        await onRefresh();
        await refreshModels();
      } else {
        setAction('error');
        setErrorMsg(result.error || 'Failed');
      }
    } catch (err) {
      setAction('error');
      setErrorMsg(String(err));
    }
    setTimeout(() => setAction('idle'), 3000);
  }, [onRefresh, refreshModels]);

  if (!llmStatus) return null;

  // Determine next step
  const needsModel = llmStatus.ollamaRunning && !llmStatus.modelLoaded;
  const canStart = llmStatus.modelLoaded && !llmStatus.serverRunning;
  const isRunning = llmStatus.serverRunning;

  const downloadedModels = models.filter((m) => m.downloaded);
  const availableModels = models.filter((m) => !m.downloaded);

  return (
    <div className="settings-group">
      <div className="settings-group__title">LLM Server (Ollama)</div>

      {/* Status rows */}
      <div className="settings-row">
        <span>Server</span>
        <span className={isRunning ? 'text-success' : 'text-muted'}>
          {isRunning ? 'Running' : 'Stopped'}
        </span>
      </div>
      <div className="settings-row">
        <span>Ollama</span>
        <span className={llmStatus.ollamaRunning ? 'text-success' : 'text-muted'}>
          {llmStatus.ollamaRunning
            ? `Running${llmStatus.ollamaVersion ? ` (v${llmStatus.ollamaVersion})` : ''}`
            : 'Not running'}
        </span>
      </div>
      <div className="settings-row">
        <span>Model</span>
        <span className={llmStatus.modelLoaded ? 'text-success' : 'text-muted'}>
          {llmStatus.modelLoaded ? (llmStatus.modelName || 'Loaded') : 'Not downloaded'}
        </span>
      </div>

      {llmStatus.error && (
        <div style={{
          padding: '6px 8px',
          marginTop: 8,
          background: 'var(--error-glow)',
          border: '1px solid var(--error)',
          borderRadius: 4,
          fontSize: 11,
          color: 'var(--error)',
          whiteSpace: 'pre-wrap',
        }}>
          {llmStatus.error}
        </div>
      )}

      {/* Downloaded models list */}
      {downloadedModels.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Downloaded models:</div>
          {downloadedModels.map((m) => (
            <div key={m.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0', fontSize: 12 }}>
              <span>
                <span className="text-success">{m.name}</span>
                <span style={{ color: 'var(--text-muted)', marginLeft: 6, fontSize: 11 }}>({m.size})</span>
              </span>
              <button
                className="btn btn-sm btn-danger"
                style={{ fontSize: 10, padding: '2px 6px' }}
                disabled={action === 'running' || isRunning}
                onClick={() => runAction(`Deleting ${m.name}`, () => window.singularity.llm.deleteModel(m.id))}
              >
                Delete
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Available models to download */}
      {availableModels.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Available models:</div>
          {availableModels.map((m) => (
            <div key={m.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 0', fontSize: 12 }}>
              <div>
                <span>{m.name}</span>
                <span style={{ color: 'var(--text-muted)', marginLeft: 6, fontSize: 11 }}>({m.size}, {m.minRamGB}GB+ RAM)</span>
                <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{m.description}</div>
              </div>
              <button
                className="btn btn-sm btn-primary"
                style={{ fontSize: 10, padding: '2px 6px', whiteSpace: 'nowrap' }}
                disabled={action === 'running'}
                onClick={() => runAction(`Pulling ${m.name}`, () => window.singularity.llm.downloadModel(m.id))}
              >
                Pull
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Action area */}
      <div style={{ marginTop: 10 }}>
        {action === 'running' && (
          <div style={{ padding: '8px 0', fontSize: 12, color: 'var(--accent)' }}>
            {actionLabel}...
          </div>
        )}

        {action === 'error' && errorMsg && (
          <div style={{
            padding: '6px 8px',
            marginBottom: 8,
            background: 'var(--error-glow)',
            border: '1px solid var(--error)',
            borderRadius: 4,
            fontSize: 11,
            color: 'var(--error)',
            whiteSpace: 'pre-wrap',
            maxHeight: 100,
            overflow: 'auto',
          }}>
            {errorMsg}
          </div>
        )}

        {action !== 'running' && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {canStart && (
              <button
                className="btn btn-sm btn-success"
                onClick={() => runAction('Starting LLM server', async () => {
                  const result = await window.singularity.llm.startServer();
                  if (result.success) {
                    await onRefresh();
                    window.singularity.llm.generateTitles().catch(() => {});
                  }
                  return result;
                })}
              >
                Start Server
              </button>
            )}

            {isRunning && (
              <button
                className="btn btn-sm btn-danger"
                onClick={async () => {
                  await window.singularity.llm.stopServer();
                  await onRefresh();
                }}
              >
                Stop Server
              </button>
            )}

            <button
              className="btn btn-sm btn-secondary"
              onClick={async () => { await onRefresh(); await refreshModels(); }}
              style={{ fontSize: 11 }}
            >
              Refresh
            </button>
          </div>
        )}

        {!llmStatus.ollamaRunning && (
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
            Ollama will be downloaded and started automatically. Click Start Server to begin.
          </div>
        )}

        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
          LLM is required for supervision. Start the server to begin monitoring.
        </div>
      </div>
    </div>
  );
}

function LicenseSection() {
  const [status, setStatus] = useState<LicenseStatusData | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    window.singularity.license.getStatus().then(setStatus);
  }, []);

  const handleActivate = useCallback(async () => {
    setError('');
    setLoading(true);
    try {
      const result = await window.singularity.license.activate(keyInput.trim());
      if (result.success) {
        setKeyInput('');
        const s = await window.singularity.license.getStatus();
        setStatus(s);
      } else {
        setError(result.error || 'Invalid license key');
      }
    } catch {
      setError('Activation failed');
    } finally {
      setLoading(false);
    }
  }, [keyInput]);

  const handleDeactivate = useCallback(async () => {
    setLoading(true);
    try {
      await window.singularity.license.deactivate();
      const s = await window.singularity.license.getStatus();
      setStatus(s);
    } finally {
      setLoading(false);
    }
  }, []);

  const isActive = status?.status === 'valid' && status?.tier === 'pro';

  return (
    <div className="settings-group">
      <div className="settings-group__title">License</div>
      <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', justifyContent: 'space-between' }}>
          <span>Plan</span>
          <span style={{ color: isActive ? 'var(--accent)' : 'var(--text-secondary)', fontWeight: 600 }}>
            {isActive ? 'Pro' : 'Free'}
          </span>
        </div>
        {isActive && status?.licenseKey && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', justifyContent: 'space-between' }}>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
              {status.licenseKey}
            </span>
            <button
              className="btn btn-sm btn-secondary"
              onClick={handleDeactivate}
              disabled={loading}
            >
              Deactivate
            </button>
          </div>
        )}
        {!isActive && (
          <>
            <div style={{ display: 'flex', gap: 8, width: '100%' }}>
              <input
                type="text"
                value={keyInput}
                onChange={(e) => { setKeyInput(e.target.value); setError(''); }}
                placeholder="SIN-PRO-XXXXXX-XXXXXX-XXXXXX-XXXXXX"
                style={{
                  flex: 1,
                  fontFamily: 'var(--font-mono)',
                  fontSize: 11,
                  padding: '6px 10px',
                  background: 'var(--bg-tertiary)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-primary)',
                }}
              />
              <button
                className="btn btn-sm btn-primary"
                onClick={handleActivate}
                disabled={loading || !keyInput.trim()}
              >
                Activate
              </button>
            </div>
            {error && (
              <div style={{ fontSize: 11, color: 'var(--error)' }}>{error}</div>
            )}
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {"Don't have a key? "}
              <a
                href="https://singularitytool.com/pricing"
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: 'var(--accent)', textDecoration: 'underline' }}
              >
                Get Pro for $20
              </a>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function UpdatesSection() {
  const [version, setVersion] = useState('...');
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusData | null>(null);
  const [autoCheck, setAutoCheck] = useState(true);

  useEffect(() => {
    window.singularity.updates.getAppVersion().then(setVersion);
    const unsub = window.singularity.updates.onUpdateStatus(setUpdateStatus);
    window.singularity.settings.get().then(s => setAutoCheck(s.autoCheckUpdates ?? true));
    return unsub;
  }, []);

  const handleAutoCheckChange = useCallback((val: boolean) => {
    setAutoCheck(val);
    window.singularity.settings.save({ autoCheckUpdates: val });
  }, []);

  return (
    <div className="settings-group">
      <div className="settings-group__title">Updates</div>

      <div className="settings-row">
        <span>Current version</span>
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>v{version}</span>
      </div>

      <div className="settings-row">
        <span>Check for updates automatically</span>
        <label className="toggle-switch">
          <input type="checkbox" checked={autoCheck} onChange={(e) => handleAutoCheckChange(e.target.checked)} />
          <span className="toggle-slider" />
        </label>
      </div>

      <div className="settings-row">
        <span>Check for updates</span>
        <button
          className="btn btn-sm btn-secondary"
          onClick={() => window.singularity.updates.checkForUpdates()}
          disabled={updateStatus?.status === 'checking' || updateStatus?.status === 'downloading'}
        >
          {updateStatus?.status === 'checking' ? 'Checking...' : 'Check Now'}
        </button>
      </div>

      {updateStatus?.status === 'available' && (
        <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
          <span style={{ color: 'var(--accent)' }}>Update available: v{updateStatus.version}</span>
          <button className="btn btn-sm btn-primary" onClick={() => window.singularity.updates.downloadUpdate()}>
            Download Update
          </button>
        </div>
      )}

      {updateStatus?.status === 'downloading' && (
        <div className="settings-row">
          <span>Downloading...</span>
          <div style={{ width: 120, height: 4, background: 'var(--bg-tertiary)', borderRadius: 2 }}>
            <div style={{
              width: `${updateStatus.percent ?? 0}%`,
              height: '100%',
              background: 'var(--accent)',
              borderRadius: 2,
              transition: 'width 0.3s',
            }} />
          </div>
        </div>
      )}

      {updateStatus?.status === 'downloaded' && (
        <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
          <span style={{ color: 'var(--accent)' }}>Update ready: v{updateStatus.version}</span>
          <button className="btn btn-sm btn-primary" onClick={() => window.singularity.updates.installUpdate()}>
            Restart and Install
          </button>
        </div>
      )}

      {updateStatus?.status === 'up-to-date' && (
        <div className="settings-row">
          <span style={{ color: 'var(--text-muted)' }}>You are on the latest version</span>
        </div>
      )}

      {updateStatus?.status === 'error' && (
        <div className="settings-row">
          <span style={{ color: 'var(--error)', fontSize: 11 }}>Update check failed: {updateStatus.error}</span>
        </div>
      )}
    </div>
  );
}

export function SettingsPanel() {
  const { state, dispatch } = useApp();
  const { canUse, showUpgrade } = useProGate();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [llmStatus, setLlmStatus] = useState<LLMStatusData | null>(state.llmStatus);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<Partial<Settings>>({});

  const refreshLlmStatus = useCallback(async () => {
    const status = await window.singularity.llm.getStatus();
    setLlmStatus(status);
    dispatch({ type: 'SET_LLM_STATUS', status });
  }, [dispatch]);

  useEffect(() => {
    window.singularity.settings.get().then(setSettings);
    refreshLlmStatus();
    return () => { if (saveTimerRef.current) clearTimeout(saveTimerRef.current); };
  }, [refreshLlmStatus]);

  const saveSetting = useCallback(async (key: keyof Settings, value: unknown) => {
    setSettings((prev) => prev ? { ...prev, [key]: value } : prev);
    pendingRef.current[key] = value as never;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      const batch = { ...pendingRef.current };
      pendingRef.current = {};
      const updated = await window.singularity.settings.save(batch);
      setSettings(updated);
    }, 300);
  }, []);

  if (!settings) return <div className="settings-panel">Loading settings...</div>;

  return (
    <div className="settings-panel">
      <div className="settings-panel__header">
        <h2 className="settings-panel__title">Settings</h2>
        <button
          className="btn btn-sm btn-secondary"
          onClick={() => dispatch({ type: 'SET_SHOW_SETTINGS', show: false })}
        >
          Close
        </button>
      </div>

      {/* Appearance */}
      <div className="settings-group">
        <div className="settings-group__title">Appearance</div>
        <label className="settings-row">
          <span>Theme</span>
          <select
            className="settings-row__input"
            value={settings.theme}
            onChange={(e) => {
              const theme = e.target.value as 'dark' | 'light';
              saveSetting('theme', theme);
              if (theme === 'light') {
                document.documentElement.setAttribute('data-theme', 'light');
              } else {
                document.documentElement.removeAttribute('data-theme');
              }
            }}
          >
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>
      </div>

      {/* Monitor */}
      <div className="settings-group">
        <div className="settings-group__title">Monitor</div>
        <label className="settings-row">
          <span>Poll interval (ms)</span>
          <input
            type="number"
            className="settings-row__input"
            value={settings.pollInterval}
            min={500}
            max={10000}
            step={500}
            onChange={(e) => saveSetting('pollInterval', Number(e.target.value))}
          />
        </label>
        <label className="settings-row">
          <span>Auto-start monitor</span>
          <input
            type="checkbox"
            checked={settings.monitorEnabled}
            onChange={(e) => saveSetting('monitorEnabled', e.target.checked)}
          />
        </label>
      </div>

      {/* Connections */}
      <div className="settings-group">
        <div className="settings-group__title">Connections</div>
        <ToolConnectionsPanel mode="settings" />
      </div>

      {/* Explainer */}
      <div className="settings-group">
        <div className="settings-group__title">Explainer</div>
        <label className="settings-row">
          <span>Default depth</span>
          <select
            className="settings-row__input"
            value={settings.explainerDepth}
            onChange={(e) => saveSetting('explainerDepth', e.target.value)}
          >
            <option value="junior">Junior</option>
            <option value="mid">Mid</option>
            <option value="senior">Senior</option>
          </select>
        </label>
        <label className="settings-row">
          <span>Enabled</span>
          <input
            type="checkbox"
            checked={settings.explainerEnabled}
            onChange={(e) => saveSetting('explainerEnabled', e.target.checked)}
          />
        </label>
      </div>

      {/* LLM */}
      <LLMSection llmStatus={llmStatus} onRefresh={refreshLlmStatus} dispatch={dispatch} />

      {/* Notifications */}
      <div className="settings-group" style={canUse('notifications') ? undefined : { opacity: 0.5 }}>
        <div className="settings-group__title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Notifications
          {!canUse('notifications') && (
            <span style={{ fontSize: 10, background: 'var(--accent)', color: '#fff', borderRadius: 4, padding: '1px 6px', fontWeight: 600, cursor: 'pointer' }} onClick={() => showUpgrade('notifications')}>PRO</span>
          )}
        </div>
        <label className="settings-row">
          <span>Enabled</span>
          <input
            type="checkbox"
            checked={settings.notificationsEnabled}
            disabled={!canUse('notifications')}
            onChange={(e) => saveSetting('notificationsEnabled', e.target.checked)}
          />
        </label>
        <label className="settings-row">
          <span>Sound alerts</span>
          <input
            type="checkbox"
            checked={settings.soundEnabled}
            disabled={!canUse('notifications')}
            onChange={(e) => saveSetting('soundEnabled', e.target.checked)}
          />
        </label>
        <label className="settings-row">
          <span>Minimum severity</span>
          <select
            className="settings-row__input"
            value={settings.notificationSeverityThreshold}
            disabled={!canUse('notifications')}
            onChange={(e) => saveSetting('notificationSeverityThreshold', e.target.value)}
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </select>
        </label>
      </div>

      {/* Caffeine */}
      <div className="settings-group">
        <div className="settings-group__title">Caffeine</div>
        <label className="settings-row">
          <span>Auto prevent sleep</span>
          <input
            type="checkbox"
            checked={settings.caffeineAutoMode}
            onChange={(e) => saveSetting('caffeineAutoMode', e.target.checked)}
          />
        </label>
        <div className="settings-row">
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            Prevents display and system sleep while Claude is active
          </span>
        </div>
      </div>

      {/* Intervention */}
      <div className="settings-group" style={canUse('intervention') ? undefined : { opacity: 0.5 }}>
        <div className="settings-group__title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          Intervention (Auto Mode)
          {!canUse('intervention') && (
            <span style={{ fontSize: 10, background: 'var(--accent)', color: '#fff', borderRadius: 4, padding: '1px 6px', fontWeight: 600, cursor: 'pointer' }} onClick={() => showUpgrade('intervention')}>PRO</span>
          )}
        </div>
        <AccessibilityStatus />
        <label className="settings-row">
          <span>Intervention mode</span>
          <input
            type="checkbox"
            checked={settings.interventionMode}
            onChange={(e) => {
              saveSetting('interventionMode', e.target.checked);
              dispatch({ type: 'SET_INTERVENTION_MODE', enabled: e.target.checked });
            }}
          />
        </label>
        <label className="settings-row">
          <span>Alert sensitivity</span>
          <input
            type="range"
            min="-1"
            max="1"
            step="0.1"
            value={settings.alertSensitivity}
            onChange={(e) => saveSetting('alertSensitivity', Number(e.target.value))}
            style={{ width: 100 }}
          />
        </label>
        <div className="settings-row">
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {settings.alertSensitivity < 0 ? 'Less sensitive' : settings.alertSensitivity > 0 ? 'More sensitive' : 'Default'}
          </span>
        </div>
        <div style={{ marginTop: 8 }}>
          <button
            className="btn btn-sm btn-secondary"
            onClick={() => {
              dispatch({
                type: 'SET_PENDING_INTERVENTION',
                alert: {
                  id: `test-${Date.now()}`,
                  session_id: state.selectedSessionId || 'test',
                  turn_number: 0,
                  classification: 'DEBUG_LOOP',
                  confidence: 0.85,
                  reason: 'Test intervention — use this to verify keystroke delivery works with your terminal.',
                  severity: 'medium',
                  dismissed: 0,
                  timestamp: new Date().toISOString(),
                },
              });
              dispatch({ type: 'SET_SHOW_SETTINGS', show: false });
            }}
          >
            Test Intervention
          </button>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
            Opens the composer with a mock alert. Interventions are staged for review and are never submitted automatically.
          </div>
        </div>
      </div>

      {/* Shortcuts */}
      <div className="settings-group">
        <div className="settings-group__title">Shortcuts</div>
        <div className="settings-row">
          <span>Show dashboard</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>Cmd+D</span>
        </div>
        <div className="settings-row">
          <span>Toggle intervention mode</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>Cmd+Shift+M</span>
        </div>
        <div className="settings-row">
          <span>Force intervene</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>Cmd+Shift+F</span>
        </div>
        <div className="settings-row">
          <span>Toggle pill</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>Cmd+Shift+P</span>
        </div>
      </div>

      {/* License */}
      <LicenseSection />

      {/* Updates */}
      <UpdatesSection />

      {/* About */}
      <div className="settings-group">
        <div className="settings-group__title">About</div>
        <div className="settings-row">
          <span>Singularity</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>v0.1.0</span>
        </div>
      </div>
    </div>
  );
}
