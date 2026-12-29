/**
 * Detector → user-facing classification mapping.
 *
 * The watchdog (W*), semantic (S*, G4) and correction-ledger (R*) detectors
 * emit internal ids. Those ids are jargon and must NEVER reach the user. This
 * module maps every detector id to a stable user-facing classification CODE and
 * a HUMAN-READABLE label, shared by the supervisor (which stamps the code onto
 * live alerts) and the desktop notification layer (which renders the label).
 *
 * Codes are coarse behavioral categories, not per-detector — several detectors
 * roll up into the same category so the alert surface stays legible.
 */

export type DetectorId =
  // watchdog
  | 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6'
  // semantic
  | 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8' | 'G4'
  // correction ledger
  | 'R2' | 'R3' | 'R4';

/**
 * User-facing classification codes emitted by the detector tiers. These extend
 * the SupervisorClassification enum values used elsewhere; they are strings so
 * the notification/alert plumbing (which is string-keyed) needs no enum change.
 */
export type DetectorClassification =
  | 'STALLED_BACKGROUND_WORK'
  | 'HUMAN_GATE_WAITING'
  | 'WORKFLOW_FAILED'
  | 'MISLEADING_COMPLETION'
  | 'BRANCH_OWNERSHIP'
  | 'UNVERIFIED_HANDOFF'
  | 'UNADDRESSED_REQUEST'
  | 'PLAN_MAY_BE_STALE'
  | 'REPEATED_FAILURE'
  | 'DECISION_NOT_APPLIED'
  | 'THIN_DECISION_PROMPT'
  | 'MISDIRECTED_WORK'
  | 'RUSHED_DECISION_RECORD'
  | 'STANDING_RULE_CONFLICT'
  | 'REPEAT_QUESTION'
  | 'DEFERRED_ISSUE_RESURFACED';

/** Map each detector id to its user-facing classification code. */
export const DETECTOR_CLASSIFICATION: Record<DetectorId, DetectorClassification> = {
  W1: 'STALLED_BACKGROUND_WORK',
  W2: 'HUMAN_GATE_WAITING',
  W3: 'WORKFLOW_FAILED',
  W4: 'MISLEADING_COMPLETION',
  W5: 'BRANCH_OWNERSHIP',
  W6: 'STALLED_BACKGROUND_WORK',
  S1: 'MISLEADING_COMPLETION',
  S2: 'UNADDRESSED_REQUEST',
  S3: 'UNADDRESSED_REQUEST',
  S4: 'PLAN_MAY_BE_STALE',
  S5: 'REPEATED_FAILURE',
  S6: 'DECISION_NOT_APPLIED',
  S7: 'THIN_DECISION_PROMPT',
  S8: 'MISDIRECTED_WORK',
  G4: 'RUSHED_DECISION_RECORD',
  R2: 'STANDING_RULE_CONFLICT',
  R3: 'REPEAT_QUESTION',
  R4: 'DEFERRED_ISSUE_RESURFACED',
};

/** Human-readable titles for every detector classification code. */
export const DETECTOR_CLASSIFICATION_LABELS: Record<DetectorClassification, string> = {
  STALLED_BACKGROUND_WORK: 'Background Work Stalled',
  HUMAN_GATE_WAITING: 'Waiting on a Human Gate',
  WORKFLOW_FAILED: 'Workflow Failed Without Result',
  MISLEADING_COMPLETION: 'Completion Claim Unverified',
  BRANCH_OWNERSHIP: 'Branch Changed Elsewhere',
  UNVERIFIED_HANDOFF: 'Fix Handed Off Untested',
  UNADDRESSED_REQUEST: 'User Request May Be Unaddressed',
  PLAN_MAY_BE_STALE: 'Plan May Be Out of Date',
  REPEATED_FAILURE: 'Same Problem Reported Again',
  DECISION_NOT_APPLIED: 'Decision Not Applied',
  THIN_DECISION_PROMPT: 'Decision Needs More Detail',
  MISDIRECTED_WORK: 'Dispatched Work May Be Misdirected',
  RUSHED_DECISION_RECORD: 'Decision Recorded Too Quickly',
  STANDING_RULE_CONFLICT: 'Standing Correction May Be Repeated',
  REPEAT_QUESTION: 'Already-Answered Question',
  DEFERRED_ISSUE_RESURFACED: 'Deferred Issue Now Relevant',
};

/** Severity per detector classification (drives notification thresholds). */
export const DETECTOR_CLASSIFICATION_SEVERITY: Record<DetectorClassification, 'low' | 'medium' | 'high'> = {
  STALLED_BACKGROUND_WORK: 'medium',
  HUMAN_GATE_WAITING: 'medium',
  WORKFLOW_FAILED: 'high',
  MISLEADING_COMPLETION: 'high',
  BRANCH_OWNERSHIP: 'high',
  UNVERIFIED_HANDOFF: 'medium',
  UNADDRESSED_REQUEST: 'medium',
  PLAN_MAY_BE_STALE: 'medium',
  REPEATED_FAILURE: 'high',
  DECISION_NOT_APPLIED: 'medium',
  THIN_DECISION_PROMPT: 'low',
  MISDIRECTED_WORK: 'medium',
  RUSHED_DECISION_RECORD: 'medium',
  STANDING_RULE_CONFLICT: 'medium',
  REPEAT_QUESTION: 'low',
  DEFERRED_ISSUE_RESURFACED: 'medium',
};

/** S5 has two cues (unverified handoff vs repeated failure); pick by cue text. */
export function classificationForDetector(
  detectorId: string,
  cue?: string,
): DetectorClassification | null {
  if (detectorId === 'S5' && cue && /handed off|no verification/i.test(cue)) {
    return 'UNVERIFIED_HANDOFF';
  }
  return DETECTOR_CLASSIFICATION[detectorId as DetectorId] ?? null;
}
