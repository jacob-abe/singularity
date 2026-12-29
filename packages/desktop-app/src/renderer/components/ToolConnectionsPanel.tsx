import React, { useCallback, useEffect, useState } from 'react';
import type { ToolConnectionStatus } from '../../shared/types';
import { ToolBadge } from './ToolBadge';
import { getToolPresentation } from '../lib/toolPresentation';

interface ToolConnectionsPanelProps {
  mode?: 'onboarding' | 'settings';
  onConnectionsChange?: (connections: ToolConnectionStatus[]) => void;
}

function statusText(connection: ToolConnectionStatus): string {
  if (connection.installed && connection.dataPathFound) return 'ready';
  if (connection.installed) return 'installed, waiting for sessions';
  return 'not detected';
}

function statusTone(connection: ToolConnectionStatus): 'pass' | 'warn' | 'fail' {
  if (connection.installed && connection.dataPathFound) return 'pass';
  if (connection.installed) return 'warn';
  return 'fail';
}

export function ToolConnectionsPanel({ mode = 'settings', onConnectionsChange }: ToolConnectionsPanelProps) {
  const [connections, setConnections] = useState<ToolConnectionStatus[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    const detected = mode === 'onboarding'
      ? await window.singularity.onboarding.detectTools()
      : await window.singularity.tools.detect();
    setConnections(detected);
    onConnectionsChange?.(detected);
    setLoading(false);
  }, [mode, onConnectionsChange]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const toggle = useCallback(async (connection: ToolConnectionStatus, enabled: boolean) => {
    const updated = mode === 'onboarding'
      ? await window.singularity.onboarding.setToolEnabled(connection.source, enabled)
      : await window.singularity.tools.toggle(connection.source, enabled);
    setConnections((current) => {
      const next = current.map((item) => item.source === updated.source ? updated : item);
      onConnectionsChange?.(next);
      return next;
    });
  }, [mode, onConnectionsChange]);

  if (loading) {
    return <div className="tool-connections__loading">Detecting tools...</div>;
  }

  return (
    <div className="tool-connections">
      {connections.map((connection) => {
        const presentation = getToolPresentation(connection.source);
        const tone = statusTone(connection);
        return (
          <div key={connection.source} className="tool-connection-row">
            <ToolBadge ideSource={connection.source} size="md" />
            <div className="tool-connection-row__body">
              <div className="tool-connection-row__top">
                <span className="tool-connection-row__name">{presentation.label}</span>
                <span className={`tool-connection-row__status tool-connection-row__status--${tone}`}>
                  {statusText(connection)}
                </span>
              </div>
              <div className="tool-connection-row__meta">
                {connection.liveSessionCount} live session{connection.liveSessionCount === 1 ? '' : 's'}
                {connection.lastError ? ` · ${connection.lastError}` : ''}
              </div>
            </div>
            <label className="tool-connection-row__toggle">
              <span>Enabled</span>
              <input
                type="checkbox"
                checked={connection.enabled}
                disabled={!connection.installed}
                onChange={(event) => toggle(connection, event.target.checked)}
              />
            </label>
          </div>
        );
      })}
      <button type="button" className="btn btn-sm btn-secondary" onClick={refresh}>
        Re-check
      </button>
    </div>
  );
}
