import React, { type ReactNode } from 'react';

interface SessionGroupProps {
  label: string;
  count: number;
  children: ReactNode;
}

export function SessionGroup({ label, count, children }: SessionGroupProps) {
  return (
    <section className="session-group">
      <div className="session-group__header">
        <span className="session-group__label">{label}</span>
        <span className="session-group__count">{count}</span>
      </div>
      {children}
    </section>
  );
}
