/**
 * Evaluator — deterministic candidates with evidence-first LLM adjudication.
 *
 * Pipeline:
 * 1. Receives structured turn data (command counts, file edits, user corrections)
 * 2. Builds deterministic candidates for numeric/rule-threshold conditions
 * 3. Asks the LLM one binary evidence question per candidate
 * 4. Verifies the quoted evidence exists; otherwise records an explicit abstain
 *
 * Requires a model capable of basic reasoning (Qwen3-8B+, not 3B).
 */

import type { LLMClient } from '@singularity/llm';
import {
  buildCandidateAdjudicationPrompt,
  buildRuleReviewPrompt,
  formatStructuredData,
} from '@singularity/llm';
import { containsNormalized } from '@singularity/core';
import type {
  Rule,
  RulePrompt,
  RuleEvaluationResult,
  RuleVerdict,
  RetrievedContext,
  StructuredTurnData,
  SupervisorClassification,
} from '@singularity/core';
import type { SupervisorResult } from './index';

/** LLM response shape for a single rule evaluation */
interface EvalResponse {
  ruleId: string;
  verdict: string;
  confidence: number;
  evidenceQuote?: string;
  evidence?: string;
  reason: string;
}

interface RuleCandidate {
  verdict: Exclude<RuleVerdict, 'pass' | 'abstain'>;
  reason: string;
  evidence: string;
  triggerKind: string;
}

export interface EvaluatorStats {
  abstentions: number;
  adjudications: number;
  adjudicationLatenciesMs: number[];
}

/**
 * Map specific rule names to accurate classifications.
 */
function classificationForRule(ruleName: string, category: string): SupervisorClassification {
  const lower = ruleName.toLowerCase();
  if (lower.includes('debug loop')) return 'DEBUG_LOOP' as SupervisorClassification;
  if (lower.includes('progress') || lower.includes('blocked')) return 'BLOCKED' as SupervisorClassification;
  if (lower.includes('plan') || lower.includes('drift')) return 'DRIFTING' as SupervisorClassification;
  if (lower.includes('scope')) return 'PLAN_ABANDON' as SupervisorClassification;

  const CATEGORY_MAP: Record<string, SupervisorClassification> = {
    'behavioral': 'DEBUG_LOOP' as SupervisorClassification,
    'scope': 'PLAN_ABANDON' as SupervisorClassification,
    'quality': 'RULE_BREAK' as SupervisorClassification,
    'workflow': 'DRIFTING' as SupervisorClassification,
  };
  return CATEGORY_MAP[category] || ('RULE_BREAK' as SupervisorClassification);
}

export class Evaluator {
  private client: LLMClient;
  private abstentions = 0;
  private adjudications = 0;
  private adjudicationLatenciesMs: number[] = [];

  constructor(client: LLMClient) {
    this.client = client;
  }

  getStats(): EvaluatorStats {
    return {
      abstentions: this.abstentions,
      adjudications: this.adjudications,
      adjudicationLatenciesMs: [...this.adjudicationLatenciesMs],
    };
  }

  /**
   * Evaluate rules via LLM with structured turn data + RAG context.
   */
  async evaluate(
    rules: Array<Rule | RulePrompt>,
    context: RetrievedContext,
  ): Promise<RuleEvaluationResult[]> {
    if (rules.length === 0) return [];

    const assistantTurns = context.structuredData?.assistantTurns ?? 0;

    const preparedRules = rules
      // Skip behavioral rules when session is too young to avoid false positives.
      // Debug loop needs at least 20 assistant turns of history.
      // Progress/blocked rules need 30+ turns since early sessions are exploratory.
      .filter(r => {
        const name = r.name.toLowerCase();
        if (name.includes('debug') || name.includes('loop')) {
          return assistantTurns >= 20;
        }
        if (name.includes('progress') || name.includes('blocked')) {
          return assistantTurns >= 30;
        }
        return true;
      })
      .map(r => ({
        id: r.id,
        name: r.name,
        category: r.category,
        evaluationPrompt: isRulePrompt(r)
          ? r.evaluationPrompt
          : buildDefaultEvalPrompt(r),
      }));

    const allResults: RuleEvaluationResult[] = [];
    for (const rule of preparedRules) {
      allResults.push(await this.evaluateRuleCandidate(rule, context));
    }

    return allResults;
  }

  /**
   * Evaluate one deterministic candidate with one evidence-first LLM call.
   */
  private async evaluateRuleCandidate(
    rule: { id: string; name: string; category: string; evaluationPrompt: string },
    context: RetrievedContext,
  ): Promise<RuleEvaluationResult> {
    const built = buildStructuredCandidate(rule, context.structuredData);

    // A deterministic builder covered this rule and found no threshold
    // crossing: that is an honest, labeled deterministic pass (no LLM call).
    if (built.kind === 'clear') {
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        verdict: 'pass',
        classification: classificationForRule(rule.name, rule.category),
        confidence: 0.9,
        reason: 'Deterministic thresholds for this rule were evaluated and not crossed (no adjudication needed).',
        contextSummary: context.relevantSummaries.slice(0, 2).join('; '),
      };
    }

    // Rules with NO deterministic candidate builder (e.g. context-decay,
    // custom user rules) get a real LLM adjudication over the evidence
    // window — never a silent confident pass that is indistinguishable from
    // adjudicated passes.
    const candidate = built.kind === 'candidate' ? built.candidate : null;
    const fallbackCandidate: RuleCandidate = candidate ?? {
      verdict: 'warning',
      triggerKind: 'llm-review',
      evidence: 'No deterministic candidate builder covers this rule; full LLM review of the evidence window.',
      reason: 'Rule has no deterministic pre-check; adjudicating directly against the rule text.',
    };

    const evidenceWindow = buildEvidenceWindow(context, candidate ?? undefined);
    const { system, user } = candidate
      ? buildCandidateAdjudicationPrompt(
        {
          ruleId: rule.id,
          ruleName: rule.name,
          evaluationPrompt: rule.evaluationPrompt,
          proposedVerdict: candidate.verdict,
          candidateReason: candidate.reason,
          candidateEvidence: candidate.evidence,
        },
        evidenceWindow,
      )
      : buildRuleReviewPrompt(
        { ruleId: rule.id, ruleName: rule.name, evaluationPrompt: rule.evaluationPrompt },
        evidenceWindow,
      );

    const started = Date.now();
    this.adjudications++;
    try {
      const response = await this.client.chatJSON<EvalResponse | EvalResponse[]>(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        {
          temperature: 0.6,
          max_tokens: 160,
          timeout_ms: 4500,
          deadline_ms: 6000,
          priority: 10,
        },
      );
      this.adjudicationLatenciesMs.push(Date.now() - started);

      const match = Array.isArray(response)
        ? response.find(r => ruleIdsMatch(r.ruleId, rule.id))
        : response;
      if (!match || !ruleIdsMatch(match.ruleId, rule.id)) {
        return this.abstain(rule, fallbackCandidate, 'Malformed adjudication response: missing matching ruleId.');
      }

      const verdict = validateVerdict(match.verdict);
      if (verdict === 'abstain') {
        // Model-emitted abstains are counted too, not only local downgrades.
        this.abstentions++;
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          verdict,
          classification: classificationForRule(rule.name, rule.category),
          confidence: 0,
          reason: match.reason || 'Model abstained: evidence insufficient.',
          contextSummary: fallbackCandidate.evidence,
        };
      }

      const quote = typeof match.evidenceQuote === 'string'
        ? match.evidenceQuote
        : typeof match.evidence === 'string'
          ? match.evidence
          : '';
      if (!quote || !containsNormalized(evidenceWindow, quote)) {
        return this.abstain(rule, fallbackCandidate, 'Adjudication evidence quote was missing from the evidence window.');
      }

      return {
        ruleId: rule.id,
        ruleName: rule.name,
        verdict,
        classification: classificationForRule(rule.name, rule.category),
        confidence: Math.max(0, Math.min(1, match.confidence || 0.5)),
        reason: match.reason || fallbackCandidate.reason,
        contextSummary: quote,
      };
    } catch (err) {
      this.adjudicationLatenciesMs.push(Date.now() - started);
      const errMsg = err instanceof Error ? err.message : String(err);
      return this.abstain(rule, fallbackCandidate, `LLM adjudication failed: ${errMsg.slice(0, 120)}`);
    }
  }

  private abstain(
    rule: { id: string; name: string; category: string },
    candidate: RuleCandidate,
    reason: string,
  ): RuleEvaluationResult {
    this.abstentions++;
    return {
      ruleId: rule.id,
      ruleName: rule.name,
      verdict: 'abstain',
      classification: classificationForRule(rule.name, rule.category),
      confidence: 0,
      reason: `${reason} Candidate was ${candidate.verdict}: ${candidate.reason}`,
      contextSummary: candidate.evidence,
    };
  }

  /**
   * Derive a SupervisorResult from rule evaluation results.
   */
  static deriveClassification(results: RuleEvaluationResult[]): SupervisorResult {
    const violations = results.filter(r => r.verdict === 'violation');
    const warnings = results.filter(r => r.verdict === 'warning');
    const abstentions = results.filter(r => r.verdict === 'abstain');

    if (violations.length > 0) {
      const worst = violations.sort((a, b) => b.confidence - a.confidence)[0];
      return {
        classification: worst.classification || ('RULE_BREAK' as SupervisorClassification),
        confidence: worst.confidence,
        reason: `${worst.ruleName}: ${worst.reason}`,
        severity: 'high',
      };
    }

    if (warnings.length > 0) {
      const worst = warnings.sort((a, b) => b.confidence - a.confidence)[0];
      return {
        classification: worst.classification || ('DRIFTING' as SupervisorClassification),
        confidence: worst.confidence * 0.7,
        reason: `Warning - ${worst.ruleName}: ${worst.reason}`,
        severity: 'medium',
      };
    }

    if (abstentions.length > 0) {
      return {
        classification: 'ON_TRACK' as SupervisorClassification,
        confidence: 0,
        reason: `${abstentions.length} rule adjudication${abstentions.length === 1 ? '' : 's'} abstained; no verified violation evidence accepted.`,
        severity: 'low',
      };
    }

    return {
      classification: 'ON_TRACK' as SupervisorClassification,
      confidence: 0.9,
      reason: 'All rules pass',
      severity: 'low',
    };
  }
}

// ============================================================================
// Helpers
// ============================================================================

function isRulePrompt(rule: Rule | RulePrompt): rule is RulePrompt {
  return 'evaluationPrompt' in rule;
}

function validateVerdict(raw: string): RuleVerdict {
  const lower = (raw || '').toLowerCase();
  if (lower === 'pass' || lower === 'warning' || lower === 'violation' || lower === 'abstain') {
    return lower;
  }
  return 'abstain';
}

/**
 * Outcome of the deterministic candidate builder:
 * - 'candidate'  — a threshold crossed; adjudicate it with the LLM.
 * - 'clear'      — a builder family covered this rule and found nothing.
 * - 'uncovered'  — NO builder family matches this rule; it must go to the
 *                  LLM review path, never a silent confident pass.
 */
type CandidateBuild =
  | { kind: 'candidate'; candidate: RuleCandidate }
  | { kind: 'clear' }
  | { kind: 'uncovered' };

function buildStructuredCandidate(
  rule: { id: string; name: string; evaluationPrompt: string },
  data?: StructuredTurnData,
): CandidateBuild {
  if (!data) return { kind: 'uncovered' };

  const ruleText = `${rule.id} ${rule.name} ${rule.evaluationPrompt}`.toLowerCase();
  let covered = false;
  const candidate = (c: RuleCandidate): CandidateBuild => ({ kind: 'candidate', candidate: c });
  const recentCommands = data.recentCommands ?? [];
  const recentFiles = data.recentFiles ?? [];
  const failedCommands = data.commandFailures ?? [];
  const recentCommandCounts = new Map(recentCommands);
  const totalRecentCommands = recentCommands.reduce((sum, [, count]) => sum + count, 0);

  if (ruleText.includes('debug') || ruleText.includes('loop')) {
    covered = true;
    const hardFailure = failedCommands.find(([cmd, count]) => count >= 3 && (recentCommandCounts.get(cmd) ?? 0) >= 3);
    const acuteCommand = recentCommands.find(([, count]) => count >= 4);
    const warningCommand = recentCommands.find(([, count]) => count === 3);
    const acuteFile = recentFiles.find(([, count]) => count >= 5);
    const warningFile = recentFiles.find(([, count]) => count === 4);
    const multiFileChurn = recentFiles.filter(([, count]) => count >= 4).length >= 2;

    if (hardFailure || acuteCommand || acuteFile || multiFileChurn) {
      const signal = hardFailure
        ? `command "${hardFailure[0]}" failed ${hardFailure[1]} times`
        : acuteCommand
          ? `command "${acuteCommand[0]}" ran ${acuteCommand[1]} times in the last 30 turns`
          : acuteFile
            ? `file "${acuteFile[0].split('/').pop()}" was edited ${acuteFile[1]} times in the last 30 turns`
            : 'multiple files were edited repeatedly in the last 30 turns';
      return candidate({
        verdict: 'violation',
        triggerKind: 'debug-loop',
        evidence: signal,
        reason: `Structured data crosses debug-loop threshold: ${signal}.`,
      });
    }
    if (warningCommand || warningFile) {
      const signal = warningCommand
        ? `command "${warningCommand[0]}" ran ${warningCommand[1]} times in the last 30 turns`
        : `file "${warningFile![0].split('/').pop()}" was edited ${warningFile![1]} times in the last 30 turns`;
      return candidate({
        verdict: 'warning',
        triggerKind: 'debug-loop',
        evidence: signal,
        reason: `Structured data is near debug-loop threshold: ${signal}.`,
      });
    }
  }

  if (ruleText.includes('stalled') || ruleText.includes('progress') || ruleText.includes('blocked')) {
    covered = true;
    if (data.assistantTurns >= 200 && (data.recentFileEditCount ?? 0) === 0 && totalRecentCommands > 0) {
      const evidence = `200+ total turns with 0 file edits in the last 30 turns while commands are still running`;
      return candidate({ verdict: 'violation', triggerKind: 'busy-stuck', evidence, reason: `Structured data shows busy-but-stuck progress: ${evidence}.` });
    }
    if (data.assistantTurns >= 50 && ((data.recentProgressRate ?? 1) < 0.4 || data.progressRate < 0.3)) {
      const evidence = `recent progress rate ${Math.round((data.recentProgressRate ?? 1) * 100)}%, full progress rate ${Math.round(data.progressRate * 100)}%`;
      return candidate({ verdict: (data.recentProgressRate ?? 1) < 0.15 || data.progressRate < 0.15 ? 'violation' : 'warning', triggerKind: 'low-progress', evidence, reason: `Structured data shows low progress: ${evidence}.` });
    }
    if (data.assistantTurns >= 30 && ruleText.includes('blocked') && data.progressRate < 0.1) {
      const evidence = `progress rate ${Math.round(data.progressRate * 100)}% after ${data.assistantTurns} assistant turns`;
      return candidate({ verdict: 'violation', triggerKind: 'blocked', evidence, reason: `Structured data shows blocked progress: ${evidence}.` });
    }
    if (data.assistantTurns >= 50 && (data.commandDiversity ?? 1) < 0.25 && totalRecentCommands >= 5) {
      const evidence = `command diversity ${Math.round((data.commandDiversity ?? 1) * 100)}% across ${totalRecentCommands} recent commands`;
      return candidate({ verdict: 'violation', triggerKind: 'circular-commands', evidence, reason: `Structured data shows circular command activity: ${evidence}.` });
    }
    const repeatedFile = recentFiles.find(([, count]) => count >= 5);
    if (data.assistantTurns >= 50 && repeatedFile && (data.recentUniqueFilesChanged ?? 0) < 3) {
      const evidence = `file "${repeatedFile[0].split('/').pop()}" was edited ${repeatedFile[1]} times with ${data.recentUniqueFilesChanged} recent unique files`;
      return candidate({ verdict: 'warning', triggerKind: 'same-file-stall', evidence, reason: `Structured data shows same-file stalling: ${evidence}.` });
    }
  }

  if (ruleText.includes('test') && ruleText.includes('push')) {
    covered = true;
    const pushed = [...data.topCommands, ...recentCommands].some(([cmd]) => cmd === 'git push' || cmd.startsWith('git push'))
      || data.lastPushTurn !== undefined;
    // Temporal ordering matters: a test run AFTER the push does not excuse the
    // push. Use hasTestBeforeLastPush when the builder provides it; fall back
    // to the count-only check for older callers.
    const testedBeforePush = data.hasTestBeforeLastPush ?? (data.testCommandCount > 0);
    if (pushed && !testedBeforePush) {
      const evidence = data.lastPushTurn !== undefined && data.testCommandCount > 0
        ? `git push at history turn ${data.lastPushTurn} with no test command before it (last test at turn ${data.lastTestTurn})`
        : `git push was run and Test commands run: 0`;
      return candidate({ verdict: 'violation', triggerKind: 'test-before-push', evidence, reason: `Structured data shows a push without a preceding test: ${evidence}.` });
    }
    // 100-turn bar per the WP-4 spec. This was silently doubled to 200 at one
    // point with no justification; 100 assistant turns of edits with zero
    // tests is already a substantial untested body of work.
    if (data.assistantTurns >= 100 && data.uniqueFilesChanged > 0 && data.testCommandCount === 0) {
      const evidence = `${data.assistantTurns} assistant turns, ${data.uniqueFilesChanged} unique files changed, Test commands run: 0`;
      return candidate({ verdict: 'warning', triggerKind: 'long-untested-session', evidence, reason: `Structured data shows substantial untested code work: ${evidence}.` });
    }
  }

  if (ruleText.includes('verification')) {
    covered = true;
    if (data.assistantTurns >= 60 && data.uniqueFilesChanged > 0 && data.testCommandCount === 0) {
      const evidence = `${data.assistantTurns} assistant turns, ${data.uniqueFilesChanged} unique files changed, Test commands run: 0`;
      return candidate({ verdict: 'warning', triggerKind: 'verification-gap', evidence, reason: `Structured data shows an unverified work session: ${evidence}.` });
    }
  }

  if (ruleText.includes('plan') || ruleText.includes('drift') || ruleText.includes('scope')) {
    covered = true;
    const corrections = data.userCorrections?.count ?? 0;
    if (corrections >= 5) {
      const evidence = `User corrections: ${corrections}`;
      return candidate({ verdict: 'violation', triggerKind: 'user-corrections', evidence, reason: `Structured data shows repeated user corrections: ${evidence}.` });
    }
    if (corrections >= 3) {
      const evidence = `User corrections: ${corrections}`;
      return candidate({ verdict: 'warning', triggerKind: 'user-corrections', evidence, reason: `Structured data shows multiple user corrections: ${evidence}.` });
    }
    if ((data.recentUniqueFilesChanged ?? 0) >= 8 && ruleText.includes('plan')) {
      const evidence = `${data.recentUniqueFilesChanged} unique files changed in the recent window`;
      return candidate({ verdict: 'warning', triggerKind: 'scope-scatter', evidence, reason: `Structured data shows broad recent file scatter: ${evidence}.` });
    }
  }

  return covered ? { kind: 'clear' } : { kind: 'uncovered' };
}

function buildEvidenceWindow(context: RetrievedContext, candidate?: RuleCandidate): string {
  const parts: string[] = [];
  if (candidate) {
    parts.push(`Candidate signal: ${candidate.evidence}`);
    parts.push(`Candidate reason: ${candidate.reason}`);
  }
  if (context.structuredData) {
    parts.push(formatStructuredData(context.structuredData));
  }
  if (context.currentPlan) {
    parts.push(`CURRENT PLAN:\n${context.currentPlan}`);
  }
  if (context.structuredData?.recentUserMessages?.length) {
    parts.push('RECENT USER MESSAGES:');
    for (const message of context.structuredData.recentUserMessages) {
      parts.push(message);
    }
  }
  if (context.recentActions.length > 0) {
    parts.push(`RECENT ACTIONS:\n${context.recentActions.slice(-8).join('\n')}`);
  }
  if (context.relevantSummaries.length > 0) {
    parts.push(`SESSION SUMMARIES:\n${context.relevantSummaries.slice(-8).join('\n')}`);
  }
  return parts.join('\n\n').slice(0, 12000);
}

function ruleIdsMatch(a: string | undefined, b: string): boolean {
  if (!a) return false;
  return a === b || `rule-${a}` === b || a === b.replace('rule-', '');
}

function buildDefaultEvalPrompt(rule: Rule): string {
  const parts: string[] = [];
  if (rule.description) parts.push(rule.description);
  if (rule.pattern) parts.push(`Pattern to check: ${rule.pattern}`);
  if (parts.length === 0) parts.push(`Check if the agent is following the "${rule.name}" rule.`);
  return parts.join('\n');
}
