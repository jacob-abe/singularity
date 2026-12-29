/**
 * Self-Evolution Engine
 *
 * Analyzes user feedback patterns on rule evaluations and suggests
 * rule sensitivity adjustments. Rules that consistently produce
 * false positives get auto-suggested for lower severity or disabling.
 *
 * Thresholds:
 * - 50%+ false positive rate (min 5 evaluations) → suggest lower_severity
 * - 75%+ false positive rate (min 10 evaluations) → suggest disable
 * - <10% false positive rate with 10+ evaluations → suggest raise_severity (if not already high)
 */

import type { RuleAdjustmentSuggestion } from './report-generator';

export interface RuleFeedbackStats {
  ruleId: string;
  ruleName: string;
  totalViolations: number;
  falsePositives: number;
  confirmed: number;
  pending: number;
  falsePositiveRate: number;
}

export interface SensitivityAdjustment {
  ruleId: string;
  ruleName: string;
  currentSeverity: string;
  suggestion: RuleAdjustmentSuggestion['suggestion'];
  reason: string;
  confidence: number;
}

/** Minimum violations before making suggestions */
const MIN_EVALUATIONS_FOR_LOWER = 5;
const MIN_EVALUATIONS_FOR_DISABLE = 10;
const MIN_EVALUATIONS_FOR_RAISE = 10;

/** Thresholds */
const FALSE_POSITIVE_LOWER_THRESHOLD = 0.5;
const FALSE_POSITIVE_DISABLE_THRESHOLD = 0.75;
const FALSE_POSITIVE_RAISE_THRESHOLD = 0.1;

export class SelfEvolutionEngine {
  /**
   * Analyze feedback stats for all rules and produce adjustment suggestions.
   *
   * @param ruleStats - Feedback statistics per rule (from DB)
   * @param currentSeverities - Map of ruleId → current severity
   * @returns List of suggested adjustments
   */
  analyzeAndSuggest(
    ruleStats: RuleFeedbackStats[],
    currentSeverities: Map<string, string>,
  ): SensitivityAdjustment[] {
    const adjustments: SensitivityAdjustment[] = [];

    for (const stats of ruleStats) {
      if (stats.totalViolations === 0) continue;

      const severity = currentSeverities.get(stats.ruleId) || 'medium';
      const rate = stats.falsePositiveRate / 100; // Convert from percentage

      // High false positive rate → suggest disable
      if (
        rate >= FALSE_POSITIVE_DISABLE_THRESHOLD &&
        stats.totalViolations >= MIN_EVALUATIONS_FOR_DISABLE
      ) {
        adjustments.push({
          ruleId: stats.ruleId,
          ruleName: stats.ruleName,
          currentSeverity: severity,
          suggestion: 'disable',
          reason: `${Math.round(rate * 100)}% false positive rate across ${stats.totalViolations} violations`,
          confidence: Math.min(0.95, 0.5 + (stats.totalViolations / 50)),
        });
        continue;
      }

      // Moderate false positive rate → suggest lower severity
      if (
        rate >= FALSE_POSITIVE_LOWER_THRESHOLD &&
        stats.totalViolations >= MIN_EVALUATIONS_FOR_LOWER
      ) {
        adjustments.push({
          ruleId: stats.ruleId,
          ruleName: stats.ruleName,
          currentSeverity: severity,
          suggestion: 'lower_severity',
          reason: `${Math.round(rate * 100)}% false positive rate across ${stats.totalViolations} violations`,
          confidence: Math.min(0.9, 0.4 + (stats.totalViolations / 40)),
        });
        continue;
      }

      // Very low false positive rate → suggest raise severity (if not already high)
      if (
        rate <= FALSE_POSITIVE_RAISE_THRESHOLD &&
        stats.totalViolations >= MIN_EVALUATIONS_FOR_RAISE &&
        severity !== 'high' && severity !== 'critical'
      ) {
        adjustments.push({
          ruleId: stats.ruleId,
          ruleName: stats.ruleName,
          currentSeverity: severity,
          suggestion: 'raise_severity',
          reason: `Only ${Math.round(rate * 100)}% false positive rate — alerts are consistently accurate`,
          confidence: Math.min(0.85, 0.4 + (stats.confirmed / 30)),
        });
      }
    }

    return adjustments;
  }

  /**
   * Build RuleFeedbackStats from raw DB data.
   * Expects the output of getRuleFalsePositiveRate() for each rule.
   */
  static buildStats(
    ruleId: string,
    ruleName: string,
    dbStats: { total: number; falsePositives: number; rate: number },
    confirmedCount: number,
  ): RuleFeedbackStats {
    return {
      ruleId,
      ruleName,
      totalViolations: dbStats.total,
      falsePositives: dbStats.falsePositives,
      confirmed: confirmedCount,
      pending: dbStats.total - dbStats.falsePositives - confirmedCount,
      falsePositiveRate: dbStats.rate,
    };
  }

  /**
   * Merge LLM-generated rule adjustments (from report generator) with
   * feedback-based adjustments, preferring feedback-based when both exist.
   */
  static mergeAdjustments(
    feedbackBased: SensitivityAdjustment[],
    llmSuggested: RuleAdjustmentSuggestion[],
  ): SensitivityAdjustment[] {
    const feedbackRuleIds = new Set(feedbackBased.map(a => a.ruleId));
    const merged = [...feedbackBased];

    // Add LLM suggestions for rules that don't have feedback-based adjustments
    for (const llm of llmSuggested) {
      if (!feedbackRuleIds.has(llm.ruleId) && llm.suggestion !== 'keep') {
        merged.push({
          ruleId: llm.ruleId,
          ruleName: llm.ruleName,
          currentSeverity: 'unknown',
          suggestion: llm.suggestion,
          reason: `LLM suggestion: ${llm.reason}`,
          confidence: 0.5, // Lower confidence for LLM-only suggestions
        });
      }
    }

    return merged;
  }
}
