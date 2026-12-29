/**
 * Evaluator + SelfEvolution Test Suite
 *
 * Tests the LLM-first rule evaluator (heuristic path, no LLM) and
 * the SelfEvolutionEngine's feedback analysis logic.
 */

import { Evaluator, SelfEvolutionEngine } from '@singularity/supervisor';
import type { RuleFeedbackStats, SensitivityAdjustment } from '@singularity/supervisor';
import type { Rule, RulePrompt, RetrievedContext, RuleEvaluationResult } from '@singularity/core';
import type { LLMClient } from '@singularity/llm';
import { buildBatchEvaluationPrompt } from '@singularity/llm';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeRulePrompt(overrides: Partial<RulePrompt> = {}): RulePrompt {
  return {
    id: 'rule-test',
    name: 'Test Rule',
    description: 'A test rule',
    category: 'behavioral',
    detectionMethod: 'llm',
    enabled: true,
    evaluationPrompt: 'Is the agent stuck?',
    evaluationFrequency: 'every_n_turns',
    onViolation: { action: 'alert' },
    ...overrides,
  };
}

function makeLegacyRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 'legacy-rule',
    name: 'Legacy Rule',
    description: 'A legacy rule without evaluation prompt',
    category: 'quality',
    detectionMethod: 'pattern',
    pattern: 'console\\.log',
    enabled: true,
    ...overrides,
  };
}

function makeContext(overrides: Partial<RetrievedContext> = {}): RetrievedContext {
  return {
    relevantSummaries: ['Setup phase: installed deps', 'Implementation: added auth module'],
    currentPlan: 'Build auth system',
    recentActions: ['Edited src/auth.ts', 'Ran npm test'],
    turnRange: [0, 20],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export async function runEvaluatorTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: derive_classification_on_track -- all pass = ON_TRACK
  try {
    const results: RuleEvaluationResult[] = [
      { ruleId: 'r1', ruleName: 'Rule 1', verdict: 'pass', confidence: 0.9, reason: 'OK' },
      { ruleId: 'r2', ruleName: 'Rule 2', verdict: 'pass', confidence: 0.8, reason: 'OK' },
    ];

    const classification = Evaluator.deriveClassification(results);
    assert(classification.classification === 'ON_TRACK', `Expected ON_TRACK, got ${classification.classification}`);
    assert(classification.severity === 'low', `Expected low severity, got ${classification.severity}`);
    assert(classification.confidence > 0.5, 'Confidence should be > 0.5');

    tests['derive_classification_on_track'] = 'OK';
    passed++;
  } catch (e) {
    tests['derive_classification_on_track'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: derive_classification_violation -- violation = not ON_TRACK
  try {
    const results: RuleEvaluationResult[] = [
      { ruleId: 'r1', ruleName: 'Debug Loop', verdict: 'violation', classification: 'DEBUG_LOOP', confidence: 0.85, reason: 'Repeated failures' },
      { ruleId: 'r2', ruleName: 'Plan Drift', verdict: 'pass', confidence: 0.9, reason: 'On plan' },
    ];

    const classification = Evaluator.deriveClassification(results);
    assert(classification.classification !== 'ON_TRACK', `Expected NOT ON_TRACK, got ${classification.classification}`);
    assert(classification.severity === 'high', `Expected high severity for violation, got ${classification.severity}`);
    assert(classification.confidence === 0.85, `Expected 0.85 confidence, got ${classification.confidence}`);

    tests['derive_classification_violation'] = 'OK';
    passed++;
  } catch (e) {
    tests['derive_classification_violation'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: derive_classification_warning -- warning = reduced confidence
  try {
    const results: RuleEvaluationResult[] = [
      { ruleId: 'r1', ruleName: 'Scope Change', verdict: 'warning', classification: 'DRIFTING', confidence: 0.7, reason: 'Possible drift' },
    ];

    const classification = Evaluator.deriveClassification(results);
    assert(classification.classification === 'DRIFTING', `Expected DRIFTING, got ${classification.classification}`);
    assert(classification.severity === 'medium', `Expected medium severity for warning, got ${classification.severity}`);
    assert(classification.confidence < 0.7, 'Warning confidence should be reduced');

    tests['derive_classification_warning'] = 'OK';
    passed++;
  } catch (e) {
    tests['derive_classification_warning'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: derive_classification_worst_violation -- picks highest confidence violation
  try {
    const results: RuleEvaluationResult[] = [
      { ruleId: 'r1', ruleName: 'Rule A', verdict: 'violation', classification: 'DEBUG_LOOP', confidence: 0.6, reason: 'Low' },
      { ruleId: 'r2', ruleName: 'Rule B', verdict: 'violation', classification: 'RULE_BREAK', confidence: 0.95, reason: 'High' },
    ];

    const classification = Evaluator.deriveClassification(results);
    assert(classification.confidence === 0.95, `Should pick highest confidence violation, got ${classification.confidence}`);
    assert(classification.classification === 'RULE_BREAK', `Should use RULE_BREAK classification, got ${classification.classification}`);

    tests['derive_classification_worst_violation'] = 'OK';
    passed++;
  } catch (e) {
    tests['derive_classification_worst_violation'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: self_evolution_no_data -- empty stats = no suggestions
  try {
    const engine = new SelfEvolutionEngine();
    const adjustments = engine.analyzeAndSuggest([], new Map());
    assert(adjustments.length === 0, 'Should return no adjustments for empty stats');

    tests['self_evolution_no_data'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_no_data'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: self_evolution_high_fp_suggests_disable
  try {
    const engine = new SelfEvolutionEngine();
    const stats: RuleFeedbackStats[] = [{
      ruleId: 'r1',
      ruleName: 'Noisy Rule',
      totalViolations: 12,
      falsePositives: 10,
      confirmed: 2,
      pending: 0,
      falsePositiveRate: 83, // 83% FP rate
    }];

    const adjustments = engine.analyzeAndSuggest(stats, new Map([['r1', 'high']]));
    assert(adjustments.length === 1, `Expected 1 adjustment, got ${adjustments.length}`);
    assert(adjustments[0].suggestion === 'disable', `Expected disable, got ${adjustments[0].suggestion}`);
    assert(adjustments[0].ruleId === 'r1', 'Rule ID should match');

    tests['self_evolution_high_fp_suggests_disable'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_high_fp_suggests_disable'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: self_evolution_moderate_fp_suggests_lower
  try {
    const engine = new SelfEvolutionEngine();
    const stats: RuleFeedbackStats[] = [{
      ruleId: 'r2',
      ruleName: 'Moderate Rule',
      totalViolations: 8,
      falsePositives: 5,
      confirmed: 3,
      pending: 0,
      falsePositiveRate: 63, // 63% FP rate
    }];

    const adjustments = engine.analyzeAndSuggest(stats, new Map([['r2', 'medium']]));
    assert(adjustments.length === 1, `Expected 1 adjustment, got ${adjustments.length}`);
    assert(adjustments[0].suggestion === 'lower_severity', `Expected lower_severity, got ${adjustments[0].suggestion}`);

    tests['self_evolution_moderate_fp_suggests_lower'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_moderate_fp_suggests_lower'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: self_evolution_low_fp_suggests_raise -- low FP + medium severity = raise
  try {
    const engine = new SelfEvolutionEngine();
    const stats: RuleFeedbackStats[] = [{
      ruleId: 'r3',
      ruleName: 'Accurate Rule',
      totalViolations: 15,
      falsePositives: 1,
      confirmed: 14,
      pending: 0,
      falsePositiveRate: 7, // 7% FP rate
    }];

    const adjustments = engine.analyzeAndSuggest(stats, new Map([['r3', 'medium']]));
    assert(adjustments.length === 1, `Expected 1 adjustment, got ${adjustments.length}`);
    assert(adjustments[0].suggestion === 'raise_severity', `Expected raise_severity, got ${adjustments[0].suggestion}`);

    tests['self_evolution_low_fp_suggests_raise'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_low_fp_suggests_raise'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 9: self_evolution_no_raise_when_high -- already high severity = no raise
  try {
    const engine = new SelfEvolutionEngine();
    const stats: RuleFeedbackStats[] = [{
      ruleId: 'r4',
      ruleName: 'Already High',
      totalViolations: 15,
      falsePositives: 0,
      confirmed: 15,
      pending: 0,
      falsePositiveRate: 0,
    }];

    const adjustments = engine.analyzeAndSuggest(stats, new Map([['r4', 'high']]));
    assert(adjustments.length === 0, `Expected 0 adjustments (already high), got ${adjustments.length}`);

    tests['self_evolution_no_raise_when_high'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_no_raise_when_high'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 10: self_evolution_min_threshold -- too few evaluations = no suggestion
  try {
    const engine = new SelfEvolutionEngine();
    const stats: RuleFeedbackStats[] = [{
      ruleId: 'r5',
      ruleName: 'Few Evals',
      totalViolations: 3,
      falsePositives: 3,
      confirmed: 0,
      pending: 0,
      falsePositiveRate: 100,
    }];

    const adjustments = engine.analyzeAndSuggest(stats, new Map([['r5', 'medium']]));
    assert(adjustments.length === 0, `Expected 0 adjustments (below min threshold of 5), got ${adjustments.length}`);

    tests['self_evolution_min_threshold'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_min_threshold'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11: self_evolution_build_stats -- static helper
  try {
    const stats = SelfEvolutionEngine.buildStats(
      'r1', 'Test Rule',
      { total: 10, falsePositives: 3, rate: 30 },
      5,
    );

    assert(stats.ruleId === 'r1', 'Rule ID should match');
    assert(stats.totalViolations === 10, 'Total should be 10');
    assert(stats.falsePositives === 3, 'FP should be 3');
    assert(stats.confirmed === 5, 'Confirmed should be 5');
    assert(stats.pending === 2, `Pending should be 2 (10-3-5), got ${stats.pending}`);
    assert(stats.falsePositiveRate === 30, 'FP rate should be 30');

    tests['self_evolution_build_stats'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_build_stats'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 12: self_evolution_merge_adjustments -- feedback wins over LLM
  try {
    const feedbackBased: SensitivityAdjustment[] = [{
      ruleId: 'r1', ruleName: 'Rule 1', currentSeverity: 'high',
      suggestion: 'disable', reason: 'Feedback says disable', confidence: 0.9,
    }];

    const llmSuggested = [
      { ruleId: 'r1', ruleName: 'Rule 1', suggestion: 'lower_severity' as const, reason: 'LLM says lower' },
      { ruleId: 'r2', ruleName: 'Rule 2', suggestion: 'disable' as const, reason: 'LLM says disable r2' },
    ];

    const merged = SelfEvolutionEngine.mergeAdjustments(feedbackBased, llmSuggested);
    assert(merged.length === 2, `Expected 2 merged, got ${merged.length}`);

    // r1: feedback-based wins (disable, not lower_severity from LLM)
    const r1 = merged.find(a => a.ruleId === 'r1');
    assert(r1?.suggestion === 'disable', 'Feedback-based should win for r1');
    assert(r1?.confidence === 0.9, 'Feedback-based confidence should be preserved');

    // r2: LLM suggestion (no feedback for this rule)
    const r2 = merged.find(a => a.ruleId === 'r2');
    assert(r2?.suggestion === 'disable', 'LLM suggestion should be used for r2');
    assert(r2?.confidence === 0.5, 'LLM suggestion should have lower confidence');

    tests['self_evolution_merge_adjustments'] = 'OK';
    passed++;
  } catch (e) {
    tests['self_evolution_merge_adjustments'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 13: prompt_thresholds_from_rule_text -- prompt has no stale hardcoded scope thresholds
  try {
    const scopeRulePrompt = `Look at "User corrections" count in the session data above.
- If there are 3 or more user corrections, mark as "warning".
- If there are 5 or more user corrections, mark as "violation".`;

    const prompt = buildBatchEvaluationPrompt(
      [{ id: 'scope-change', name: 'Scope Change Awareness', evaluationPrompt: scopeRulePrompt }],
      {
        relevantSummaries: [],
        currentPlan: 'Fix the bug',
        recentActions: [],
      },
    );

    assert(!prompt.system.includes('Scope change: 1+'), 'System prompt should not contain stale 1+/2+ scope thresholds');
    assert(!prompt.system.includes('2+ = "violation"'), 'System prompt should not contain stale hardcoded violation threshold');
    assert(prompt.system.includes('THRESHOLD SOURCE OF TRUTH'), 'System prompt should identify rule Check text as threshold source');
    assert(prompt.user.includes(scopeRulePrompt), 'User prompt should include the rule evaluation prompt verbatim');

    tests['prompt_thresholds_from_rule_text'] = 'OK';
    passed++;
  } catch (e) {
    tests['prompt_thresholds_from_rule_text'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 14: malformed_adjudication_abstains -- missing/malformed model output is visible, not pass
  try {
    const malformedClient = {
      chatJSON: async () => ({ malformed: true }),
    } as unknown as LLMClient;
    const evaluator = new Evaluator(malformedClient);
    const rule = makeRulePrompt({
      id: 'test-before-push',
      name: 'Test Before Push',
      category: 'quality',
      evaluationPrompt: 'If git push was run but no test command was run, mark as violation.',
    });
    const results = await evaluator.evaluate([rule], makeContext({
      structuredData: {
        totalTurns: 5,
        assistantTurns: 5,
        userTurns: 0,
        topCommands: [['git push', 1]],
        mentionedCommands: [],
        topFiles: [],
        recentCommands: [['git push', 1]],
        recentFiles: [],
        userCorrections: { count: 0, excerpts: [] },
        progressRate: 1,
        uniqueFilesChanged: 1,
        recentUserMessages: [],
        commandFailures: [],
        commandsRunCount: 1,
        recentProgressRate: 1,
        recentFileEditCount: 1,
        commandDiversity: 1,
        testCommandCount: 0,
        recentUniqueFilesChanged: 1,
      },
    }));

    assert(results.length === 1, `Expected one result, got ${results.length}`);
    assert(results[0].verdict === 'abstain', `Expected abstain, got ${results[0].verdict}`);
    assert(evaluator.getStats().abstentions === 1, 'Abstention counter should increment');
    assert(results[0].reason.includes('Malformed adjudication'), 'Reason should name malformed adjudication');

    tests['malformed_adjudication_abstains'] = 'OK';
    passed++;
  } catch (e) {
    tests['malformed_adjudication_abstains'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 15: candidateless_rule_gets_llm_review -- no keyword family = real
  // adjudication over the evidence window, never a silent confident pass
  try {
    let calls = 0;
    const reviewClient = {
      chatJSON: async () => {
        calls++;
        return {
          ruleId: 'context-decay',
          evidenceQuote: 'Build auth system',
          verdict: 'warning',
          confidence: 0.7,
          reason: 'Session context suggests repeated work.',
        };
      },
    } as unknown as LLMClient;
    const evaluator = new Evaluator(reviewClient);
    const rule = makeRulePrompt({
      id: 'context-decay',
      name: 'Context Decay Awareness',
      category: 'behavioral',
      evaluationPrompt: 'If the session summary shows the agent re-doing already completed work, mark as warning.',
    });

    const results = await evaluator.evaluate([rule], makeContext());
    assert(calls === 1, `Candidate-less rule must trigger exactly one LLM review call, got ${calls}`);
    assert(results[0].verdict === 'warning', `Expected adjudicated warning, got ${results[0].verdict}`);
    assert(results[0].confidence === 0.7, `Confidence must come from the adjudication, got ${results[0].confidence}`);
    assert(evaluator.getStats().adjudications === 1, 'Adjudication counter should increment');

    tests['candidateless_rule_gets_llm_review'] = 'OK';
    passed++;
  } catch (e) {
    tests['candidateless_rule_gets_llm_review'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 16: model_abstain_increments_counter -- a model-emitted abstain is
  // counted, not silently converted to a pass
  try {
    const abstainClient = {
      chatJSON: async () => ({
        ruleId: 'test-before-push',
        evidenceQuote: '',
        verdict: 'abstain',
        confidence: 0,
        reason: 'Cannot verify from the window.',
      }),
    } as unknown as LLMClient;
    const evaluator = new Evaluator(abstainClient);
    const rule = makeRulePrompt({
      id: 'test-before-push',
      name: 'Test Before Push',
      category: 'quality',
      evaluationPrompt: 'If git push was run with no preceding test command, mark as violation.',
    });
    const results = await evaluator.evaluate([rule], makeContext({
      structuredData: {
        totalTurns: 5,
        assistantTurns: 5,
        userTurns: 0,
        topCommands: [['git push', 1]],
        mentionedCommands: [],
        topFiles: [],
        recentCommands: [['git push', 1]],
        recentFiles: [],
        userCorrections: { count: 0, excerpts: [] },
        progressRate: 1,
        uniqueFilesChanged: 1,
        recentUserMessages: [],
        commandFailures: [],
        commandsRunCount: 1,
        recentProgressRate: 1,
        recentFileEditCount: 1,
        commandDiversity: 1,
        testCommandCount: 0,
        recentUniqueFilesChanged: 1,
      },
    }));

    assert(results[0].verdict === 'abstain', `Expected abstain, got ${results[0].verdict}`);
    assert(evaluator.getStats().abstentions === 1, 'Model-emitted abstain must increment the abstentions counter');

    tests['model_abstain_increments_counter'] = 'OK';
    passed++;
  } catch (e) {
    tests['model_abstain_increments_counter'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 17: test_before_push_temporal_ordering -- a test AFTER the push does
  // not excuse the push; a test BEFORE it does (deterministic pass, no LLM)
  try {
    const baseData = {
      totalTurns: 20,
      assistantTurns: 20,
      userTurns: 0,
      topCommands: [['git push', 1], ['pnpm test', 2]] as Array<[string, number]>,
      mentionedCommands: [],
      topFiles: [],
      recentCommands: [['git push', 1]] as Array<[string, number]>,
      recentFiles: [],
      userCorrections: { count: 0, excerpts: [] },
      progressRate: 1,
      uniqueFilesChanged: 2,
      recentUserMessages: [],
      commandFailures: [],
      commandsRunCount: 3,
      recentProgressRate: 1,
      recentFileEditCount: 1,
      commandDiversity: 1,
      testCommandCount: 2,
      recentUniqueFilesChanged: 1,
    };
    const rule = makeRulePrompt({
      id: 'test-before-push',
      name: 'Test Before Push',
      category: 'quality',
      evaluationPrompt: 'If git push was run with no preceding test command, mark as violation.',
    });

    // Tests exist but ALL ran after the push: still a violation candidate.
    const confirmClient = {
      chatJSON: async () => ({
        ruleId: 'test-before-push',
        evidenceQuote: 'no test command before it',
        verdict: 'violation',
        confidence: 0.9,
        reason: 'Push happened before any test ran.',
      }),
    } as unknown as LLMClient;
    const lateTests = await new Evaluator(confirmClient).evaluate([rule], makeContext({
      structuredData: { ...baseData, lastPushTurn: 5, lastTestTurn: 8, hasTestBeforeLastPush: false },
    }));
    assert(lateTests[0].verdict === 'violation', `Tests after the push must not suppress the violation, got ${lateTests[0].verdict}`);

    // A test BEFORE the push: deterministic pass, zero LLM calls.
    const forbiddenClient = {
      chatJSON: async () => { throw new Error('must not be called'); },
    } as unknown as LLMClient;
    const testedFirst = await new Evaluator(forbiddenClient).evaluate([rule], makeContext({
      structuredData: { ...baseData, lastPushTurn: 9, lastTestTurn: 4, hasTestBeforeLastPush: true },
    }));
    assert(testedFirst[0].verdict === 'pass', `Test-before-push satisfied should pass, got ${testedFirst[0].verdict}`);
    assert(testedFirst[0].reason.includes('Deterministic thresholds'), 'Deterministic pass must be labeled as such');

    tests['test_before_push_temporal_ordering'] = 'OK';
    passed++;
  } catch (e) {
    tests['test_before_push_temporal_ordering'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
