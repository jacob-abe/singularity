/**
 * @singularity/supervisor
 *
 * RAG + LLM supervision for AI coding agents:
 * - Session index building (RAG, incremental)
 * - LLM-based rule evaluation with full session context
 * - Live explainer engine (educational explanations)
 * - Session completion intelligence (handoff generation)
 * - Self-evolution (feedback-driven rule tuning)
 */

import type {
  SupervisorClassification,
  AlertSeverity,
} from '@singularity/core';

// ============================================================================
// Core result type
// ============================================================================

export interface SupervisorResult {
  classification: SupervisorClassification;
  confidence: number;
  reason: string;
  severity: AlertSeverity;
}

// ============================================================================
// Implementations
// ============================================================================

export { Supervisor, buildStructuredTurnData, classifyUserCorrection } from './supervisor';
export type { SupervisorConfig, TurnEvaluation, UserCorrectionSummary } from './supervisor';

export {
  DetectorRunner,
  WatchdogScheduler,
  isLiveSemanticDetectorEnabled,
  toSupervisedTurn,
} from './detector-runner';
export type { LiveDetectorAlert } from './detector-runner';

export { Evaluator } from './evaluator';
export { SummaryEngine } from './summary-engine';
export { ReportGenerator } from './report-generator';
export type { NarrativeReport, RuleAdjustmentSuggestion } from './report-generator';
export {
  SessionReviewGenerator,
  buildSessionReviewPrompt,
  buildDeterministicSessionReview,
  validateSessionReviewResponse,
} from './session-review';
export type { SessionReviewGenerationOptions } from './session-review';

export { SelfEvolutionEngine } from './self-evolution';
export type { RuleFeedbackStats, SensitivityAdjustment } from './self-evolution';

export { ExplainerEngine } from './explainer';

export { SessionCompletionDetector } from './completion';
export type { SessionMetrics, HandoffState } from './completion';

export { turnBlob, lowerTurnBlob } from './detector-common';
export type {
  DetectorAlert,
  SupervisedSession,
  SupervisedTurn,
  SupervisedTurnKind,
} from './detector-common';

export { runTier0Watchdogs } from './watchdog';
export type {
  WatchdogAlert,
  WatchdogDetectorId,
  WatchdogRunOptions,
  WatchdogSession,
  WatchdogTurn,
  WatchdogTurnKind,
} from './watchdog';

export {
  runSemanticDetectors,
  findSemanticCandidates,
  adjudicateCandidate,
  buildSemanticEvidenceWindow,
  candidateToAlert,
} from './semantic';
export type {
  SemanticAdjudication,
  SemanticAlert,
  SemanticCandidate,
  SemanticDetectorId,
  SemanticSession,
  SemanticTurn,
  SemanticTurnKind,
  SemanticVerdict,
} from './semantic';

export { runCorrectionLedgerDetectors } from './correction-ledger';
export type {
  CorrectionDetectorId,
  CorrectionLedgerAlert,
  CorrectionLedgerOptions,
  CorrectionLedgerRule,
  CorrectionLedgerSession,
  CorrectionLedgerTurn,
  CorrectionRuleScope,
  CorrectionRuleStatus,
  CorrectionRuleTriggerKind,
} from './correction-ledger';
