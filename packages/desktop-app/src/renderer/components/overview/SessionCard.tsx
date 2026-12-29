import React from 'react';
import type { SessionSummary } from '../../types';
import { formatClassification, relativeTime, runtimeStatusLabel, sessionSummaryLine, sessionTitle } from '../../lib/sessionFormat';
import { type SteerState } from '../../lib/steerability';
import { ToolBadge } from '../ToolBadge';
import { StatusDot, sessionDotState } from '../StatusDot';
import { ReadOnlyChip } from '../ReadOnlyChip';

interface SessionCardProps {
  session: SessionSummary;
  isLive: boolean;
  alertCount: number;
  latestClassification?: string;
  steerState: SteerState;
  onOpen: (id: string) => void;
  onInterrupt: (id: string) => void;
}

export function SessionCard({
  session,
  isLive,
  alertCount,
  latestClassification,
  steerState,
  onOpen,
  onInterrupt,
}: SessionCardProps) {
  const title = sessionTitle(session);
  const summary = sessionSummaryLine(session);
  const status = runtimeStatusLabel(session, isLive);
  const lastActivity = relativeTime(session.last_activity_at || session.started_at);
  const classification = formatClassification(latestClassification);
  const dotState = session.runtime_state === 'awaiting-input'
    ? 'awaiting'
    : sessionDotState(session.status, isLive);

  return (
    <article className={`session-card-v2${isLive ? ' session-card-v2--live session-card--pulse' : ''}`}>
      <div className="session-card-v2__main">
        <ToolBadge ideSource={session.ide_source} size="md" />
        <div className="session-card-v2__body">
          <div className="session-card-v2__topline">
            <button
              type="button"
              className="session-card-v2__open-title"
              onClick={() => onOpen(session.id)}
              aria-label={`Open session ${title}`}
            >
              {title}
            </button>
            <span className="session-card-v2__time">{lastActivity}</span>
          </div>
          {session.project_path.startsWith('/') && !session.project_path.includes('/.claude/projects/') && (
            <div className="session-card-v2__path" title={session.project_path}>
              {session.project_path}
            </div>
          )}
          {summary && <p className="session-card-v2__summary">{summary}</p>}
          <div className="session-card-v2__meta">
            <span className="session-card-v2__status">
              <StatusDot state={dotState} />
              {status}
            </span>
            <span>{session.turn_count} messages</span>
            {(session.agent_count || 0) > 0 && (
              <span>{session.agent_count} agent{session.agent_count === 1 ? '' : 's'}</span>
            )}
            {classification && <span className="session-card-v2__classification">{classification}</span>}
            {alertCount > 0 && (
              <span className="session-card-v2__flag" aria-label={`${alertCount} findings, latest ${classification || 'unknown'}`}>
                {alertCount} finding{alertCount === 1 ? '' : 's'}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="session-card-v2__actions">
        <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpen(session.id)}>
          {isLive ? 'Open' : 'Review'}
        </button>
        {steerState === 'steerable' || steerState === 'ambiguous' ? (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            title={steerState === 'ambiguous' ? 'Multiple live sessions for this tool. Bring the target window frontmost first.' : undefined}
            onClick={() => onInterrupt(session.id)}
          >
            Steer
          </button>
        ) : (
          <ReadOnlyChip state={steerState} />
        )}
      </div>
    </article>
  );
}
