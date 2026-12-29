/**
 * IPC handlers for rule evaluation feedback and self-evolution
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';
import { SelfEvolutionEngine } from '@singularity/supervisor';

export function registerSelfEvolutionHandlers(): void {
  // Submit feedback on a rule evaluation (correct or false_positive)
  // Accepts a numeric evaluation row ID (preferred) or an alert ID as fallback
  ipcMain.handle(
    IPC_CHANNELS.SUBMIT_RULE_FEEDBACK,
    (_event, evaluationId: string, feedback: 'correct' | 'false_positive') => {
      return dbQuery(() => {
        const db = getDbHandle();
        const numericId = parseInt(evaluationId, 10);
        if (!isNaN(numericId) && numericId > 0) {
          db.updateRuleEvaluationFeedback(numericId, feedback);
        }
        // Non-numeric IDs (legacy alert IDs) are silently ignored.
        // New alerts always include evaluationRowId which is numeric.
      });
    },
  );

  // Get self-evolution adjustment suggestions based on feedback patterns
  ipcMain.handle(IPC_CHANNELS.GET_RULE_ADJUSTMENTS, () => {
    return dbQuery(() => {
      const db = getDbHandle();
      const engine = new SelfEvolutionEngine();

      // Get all rules that have been evaluated with violations
      const evaluatedRules = db.getDistinctEvaluatedRuleIds();

      // Build stats for each rule
      const ruleStats = evaluatedRules.map(({ rule_id, rule_name }) => {
        const fpStats = db.getRuleFalsePositiveRate(rule_id);
        const confirmed = db.getRuleConfirmedCount(rule_id);
        // Extract rule name from reason (format: "ruleName: reason")
        const name = rule_name?.split(':')[0]?.trim() || rule_id;
        return SelfEvolutionEngine.buildStats(rule_id, name, fpStats, confirmed);
      });

      // Build severity map: check DB rules, default to 'medium' if not set
      const allRules = db.getAllRules();
      const severityMap = new Map<string, string>();
      for (const rule of allRules) {
        // detection_method 'llm' indicates new-format rules which store severity
        // For legacy rules, default to 'medium'
        severityMap.set(rule.id, 'medium');
      }
      // Also check in-memory evaluated rules that might have severity from markdown
      for (const { rule_id } of evaluatedRules) {
        if (!severityMap.has(rule_id)) {
          severityMap.set(rule_id, 'medium');
        }
      }

      return engine.analyzeAndSuggest(ruleStats, severityMap);
    });
  });

  // Get rule evaluations for a session
  ipcMain.handle(
    IPC_CHANNELS.GET_RULE_EVALUATIONS,
    (_event, sessionId: string) => {
      return dbQuery(() => getDbHandle().getRecentRuleEvaluations(sessionId, 50));
    },
  );
}
