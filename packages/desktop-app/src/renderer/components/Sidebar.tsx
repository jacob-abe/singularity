import React, { useCallback, useMemo } from 'react';
import { useApp } from '../context/AppContext';
import type { SessionSummary } from '../types';
import { SessionItem } from './SessionItem';

const RECENT_LIMIT = 8;

function lastActivity(session: SessionSummary): string {
  return session.last_turn_at || session.last_activity_at || session.started_at;
}

function isLiveSession(session: SessionSummary): boolean {
  return session.live === true || session.status === 'active';
}

export function Sidebar() {
  const { state, dispatch } = useApp();
  const isRunning = state.monitorStatus?.running || false;

  const handleToggleMonitor = useCallback(async () => {
    if (isRunning) await window.singularity.monitor.stop();
    else await window.singularity.monitor.start();
    const status = await window.singularity.monitor.getStatus();
    dispatch({ type: 'SET_MONITOR_STATUS', status });
  }, [dispatch, isRunning]);

  const { live, recent, remaining } = useMemo(() => {
    const ordered = [...state.sessions].sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)));
    const liveSessions = ordered.filter(isLiveSession);
    const past = ordered.filter((session) => !isLiveSession(session));
    return {
      live: liveSessions,
      recent: past.slice(0, RECENT_LIMIT),
      remaining: Math.max(0, (state.sessionCounts?.total ?? past.length) - liveSessions.length - RECENT_LIMIT),
    };
  }, [state.sessionCounts?.total, state.sessions]);

  const renderSession = (session: SessionSummary) => (
    <SessionItem
      key={session.id}
      id={session.id}
      title={session.title}
      projectPath={session.project_path}
      status={session.status}
      supervised={session.supervised}
      sessionType={session.session_type}
      startedAt={session.started_at}
      lastActivityAt={session.last_turn_at || session.last_activity_at}
      turnCount={session.turn_count}
      alertCount={session.active_alert_count}
      ideSource={session.ide_source}
      isSelected={state.selectedSessionId === session.id}
      isLive={isLiveSession(session)}
      onClick={() => dispatch({ type: 'SELECT_SESSION', sessionId: session.id })}
    />
  );

  const isSessions = !state.showRules && !state.showInsights && !state.showSettings && !state.showKnowledge;

  return (
    <aside className="sidebar" aria-label="Primary navigation">
      <div className="sidebar__header sidebar__header--compact">
        <nav className="sidebar-primary" aria-label="Main destinations">
          <button
            type="button"
            className={`sidebar-primary__item${isSessions ? ' sidebar-primary__item--active' : ''}`}
            aria-current={isSessions ? 'page' : undefined}
            onClick={() => dispatch({ type: 'SELECT_SESSION', sessionId: null })}
          >
            <span className="sidebar-primary__mark sidebar-primary__mark--sessions" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className="sidebar-primary__copy">
              <strong>Sessions</strong>
              <small>Supervise and review</small>
            </span>
            <span className="sidebar-primary__meta">{state.sessionCounts?.active ?? live.length} live</span>
          </button>

          <button
            type="button"
            className={`sidebar-primary__item sidebar-primary__item--knowledge${state.showKnowledge ? ' sidebar-primary__item--active' : ''}`}
            aria-current={state.showKnowledge ? 'page' : undefined}
            onClick={() => dispatch({ type: 'SET_SHOW_KNOWLEDGE', show: true })}
          >
            <span className="sidebar-primary__mark sidebar-primary__mark--knowledge" aria-hidden="true">
              <svg viewBox="0 0 24 24" focusable="false">
                <path d="M6 7.5 12 4l6 3.5v7L12 18l-6-3.5z" />
                <circle cx="6" cy="7.5" r="1.8" />
                <circle cx="18" cy="7.5" r="1.8" />
                <circle cx="12" cy="18" r="1.8" />
              </svg>
            </span>
            <span className="sidebar-primary__copy">
              <strong>Knowledge</strong>
              <small>Ask your local graph</small>
            </span>
            <span className="sidebar-primary__meta sidebar-primary__meta--knowledge">Local</span>
          </button>
        </nav>

        <div className="sidebar-monitor">
          <span className={`sidebar-monitor__dot${isRunning ? ' sidebar-monitor__dot--running' : ''}`} aria-hidden="true" />
          <div className="sidebar-monitor__copy">
            <span>{isRunning ? 'Session watcher on' : 'Session watcher off'}</span>
            <small>{isRunning ? 'Detecting local agent activity' : 'New activity will not be detected'}</small>
          </div>
          <button type="button" className="sidebar-monitor__action" onClick={handleToggleMonitor}>
            {isRunning ? 'Pause' : 'Start'}
          </button>
        </div>
      </div>

      <div className="sidebar__list sidebar__list--curated">
        {live.length > 0 && (
          <section>
            <div className="sidebar__group-label sidebar__group-label--live">
              Live
              <span className="sidebar__group-count">{live.length}</span>
            </div>
            {live.map(renderSession)}
          </section>
        )}

        <section>
          <div className="sidebar__group-label">Recent</div>
          {recent.length > 0 ? recent.map(renderSession) : (
            <div className="sidebar__empty">Completed sessions will appear here.</div>
          )}
        </section>

        {remaining > 0 && (
          <button
            type="button"
            className="sidebar__all-sessions"
            onClick={() => dispatch({ type: 'SELECT_SESSION', sessionId: null })}
          >
            Browse all {state.sessionCounts?.total ?? state.sessions.length} sessions
          </button>
        )}
      </div>

      <nav className="sidebar__footer sidebar__footer--secondary" aria-label="Secondary navigation">
        {state.interventionMode && <div className="sidebar__mode-badge sidebar__mode-badge--intervention">Auto-steer enabled</div>}
        <span className="sidebar__secondary-label">More</span>
        <button
          type="button"
          className={`sidebar__settings-btn${state.showRules ? ' sidebar__settings-btn--active' : ''}`}
          onClick={() => dispatch({ type: 'SET_SHOW_RULES', show: true })}
        >
          Rules
        </button>
        <button
          type="button"
          className={`sidebar__settings-btn${state.showInsights ? ' sidebar__settings-btn--active' : ''}`}
          onClick={() => dispatch({ type: 'SET_SHOW_INSIGHTS', show: true })}
        >
          Insights
        </button>
        <button
          type="button"
          className={`sidebar__settings-btn${state.showSettings ? ' sidebar__settings-btn--active' : ''}`}
          onClick={() => dispatch({ type: 'SET_SHOW_SETTINGS', show: true })}
        >
          Settings
        </button>
      </nav>
    </aside>
  );
}
