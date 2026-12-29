import React from 'react';
import type { SessionSummary } from '../types';

export type DotState = 'live' | 'active' | 'idle' | 'awaiting' | 'completed' | 'abandoned';

interface StatusDotProps {
  state: DotState;
  /** xs = 6px (sidebar), sm = 8px (cards). Defaults to sm. */
  size?: 'xs' | 'sm';
  /** Tooltip / accessible label. When set the dot is exposed to AT; otherwise decorative. */
  title?: string;
}

/**
 * Canonical session-status indicator. Single source of truth for the live / active / idle /
 * completed dot so the SAME concept never renders two different colors or animations on the
 * Sidebar vs the Overview. Styling lives in styles.css under `.status-dot-v2`.
 */
export function StatusDot({ state, size = 'sm', title }: StatusDotProps) {
  return (
    <span
      className={`status-dot-v2 status-dot-v2--${state}${size === 'xs' ? ' status-dot-v2--xs' : ''}`}
      title={title}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    />
  );
}

/**
 * Map a session's persisted status + runtime liveness to one canonical dot state, used by
 * BOTH the Sidebar (SessionItem) and the Overview (SessionCard) so an identical session
 * always renders an identical dot. Liveness wins over status.
 */
export function sessionDotState(status: SessionSummary['status'], isLive: boolean): DotState {
  if (isLive) return status === 'idle' ? 'awaiting' : 'live';
  if (status === 'active') return 'active';
  return status;
}
