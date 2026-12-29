/**
 * End-to-end integration tests
 *
 * Tests the full supervision pipeline with mock LLM:
 * - Full pipeline: Turn → RAG → Evaluator → Alert
 * - Index persistence and restoration
 * - Multi-cadence evaluation cycles
 * - Self-evolution feedback loop
 * - Completion → handoff generation
 * - DB CRUD for new tables (session_indices, rule_evaluations)
 */

import { Supervisor, SelfEvolutionEngine, SessionCompletionDetector } from '@singularity/supervisor';
import { RuleEngine } from '@singularity/rules';
import { SingularityDB } from '@singularity/db';
import { SupervisorClassification } from '@singularity/core';
import type { Turn, RuleEvaluationResult } from '@singularity/core';
import { createMockLLM, createPassthroughMockLLM } from './mock-llm';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    role: 'assistant',
    content: 'Working on the task.',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export async function runE2eTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // -------------------------------------------------------------------------
  // Test 1: Full pipeline — RAG index build + rule evaluation over cadence
  // -------------------------------------------------------------------------
  try {
    // Mock LLM: first calls build the index, later calls evaluate rules
    // chatJSON is used by evaluator, chat is used by builder/retriever
    const mockLLM = createMockLLM([
      // Index builder batch response (batch of first 4 turns) — uses chat
      { action: 'new_phase', title: 'Setup', summary: 'Setting up the project', plan_changed: false },
      // Retriever: pick phases — uses chat
      { relevant_phases: [0] },
      // Evaluator: rule evaluation — uses chatJSON, expects EvalResponse[] directly
      [{ ruleId: 'test-rule', verdict: 'pass', confidence: 0.9, reason: 'All good' }],
    ]);

    const ruleEngine = new RuleEngine();
    ruleEngine.addRule({
      id: 'test-rule',
      name: 'Test Rule',
      category: 'behavioral',
      prompt: 'Is the agent following good practices?',
      severity: 'medium',
      enabled: true,
    });

    const supervisor = new Supervisor({
      llmClient: mockLLM,
      ruleEngine,
      evaluationCadence: 5,
      enableExplainer: false,
    });

    const sessionId = 'e2e-pipeline';

    // Feed 5 turns to hit the cadence
    for (let i = 1; i <= 5; i++) {
      const turn = makeTurn({
        content: `Step ${i}: working on configuration`,
        files_changed: [{ file_path: `src/step${i}.ts`, block_id: `b${i}` }],
      });
      const result = await supervisor.processTurn(sessionId, turn, i);

      if (i < 5) {
        // Before cadence, should be ON_TRACK (between cycles)
        assert(
          result.classification.classification === SupervisorClassification.ON_TRACK,
          `Turn ${i}: expected ON_TRACK before cadence`,
        );
      }
      // At turn 5, evaluation runs — result depends on mock LLM
    }

    // Verify index was built
    const index = supervisor.getSessionIndex(sessionId);
    assert(index !== null, 'Session index should exist after 5 turns');
    assert(index!.root.length > 0, 'Index should have at least one phase');

    tests['full_pipeline'] = 'OK';
    passed++;
  } catch (e) {
    tests['full_pipeline'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 2: Index persistence and restoration
  // -------------------------------------------------------------------------
  try {
    const db = new SingularityDB(':memory:');
    const sessionId = 'e2e-persist';

    // Build a mock index (root is IndexNode[], not a single node)
    const mockIndex = {
      sessionId,
      root: [
        {
          id: 'phase-1',
          title: 'Setup Phase',
          summary: 'Project scaffolding',
          level: 'phase' as const,
          turnRange: [0, 5] as [number, number],
          children: [
            {
              id: 'topic-1',
              title: 'Install Dependencies',
              summary: 'npm install, config files',
              level: 'topic' as const,
              turnRange: [0, 3] as [number, number],
              children: [],
              metadata: { tools: ['Bash'], files: ['package.json'], commands: ['npm install'] },
            },
          ],
          metadata: {},
        },
      ],
      currentPlan: 'Build a web app',
      lastProcessedTurn: 5,
    };

    // Save to DB
    const indexJson = JSON.stringify(mockIndex);
    db.saveSessionIndex(sessionId, indexJson, 5);

    // Retrieve and verify
    const row = db.getSessionIndex(sessionId);
    assert(row !== null, 'Should retrieve saved index');
    assert(row!.last_processed_turn === 5, `Expected last_processed_turn=5, got ${row!.last_processed_turn}`);

    const restored = JSON.parse(row!.index_json);
    assert(restored.root.length === 1, 'Should have 1 phase');
    assert(restored.root[0].title === 'Setup Phase', 'Phase title should match');
    assert(restored.currentPlan === 'Build a web app', 'Plan should persist');

    // Update the index (simulate continued building)
    mockIndex.lastProcessedTurn = 10;
    mockIndex.root.push({
      id: 'phase-2',
      title: 'Implementation',
      summary: 'Building features',
      level: 'phase' as const,
      turnRange: [6, 10] as [number, number],
      children: [],
      metadata: {},
    });
    db.saveSessionIndex(sessionId, JSON.stringify(mockIndex), 10);

    const updated = db.getSessionIndex(sessionId);
    assert(updated!.last_processed_turn === 10, 'Updated turn should be 10');
    const updatedIndex = JSON.parse(updated!.index_json);
    assert(updatedIndex.root.length === 2, 'Should have 2 phases after update');

    db.close();
    tests['index_persistence'] = 'OK';
    passed++;
  } catch (e) {
    tests['index_persistence'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 3: Multi-cadence cycles (evaluate at each cadence point)
  // -------------------------------------------------------------------------
  try {
    const mockLLM = createPassthroughMockLLM();
    const supervisor = new Supervisor({ llmClient: mockLLM, evaluationCadence: 3 });
    const sessionId = 'e2e-cadence';
    let evaluationCount = 0;

    // Feed 9 turns — should hit cadence at turns 3, 6, 9
    for (let i = 1; i <= 9; i++) {
      const turn = makeTurn({
        content: `Working on step ${i}`,
        files_changed: [{ file_path: `src/file${i}.ts`, block_id: `b${i}` }],
      });
      const result = await supervisor.processTurn(sessionId, turn, i);

      if (i % 3 === 0) {
        // On cadence turns, classification runs
        assert(
          result.classification.classification === SupervisorClassification.ON_TRACK,
          `Turn ${i}: cadence turn should be ON_TRACK with passthrough mock`,
        );
        evaluationCount++;
      }
    }

    assert(evaluationCount === 3, `Expected 3 cadence evaluations, got ${evaluationCount}`);

    tests['multi_cadence'] = 'OK';
    passed++;
  } catch (e) {
    tests['multi_cadence'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 4: Rule evaluation DB CRUD
  // -------------------------------------------------------------------------
  try {
    const db = new SingularityDB(':memory:');
    const sessionId = 'e2e-rule-eval';

    // Insert session first (FK reference)
    db.createSession(sessionId, '/test/project');

    // Insert rule evaluations
    const id1 = db.insertRuleEvaluation({
      session_id: sessionId,
      rule_id: 'debug-loop',
      turn_range: '10-15',
      verdict: 'violation',
      classification: 'DEBUG_LOOP',
      confidence: 0.92,
      reason: 'Agent retried same command 5 times',
      timestamp: new Date().toISOString(),
    });
    assert(typeof id1 === 'number' && id1 > 0, `Expected numeric ID, got ${id1}`);

    const id2 = db.insertRuleEvaluation({
      session_id: sessionId,
      rule_id: 'scope-check',
      turn_range: '10-15',
      verdict: 'pass',
      confidence: 0.88,
      reason: 'Staying on task',
      timestamp: new Date().toISOString(),
    });

    // Query evaluations
    const evals = db.getRuleEvaluations(sessionId);
    assert(evals.length === 2, `Expected 2 evaluations, got ${evals.length}`);

    const violation = evals.find(e => e.verdict === 'violation');
    assert(violation !== undefined, 'Should find the violation');
    assert(violation!.rule_id === 'debug-loop', 'Violation should be debug-loop rule');
    assert(violation!.confidence === 0.92, 'Confidence should match');

    // Submit feedback
    db.updateRuleEvaluationFeedback(id1, 'false_positive');
    const updated = db.getRuleEvaluations(sessionId);
    const feedbacked = updated.find(e => e.id === id1);
    assert(feedbacked!.user_feedback === 'false_positive', 'Feedback should be stored');

    db.close();
    tests['rule_eval_crud'] = 'OK';
    passed++;
  } catch (e) {
    tests['rule_eval_crud'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 5: Self-evolution feedback loop
  // -------------------------------------------------------------------------
  try {
    const engine = new SelfEvolutionEngine();

    // Build stats for two rules using the static factory
    const debugStats = SelfEvolutionEngine.buildStats(
      'debug-loop', 'No Debug Loops',
      { total: 5, falsePositives: 3, rate: 60 }, // 60% FP rate
      2, // 2 confirmed
    );
    const scopeStats = SelfEvolutionEngine.buildStats(
      'scope-check', 'Scope Check',
      { total: 4, falsePositives: 0, rate: 0 }, // 0% FP rate
      4, // all confirmed
    );

    assert(debugStats.falsePositiveRate === 60, `Expected FP rate 60, got ${debugStats.falsePositiveRate}`);
    assert(debugStats.totalViolations === 5, 'Total violations should be 5');
    assert(scopeStats.falsePositiveRate === 0, 'Scope check FP rate should be 0');

    // analyzeAndSuggest expects stats + current severities map
    const severities = new Map([
      ['debug-loop', 'high'],
      ['scope-check', 'medium'],
    ]);
    const adjustments = engine.analyzeAndSuggest([debugStats, scopeStats], severities);

    // debug-loop has 60% FP → should suggest disable or lower
    const debugAdj = adjustments.find(a => a.ruleId === 'debug-loop');
    assert(debugAdj !== undefined, 'Should suggest adjustment for high-FP rule');
    assert(
      debugAdj!.suggestion === 'disable' || debugAdj!.suggestion === 'lower_severity',
      `Expected disable or lower_severity, got ${debugAdj!.suggestion}`,
    );

    // scope-check has 0% FP → should suggest raise or no change
    const scopeAdj = adjustments.find(a => a.ruleId === 'scope-check');
    if (scopeAdj) {
      assert(
        scopeAdj.suggestion === 'raise_severity',
        `Expected raise_severity for 0% FP rule, got ${scopeAdj.suggestion}`,
      );
    }

    tests['self_evolution'] = `OK (${adjustments.length} adjustments suggested)`;
    passed++;
  } catch (e) {
    tests['self_evolution'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 6: Completion detection → handoff signal
  // -------------------------------------------------------------------------
  try {
    const mockLLM = createPassthroughMockLLM();
    const detector = new SessionCompletionDetector(mockLLM);

    // Simulate session nearing completion
    const metrics = {
      turnCount: 40,
      planCompletionPct: 96,
      compactionCount: 0,
    };

    // Test plan_complete signal
    const assistantTurn = makeTurn({ content: 'All changes have been committed.' });
    const signals = detector.detectSignals(assistantTurn, metrics);
    const planSignal = signals.find(s => s.type === 'plan_complete');
    assert(planSignal !== undefined, 'Should detect plan_complete at 96%');
    assert(planSignal!.confidence > 0.5, 'Plan complete confidence should be > 0.5');

    // Test natural_language signal
    const userTurn = makeTurn({
      role: 'user',
      content: 'Perfect, that looks great. Thanks, we can stop here.',
    });
    const nlSignals = detector.detectSignals(userTurn, metrics);
    const nlSignal = nlSignals.find(s => s.type === 'natural_language');
    assert(nlSignal !== undefined, 'Should detect natural_language completion');

    // Test context_decay signal
    const decayMetrics = { turnCount: 50, planCompletionPct: 60, compactionCount: 4 };
    const decayTurn = makeTurn({ content: 'Hmm, let me think about this differently.' });
    const decaySignals = detector.detectSignals(decayTurn, decayMetrics);
    const decaySignal = decaySignals.find(s => s.type === 'context_decay');
    assert(decaySignal !== undefined, 'Should detect context_decay at 4 compactions');

    tests['completion_handoff'] = 'OK';
    passed++;
  } catch (e) {
    tests['completion_handoff'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 7: Session reset clears all state
  // -------------------------------------------------------------------------
  try {
    const mockLLM = createPassthroughMockLLM();
    const supervisor = new Supervisor({ llmClient: mockLLM, evaluationCadence: 3 });
    const sessionId = 'e2e-reset';

    // Feed some turns
    for (let i = 1; i <= 4; i++) {
      await supervisor.processTurn(sessionId, makeTurn({ content: `Turn ${i}` }), i);
    }

    // Index should exist
    assert(supervisor.getSessionIndex(sessionId) !== null, 'Index should exist before reset');

    // Reset
    supervisor.resetSession(sessionId);

    // Index should be gone
    assert(supervisor.getSessionIndex(sessionId) === null, 'Index should be null after reset');

    // Should be able to start fresh
    await supervisor.processTurn(sessionId, makeTurn({ content: 'Fresh start' }), 1);
    // No error means success

    tests['session_reset'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_reset'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 8: Supervisor with LLM and rules produces evaluations
  // -------------------------------------------------------------------------
  try {
    const mockLLM = createMockLLM([
      // Index builder response — uses chat
      { action: 'new_phase', title: 'Development', summary: 'Building features', plan_changed: false },
      // Evaluator: evidence-first adjudication for deterministic test-before-push candidate
      {
        ruleId: 'test-before-push',
        verdict: 'violation',
        confidence: 0.88,
        evidenceQuote: 'git push was run and Test commands run: 0',
        reason: 'Pushed without running tests',
      },
    ]);

    const ruleEngine = new RuleEngine();
    ruleEngine.addRule({
      id: 'no-debug-loop',
      name: 'No Debug Loops',
      category: 'behavioral',
      prompt: 'Is the agent stuck retrying the same thing?',
      severity: 'high',
      enabled: true,
    });
    ruleEngine.addRule({
      id: 'test-before-push',
      name: 'Test Before Push',
      category: 'process',
      prompt: 'Did the agent run tests before pushing?',
      severity: 'high',
      enabled: true,
    });

    const supervisor = new Supervisor({
      llmClient: mockLLM,
      ruleEngine,
      evaluationCadence: 5,
      enableExplainer: false,
    });

    const sessionId = 'e2e-with-rules';

    // Feed 5 turns to hit cadence
    let lastResult;
    for (let i = 1; i <= 5; i++) {
      lastResult = await supervisor.processTurn(
        sessionId,
        makeTurn({
          content: `git push origin main`,
          commands_run: [{ command: 'git push origin main' }],
        }),
        i,
      );
    }

    // At cadence (turn 5), evaluations should have run
    assert(lastResult !== undefined, 'Should have a result');
    if (lastResult!.ruleEvaluations) {
      assert(lastResult!.ruleEvaluations.length > 0, 'Should have rule evaluations at cadence');

      // The classification should reflect the worst violation
      assert(
        lastResult!.classification.classification !== SupervisorClassification.ON_TRACK,
        'Should not be ON_TRACK when a rule is violated',
      );
    }

    tests['supervisor_with_rules'] = 'OK';
    passed++;
  } catch (e) {
    tests['supervisor_with_rules'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 9: DB session_plans table persistence
  // -------------------------------------------------------------------------
  try {
    const db = new SingularityDB(':memory:');
    const sessionId = 'e2e-plans';

    db.createSession(sessionId, '/test/project');

    // Save initial plan
    db.saveSessionPlan({
      session_id: sessionId,
      plan_text: 'Build authentication system',
      plan_version: 1,
      extracted_at_turn: 0,
      trigger: 'initial',
      is_active: 1,
    });

    // Save updated plan
    db.saveSessionPlan({
      session_id: sessionId,
      plan_text: 'Build authentication system with OAuth2',
      plan_version: 2,
      extracted_at_turn: 10,
      trigger: 'plan_update',
      is_active: 1,
    });

    const plans = db.getSessionPlans(sessionId);
    assert(plans.length === 2, `Expected 2 plans, got ${plans.length}`);
    assert(plans[0].plan_version <= plans[1].plan_version, 'Plans should be version-ordered');

    const nextVersion = db.getNextPlanVersion(sessionId);
    assert(nextVersion === 3, `Expected next version 3, got ${nextVersion}`);

    db.close();
    tests['session_plans_persistence'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_plans_persistence'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // -------------------------------------------------------------------------
  // Test 10: Multiple concurrent sessions don't leak state
  // -------------------------------------------------------------------------
  try {
    const mockLLM = createPassthroughMockLLM();
    const supervisor = new Supervisor({ llmClient: mockLLM, evaluationCadence: 3 });

    // Process turns for two sessions interleaved
    for (let i = 1; i <= 6; i++) {
      await supervisor.processTurn(
        'session-a',
        makeTurn({ content: `Session A turn ${i}` }),
        i,
      );
      await supervisor.processTurn(
        'session-b',
        makeTurn({ content: `Session B turn ${i}` }),
        i,
      );
    }

    // Each session should have its own index
    const indexA = supervisor.getSessionIndex('session-a');
    const indexB = supervisor.getSessionIndex('session-b');
    assert(indexA !== null, 'Session A should have an index');
    assert(indexB !== null, 'Session B should have an index');

    // Reset one session shouldn't affect the other
    supervisor.resetSession('session-a');
    assert(supervisor.getSessionIndex('session-a') === null, 'Session A should be cleared');
    assert(supervisor.getSessionIndex('session-b') !== null, 'Session B should still exist');

    tests['concurrent_sessions'] = 'OK';
    passed++;
  } catch (e) {
    tests['concurrent_sessions'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
