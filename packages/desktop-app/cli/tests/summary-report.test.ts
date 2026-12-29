/**
 * SummaryEngine + ReportGenerator Test Suite
 *
 * Tests fallback paths for session summary generation
 * and narrative report generation (LLM error → fallback report).
 */

import {
  SummaryEngine,
  ReportGenerator,
  SessionReviewGenerator,
  buildDeterministicSessionReview,
  buildSessionReviewPrompt,
  validateSessionReviewResponse,
} from '@singularity/supervisor';
import type {
  Turn,
  SummaryEntry,
  RetrievedContext,
  SessionReviewEvidenceBundle,
} from '@singularity/core';
import type { LLMClient } from '@singularity/llm';

/** Creates a mock LLM that always errors — forces fallback report generation. */
function createFailingMockLLM(): LLMClient {
  return {
    chat: async () => { throw new Error('Mock LLM error'); },
    chatJSON: async () => { throw new Error('Mock LLM error'); },
    isHealthy: async () => false,
  } as unknown as LLMClient;
}

function createReviewMockLLM(response: unknown, counter: { calls: number }): LLMClient {
  return {
    chat: async () => { throw new Error('chat should not be used for session review'); },
    chatJSON: async () => {
      counter.calls++;
      return response;
    },
    isHealthy: async () => true,
  } as unknown as LLMClient;
}

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    role: 'assistant',
    content: 'Working.',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export async function runSummaryReportTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: summary_engine_interval -- addTurn returns true at interval
  try {
    const engine = new SummaryEngine(); // no LLM
    let triggered = false;

    for (let i = 0; i < 15; i++) {
      const ready = engine.addTurn(makeTurn(), i);
      if (ready) triggered = true;
    }

    assert(triggered, 'Should trigger summary generation at or after 10 turns');

    tests['summary_engine_interval'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_interval'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: summary_engine_routine_commands_filtered -- routine commands don't produce summaries
  try {
    const engine = new SummaryEngine();

    for (let i = 0; i < 12; i++) {
      engine.addTurn(makeTurn({
        commands_run: [{ command: 'git add .' }, { command: 'git commit -m "fix"' }],
      }), i);
    }

    const summaries = await engine.generateSummary('test-session');
    // Only routine commands (git add, git commit) = no notable items = empty result
    assert(summaries.length === 0, `Expected 0 summaries for routine commands, got ${summaries.length}`);

    tests['summary_engine_routine_commands_filtered'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_routine_commands_filtered'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: summary_engine_notable_commands -- docker, deploy etc produce summaries
  try {
    const engine = new SummaryEngine();

    for (let i = 0; i < 4; i++) {
      engine.addTurn(makeTurn({
        commands_run: [{ command: `docker-compose up -d service-${i}` }],
        files_changed: [{ file_path: `deploy/config-${i}.yaml`, block_id: `d-${i}` }],
      }), i);
    }

    const summaries = await engine.generateSummary('test-session');
    assert(summaries.length > 0, 'Should produce summaries for notable commands');
    assert(summaries[0].category === 'command', `Expected command category, got ${summaries[0].category}`);
    assert(summaries[0].content.includes('docker-compose'), 'Should mention docker-compose');
    assert(summaries[0].sessionId === 'test-session', 'Session ID should match');
    assert(summaries[0].turnRange[0] === 0, 'Turn range start should be 0');
    assert(summaries[0].turnRange[1] === 3, 'Turn range end should be 3');

    tests['summary_engine_notable_commands'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_notable_commands'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: summary_engine_many_files -- 6+ file changes produce architecture summary
  try {
    const engine = new SummaryEngine();

    for (let i = 0; i < 4; i++) {
      engine.addTurn(makeTurn({
        files_changed: [
          { file_path: `src/api/route-${i * 2}.ts`, block_id: `f-${i * 2}` },
          { file_path: `src/api/route-${i * 2 + 1}.ts`, block_id: `f-${i * 2 + 1}` },
        ],
        commands_run: [{ command: `terraform apply -auto-approve` }],
      }), i);
    }

    const summaries = await engine.generateSummary('test-session');
    assert(summaries.length >= 1, 'Should produce at least 1 summary');

    // Should have both command and architecture entries
    const cmdEntry = summaries.find(s => s.category === 'command');
    const archEntry = summaries.find(s => s.category === 'architecture');

    assert(cmdEntry !== undefined, 'Should have command summary for terraform');
    assert(archEntry !== undefined, 'Should have architecture summary for 8 files');

    tests['summary_engine_many_files'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_many_files'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: summary_engine_set_phase -- phase name flows to entries
  try {
    const engine = new SummaryEngine();
    engine.setPhase('Implementation');

    for (let i = 0; i < 4; i++) {
      engine.addTurn(makeTurn({
        commands_run: [{ command: 'kubectl apply -f deploy.yaml' }],
      }), i);
    }

    const summaries = await engine.generateSummary('phase-test');
    assert(summaries.length > 0, 'Should produce summaries');
    assert(summaries[0].phase === 'Implementation', `Expected phase 'Implementation', got '${summaries[0].phase}'`);

    tests['summary_engine_set_phase'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_set_phase'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: summary_engine_empty_buffer -- no turns = no summaries
  try {
    const engine = new SummaryEngine();
    const summaries = await engine.generateSummary('empty-session');
    assert(summaries.length === 0, 'Empty buffer should return no summaries');

    tests['summary_engine_empty_buffer'] = 'OK';
    passed++;
  } catch (e) {
    tests['summary_engine_empty_buffer'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: report_generator_fallback -- produces markdown report when LLM fails
  try {
    const generator = new ReportGenerator(createFailingMockLLM());

    const context: RetrievedContext = {
      relevantSummaries: [
        'Setup phase: scaffolded project',
        'Implemented JWT auth middleware',
        'Added test coverage',
      ],
      currentPlan: 'Build auth system',
      recentActions: ['Edited auth.ts', 'Ran npm test'],
      turnRange: [0, 30],
    };

    const report = await generator.generate(
      'test-session',
      context,
      { totalTurns: 30, debugLoops: 2, alertCount: 3, filesModified: 15, commandsRun: 25 },
    );

    assert(report.markdown.length > 0, 'Report markdown should not be empty');
    assert(report.markdown.includes('Session Summary'), 'Report should include Session Summary');
    assert(report.markdown.includes('30'), 'Report should mention turn count');
    assert(report.markdown.includes('15'), 'Report should mention files modified');
    assert(report.markdown.includes('Challenges'), 'Report should include Challenges section (debug loops > 0)');
    assert(report.markdown.includes('Activity Overview'), 'Report should include Activity Overview');
    assert(report.handoffPrompt.length > 0, 'Handoff prompt should not be empty');
    assert(report.handoffPrompt.includes('Build auth system'), 'Handoff should reference the plan');
    assert(Array.isArray(report.ruleAdjustments), 'Rule adjustments should be an array');

    tests['report_generator_fallback'] = 'OK';
    passed++;
  } catch (e) {
    tests['report_generator_fallback'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: report_generator_no_debug_loops -- clean session report
  try {
    const generator = new ReportGenerator(createFailingMockLLM());

    const context: RetrievedContext = {
      relevantSummaries: ['Built the feature'],
      recentActions: ['Done'],
      turnRange: [0, 10],
    };

    const report = await generator.generate(
      'clean-session',
      context,
      { totalTurns: 10, debugLoops: 0, alertCount: 0, filesModified: 5, commandsRun: 8 },
    );

    assert(!report.markdown.includes('Challenges'), 'Clean session should not have Challenges section');
    assert(report.handoffPrompt.length > 0, 'Handoff should still be generated');

    tests['report_generator_no_debug_loops'] = 'OK';
    passed++;
  } catch (e) {
    tests['report_generator_no_debug_loops'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 9: report_generator_no_plan -- handoff without plan
  try {
    const generator = new ReportGenerator(createFailingMockLLM());

    const context: RetrievedContext = {
      relevantSummaries: [],
      recentActions: [],
      turnRange: [0, 5],
    };

    const report = await generator.generate(
      'no-plan',
      context,
      { totalTurns: 5, debugLoops: 0, alertCount: 0, filesModified: 2, commandsRun: 3 },
    );

    assert(report.handoffPrompt.includes('Continue from where'), 'No-plan handoff should be generic');

    tests['report_generator_no_plan'] = 'OK';
    passed++;
  } catch (e) {
    tests['report_generator_no_plan'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 10: session_review_clean_verified_success -- one grounded model call
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-clean',
      sourceTurnCount: 42,
      goal: 'Add and verify authentication middleware',
      currentPlan: 'Implement middleware, then run the test suite.',
      planSteps: [
        { id: 'implement', title: 'Implement middleware' },
        { id: 'verify', title: 'Verify behavior' },
      ],
      evidence: [
        { id: 'ask-1', kind: 'user_ask', text: 'Add and verify authentication middleware.', turnNumber: 1 },
        { id: 'change-1', kind: 'file_change', text: 'Edited auth-middleware.ts.', turnNumber: 20, planStepIds: ['implement'] },
        { id: 'step-1', kind: 'plan_step', text: 'Middleware implementation completed.', outcome: 'success', turnNumber: 24, planStepIds: ['implement'] },
        { id: 'claim-1', kind: 'completion_claim', text: 'Authentication middleware is complete.', outcome: 'success', turnNumber: 39 },
        { id: 'verify-1', kind: 'verification', label: 'pnpm test passed', text: 'pnpm test completed with exit code 0.', outcome: 'success', turnNumber: 40, planStepIds: ['verify'] },
      ],
    };
    const counter = { calls: 0 };
    const generator = new SessionReviewGenerator(createReviewMockLLM({
      overview: { outcome: 'completed', confidence: 0.94 },
      findings: [{
        id: 'verified-completion',
        category: 'success',
        title: 'Implementation verified',
        detail: 'The completion claim is supported by a passing test run.',
        severity: 'info',
        confidence: 0.96,
        evidenceIds: ['claim-1', 'verify-1'],
        planStepIds: ['implement', 'verify'],
      }],
      plan: { steps: [
        { id: 'implement', status: 'done', evidenceIds: ['step-1'] },
        { id: 'verify', status: 'done', evidenceIds: ['verify-1'] },
      ] },
      nextActions: ['Close the completed session.'],
      handoffPrompt: 'The work is verified; no continuation is required.',
      limitations: [],
    }, counter), { model: 'qwen3:8b' });

    const review = await generator.generate(bundle);
    assert(counter.calls === 1, `Expected one chatJSON call, got ${counter.calls}`);
    assert(review.schemaVersion === 2, 'Review schema version should be 2');
    assert(review.status === 'ready', 'Grounded model review should be ready');
    assert(review.overview.outcome === 'completed', 'Verified completion should remain completed');
    assert(review.plan.completionPct === 100, `Expected 100% plan completion, got ${review.plan.completionPct}`);
    assert(review.verification.passed.includes('pnpm test passed'), 'Passing verification should be derived from evidence');
    assert(review.findings[0].evidenceIds.length === 2, 'Grounded finding should retain both evidence IDs');

    tests['session_review_clean_verified_success'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_clean_verified_success'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11: session_review_missing_verification -- degraded fallback is honest
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-unverified',
      sourceTurnCount: 18,
      goal: 'Implement the settings form',
      planSteps: [{ id: 'implement', title: 'Implement settings form' }],
      evidence: [
        { id: 'ask-1', kind: 'user_ask', text: 'Implement and test the settings form.', turnNumber: 1 },
        { id: 'change-1', kind: 'file_change', text: 'Edited SettingsForm.tsx.', turnNumber: 14, planStepIds: ['implement'] },
      ],
    };
    const generator = new SessionReviewGenerator(createFailingMockLLM());
    const review = await generator.generate(bundle);

    assert(review.status === 'degraded', 'Failed model call should return degraded review');
    assert(review.overview.outcome === 'partial', 'Unverified implementation should be partial');
    assert(review.verification.missing.length === 1, 'Missing verification should be explicit');
    assert(review.findings.some(finding => finding.category === 'missed'), 'Missing verification should produce a missed finding');
    assert(review.findings.every(finding => finding.evidenceIds.length > 0), 'Fallback findings must remain evidence-backed');

    tests['session_review_missing_verification'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_missing_verification'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 12: session_review_deviation -- explicit deviation stays grounded
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-deviation',
      sourceTurnCount: 30,
      goal: 'Fix the login regression only',
      planSteps: [{ id: 'login-fix', title: 'Fix login regression' }],
      evidence: [
        { id: 'ask-1', kind: 'user_ask', text: 'Fix the login regression only.', turnNumber: 1 },
        { id: 'dev-1', kind: 'plan_deviation', label: 'Unplanned billing work', text: 'The session switched to unrelated billing-page work.', outcome: 'failure', turnNumber: 22, planStepIds: ['login-fix'] },
      ],
    };
    const review = buildDeterministicSessionReview(bundle);

    assert(review.status === 'degraded', 'Deterministic review should be marked degraded');
    assert(review.plan.status === 'deviated', 'Explicit plan deviation should mark plan deviated');
    const finding = review.findings.find(item => item.category === 'deviation');
    assert(finding?.evidenceIds[0] === 'dev-1', 'Deviation should cite its source evidence');

    tests['session_review_deviation'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_deviation'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 13: session_review_sparse_evidence -- abstain instead of inventing
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-sparse',
      sourceTurnCount: 1,
      evidence: [
        { id: 'ask-1', kind: 'user_ask', text: 'Please investigate the issue.', turnNumber: 1 },
      ],
    };
    const review = buildDeterministicSessionReview(bundle);

    assert(review.overview.outcome === 'unknown', 'Sparse evidence must produce unknown outcome');
    assert(review.overview.confidence <= 0.25, 'Sparse evidence confidence should remain low');
    assert(review.findings.length === 0, 'Sparse evidence should not fabricate findings');
    assert(review.limitations.some(item => item.includes('sparse')), 'Sparse evidence limitation should be visible');

    tests['session_review_sparse_evidence'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_sparse_evidence'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 14: session_review_unsupported_ids -- remove unsupported findings and refs
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-unsupported',
      sourceTurnCount: 12,
      goal: 'Implement two planned steps',
      planSteps: [
        { id: 'step-a', title: 'Step A' },
        { id: 'step-b', title: 'Step B' },
      ],
      evidence: [
        { id: 'real-1', kind: 'file_change', text: 'Edited the planned file.', turnNumber: 8, planStepIds: ['step-a'] },
      ],
    };
    const review = validateSessionReviewResponse({
      overview: { outcome: 'partial', confidence: 0.9 },
      findings: [
        {
          id: 'mixed', category: 'success', title: 'Grounded portion', detail: 'One real change exists.',
          severity: 'info', confidence: 0.8, evidenceIds: ['real-1', 'invented-1'], planStepIds: ['step-a', 'invented-step'],
        },
        {
          id: 'invented', category: 'problem', title: 'Invented issue', detail: 'No source exists.',
          severity: 'critical', confidence: 1, evidenceIds: ['invented-2'],
        },
      ],
      plan: { steps: [
        { id: 'step-a', status: 'partial', evidenceIds: ['real-1', 'invented-3'] },
        { id: 'step-b', status: 'done', evidenceIds: ['invented-4'] },
      ] },
      nextActions: [],
      handoffPrompt: '',
      limitations: [],
    }, bundle);

    assert(review.findings.length === 1, `Expected one grounded finding, got ${review.findings.length}`);
    assert(review.findings[0].evidenceIds.length === 1 && review.findings[0].evidenceIds[0] === 'real-1', 'Unsupported finding evidence IDs should be removed');
    assert(review.findings[0].planStepIds?.length === 1, 'Unsupported plan step IDs should be removed');
    assert(review.plan.steps[0].evidenceIds.length === 1, 'Mixed plan evidence should retain only real ID');
    assert(review.plan.steps[1].status === 'unknown', 'Unsupported-only plan status should downgrade to unknown');
    assert(review.limitations.some(item => item.includes('unsupported evidence')), 'Removed references should be disclosed');

    tests['session_review_unsupported_ids'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_unsupported_ids'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 15: session_review_prompt_budget -- stays inside Qwen's 4K context
  try {
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-budget',
      sourceTurnCount: 500,
      goal: 'Review a large session without overflowing local context.',
      currentPlan: 'P'.repeat(3_000),
      planSteps: Array.from({ length: 30 }, (_, index) => ({ id: `step-${index}`, title: `Plan step ${index}` })),
      evidence: Array.from({ length: 100 }, (_, index) => ({
        id: `evidence-${index}`,
        kind: index % 4 === 0 ? 'verification' as const : index % 4 === 1 ? 'file_change' as const : index % 4 === 2 ? 'user_ask' as const : 'assistant_claim' as const,
        text: `Evidence ${index}: ${'x'.repeat(1_200)}`,
        turnNumber: index,
      })),
    };
    const prompt = buildSessionReviewPrompt(bundle);
    assert(prompt.user.length < 12_000, `Prompt should leave output room inside a 4K-token context, got ${prompt.user.length}`);
    assert(!prompt.user.includes('evidence-0') || prompt.user.match(/"id": "evidence-/g)!.length <= 20, 'Prompt should include at most 20 evidence items');

    tests['session_review_prompt_budget'] = `OK (${prompt.user.length} chars)`;
    passed++;
  } catch (e) {
    tests['session_review_prompt_budget'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 16: session_review_semantic_grounding -- citations must support the claim and plan status
  try {
    const planSteps = Array.from({ length: 5 }, (_, index) => ({
      id: `task-${index + 1}`,
      title: `Completed task ${index + 1}`,
    }));
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-semantic-grounding',
      sourceTurnCount: 325,
      goal: 'Detect desktop regressions with AI',
      planSteps,
      evidence: [
        ...planSteps.map((step, index) => ({
          id: step.id,
          kind: 'plan_step' as const,
          text: `${step.title}\nStatus: completed`,
          label: 'completed',
          turnNumber: 100 + index,
          outcome: 'success' as const,
          planStepIds: [step.id],
        })),
        {
          id: 'alert-background',
          kind: 'alert' as const,
          label: 'Background Work Stalled',
          text: 'Background task state changed and should be surfaced instead of waiting for the user to poll.\nEvidence: status completed.',
          turnNumber: 200,
          outcome: 'failure' as const,
        },
      ],
    };
    const review = validateSessionReviewResponse({
      overview: { outcome: 'partial', confidence: 0.9 },
      findings: [{
        id: 'alert-stalled',
        category: 'deviation',
        title: 'Background Work Stalled',
        detail: 'An alert fired but no user action was taken, possibly due to missing notification handling.',
        severity: 'critical',
        confidence: 0.9,
        evidenceIds: ['alert-background'],
      }],
      plan: { steps: planSteps.map(step => ({
        id: step.id,
        status: 'deviated',
        evidenceIds: [step.id],
      })) },
      nextActions: [],
      handoffPrompt: '',
      limitations: [],
    }, bundle);

    const alertFinding = review.findings.find(finding => finding.id === 'alert-stalled');
    assert(alertFinding?.category === 'problem', 'A generic alert must not become a plan deviation');
    assert(alertFinding?.evidenceIds[0] === 'alert-background', 'Reframed finding should retain its grounded citation');
    assert(!alertFinding?.detail.includes('no user action'), 'Unsupported absence claim should be removed');
    assert(!alertFinding?.detail.includes('possibly due to'), 'Unsupported causal speculation should be removed');
    assert(review.plan.steps.every(step => step.status === 'done'), 'Successful plan-step evidence should override unsupported deviated statuses');
    assert(review.plan.status === 'on_track', `A fully completed plan without plan-deviation evidence should be on track, got ${review.plan.status}`);
    assert(review.plan.completionPct === 100, `Expected 100% plan completion, got ${review.plan.completionPct}`);
    assert(review.limitations.some(item => item.includes('Reframed')), 'Semantic guardrail adjustments should be disclosed');

    const prompt = buildSessionReviewPrompt(bundle);
    assert(prompt.system.includes('Only evidence kind "plan_deviation"'), 'Prompt should state the structured deviation contract');
    assert(prompt.system.includes('Do not infer causes, missing actions'), 'Prompt should prohibit absence and causal inference');

    tests['session_review_semantic_grounding'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_semantic_grounding'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 17: session_review_omitted_plan -- model omission cannot erase deterministic plan facts
  try {
    const planSteps = Array.from({ length: 5 }, (_, index) => ({
      id: `omitted-task-${index + 1}`,
      title: `Completed omitted-plan task ${index + 1}`,
    }));
    const evidence = planSteps.map((step, index) => ({
      id: step.id,
      kind: 'plan_step' as const,
      text: `${step.title}\nStatus: completed`,
      label: 'completed',
      turnNumber: 20 + index,
      outcome: 'success' as const,
      planStepIds: [step.id],
    }));
    const bundle: SessionReviewEvidenceBundle = {
      schemaVersion: 2,
      sessionId: 'review-omitted-plan',
      sourceTurnCount: 80,
      goal: 'Complete all five planned tasks',
      planSteps,
      evidence,
    };
    const modelResponse = {
      overview: { outcome: 'partial', confidence: 0.8 },
      findings: evidence.slice(0, 4).map((item, index) => ({
        id: `success-${index + 1}`,
        category: 'success',
        title: `Task ${index + 1} completed`,
        detail: item.text.split('\n')[0],
        severity: 'info',
        confidence: 0.9,
        evidenceIds: [item.id],
        planStepIds: [item.id],
      })),
      nextActions: [],
      handoffPrompt: '',
      limitations: [],
    };

    const omitted = validateSessionReviewResponse(modelResponse, bundle);
    assert(omitted.plan.steps.length === 5, `Omitted model plan should retain all five deterministic steps, got ${omitted.plan.steps.length}`);
    assert(omitted.plan.steps.every(step => step.status === 'done'), 'Omitted model plan should retain deterministic done statuses');
    assert(omitted.plan.steps.every(step => step.evidenceIds.includes(step.id)), 'Omitted model plan should retain deterministic citations');
    assert(omitted.plan.status === 'on_track', `Omitted model plan should remain on track, got ${omitted.plan.status}`);
    assert(omitted.plan.completionPct === 100, `Omitted model plan should remain 100% complete, got ${omitted.plan.completionPct}`);

    const incomplete = validateSessionReviewResponse({
      ...modelResponse,
      plan: { steps: [{
        id: planSteps[0].id,
        status: 'unknown',
        evidenceIds: [planSteps[0].id],
      }] },
    }, bundle);
    assert(incomplete.plan.steps.length === 5, 'Incomplete model plan should retain omitted deterministic steps');
    assert(incomplete.plan.steps.every(step => step.status === 'done'), 'Model unknown status must not weaken deterministic done status');
    assert(incomplete.plan.status === 'on_track' && incomplete.plan.completionPct === 100, 'Incomplete model plan should preserve deterministic plan summary');

    tests['session_review_omitted_plan'] = 'OK';
    passed++;
  } catch (e) {
    tests['session_review_omitted_plan'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
