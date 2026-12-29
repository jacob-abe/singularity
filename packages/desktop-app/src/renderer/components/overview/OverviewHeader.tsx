import React from 'react';
import { StatTile } from './StatTile';

interface OverviewHeaderProps {
  activeCount: number;
  awaitingCount: number;
  flaggedCount: number;
  totalCount: number;
  activeFilter: string;
  onFilter: (filter: 'all' | 'live' | 'flagged' | 'awaiting') => void;
}

export function OverviewHeader({
  activeCount,
  awaitingCount,
  flaggedCount,
  totalCount,
  activeFilter,
  onFilter,
}: OverviewHeaderProps) {
  return (
    <div className="overview-v2__header">
      <div>
        <div className="overview-v2__eyebrow">Mission control</div>
        <h2 className="overview-v2__title">Now</h2>
        <p className="overview-v2__subtitle">What is running, what needs you, and what is ready to review.</p>
      </div>
      <div className="overview-v2__stats">
        <StatTile label="live" value={activeCount} tone="cyan" active={activeFilter === 'live'} onClick={() => onFilter('live')} />
        <StatTile label="awaiting you" value={awaitingCount} tone="accent" active={activeFilter === 'awaiting'} onClick={() => onFilter('awaiting')} />
        <StatTile label="attention" value={flaggedCount} tone="warning" active={activeFilter === 'flagged'} onClick={() => onFilter('flagged')} />
        <StatTile label="all sessions" value={totalCount} tone="muted" active={activeFilter === 'all'} onClick={() => onFilter('all')} />
      </div>
    </div>
  );
}
