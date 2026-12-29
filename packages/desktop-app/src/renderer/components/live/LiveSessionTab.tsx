import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CanonicalRunGraph,
  CanonicalThreadEvent,
  SessionSummary,
} from '../../../shared/types';
import { LoadingState } from '../LoadingState';
import {
  LiveSessionCockpit,
  type LiveCockpitAction,
  type LiveEvidenceReference,
} from './LiveSessionCockpit';
import {
  deriveLiveCockpitData,
  type LiveAlertRecord,
  type LiveLegacyTurnRecord,
  type LivePlanRecord,
  type LiveTaskActionRecord,
} from './liveSessionModel';

const EVENT_PAGE_SIZE = 80;
const LEGACY_TURN_LIMIT = 200;
const REFRESH_MS = 5_000;

export interface LiveSteerRequest {
  classification: string;
  reason: string;
  suggestedAction: string;
}

interface LiveSessionTabProps {
  session: SessionSummary;
  onOpenReview: () => void;
  onOpenTimeline: () => void;
  onOpenFindings: () => void;
  onStageIntervention?: (request: LiveSteerRequest) => void;
}

interface LoadedSnapshot {
  graph: CanonicalRunGraph | null;
  eventsByThread: Record<string, CanonicalThreadEvent[]>;
  offsets: Record<string, number>;
  alerts: LiveAlertRecord[];
  tasks: LiveTaskActionRecord[];
  plans: LivePlanRecord[];
  legacyTurns: LiveLegacyTurnRecord[];
}

function mergeEvents(
  current: readonly CanonicalThreadEvent[],
  incoming: readonly CanonicalThreadEvent[],
): CanonicalThreadEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => (
    a.timestamp.localeCompare(b.timestamp)
    || a.source_ref.localeCompare(b.source_ref)
    || a.source_offset - b.source_offset
    || a.id.localeCompare(b.id)
  ));
}

function emptySnapshot(): LoadedSnapshot {
  return {
    graph: null,
    eventsByThread: {},
    offsets: {},
    alerts: [],
    tasks: [],
    plans: [],
    legacyTurns: [],
  };
}

export function LiveSessionTab({
  session,
  onOpenReview,
  onOpenTimeline,
  onOpenFindings,
  onStageIntervention,
}: LiveSessionTabProps) {
  const [snapshot, setSnapshot] = useState<LoadedSnapshot>(emptySnapshot);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState<Set<string>>(new Set());
  const sessionRef = useRef(session.id);
  const offsetsRef = useRef<Record<string, number>>({});
  const requestRef = useRef(0);

  const loadSnapshot = useCallback(async (reset: boolean) => {
    const request = ++requestRef.current;
    const sessionId = session.id;
    try {
      const [graph, alerts, taskGraph, plans, legacyTurns] = await Promise.all([
        window.singularity.sessions.getRunGraph(sessionId),
        window.singularity.sessions.getAlerts(sessionId),
        window.singularity.sessions.getTaskGraph(sessionId),
        window.singularity.sessions.getPlans(sessionId),
        window.singularity.sessions.getTurns(sessionId, LEGACY_TURN_LIMIT),
      ]);
      if (sessionRef.current !== sessionId || request !== requestRef.current) return;

      const counts = new Map((graph?.event_counts || []).map((row) => [row.thread_id, row.event_count]));
      const latestOffsets: Record<string, number> = {};
      const latestPages: Record<string, CanonicalThreadEvent[]> = {};
      if (graph) {
        await Promise.all(graph.threads.map(async (thread) => {
          const count = counts.get(thread.id) || 0;
          const offset = Math.max(0, count - EVENT_PAGE_SIZE);
          latestOffsets[thread.id] = offset;
          latestPages[thread.id] = count > 0
            ? await window.singularity.sessions.getThreadEvents(thread.id, EVENT_PAGE_SIZE, offset)
            : [];
        }));
      }
      if (sessionRef.current !== sessionId || request !== requestRef.current) return;

      setSnapshot((current) => {
        const eventsByThread: Record<string, CanonicalThreadEvent[]> = {};
        for (const thread of graph?.threads || []) {
          eventsByThread[thread.id] = reset
            ? latestPages[thread.id] || []
            : mergeEvents(current.eventsByThread[thread.id] || [], latestPages[thread.id] || []);
        }
        const offsets = reset
          ? latestOffsets
          : Object.fromEntries((graph?.threads || []).map((thread) => [
              thread.id,
              Math.min(current.offsets[thread.id] ?? latestOffsets[thread.id] ?? 0, latestOffsets[thread.id] ?? 0),
            ]));
        offsetsRef.current = offsets;
        return {
          graph,
          eventsByThread,
          offsets,
          alerts: Array.isArray(alerts) ? alerts as LiveAlertRecord[] : [],
          tasks: Array.isArray(taskGraph?.tasks) ? taskGraph.tasks as LiveTaskActionRecord[] : [],
          plans: Array.isArray(plans) ? plans as LivePlanRecord[] : [],
          legacyTurns: Array.isArray(legacyTurns) ? legacyTurns as LiveLegacyTurnRecord[] : [],
        };
      });
      setError(null);
    } catch (cause) {
      if (sessionRef.current !== sessionId) return;
      setError(cause instanceof Error ? cause.message : 'Live run data could not be loaded.');
    } finally {
      if (sessionRef.current === sessionId) setLoading(false);
    }
  }, [session.id]);

  useEffect(() => {
    sessionRef.current = session.id;
    offsetsRef.current = {};
    setSnapshot(emptySnapshot());
    setLoadingOlder(new Set());
    setLoading(true);
    setError(null);
    void loadSnapshot(true);
    return () => { requestRef.current++; };
  }, [session.id, loadSnapshot]);

  useEffect(() => {
    if (session.status !== 'active') return;
    const interval = window.setInterval(() => { void loadSnapshot(false); }, REFRESH_MS);
    return () => window.clearInterval(interval);
  }, [session.status, loadSnapshot]);

  const loadOlderEvents = useCallback(async (laneId: string) => {
    const currentOffset = offsetsRef.current[laneId];
    if (currentOffset == null || currentOffset <= 0 || loadingOlder.has(laneId)) return;
    const nextOffset = Math.max(0, currentOffset - EVENT_PAGE_SIZE);
    const limit = currentOffset - nextOffset;
    setLoadingOlder((current) => new Set(current).add(laneId));
    try {
      const page = await window.singularity.sessions.getThreadEvents(laneId, limit, nextOffset);
      if (sessionRef.current !== session.id) return;
      setSnapshot((current) => {
        const offsets = { ...current.offsets, [laneId]: nextOffset };
        offsetsRef.current = offsets;
        return {
          ...current,
          offsets,
          eventsByThread: {
            ...current.eventsByThread,
            [laneId]: mergeEvents(page, current.eventsByThread[laneId] || []),
          },
        };
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Earlier events could not be loaded.');
    } finally {
      setLoadingOlder((current) => {
        const next = new Set(current);
        next.delete(laneId);
        return next;
      });
    }
  }, [loadingOlder, session.id]);

  const data = useMemo(() => deriveLiveCockpitData({
    session,
    graph: snapshot.graph,
    eventsByThread: snapshot.eventsByThread,
    hasOlderByThread: Object.fromEntries(Object.entries(snapshot.offsets).map(([threadId, offset]) => [threadId, offset > 0])),
    alerts: snapshot.alerts,
    taskActions: snapshot.tasks,
    plans: snapshot.plans,
    legacyTurns: snapshot.legacyTurns,
  }), [session, snapshot]);

  const selectEvidence = useCallback((evidence: LiveEvidenceReference) => {
    if (evidence.id.startsWith('alert:')) onOpenFindings();
    else onOpenTimeline();
  }, [onOpenFindings, onOpenTimeline]);

  const handleAction = useCallback((action: LiveCockpitAction) => {
    if (!onStageIntervention) return;
    const attention = action.attentionId
      ? data.attentions.find((item) => item.id === action.attentionId)
      : undefined;
    if (attention) {
      onStageIntervention({
        classification: 'VERIFIED_FINDING',
        reason: `${attention.title}: ${attention.summary}`,
        suggestedAction: action.kind === 'pause'
          ? 'Stop, summarize the current state, and wait for my review.'
          : action.kind === 'run-verification'
            ? 'Run the relevant verification now and report the command and exit result before continuing.'
            : action.kind === 're-anchor'
              ? 'Re-read the current plan and latest user direction, state the active step, then continue only within that scope.'
              : 'Pause at the next safe point and give me a concise checkpoint with completed work, current work, and remaining risk.',
      });
      return;
    }
    const request: LiveSteerRequest = action.kind === 're-anchor'
      ? {
          classification: 'MANUAL_REANCHOR',
          reason: 'The user requested a plan and scope re-anchor from the live cockpit.',
          suggestedAction: 'Re-read the current plan and latest user direction, state the active step, then continue only within that scope.',
        }
      : action.kind === 'run-verification'
        ? {
            classification: 'MANUAL_VERIFICATION',
            reason: 'The user requested explicit verification from the live cockpit.',
            suggestedAction: 'Run the relevant verification now and report the command and exit result before continuing.',
          }
        : action.kind === 'pause'
          ? {
              classification: 'MANUAL_PAUSE',
              reason: 'The user requested a pause from the live cockpit.',
              suggestedAction: 'Stop at the next safe point, summarize the current state, and wait for my review.',
            }
          : action.kind === 'answer'
            ? {
                classification: 'MANUAL_RESPONSE',
                reason: 'The agent is waiting for user input.',
                suggestedAction: '',
              }
            : {
                classification: 'MANUAL_CHECKPOINT',
                reason: 'The user requested a checkpoint from the live cockpit.',
                suggestedAction: 'Pause at the next safe point and give me a concise checkpoint with completed work, current work, and remaining risk.',
              };
    onStageIntervention(request);
  }, [data.attentions, onStageIntervention]);

  if (loading) return <LoadingState message="Building the live run view…" sentinel="calm" />;

  return (
    <div className="live-session-tab">
      {error && (
        <div className="live-session-tab__notice" role="status">
          Live refresh paused: {error}
          <button type="button" onClick={() => void loadSnapshot(false)}>Retry</button>
        </div>
      )}
      <LiveSessionCockpit
        data={data}
        loaders={{
          loadOlderEvents,
          loadingOlderLaneIds: loadingOlder,
          onSelectEvidence: selectEvidence,
          onAction: onStageIntervention ? handleAction : undefined,
          onOpenReview,
        }}
      />
    </div>
  );
}

