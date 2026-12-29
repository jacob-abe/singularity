import React, { useEffect, useMemo, useState, useCallback } from 'react';
import type { ToolSource } from '@singularity/core';
import { useApp } from '../context/AppContext';
import type { Alert, SessionSummary } from '../types';
import { canSteer } from '../lib/steerability';
import { repoName, sessionTitle, statusLabel } from '../lib/sessionFormat';
import { getToolPresentation } from '../lib/toolPresentation';
import { useProGate } from '../hooks/useProGate';
import { OverviewControls, type OverviewFilter, type OverviewGroup, type OverviewLayout, type OverviewSort } from './overview/OverviewControls';
import { OverviewHeader } from './overview/OverviewHeader';
import { SessionList, type SessionGroupData } from './overview/SessionList';

const SESSION_RENDER_BATCH = 60;

function activityTime(session: SessionSummary): number {
  return new Date(session.last_activity_at || session.started_at).getTime() || 0;
}

function makeSyntheticAlert(session: SessionSummary): Alert {
  return {
    id: `manual-${session.id}-${Date.now()}`,
    session_id: session.id,
    turn_number: session.turn_count || 0,
    classification: session.last_classification || 'MANUAL_INTERRUPT',
    confidence: 1,
    reason: `Manual intervention requested for ${sessionTitle(session)}.`,
    severity: 'medium',
    dismissed: 0,
    timestamp: new Date().toISOString(),
  };
}

export function OverviewPage() {
  const { state, dispatch } = useApp();
  const { canUse, showUpgrade } = useProGate();
  const [filter, setFilter] = useState<OverviewFilter>('all');
  const [groupBy, setGroupBy] = useState<OverviewGroup>('tool');
  const [sortBy, setSortBy] = useState<OverviewSort>('recent');
  const [layout, setLayout] = useState<OverviewLayout>('list');
  const [search, setSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(SESSION_RENDER_BATCH);

  // ONE liveness derivation: swept status === 'active' (last turn ≤ 5 min).
  // Same source as the sidebar sections and the session-detail header.
  const liveSet = useMemo(
    () => new Set(state.sessions.filter((s) => s.live === true || s.status === 'active').map((s) => s.id)),
    [state.sessions],
  );

  const alertCounts = useMemo(() => {
    const counts = new Map<string, number>();
    const liveCounts = new Map<string, number>();
    for (const session of state.sessions) {
      if ((session.active_alert_count || 0) > 0) counts.set(session.id, session.active_alert_count || 0);
    }
    for (const alert of state.activeAlerts.filter((a) => !a.dismissed)) {
      liveCounts.set(alert.session_id, (liveCounts.get(alert.session_id) || 0) + 1);
    }
    for (const [sessionId, count] of liveCounts) {
      counts.set(sessionId, Math.max(counts.get(sessionId) || 0, count));
    }
    return counts;
  }, [state.activeAlerts, state.sessions]);

  const latestClassifications = useMemo(() => {
    const latest = new Map<string, string>();
    for (const session of state.sessions) {
      // Historical classifications without current evidence are preserved in
      // the DB, but must not masquerade as an active finding on overview cards.
      if ((session.active_alert_count || 0) > 0 && session.last_classification) {
        latest.set(session.id, session.last_classification);
      }
    }
    for (const alert of state.activeAlerts.filter((a) => !a.dismissed)) {
      latest.set(alert.session_id, alert.classification);
    }
    return latest;
  }, [state.activeAlerts, state.sessions]);

  const liveCountByTool = useMemo(() => {
    const counts = new Map<ToolSource | undefined, number>();
    for (const session of state.sessions) {
      if (!liveSet.has(session.id)) continue;
      counts.set(session.ide_source, (counts.get(session.ide_source) || 0) + 1);
    }
    return counts;
  }, [state.sessions, liveSet]);

  const stats = useMemo(() => {
    return {
      active: liveSet.size,
      awaiting: state.sessions.filter((s) => s.runtime_state === 'awaiting-input').length,
      flagged: alertCounts.size,
      total: state.sessionCounts?.total ?? state.sessions.length,
    };
  }, [alertCounts.size, state.sessionCounts?.total, state.sessions, liveSet]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    let sessions = state.sessions.filter((session) => {
      if (filter === 'live' && !liveSet.has(session.id)) return false;
      if (filter === 'flagged' && !alertCounts.has(session.id)) return false;
      if (filter === 'awaiting' && session.runtime_state !== 'awaiting-input') return false;
      if (q) {
        const haystack = `${session.title || ''} ${session.intent || ''} ${session.project_path}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    sessions = [...sessions].sort((a, b) => {
      if (sortBy === 'attention') {
        const attention = (alertCounts.get(b.id) || 0) - (alertCounts.get(a.id) || 0);
        if (attention !== 0) return attention;
      }
      if (sortBy === 'tool') {
        const toolSort = getToolPresentation(a.ide_source).label.localeCompare(getToolPresentation(b.ide_source).label);
        if (toolSort !== 0) return toolSort;
      }
      return activityTime(b) - activityTime(a);
    });

    return sessions;
  }, [alertCounts, filter, liveSet, search, sortBy, state.sessions]);

  useEffect(() => {
    setVisibleLimit(SESSION_RENDER_BATCH);
  }, [filter, groupBy, layout, search, sortBy]);

  const visibleSessions = useMemo(
    () => filteredSessions.slice(0, visibleLimit),
    [filteredSessions, visibleLimit],
  );

  const groups = useMemo<SessionGroupData[]>(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const session of visibleSessions) {
      let label = 'Sessions';
      if (groupBy === 'tool') label = getToolPresentation(session.ide_source).label;
      if (groupBy === 'project') label = repoName(session.project_path) || 'Sessions';
      if (groupBy === 'status') label = statusLabel(session.status, liveSet.has(session.id));
      if (!map.has(label)) map.set(label, []);
      map.get(label)!.push(session);
    }
    return Array.from(map.entries()).map(([label, sessions]) => ({ label, sessions }));
  }, [groupBy, liveSet, visibleSessions]);

  const steerStates = useMemo(() => {
    const states = new Map<string, ReturnType<typeof canSteer>>();
    for (const session of visibleSessions) {
      states.set(session.id, canSteer(session, liveCountByTool.get(session.ide_source) || 0, liveSet));
    }
    return states;
  }, [liveCountByTool, liveSet, visibleSessions]);

  const handleOpen = useCallback((sessionId: string) => {
    dispatch({ type: 'SELECT_SESSION', sessionId });
  }, [dispatch]);

  const handleInterrupt = useCallback((sessionId: string) => {
    if (!canUse('intervention')) {
      showUpgrade('intervention');
      return;
    }
    const session = state.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    const latestAlert = state.activeAlerts.find((a) => !a.dismissed && a.session_id === sessionId);
    dispatch({ type: 'SET_PENDING_INTERVENTION', alert: latestAlert || makeSyntheticAlert(session) });
  }, [canUse, dispatch, showUpgrade, state.activeAlerts, state.sessions]);

  const handleStartMonitor = useCallback(async () => {
    await window.singularity.monitor.start();
    const status = await window.singularity.monitor.getStatus();
    dispatch({ type: 'SET_MONITOR_STATUS', status });
  }, [dispatch]);

  const clearFilters = useCallback(() => {
    setFilter('all');
    setGroupBy('tool');
    setSortBy('recent');
    setSearch('');
  }, []);

  const monitorRunning = state.monitorStatus?.running || false;
  const hasSessions = state.sessions.length > 0;

  return (
    <div className="overview-v2">
      <OverviewHeader
        activeCount={stats.active}
        awaitingCount={stats.awaiting}
        flaggedCount={stats.flagged}
        totalCount={stats.total}
        activeFilter={filter}
        onFilter={setFilter}
      />

      <OverviewControls
        filter={filter}
        groupBy={groupBy}
        sortBy={sortBy}
        layout={layout}
        search={search}
        onFilter={setFilter}
        onGroupBy={setGroupBy}
        onSortBy={setSortBy}
        onLayout={setLayout}
        onSearch={setSearch}
      />

      {!monitorRunning && (
        <div className="overview-monitor-notice">
          <div><strong>Session watcher is paused.</strong> Your history is still available, but new activity will not appear.</div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={handleStartMonitor}>Start watcher</button>
        </div>
      )}

      {!hasSessions ? (
        <div className="overview-empty-state">
          <div className="overview-empty-state__title">No sessions yet.</div>
          <div className="overview-empty-state__body">Open Claude Code, Cursor, Codex, or VS Code and start coding. Sessions will appear here.</div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => dispatch({ type: 'SET_SHOW_SETTINGS', show: true })}>Manage Tools</button>
        </div>
      ) : groups.length === 0 ? (
        <div className="overview-empty-state">
          <div className="overview-empty-state__title">No sessions match this filter.</div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={clearFilters}>Clear filters</button>
        </div>
      ) : (
        <>
          <SessionList
            groups={groups}
            layout={layout}
            liveSet={liveSet}
            alertCounts={alertCounts}
            latestClassifications={latestClassifications}
            steerStates={steerStates}
            onOpen={handleOpen}
            onInterrupt={handleInterrupt}
          />
          {filteredSessions.length > visibleSessions.length && (
            <div className="overview-show-more">
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => setVisibleLimit((current) => current + SESSION_RENDER_BATCH)}
              >
                Show {Math.min(SESSION_RENDER_BATCH, filteredSessions.length - visibleSessions.length)} more
              </button>
              <span>{visibleSessions.length} of {filteredSessions.length} loaded sessions</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
