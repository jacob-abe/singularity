import React from 'react';
import { steerStateLabel, steerStateReason, type SteerState } from '../lib/steerability';

interface ReadOnlyChipProps {
  state: Exclude<SteerState, 'steerable'>;
}

export function ReadOnlyChip({ state }: ReadOnlyChipProps) {
  const reason = steerStateReason(state);
  return (
    <span className={`read-only-chip read-only-chip--${state}`} title={reason} aria-label={reason}>
      {steerStateLabel(state)}
    </span>
  );
}
