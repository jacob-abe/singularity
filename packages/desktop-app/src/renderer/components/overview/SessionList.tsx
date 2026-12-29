import React from 'react';
import type { SessionSummary } from '../../types';
import type { SteerState } from '../../lib/steerability';
import { SessionCard } from './SessionCard';
import { SessionGroup } from './SessionGroup';
import type { OverviewLayout } from './OverviewControls';

export interface SessionGroupData {
  label: string;
  sessions: SessionSummary[];
}

interface SessionListProps {
  groups: SessionGroupData[];
  layout: OverviewLayout;
  liveSet: Set<string>;
  alertCounts: Map<string, number>;
  latestClassifications: Map<string, string>;
  steerStates: Map<string, SteerState>;
  onOpen: (id: string) => void;
  onInterrupt: (id: string) => void;
}

export function SessionList({
  groups,
  layout,
  liveSet,
  alertCounts,
  latestClassifications,
  steerStates,
  onOpen,
  onInterrupt,
}: SessionListProps) {
  return (
    <div className={`session-list session-list--${layout}`}>
      {groups.map((group) => (
        <SessionGroup key={group.label} label={group.label} count={group.sessions.length}>
          <div className={`session-list__items session-list__items--${layout}`}>
            {group.sessions.map((session) => (
              <SessionCard
                key={session.id}
                session={session}
                isLive={liveSet.has(session.id)}
                alertCount={alertCounts.get(session.id) || 0}
                latestClassification={latestClassifications.get(session.id)}
                steerState={steerStates.get(session.id) || 'read-only'}
                onOpen={onOpen}
                onInterrupt={onInterrupt}
              />
            ))}
          </div>
        </SessionGroup>
      ))}
    </div>
  );
}
