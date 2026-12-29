import React from 'react';
import type { ToolSource } from '@singularity/core';
import { ToolIcon } from './toolIcons';
import { StatusDot, sessionDotState } from './StatusDot';
import { relativeTime, repoName, sessionDisplayTitle } from '../lib/sessionFormat';

interface SessionItemProps {
  id: string;
  title?: string;
  projectPath: string;
  status: 'active' | 'idle' | 'completed' | 'abandoned';
  supervised: number;
  sessionType?: 'chat' | 'agent' | 'sub_agent';
  startedAt: string;
  lastActivityAt?: string;
  turnCount: number;
  alertCount?: number;
  ideSource?: ToolSource;
  isSelected: boolean;
  isLive: boolean;
  onClick: () => void;
}

/**
 * Sidebar session row: [tool icon] [title, single line] [status dot].
 * Subtitle: repo · relative time · messages. No raw paths, ever.
 */
export function SessionItem({
  title, projectPath, status, sessionType, startedAt, lastActivityAt, turnCount,
  alertCount, ideSource, isSelected, isLive, onClick,
}: SessionItemProps) {
  const displayTitle = sessionDisplayTitle({ title, project_path: projectPath });
  const repo = repoName(projectPath);
  const displayTime = relativeTime(lastActivityAt || startedAt);
  const subtitleParts = [
    repo && repo !== displayTitle ? repo : null,
    displayTime || null,
    `${turnCount} messages`,
  ].filter(Boolean);

  return (
    <button
      type="button"
      className={`session-item ${isSelected ? 'session-item--selected' : ''} ${isLive ? 'session-item--live' : ''}`}
      onClick={onClick}
      aria-current={isSelected ? 'page' : undefined}
    >
      <div className="session-item__header">
        <span className="session-item__icon"><ToolIcon source={ideSource} size={16} /></span>
        <span className="session-item__title" title={displayTitle}>{displayTitle}</span>
        {isLive && <span className="session-item__live-badge">LIVE</span>}
        {(alertCount ?? 0) > 0 && (
          <span className="session-item__badge">{alertCount}</span>
        )}
        <StatusDot
          state={sessionDotState(status, isLive)}
          size="xs"
          title={isLive ? 'Active — new activity within 5 minutes' : status === 'completed' ? 'ended' : status}
        />
      </div>
      <div className="session-item__meta">
        <span className="session-item__subtitle">{subtitleParts.join(' · ')}</span>
        {sessionType === 'agent' && (
          <span className="session-badge session-badge--agent" title="Automated agent session">AGENT</span>
        )}
        {sessionType === 'sub_agent' && (
          <span className="session-badge session-badge--subagent" title="Sub-agent">SUB</span>
        )}
      </div>
    </button>
  );
}
