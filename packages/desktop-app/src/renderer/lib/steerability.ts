import type { SessionSummary } from '../types';
import { getToolPresentation } from './toolPresentation';

export type SteerState = 'steerable' | 'ambiguous' | 'read-only' | 'not-live';

export function canSteer(
  session: SessionSummary,
  liveCountForTool: number,
  liveSet: Set<string>,
): SteerState {
  const tool = getToolPresentation(session.ide_source);
  if (!tool.injectable) return 'read-only';
  if (!liveSet.has(session.id)) return 'not-live';
  if (liveCountForTool > 1) return 'ambiguous';
  return 'steerable';
}

export function steerStateLabel(state: SteerState): string {
  switch (state) {
    case 'steerable':
      return 'steerable';
    case 'ambiguous':
      return 'ambiguous target';
    case 'not-live':
      return 'not live';
    case 'read-only':
      return 'read-only';
  }
}

export function steerStateReason(state: SteerState): string {
  switch (state) {
    case 'steerable':
      return 'This session can receive a staged intervention.';
    case 'ambiguous':
      return 'Multiple live sessions use this tool. Bring the target window frontmost before staging an intervention.';
    case 'not-live':
      return 'This session is not live, so staging an intervention is disabled.';
    case 'read-only':
      return 'This tool can be monitored, but Singularity cannot steer it yet.';
  }
}
