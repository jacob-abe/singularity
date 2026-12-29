import React, { useState, useEffect, useMemo } from 'react';
import type { Alert, SessionSummary } from '../types';
import { useApp } from '../context/AppContext';
import { ErrorBoundary } from './ErrorBoundary';
import { LoadingState } from './LoadingState';
import { ActivityTab } from './ActivityTab';
import { AlertsTab } from './AlertsTab';
import { ReportTab } from './ReportTab';
import { SafetyTab } from './SafetyTab';
import { ProGate } from './ProGate';
import { ToolBadge } from './ToolBadge';
import { StatusDot, sessionDotState } from './StatusDot';
import { canSteer } from '../lib/steerability';
import { relativeTime, runtimeStatusLabel, sessionDisplayTitle } from '../lib/sessionFormat';
import { useProGate } from '../hooks/useProGate';
import { LiveSessionTab, type LiveSteerRequest } from './live';
import { SessionKnowledgeTab } from './SessionKnowledgeTab';

type TabId = 'live' | 'review' | 'timeline' | 'findings' | 'knowledge' | 'safety';

interface SessionDetailProps {
  sessionId: string;
}

/** Session duration = last turn − first turn (never wall-clock age). */
function formatDuration(start: string, end?: string): string {
  const startTime = new Date(start).getTime();
  const endTime = end ? new Date(end).getTime() : startTime;
  const diffMs = Math.max(0, endTime - startTime);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remainMins = mins % 60;
  return `${hours}h ${remainMins}m`;
}

function latestTimestamp(...values: Array<string | undefined>): string | undefined {
  return values
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
}

export function SessionDetail({ sessionId }: SessionDetailProps) {
  const { state, dispatch } = useApp();
  const { canUse, showUpgrade } = useProGate();
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>('live');

  useEffect(() => {
    window.singularity.sessions.get(sessionId).then((data) => {
      const next = data as SessionSummary | null;
      setSession(next);
      setActiveTab(next?.status === 'active' ? 'live' : 'review');
    });
  }, [sessionId]);

  // Refresh session data periodically for active sessions
  useEffect(() => {
    if (!session || session.status !== 'active') return;
    const interval = setInterval(async () => {
      const data = await window.singularity.sessions.get(sessionId);
      if (data) setSession(data as SessionSummary);
    }, 5000);
    return () => clearInterval(interval);
  }, [sessionId, session?.status]);

  useEffect(() => {
    if (session && session.status !== 'active' && activeTab === 'live') {
      setActiveTab('review');
    }
  }, [activeTab, session]);

  // Refresh when title or plan is generated (handles idle sessions too)
  useEffect(() => {
    const unsub = window.singularity.llm.onSupervisorEvent((event) => {
      if (event.sessionId !== sessionId) return;
      if (event.type === 'session-title' || event.type === 'session-plan') {
        window.singularity.sessions.get(sessionId).then((data) => {
          if (data) setSession(data as SessionSummary);
        });
      }
    });
    return unsub;
  }, [sessionId]);

  // ONE liveness derivation: swept status === 'active' — the same source the
  // sidebar uses, so the header can never contradict the session list.
  const liveSet = useMemo(
    () => new Set(state.sessions.filter((s) => s.live === true || s.status === 'active').map((s) => s.id)),
    [state.sessions],
  );
  const liveCountForTool = useMemo(
    () => session ? state.sessions.filter((s) => liveSet.has(s.id) && s.ide_source === session.ide_source).length : 0,
    [liveSet, session, state.sessions],
  );

  if (!session) {
    return <LoadingState message="Loading session..." />;
  }

  const steerState = canSteer(session, liveCountForTool, liveSet);
  const latestAlert = state.activeAlerts.find((a) => !a.dismissed && a.session_id === session.id);

  const makeSyntheticAlert = (request?: LiveSteerRequest): Alert => ({
    id: `manual-${session.id}-${Date.now()}`,
    session_id: session.id,
    turn_number: session.turn_count || 0,
    classification: request?.classification || session.last_classification || 'MANUAL_INTERRUPT',
    confidence: 1,
    reason: request?.reason || `Manual intervention requested for ${session.title || session.project_path}.`,
    suggested_action: request?.suggestedAction,
    severity: 'medium',
    dismissed: 0,
    timestamp: new Date().toISOString(),
  });

  const handleSteer = (request?: LiveSteerRequest) => {
    if (!canUse('intervention')) {
      showUpgrade('intervention');
      return;
    }
    dispatch({
      type: 'SET_PENDING_INTERVENTION',
      alert: request ? makeSyntheticAlert(request) : latestAlert || makeSyntheticAlert(),
    });
  };

  const findingCount = session.active_alert_count || state.activeAlerts.filter(
    (alert) => alert.session_id === session.id && !alert.dismissed,
  ).length;
  const runtimeStatus = runtimeStatusLabel(session, liveSet.has(session.id));
  const lastActivityAt = latestTimestamp(session.last_turn_at, session.last_activity_at, session.ended_at)
    || session.started_at;
  const statusDot = session.runtime_state === 'awaiting-input'
    ? 'awaiting'
    : sessionDotState(session.status, liveSet.has(session.id));

  const tabs: { id: TabId; label: string }[] = [
    ...(session.status === 'active' ? [{ id: 'live' as const, label: 'Live' }] : []),
    { id: 'review', label: 'Review' },
    { id: 'timeline', label: 'Timeline' },
    { id: 'findings', label: findingCount > 0 ? `Findings ${findingCount}` : 'Findings' },
    { id: 'knowledge', label: 'Knowledge' },
    { id: 'safety', label: 'Safety' },
  ];

  return (
    <div className="session-detail">
      {/* The live cockpit owns run identity and actions; completed/review views use the compact session header. */}
      {activeTab !== 'live' && <div className="session-detail__header">
        <div className="session-detail__title-row">
          <ToolBadge ideSource={session.ide_source} showLabel />
          <div className="session-detail__title">
            {sessionDisplayTitle(session)}
          </div>
          <div className="session-detail__actions">
            {steerState === 'steerable' ? (
              <button type="button" className="btn btn-sm btn-primary" onClick={() => handleSteer()}>
                Steer agent
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled
                title={
                  steerState === 'ambiguous'
                    ? 'Multiple live sessions for this tool — bring the target window frontmost first.'
                    : steerState === 'not-live'
                      ? 'Session is not running — nothing to steer.'
                      : 'This tool is read-only; steering is not supported.'
                }
              >
                Steer agent
              </button>
            )}
          </div>
        </div>
        <div className="session-detail__meta">
          {session.project_path.startsWith('/') && !session.project_path.includes('/.claude/projects/') && (
            <span className="session-detail__path" title={session.project_path}>{session.project_path}</span>
          )}
          <span className="session-detail__activity">
            Last activity {relativeTime(lastActivityAt)}
          </span>
          <span className="session-detail__duration">
            session {formatDuration(session.started_at, lastActivityAt)}
          </span>
          <span className="session-detail__turns">{session.turn_count} messages</span>
          {(session.agent_count || 0) > 0 && (
            <span className="session-detail__turns">
              {session.agent_count} agent{session.agent_count === 1 ? '' : 's'}
            </span>
          )}
          <span className={`session-detail__status session-detail__status--${session.status}`}>
            <StatusDot state={statusDot} size="xs" />
            {runtimeStatus}
          </span>
        </div>
      </div>}

      {/* Tab bar */}
      <div className="tab-bar">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`tab-bar__tab ${activeTab === tab.id ? 'tab-bar__tab--active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="content-panel">
        {activeTab === 'live' && (
          <LiveSessionTab
            session={session}
            onOpenReview={() => setActiveTab('review')}
            onOpenTimeline={() => setActiveTab('timeline')}
            onOpenFindings={() => setActiveTab('findings')}
            onStageIntervention={steerState === 'steerable' ? handleSteer : undefined}
          />
        )}
        {activeTab === 'review' && (
          <ReportTab sessionId={sessionId} />
        )}
        {activeTab === 'timeline' && (
          <ActivityTab
            sessionId={sessionId}
            sessionStatus={session.status}
            onSwitchTab={(tab) => setActiveTab(tab === 'review' ? 'review' : 'findings')}
          />
        )}
        {activeTab === 'findings' && (
          <ErrorBoundary componentName="AlertsTab">
            <AlertsTab sessionId={sessionId} />
          </ErrorBoundary>
        )}
        {activeTab === 'knowledge' && (
          <ErrorBoundary componentName="SessionKnowledgeTab">
            <SessionKnowledgeTab sessionId={sessionId} />
          </ErrorBoundary>
        )}
        {activeTab === 'safety' && (
          <ProGate feature="safety-gate">
            <ErrorBoundary componentName="SafetyTab">
              <SafetyTab sessionId={sessionId} />
            </ErrorBoundary>
          </ProGate>
        )}
      </div>
    </div>
  );
}
