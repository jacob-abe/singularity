import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import { useSessionTurns } from '../hooks/useSessionTurns';
import { useTurnExplanations } from '../hooks/useTurnExplanations';
import { TurnCard } from './TurnCard';

interface ActivityTabProps {
  sessionId: string;
  sessionStatus: string;
  onSwitchTab?: (tab: string) => void;
}

type TurnRow = ReturnType<typeof useSessionTurns>['turns'][number];

const VIEW_MODE_KEY = 'singularity.conversationView';

/** Count JSON-array items in a stringified column, tolerating null/garbage. */
function countItems(json?: string): number {
  if (!json) return 0;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/**
 * A turn is "signal" when it carries real prose — a human message or an
 * assistant's own words. Tool results, command-only turns, and empty
 * "[No action]" turns are execution mechanics ("exec") that the Focused view
 * collapses. This is the single distinction behind the whole exec-noise fix.
 */
function isSignalTurn(turn: TurnRow): boolean {
  return Boolean(turn.content_text && turn.content_text.trim().length > 0);
}

type FeedGroup =
  | { kind: 'turn'; turn: TurnRow }
  | { kind: 'exec'; turns: TurnRow[]; toolCalls: number; filesChanged: number };

/** Collapse consecutive exec turns into one divider; keep signal turns as-is. */
function buildFocusedGroups(turns: TurnRow[]): FeedGroup[] {
  const groups: FeedGroup[] = [];
  for (const turn of turns) {
    if (isSignalTurn(turn)) {
      groups.push({ kind: 'turn', turn });
      continue;
    }
    const last = groups[groups.length - 1];
    const toolCalls = countItems(turn.tools_used) + countItems(turn.commands_run);
    const filesChanged = countItems(turn.files_changed);
    if (last && last.kind === 'exec') {
      last.turns.push(turn);
      last.toolCalls += toolCalls;
      last.filesChanged += filesChanged;
    } else {
      groups.push({ kind: 'exec', turns: [turn], toolCalls, filesChanged });
    }
  }
  return groups;
}

export function ActivityTab({ sessionId, sessionStatus, onSwitchTab }: ActivityTabProps) {
  const { state } = useApp();
  const { turns, hasMore, loadMore } = useSessionTurns(sessionId);
  const { explanations, processing } = useTurnExplanations(sessionId);
  const feedRef = useRef<HTMLDivElement>(null);
  const prevTurnCount = useRef(turns.length);

  const [viewMode, setViewMode] = useState<'focused' | 'all'>(
    () => (localStorage.getItem(VIEW_MODE_KEY) as 'focused' | 'all') || 'focused',
  );
  useEffect(() => { localStorage.setItem(VIEW_MODE_KEY, viewMode); }, [viewMode]);

  // Exec groups the user has manually expanded (by first turn_index).
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const toggleExpanded = (key: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  // Filter alerts for current session
  const sessionAlerts = state.activeAlerts.filter(
    (a) => a.session_id === sessionId && !a.dismissed
  );
  const highAlerts = sessionAlerts.filter((a) => a.severity === 'high' || a.severity === 'critical');
  const isCompleted = sessionStatus === 'completed';

  const groups = useMemo(
    () => (viewMode === 'focused' ? buildFocusedGroups(turns) : turns.map((turn) => ({ kind: 'turn' as const, turn }))),
    [turns, viewMode],
  );
  const hiddenExecTurns = useMemo(
    () => (viewMode === 'focused' ? turns.filter((t) => !isSignalTurn(t)).length : 0),
    [turns, viewMode],
  );

  // Track whether user is near the bottom BEFORE React re-renders with new turns
  const isNearBottom = useRef(true);
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    const onScroll = () => {
      isNearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 150;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  // Auto-scroll only if user was already near the bottom
  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    prevTurnCount.current = turns.length;
    if (isNearBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length]);

  const renderTurnCard = (turn: TurnRow) => (
    <TurnCard
      key={`${turn.session_id}-${turn.turn_index}`}
      turnIndex={turn.turn_index}
      role={turn.role}
      contentText={turn.content_text}
      toolsUsed={turn.tools_used}
      filesChanged={turn.files_changed}
      commandsRun={turn.commands_run}
      thinkingLogs={turn.thinking_logs}
      classification={turn.classification}
      timestamp={turn.timestamp}
      explanation={explanations.get(turn.turn_index)}
      explanationLoading={processing.has(turn.turn_index)}
    />
  );

  return (
    <div className="activity-tab">
      {/* Session completion banner */}
      {isCompleted ? (
        <div className="activity-tab__banner activity-tab__banner--completed">
          <div className="status-dot status-dot--sm completed" />
          <span>The session ended. Review the outcome, evidence, and next steps.</span>
          {onSwitchTab && (
            <button
              className="activity-tab__banner-link"
              onClick={() => onSwitchTab('review')}
            >
              Open review
            </button>
          )}
        </div>
      ) : sessionStatus === 'active' && (
        <div className="activity-tab__banner activity-tab__banner--live">
          <div className="status-dot status-dot--sm running" />
          <span>Live timeline</span>
        </div>
      )}

      {/* View toggle */}
      <div className="conversation-toolbar">
        <div className="segmented segmented--sm">
          <button
            className={`segmented__opt ${viewMode === 'focused' ? 'segmented__opt--active' : ''}`}
            onClick={() => setViewMode('focused')}
          >
            Focused
          </button>
          <button
            className={`segmented__opt ${viewMode === 'all' ? 'segmented__opt--active' : ''}`}
            onClick={() => setViewMode('all')}
          >
            All
          </button>
        </div>
        {viewMode === 'focused' && hiddenExecTurns > 0 && (
          <span className="conversation-toolbar__hint">{hiddenExecTurns} mechanical events collapsed</span>
        )}
        {sessionAlerts.length > 0 && (
          <button
            type="button"
            className={`conversation-toolbar__findings ${highAlerts.length > 0 ? 'conversation-toolbar__findings--attention' : ''}`}
            onClick={() => onSwitchTab?.('findings')}
          >
            {sessionAlerts.length} finding{sessionAlerts.length === 1 ? '' : 's'}
          </button>
        )}
      </div>

      {/* Activity feed */}
      <div className="activity-feed" ref={feedRef}>
        {hasMore && (
          <button className="btn btn-sm btn-secondary activity-feed__load-more" onClick={loadMore}>
            Load older activity
          </button>
        )}
        {turns.length === 0 ? (
          <div className="activity-feed__empty">Waiting for the first message. Activity appears as your agent works.</div>
        ) : (
          groups.map((group) => {
            if (group.kind === 'turn') return renderTurnCard(group.turn);
            const key = group.turns[0].turn_index;
            const isOpen = expanded.has(key);
            const parts: string[] = [];
            if (group.toolCalls > 0) parts.push(`${group.toolCalls} tool call${group.toolCalls === 1 ? '' : 's'}`);
            if (group.filesChanged > 0) parts.push(`${group.filesChanged} file${group.filesChanged === 1 ? '' : 's'} edited`);
            if (parts.length === 0) parts.push(`${group.turns.length} step${group.turns.length === 1 ? '' : 's'}`);
            return (
              <div key={`exec-${key}`} className="exec-group">
                <button
                  className="exec-divider"
                  onClick={() => toggleExpanded(key)}
                  aria-expanded={isOpen}
                >
                  <span className="exec-divider__glyph">{isOpen ? '▾' : '▸'}</span>
                  <span className="exec-divider__label">{parts.join(' · ')}</span>
                  <span className="exec-divider__line" />
                </button>
                {isOpen && (
                  <div className="exec-group__turns">
                    {group.turns.map(renderTurnCard)}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
