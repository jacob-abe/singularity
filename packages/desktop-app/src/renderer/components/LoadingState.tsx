import React from 'react';
import { SentinelMascot, type SentinelState } from './SentinelMascot';

interface LoadingStateProps {
  message: string;
  sentinel?: SentinelState;
  size?: number;
}

export function LoadingState({ message, sentinel = 'calm', size = 48 }: LoadingStateProps) {
  return (
    <div className="loading-state">
      <SentinelMascot state={sentinel} size={size} />
      <span className="loading-state__message">{message}</span>
      <div className="loading-state__dots">
        <span className="loading-state__dot" />
        <span className="loading-state__dot" />
        <span className="loading-state__dot" />
      </div>
    </div>
  );
}

interface EmptyStateProps {
  message: string;
  hint?: string;
  sentinel?: SentinelState;
  size?: number;
}

export function EmptyState({ message, hint, sentinel = 'sleeping', size = 48 }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <SentinelMascot state={sentinel} size={size} />
      <p className="empty-state__message">{message}</p>
      {hint && <p className="empty-state__hint">{hint}</p>}
    </div>
  );
}
