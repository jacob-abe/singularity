import type { SemanticCandidate } from '@singularity/supervisor';
import {
  negativeCoverageCoversDetector,
  type NegativeControlCoverage,
} from './replay-sampling';

export interface NegativeAdjudicationTuple {
  candidate: SemanticCandidate;
  adjudicationWindow: string;
}

export interface SnapshotNegativeControl {
  negativeControlCoverage?: NegativeControlCoverage;
  negativeAdjudications?: NegativeAdjudicationTuple[];
}

export type ResolvedNegativeControl =
  | { kind: 'candidate'; tuple: NegativeAdjudicationTuple }
  | { kind: 'no-candidate' };

/** Resolve one end-to-end negative opportunity.
 *
 * A concrete candidate requires a model call. A licensed, fully scanned range
 * with no candidate is still a real negative pipeline outcome, but it remains
 * explicitly `no-candidate` and never fabricates a judge verdict. Older
 * snapshots without either proof fail closed and are not counted.
 */
export function resolveNegativeControl(
  snapshot: SnapshotNegativeControl | undefined,
  detectorId: string,
): ResolvedNegativeControl | null {
  const tuple = snapshot?.negativeAdjudications
    ?.find(item => item.candidate.detectorId === detectorId);
  if (tuple) return { kind: 'candidate', tuple };
  if (negativeCoverageCoversDetector(snapshot?.negativeControlCoverage, detectorId)) {
    return { kind: 'no-candidate' };
  }
  return null;
}
