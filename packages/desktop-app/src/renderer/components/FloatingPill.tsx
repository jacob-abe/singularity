import React, { useState, useEffect, useCallback, useRef } from 'react';

type ActivityStatus = 'idle' | 'waiting' | 'thinking' | 'exploring' | 'coding' | 'testing' | 'running';

interface PillData {
  sessionName: string;
  activityStatus: ActivityStatus;
  activeAgentCount: number;
  alertCount: number;
  currentPhase: string;
  currentWork: string;
  latestAlertClassification?: string;
  latestAlertConfidence?: number;
}

const defaultData: PillData = {
  sessionName: 'No active session',
  activityStatus: 'idle',
  activeAgentCount: 0,
  alertCount: 0,
  currentPhase: '',
  currentWork: '',
};

const STATUS_CONFIG: Record<ActivityStatus, { label: string; color: string; pulse: boolean }> = {
  idle:      { label: 'Idle',      color: 'var(--pill-text-secondary)', pulse: false },
  waiting:   { label: 'Waiting',   color: 'var(--pill-accent)',         pulse: false },
  thinking:  { label: 'Thinking',  color: '#60a5fa',                   pulse: true },
  exploring: { label: 'Exploring', color: '#60a5fa',                   pulse: false },
  coding:    { label: 'Coding',    color: 'var(--pill-success)',        pulse: false },
  testing:   { label: 'Testing',   color: '#22D3EE',                   pulse: false },
  running:   { label: 'Running',   color: 'var(--pill-accent)',         pulse: false },
};

export function FloatingPill() {
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState<PillData>(defaultData);
  const [glowState, setGlowState] = useState<'none' | 'pulse' | 'steady'>('none');
  const prevAlertCount = useRef(0);

  useEffect(() => {
    const unsubscribe = window.singularity.pill.onUpdate((update) => {
      setData((prev) => ({ ...prev, ...(update as Partial<PillData>) }));
    });
    return unsubscribe;
  }, []);

  // Track alert count transitions: 0 → >0 triggers pulse, then steady
  useEffect(() => {
    if (data.alertCount > 0 && prevAlertCount.current === 0) {
      setGlowState('pulse');
      const timer = setTimeout(() => setGlowState('steady'), 2400);
      return () => clearTimeout(timer);
    } else if (data.alertCount === 0) {
      setGlowState('none');
    }
    prevAlertCount.current = data.alertCount;
  }, [data.alertCount]);

  const handleClick = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    window.singularity.pill.setExpanded(next);
  }, [expanded]);

  const handleOpenDashboard = useCallback(() => {
    window.singularity.window.show();
  }, []);

  const glowClass = glowState === 'pulse'
    ? 'pill--alert-glow'
    : glowState === 'steady'
      ? 'pill--alert-steady'
      : '';

  const status = STATUS_CONFIG[data.activityStatus] || STATUS_CONFIG.idle;
  const agentSuffix = data.activeAgentCount > 0 ? ` (${data.activeAgentCount + 1})` : '';

  return (
    <div
      className={`pill ${expanded ? 'pill--expanded' : ''} ${glowClass}`}
      onClick={handleClick}
    >
      {/* Collapsed view */}
      <div className="pill__header">
        <span className="pill__session-name">
          {data.sessionName}
        </span>
        {/* Activity status indicator */}
        <div className="pill__status">
          <span
            className={`pill__status-dot ${status.pulse ? 'pill__status-dot--active' : ''}`}
            style={{ background: status.color }}
          />
          <span className="pill__status-label" style={{ color: status.color }}>
            {status.label}{agentSuffix}
          </span>
        </div>
        {data.alertCount > 0 && (
          <span className="pill__alert-badge">
            {data.alertCount}
          </span>
        )}
      </div>

      {/* Expanded view */}
      {expanded && (
        <div className="pill__body" onClick={(e) => e.stopPropagation()}>
          {data.currentWork && (
            <div className="pill__work">
              {data.currentWork}
            </div>
          )}
          {data.currentPhase && (
            <div className="pill__phase">
              Phase: <span className="pill__phase-name">{data.currentPhase}</span>
            </div>
          )}
          {data.alertCount > 0 && data.latestAlertClassification && (
            <div className="pill__latest-alert">
              Latest: {data.latestAlertClassification.replace(/_/g, ' ')}
              {data.latestAlertConfidence != null && ` (${Math.round(data.latestAlertConfidence * 100)}%)`}
            </div>
          )}
          <div className="pill__actions">
            <button onClick={handleOpenDashboard} className="pill__btn">
              Open Dashboard
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
