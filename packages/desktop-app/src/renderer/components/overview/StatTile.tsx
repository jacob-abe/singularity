import React from 'react';

interface StatTileProps {
  label: string;
  value: number;
  tone: 'accent' | 'cyan' | 'warning' | 'muted';
  active?: boolean;
  onClick?: () => void;
}

export function StatTile({ label, value, tone, active = false, onClick }: StatTileProps) {
  return (
    <button
      type="button"
      className={`stat-tile stat-tile--${tone}${active ? ' stat-tile--active' : ''}`}
      onClick={onClick}
    >
      <span className="stat-tile__value">{value}</span>
      <span className="stat-tile__label">{label}</span>
    </button>
  );
}
