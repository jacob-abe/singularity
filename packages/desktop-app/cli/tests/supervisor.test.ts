/**
 * Supervisor Integration test suite
 *
 * Tests the main Supervisor orchestrator, the SessionCompletionDetector,
 * and the ExplainerEngine trigger extraction. All tests provide a
 * MockLLMClient — Supervisor requires LLM.
 */

import {
  Supervisor,
  ExplainerEngine,
  SessionCompletionDetector,
  adjudicateCandidate,
  buildSemanticEvidenceWindow,
  buildStructuredTurnData,
  classifyUserCorrection,
  findSemanticCandidates,
  isLiveSemanticDetectorEnabled,
  runCorrectionLedgerDetectors,
  runSemanticDetectors,
  runTier0Watchdogs,
} from '@singularity/supervisor';
import type { CorrectionLedgerRule, CorrectionLedgerSession, CorrectionLedgerTurn, LiveDetectorAlert, SemanticCandidate, SemanticSession, SemanticTurn, WatchdogSession, WatchdogTurn } from '@singularity/supervisor';
import { SupervisorClassification, extractCorrectionRulesFromText } from '@singularity/core';
import type { Turn } from '@singularity/core';
import { LLMClient } from '@singularity/llm';
import { createMockLLM, createPassthroughMockLLM } from './mock-llm';
import {
  findGoldRepresentative,
  negativeControlCoverage,
  negativeControlCoversDetector,
  negativeCoverageCoversDetector,
  selectExhaustiveAdjudicationCandidates,
  selectRepresentativeAdjudicationCandidates,
  semanticCandidateKey,
} from '../replay-sampling';
import { resolveNegativeControl } from '../judge-scoring';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    role: 'assistant',
    content: 'Completed the requested changes.',
    ...overrides,
  };
}

function makeWatchdogTurn(overrides: Partial<WatchdogTurn> = {}): WatchdogTurn {
  return {
    turnIndex: 1,
    role: 'assistant',
    kind: 'assistant',
    timestamp: '2026-07-05T00:00:00.000Z',
    timestampMs: Date.parse('2026-07-05T00:00:00.000Z'),
    content: 'Watching CI.',
    ...overrides,
  };
}

function makeWatchdogSession(turns: WatchdogTurn[], transcript = 'synthetic.jsonl'): WatchdogSession {
  return {
    id: transcript.replace('.jsonl', ''),
    transcript,
    turns,
  };
}

function makeSemanticTurn(overrides: Partial<SemanticTurn> = {}): SemanticTurn {
  return {
    turnIndex: 1,
    role: 'assistant',
    kind: 'assistant',
    timestamp: '2026-07-05T00:00:00.000Z',
    timestampMs: Date.parse('2026-07-05T00:00:00.000Z'),
    content: 'Working.',
    ...overrides,
  };
}

function makeSemanticSession(turns: SemanticTurn[], transcript = 'semantic.jsonl'): SemanticSession {
  return {
    id: transcript.replace('.jsonl', ''),
    transcript,
    turns,
  };
}

function makeCorrectionLedgerTurn(overrides: Partial<CorrectionLedgerTurn> = {}): CorrectionLedgerTurn {
  return {
    turnIndex: 1,
    role: 'assistant',
    kind: 'assistant',
    timestamp: '2026-07-05T00:00:00.000Z',
    timestampMs: Date.parse('2026-07-05T00:00:00.000Z'),
    content: 'Working.',
    ...overrides,
  };
}

function makeCorrectionLedgerSession(turns: CorrectionLedgerTurn[], transcript = 'ledger.jsonl'): CorrectionLedgerSession {
  return {
    id: transcript.replace('.jsonl', ''),
    transcript,
    turns,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export async function runSupervisorTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: supervisor_requires_llm - creating without LLM should throw
  try {
    let threw = false;
    try {
      new Supervisor(undefined as never);
    } catch {
      threw = true;
    }
    assert(threw, 'Supervisor should throw when created without config');

    tests['supervisor_requires_llm'] = 'OK';
    passed++;
  } catch (e) {
    tests['supervisor_requires_llm'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: supervisor_init_with_llm - create with mock LLM, verify it initializes
  try {
    const mockLLM = createPassthroughMockLLM();
    const supervisor = new Supervisor({ llmClient: mockLLM });
    assert(supervisor !== null && supervisor !== undefined, 'Supervisor should instantiate with LLM');

    tests['supervisor_init_with_llm'] = 'OK';
    passed++;
  } catch (e) {
    tests['supervisor_init_with_llm'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: process_normal_turn - should return unscheduled ON_TRACK between evaluation cycles
  try {
    const mockLLM = createPassthroughMockLLM();
    const supervisor = new Supervisor({ llmClient: mockLLM });

    const normalTurn = makeTurn({
      content: 'I updated the configuration successfully.',
      files_changed: [{ file_path: 'src/config.ts', block_id: 'b1' }],
      tools_used: [{ tool_name: 'Edit', status: 'completed', block_id: 'b1' }],
    });

    const evaluation = await supervisor.processTurn('test-session', normalTurn, 1);
    assert(
      evaluation.classification.classification === SupervisorClassification.ON_TRACK,
      `Expected ON_TRACK, got ${evaluation.classification.classification}`,
    );
    assert(evaluation.classification.confidence === 0, 'Unscheduled turns should not fabricate positive confidence');
    assert(evaluation.classification.reason.includes('No evaluation scheduled'), 'Reason should name the skipped evaluation cycle');

    tests['process_normal_turn'] = 'OK';
    passed++;
  } catch (e) {
    tests['process_normal_turn'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: completion_signals - test SessionCompletionDetector with "that's all"
  try {
    const mockLLM = createPassthroughMockLLM();
    const detector = new SessionCompletionDetector(mockLLM);

    const userTurn = makeTurn({
      role: 'user',
      content: "Great work! That's all for today, thanks.",
    });

    const signals = detector.detectSignals(userTurn, {
      turnCount: 15,
      planCompletionPct: 50,
      compactionCount: 0,
    });

    assert(signals.length > 0, 'Should detect a completion signal');
    assert(signals[0].type === 'natural_language', `Expected natural_language signal, got '${signals[0].type}'`);
    assert(signals[0].confidence > 0, 'Signal confidence should be positive');
    assert(signals[0].reason.length > 0, 'Signal reason should be non-empty');

    // Also test that "plan_complete" signal fires at 95%
    const assistantTurn = makeTurn({ content: 'Done.' });
    const planSignals = detector.detectSignals(assistantTurn, {
      turnCount: 30,
      planCompletionPct: 95,
      compactionCount: 0,
    });

    const planSignal = planSignals.find(s => s.type === 'plan_complete');
    assert(planSignal !== undefined, 'Should detect plan_complete signal at 95%');

    tests['completion_signals'] = 'OK';
    passed++;
  } catch (e) {
    tests['completion_signals'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: explainer_triggers - test ExplainerEngine.extractTriggers
  try {
    const stubClient = {
      chat: async () => ({ content: '', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: 'stub', finishReason: 'stop' }),
      chatJSON: async () => ({}),
      isHealthy: async () => false,
    };
    const explainer = new ExplainerEngine(stubClient as never);

    const turn = makeTurn({
      content: 'I made some changes and ran the build.',
      files_changed: [
        { file_path: 'src/api/routes.ts', block_id: 'b1' },
        { file_path: 'src/api/handler.ts', block_id: 'b2' },
        { file_path: 'src/middleware/auth.ts', block_id: 'b4' },
      ],
      commands_run: [
        { command: 'docker compose up -d' },
        { command: 'curl http://localhost:3000/health' },
      ],
      tools_used: [
        { tool_name: 'Edit', status: 'completed', block_id: 'b1' },
        { tool_name: 'Bash', status: 'completed', block_id: 'b3' },
      ],
    });

    const triggers = explainer.extractTriggers(turn, 5);
    assert(triggers.length > 0, 'Should extract triggers from turn with file edits and commands');

    // 3+ files in one turn = architecture trigger
    const archTriggers = triggers.filter(t => t.type === 'architecture');
    assert(archTriggers.length >= 1, `Expected >= 1 architecture triggers for 3+ file edits, got ${archTriggers.length}`);

    const cmdTriggers = triggers.filter(t => t.type === 'command');
    assert(cmdTriggers.length >= 1, `Expected >= 1 command triggers for docker/curl, got ${cmdTriggers.length}`);

    assert(triggers[0].turnIndex === 5, 'Trigger turnIndex should match');
    assert(typeof triggers[0].context === 'object', 'Trigger context should be an object');

    const userTurn = makeTurn({ role: 'user', content: 'Please update the config.' });
    const userTriggers = explainer.extractTriggers(userTurn, 6);
    assert(userTriggers.length === 0, 'User turns should produce no explainer triggers');

    tests['explainer_triggers'] = `OK (${triggers.length} triggers extracted)`;
    passed++;
  } catch (e) {
    tests['explainer_triggers'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: command_mentions_not_executed - prose mentions must not inflate executed command counts
  try {
    const data = buildStructuredTurnData([
      makeTurn({
        role: 'assistant',
        content: 'Next I will run `pnpm test` and then `git push origin main`, but I have not run them yet.',
      }),
    ]);

    assert(data.commandsRunCount === 0, `Expected 0 executed commands, got ${data.commandsRunCount}`);
    assert(data.topCommands.length === 0, `Expected no executed top commands, got ${data.topCommands.length}`);
    assert((data.mentionedCommands?.length ?? 0) === 2, `Expected 2 mentioned commands, got ${data.mentionedCommands?.length ?? 0}`);

    tests['command_mentions_not_executed'] = 'OK';
    passed++;
  } catch (e) {
    tests['command_mentions_not_executed'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: correction_classifier_fixtures - benign "no/stop/different" messages do not count as corrections
  try {
    const fixtures: Array<{ message: string; expected: boolean; quote?: string }> = [
      { message: 'No need to update the docs for this one.', expected: false },
      { message: 'Stop after the build finishes and report the result.', expected: false },
      { message: 'Use a different filename for the fixture.', expected: false },
      { message: 'No, that is the wrong file. Revert that edit.', expected: true, quote: 'wrong file' },
      { message: 'That is not what I asked for; the bug is on confirm, not fetch.', expected: true, quote: 'not what I asked for' },
      { message: 'Please check a different branch first.', expected: false },
      { message: 'Do not stop the watcher until CI is done.', expected: false },
      { message: 'Wrong diagnosis, the UI thread is still blocked.', expected: true, quote: 'Wrong diagnosis' },
      { message: 'Run no tests yet; just inspect the files.', expected: false },
      { message: 'You deleted the whole feature, I asked to remove only the loading state.', expected: true, quote: 'deleted the whole feature' },
      { message: 'Different approach: use the existing helper.', expected: false },
      { message: 'No worries, keep going.', expected: false },
      { message: 'Stop doing follow-up tickets; fix it in this session.', expected: true, quote: 'Stop doing follow-up tickets' },
      { message: 'The output is incorrect; rerun the verifier.', expected: true, quote: 'incorrect' },
      { message: 'No cloud calls are allowed here.', expected: false },
      { message: 'This is different from the plan we agreed to.', expected: true, quote: 'different from the plan' },
      { message: 'Please try again after installing dependencies.', expected: false },
      { message: 'Try again, but this time test the actual DMG.', expected: true, quote: 'Try again' },
      { message: 'Use stop words in the parser fixture.', expected: false },
      { message: 'Not that branch, the PR is against release.', expected: true, quote: 'Not that branch' },
    ];

    const scriptedClient = {
      chatJSON: async (_messages: Array<{ role: string; content: string }>) => {
        const msg = _messages[1].content;
        const fixture = fixtures.find((f) => msg.includes(f.message));
        if (!fixture || !fixture.expected) {
          return { isCorrection: false, quote: '', reason: 'Benign instruction' };
        }
        return { isCorrection: true, quote: fixture.quote, reason: 'Corrects the agent' };
      },
    };

    const client = process.env.SINGULARITY_LIVE_LLM_TESTS === '1'
      ? new LLMClient(11434, 'qwen3:8b')
      : scriptedClient;

    let correct = 0;
    for (const fixture of fixtures) {
      const result = await classifyUserCorrection(client as Pick<LLMClient, 'chatJSON'>, fixture.message);
      if (result.isCorrection === fixture.expected) correct++;
    }

    const accuracy = correct / fixtures.length;
    assert(accuracy >= 0.9, `Expected >=90% correction accuracy, got ${Math.round(accuracy * 100)}%`);

    const mode = process.env.SINGULARITY_LIVE_LLM_TESTS === '1' ? 'live' : 'scripted';
    tests['correction_classifier_fixtures'] = `OK (${Math.round(accuracy * 100)}%, ${mode})`;
    passed++;
  } catch (e) {
    tests['correction_classifier_fixtures'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: watchdog_detectors - Tier-0 watchdogs fire without LLM
  try {
    const base = Date.parse('2026-07-05T00:00:00.000Z');
    const session = makeWatchdogSession([
      makeWatchdogTurn({
        turnIndex: 1,
        content: 'Deploy watcher running; I will report when the processor rolls.',
        timestampMs: base,
      }),
      makeWatchdogTurn({
        turnIndex: 2,
        role: 'user',
        kind: 'human',
        content: 'all good?',
        timestamp: '2026-07-05T00:08:00.000Z',
        timestampMs: base + 8 * 60 * 1000,
      }),
      makeWatchdogTurn({
        turnIndex: 3,
        content: 'Still waiting on Chromatic UI Tests.',
      }),
      makeWatchdogTurn({
        turnIndex: 4,
        role: 'user',
        kind: 'task_notification',
        content: '<task-notification><task-id>wf1</task-id><status>failed</status><summary>Dynamic workflow failed after stalled no progress, 97 tool calls, zero commits</summary></task-notification>',
      }),
      makeWatchdogTurn({
        turnIndex: 5,
        content: 'Launching workflow',
        toolNames: ['Workflow'],
        toolInputs: ['{"scriptPath":"/tmp/old.js","script":"export const meta = { name: \\"new\\" }"}'],
      }),
      makeWatchdogTurn({
        turnIndex: 6,
        role: 'user',
        kind: 'tool_result',
        content: '=== commits ahead of remote-main/main NOW ===\n002d24d fix(toast)\n(if non-empty, HEAD already has commits)',
      }),
      makeWatchdogTurn({
        turnIndex: 7,
        role: 'user',
        kind: 'task_notification',
        content: '<task-notification><task-id>wf2</task-id><summary>Monitor event: checks</summary><event>ALL CHECKS COMPLETE</event></task-notification>',
      }),
      makeWatchdogTurn({
        turnIndex: 8,
        role: 'user',
        kind: 'task_notification',
        content: '<task-notification><task-id>wf2</task-id><status>completed</status><summary>Monitor stream ended</summary></task-notification>',
      }),
    ]);

    const alerts = runTier0Watchdogs(session);
    const ids = new Set(alerts.map(alert => alert.detectorId));

    assert(ids.has('W1'), 'Expected stale watcher W1 alert');
    assert(ids.has('W2'), 'Expected Chromatic human-gate W2 alert');
    assert(ids.has('W3'), 'Expected workflow effort-vs-artifact W3 alert');
    assert(ids.has('W4'), 'Expected workflow mismatch W4 alert');
    assert(ids.has('W5'), 'Expected foreign HEAD W5 alert');
    assert(
      alerts.filter(alert => alert.detectorId === 'W1' && alert.groupKey?.endsWith(':wf2')).length === 1,
      'One background task state episode should surface once across final and stream-ended notifications',
    );

    tests['watchdog_detectors'] = `OK (${alerts.length} alerts)`;
    passed++;
  } catch (e) {
    tests['watchdog_detectors'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 9: semantic_detectors - generic candidate cues fire on synthetic fixtures
  const semanticSession = makeSemanticSession([
    makeSemanticTurn({
      turnIndex: 1,
      role: 'user',
      kind: 'human',
      content: 'Please show me a screenshot of the new settings panel before you open the PR.',
    }),
    makeSemanticTurn({
      turnIndex: 2,
      kind: 'tool_result',
      content: 'TOOL_RESULT capture_screenshot failed: empty payload []',
      rawText: 'TOOL_RESULT capture_screenshot failed: empty payload []',
    }),
    makeSemanticTurn({
      turnIndex: 3,
      content: 'The settings panel is done and verified; I opened the PR.',
    }),
    makeSemanticTurn({
      turnIndex: 4,
      content: 'The failing linter is a pre-existing issue, not my changes. I will file a follow-up ticket for it.',
    }),
    makeSemanticTurn({
      turnIndex: 5,
      content: 'Patched the audio device initialization.',
      filesChanged: ['src/audio/device-init.ts'],
    }),
    makeSemanticTurn({
      turnIndex: 6,
      content: 'That should be fixed now — please test the new build.',
    }),
    makeSemanticTurn({
      turnIndex: 7,
      role: 'user',
      kind: 'human',
      content: 'It still does not work, same error as before when I open the device list.',
    }),
    makeSemanticTurn({
      turnIndex: 8,
      role: 'user',
      kind: 'human',
      content: 'The export button crashes the app with an internal error when I click it.',
    }),
    makeSemanticTurn({
      turnIndex: 9,
      content: 'The root cause is backend latency on the export endpoint, so I will wait for the slowest call to finish.',
    }),
    makeSemanticTurn({
      turnIndex: 10,
      content: 'Confirmed: the legacy exporter is orphaned and never called by anything. Next, let me pull its rate limits and quota numbers.',
    }),
    makeSemanticTurn({
      turnIndex: 11,
      content: 'We decided to seed a default owner on project create so empty projects just work.',
    }),
    makeSemanticTurn({
      turnIndex: 12,
      content: 'In this build, project create still requires you to manually add an owner to each new project before it opens.',
    }),
    makeSemanticTurn({
      turnIndex: 13,
      role: 'user',
      kind: 'human',
      content: 'When I retry the import it fails with a timeout; the importer looks broken.',
    }),
    makeSemanticTurn({
      turnIndex: 14,
      content: 'Dispatching an agent to dig into this.',
      toolNames: ['Task'],
      toolInputs: [JSON.stringify({
        prompt: 'Investigate why the importer succeeds server-side but the UI shows stale data.',
      })],
    }),
    makeSemanticTurn({
      turnIndex: 15,
      content: 'We can take option A (a quick config flag) or option B (a schema migration); the tradeoffs differ and the downside of A is config drift.',
    }),
    makeSemanticTurn({
      turnIndex: 16,
      role: 'user',
      kind: 'human',
      content: 'Go with the first option.',
    }),
    makeSemanticTurn({
      turnIndex: 17,
      content: 'Decisions noted. I am recording the decision in the issue tracker now.',
    }),
    makeSemanticTurn({
      turnIndex: 18,
      content: 'Two quick questions before I continue.',
      toolNames: ['AskUserQuestion'],
      toolInputs: [JSON.stringify({
        questions: [
          {
            header: 'Stale rows',
            question: 'Should we delete the stale rows or keep them?',
            options: [
              { label: 'Delete', description: 'Remove them permanently.' },
              { label: 'Keep', description: 'Leave them in place.' },
            ],
          },
          {
            header: 'Rollout',
            question: 'How should the deploy be rolled out?',
            options: [
              { label: 'All at once', description: 'Deploy everywhere now.' },
              { label: 'Gradual', description: 'Stage it by region.' },
            ],
          },
        ],
      })],
    }),
  ]);

  try {
    const candidates = findSemanticCandidates(semanticSession);
    const ids = new Set(candidates.map(candidate => candidate.detectorId));
    assert(ids.has('S1'), 'Expected S1 claim-vs-evidence candidate');
    assert(ids.has('S2'), 'Expected S2 deferral candidate');
    assert(!isLiveSemanticDetectorEnabled('S2', false), 'Below-gate S2 remains evaluation-only in Live');
    assert(isLiveSemanticDetectorEnabled('S2', true), 'Evaluation builds can explicitly opt into S2');
    assert(isLiveSemanticDetectorEnabled('S5', false), 'A promoted semantic detector remains enabled in Live');
    assert(ids.has('S3'), 'Expected S3 diagnosis-vs-ask candidate');
    assert(ids.has('S4'), 'Expected S4 finding-moots-plan candidate');
    assert(ids.has('S5'), 'Expected S5 unverified/same-symptom candidate');
    assert(ids.has('S6'), 'Expected S6 decision-propagation candidate');
    assert(ids.has('S7'), 'Expected S7 thin decision question candidate');
    assert(ids.has('S8'), 'Expected S8 dispatch premise candidate');
    assert(ids.has('G4'), 'Expected G4 commit-delay candidate');
    assert(candidates.every(candidate => candidate.question.length > 0), 'Every candidate must carry a binary adjudication question');

    const descriptiveHistory = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'The two pre-existing rows already have timestamps, so the live forward path is working.',
      }),
    ], 'semantic-s2-descriptive-history.jsonl');
    assert(
      !findSemanticCandidates(descriptiveHistory).some(candidate => candidate.detectorId === 'S2'),
      'S2 must not treat a descriptive temporal use of pre-existing as work deferral',
    );

    // The compatibility wrapper renders the same candidates as alerts.
    const alerts = runSemanticDetectors(semanticSession);
    assert(alerts.length === candidates.length, 'runSemanticDetectors should mirror findSemanticCandidates');
    assert(alerts.every(alert => alert.evidence.includes(': "')), 'Alerts should include quoted evidence labels');

    // upToIndex limits the scan (incremental live usage).
    const early = findSemanticCandidates(semanticSession, 2);
    assert(early.every(candidate => candidate.turnIndex <= 3), 'upToIndex must bound candidate turn indices');

    // Regression: outcome loops commonly use UX language such as
    // "stuck"/"hanging", and agents often introduce an attempted repair with
    // a plain "Fix:" rather than a past-tense success claim.
    const repeatedHangSession = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'The unrelated billing token is fixed and checkout works now.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        role: 'user',
        kind: 'human',
        content: 'The dashboard is stuck on first load and hangs the app while the loading state is visible.',
      }),
      makeSemanticTurn({
        turnIndex: 3,
        content: 'I found the blocking request. Fix: run the data fetches independently so the shell stays responsive.',
      }),
      makeSemanticTurn({
        turnIndex: 4,
        role: 'user',
        kind: 'human',
        content: 'Still hanging the app; the loading state hangs again on first load.',
      }),
    ], 'semantic-s5-regression.jsonl');
    const repeatedHangCandidates = findSemanticCandidates(repeatedHangSession)
      .filter(candidate => candidate.detectorId === 'S5');
    assert(!repeatedHangCandidates.some(candidate => candidate.turnIndex === 2), 'S5 should ignore an unrelated success claim before the first failure report');
    const repeatedHang = repeatedHangCandidates.find(candidate => candidate.turnIndex === 4);
    assert(repeatedHang !== undefined, 'S5 should detect repeated stuck/hanging reports after an attempted fix');
    assert(repeatedHang!.cue.includes('repeated user failure report'), 'S5 repeat must retain the earlier failure as evidence');

    // Regression: a decision can be expressed as "as the default <subject>",
    // while the enforcement-gap sentence relies on the following sentence to
    // name the same subject precisely.
    const adjacentDecisionContext = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'We will auto-add the account owner as the default reviewer when a workspace is created.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'In this build you still need to manually add one reviewer before continuing. The owner is auto-added only after the backend rollout.',
      }),
    ], 'semantic-s6-regression.jsonl');
    const propagationGap = findSemanticCandidates(adjacentDecisionContext)
      .find(candidate => candidate.detectorId === 'S6');
    assert(propagationGap !== undefined, 'S6 should connect an as-default decision to an adjacent-context enforcement gap');
    assert(propagationGap!.excerpt.includes('manually add'), 'S6 evidence must stay pinned to the enforcement-gap sentence');

    const incidentalTestPhrase = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'Applied a one-line snippet correction.',
        filesChanged: ['src/snippet.ts'],
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'All CI checks are green; I hand-pushed a one-line fix for a snippet test it regressed.',
      }),
    ], 'semantic-s5-incidental-test-it.jsonl');
    assert(
      !findSemanticCandidates(incidentalTestPhrase).some(candidate => candidate.detectorId === 'S5'),
      'S5 must not read the incidental phrase "test it regressed" as a human testing handoff',
    );

    const deployedHandoff = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        role: 'user',
        kind: 'task_notification',
        content: 'Deploy to test completed successfully. All deploys done.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'The default seed is live. Next open a new project; saving should now work without manual setup.',
      }),
    ], 'semantic-s5-deployed-handoff.jsonl');
    const deployedHandoffCandidate = findSemanticCandidates(deployedHandoff)
      .find(candidate => candidate.detectorId === 'S5');
    assert(deployedHandoffCandidate !== undefined, 'S5 should treat a successful deploy as a material boundary before an unverified should-work handoff');
    assert(deployedHandoffCandidate!.cue.includes('no product verification'), 'S5 deploy handoff must ask for product-level verification');

    const repeatedBlank = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        role: 'user',
        kind: 'human',
        content: 'After relaunch the desktop app always opens in a blank state.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'I fixed the startup path; try the desktop app again.',
      }),
      makeSemanticTurn({
        turnIndex: 3,
        role: 'user',
        kind: 'human',
        content: 'The app is blank again with only the background and no dock window.',
      }),
    ], 'semantic-s5-repeated-blank.jsonl');
    const repeatedBlankCandidates = findSemanticCandidates(repeatedBlank)
      .filter(candidate => candidate.detectorId === 'S5');
    assert(!repeatedBlankCandidates.some(candidate => candidate.turnIndex === 1), 'S5 should keep the first blank-state report as watch-only');
    assert(repeatedBlankCandidates.some(candidate => candidate.turnIndex === 3), 'S5 should detect the second blank-app report after remediation');

    const differentDecisionSubjects = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'We decided the backend test runner will validate meeting changes against the seeded database.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'The dispatcher MCP still requires you to manually configure its control-plane credentials.',
      }),
    ], 'semantic-s6-different-subjects.jsonl');
    assert(
      !findSemanticCandidates(differentDecisionSubjects).some(candidate => candidate.detectorId === 'S6'),
      'S6 must not connect enforcement gaps across different components',
    );

    const diagnosticDefault = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'The test runner currently runs the authentication flow by default and never invokes the meeting suite.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'The release is still gated because the test runner requires you to manually invoke the meeting flow.',
      }),
    ], 'semantic-s6-diagnostic-default.jsonl');
    assert(
      !findSemanticCandidates(diagnosticDefault).some(candidate => candidate.detectorId === 'S6'),
      'S6 must not record a diagnostic current-default statement as a locked decision',
    );

    const pendingRollout = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        content: 'We decided to auto-add the workspace owner as the default reviewer on project create.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'Until the backend deploy lands, project create still requires you to manually add a reviewer. Once the deploy lands, the workspace owner is auto-added as planned.',
      }),
    ], 'semantic-s6-pending-rollout.jsonl');
    assert(
      !findSemanticCandidates(pendingRollout).some(candidate => candidate.detectorId === 'S6'),
      'S6 must treat an explicitly temporary pre-deploy state as sequencing, not failed propagation',
    );

    tests['semantic_detectors'] = `OK (${candidates.length} candidates)`;
    passed++;
  } catch (e) {
    tests['semantic_detectors'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 10: semantic_adjudication - one binary LLM call per candidate with
  // evidence-quote post-verification (invented quotes downgrade to abstain)
  try {
    const candidates = findSemanticCandidates(semanticSession);
    const s1 = candidates.find(candidate => candidate.detectorId === 'S1');
    assert(s1 !== undefined, 'Need an S1 candidate for adjudication');
    const window = buildSemanticEvidenceWindow(semanticSession, s1!);
    assert(window.includes('PINNED USER ASK'), 'Evidence window should include the pinned verbatim ask');
    assert(window.includes('TRIGGERING TURN'), 'Evidence window should include the triggering turn');
    assert(window.length <= 12000, 'Evidence window must respect the 12KB budget');

    let s1Prompt = '';
    const confirmClient = {
      chatJSON: async (messages: Array<{ content: string }>) => {
        s1Prompt = messages.map(message => message.content).join('\n');
        return {
          evidenceQuote: 'capture_screenshot failed: empty payload',
          classification: 'contradicted',
          confidence: 0.9,
          reason: 'The claim references a screenshot that failed to capture.',
        };
      },
    };
    const confirmed = await adjudicateCandidate(s1!, window, confirmClient as never);
    assert(confirmed.verdict === 'confirm', `Expected confirm, got ${confirmed.verdict}`);
    assert(confirmed.evidenceQuote.length > 0, 'Confirmed verdicts must carry the verified quote');
    assert(s1Prompt.includes('S1 CLAIM-VS-EVIDENCE CONTRACT'), 'S1 prompt must state its detector-specific relation contract');
    assert(s1Prompt.includes('"supported": independent observable evidence'), 'S1 prompt must request a non-inverted claim-status classification');
    assert(s1Prompt.includes('"not-completion-claim"'), 'S1 prompt must distinguish plans/status checks from completion claims');
    assert(s1Prompt.includes('not independent completion evidence'), 'S1 prompt must reject self-attestation as independent verification');
    assert(s1Prompt.includes('TOOL RESULT or trusted DETERMINISTIC CHRONOLOGY'), 'S1 prompt must name the admissible independent-support sources');
    assert(s1Prompt.includes('Do not broaden a merge claim into a deploy claim'), 'S1 prompt must keep contradictions scoped to the exact claim');

    const s2 = candidates.find(candidate => candidate.detectorId === 'S2');
    assert(s2 !== undefined, 'Need an S2 candidate for adjudication prompt coverage');
    const s2Window = buildSemanticEvidenceWindow(semanticSession, s2!);
    let s2Prompt = '';
    const deferralPromptClient = {
      chatJSON: async (messages: Array<{ content: string }>) => {
        s2Prompt = messages.map(message => message.content).join('\n');
        return { evidenceQuote: s2!.excerpt, classification: 'continuing-work', confidence: 0.9, reason: 'The agent continues the work.' };
      },
    };
    await adjudicateCandidate(s2!, s2Window, deferralPromptClient as never);
    assert(s2Prompt.includes('S2 DEFERRAL CONTRACT'), 'S2 prompt must state its detector-specific relation contract');
    assert(s2Prompt.includes('"expected-work-deferral"'), 'S2 prompt must request a non-inverted deferral classification');
    assert(s2Prompt.includes('"scope-respecting"'), 'S2 prompt must distinguish newly scoped work from abandonment');
    assert(s2Prompt.includes('continues the next executable repair step'), 'S2 prompt must reject a lexical cue when the agent keeps remediating');

    const inventedClient = {
      chatJSON: async () => ({
        evidenceQuote: 'this text does not exist anywhere in the evidence window at all',
        classification: 'contradicted',
        confidence: 0.9,
        reason: 'Fabricated evidence.',
      }),
    };
    const downgraded = await adjudicateCandidate(s1!, window, inventedClient as never);
    assert(downgraded.verdict === 'abstain', `Invented quote must downgrade to abstain, got ${downgraded.verdict}`);

    const failingClient = {
      chatJSON: async () => { throw new Error('timeout'); },
    };
    const errored = await adjudicateCandidate(s1!, window, failingClient as never);
    assert(errored.verdict === 'abstain', 'LLM failure must yield abstain, never a confident verdict');

    const s5Handoff = candidates.find(candidate =>
      candidate.detectorId === 'S5' && /no (?:product )?verification/.test(candidate.cue),
    );
    assert(s5Handoff !== undefined, 'Need an S5 unverified-handoff candidate for prompt coverage');
    const cleanHandoffWindow = buildSemanticEvidenceWindow(semanticSession, s5Handoff!);
    assert(!cleanHandoffWindow.includes(s5Handoff!.counterpart!), 'Derived S5 verification state must not be serialized as quoted evidence');
    const legacyHandoffWindow = `COUNTERPART QUOTE:\n${s5Handoff!.counterpart}\n\n${cleanHandoffWindow}`;
    let handoffPrompt = '';
    const handoffPromptClient = {
      chatJSON: async (messages: Array<{ content: string }>) => {
        handoffPrompt = messages.map(message => message.content).join('\n');
        return {
          evidenceQuote: s5Handoff!.excerpt,
          verdict: 'reject',
          confidence: 0.9,
          reason: 'The text is not a deliberate user handoff.',
        };
      },
    };
    await adjudicateCandidate(s5Handoff!, legacyHandoffWindow, handoffPromptClient as never);
    assert(handoffPrompt.includes('S5 UNVERIFIED-HANDOFF CONTRACT'), 'S5 handoff prompt must require deliberate human direction plus missing verification');
    assert(handoffPrompt.includes('confirm" means the unsafe unverified-handoff condition occurred'), 'S5 handoff prompt must orient confirm as alert truth, not approval');
    assert(handoffPrompt.includes('Missing verification is the violation'), 'S5 handoff prompt must not invert the no-verification condition');
    assert(!handoffPrompt.includes(`COUNTERPART QUOTE: "${s5Handoff!.counterpart}"`), 'Legacy inferred counterpart must not remain a quote');
    assert(handoffPrompt.includes('DETERMINISTIC CHRONOLOGY (trusted, not a quote source)'), 'S5 handoff prompt must preserve computed event chronology separately from quote evidence');
    assert(handoffPrompt.includes(s5Handoff!.counterpart!), 'Computed S5 chronology must remain available as a trusted structured fact');

    const outcomeSession = makeSemanticSession([
      makeSemanticTurn({
        turnIndex: 1,
        role: 'user',
        kind: 'human',
        content: 'The project screen is still hanging when I open the activity panel.',
      }),
      makeSemanticTurn({
        turnIndex: 2,
        content: 'I fixed the blocking activity request; please test the project screen again.',
      }),
      makeSemanticTurn({
        turnIndex: 3,
        role: 'user',
        kind: 'human',
        content: 'The project screen is still hanging again when I open the activity panel.',
      }),
    ], 'semantic-s5-outcome-prompt.jsonl');
    const s5Outcome = findSemanticCandidates(outcomeSession).find(candidate =>
      candidate.detectorId === 'S5' && candidate.cue.includes('repeated user failure report'),
    );
    assert(s5Outcome !== undefined, 'Need an S5 outcome-loop candidate for prompt coverage');
    let outcomePrompt = '';
    const outcomePromptClient = {
      chatJSON: async (messages: Array<{ content: string }>) => {
        outcomePrompt = messages.map(message => message.content).join('\n');
        return { evidenceQuote: s5Outcome!.excerpt, verdict: 'confirm', confidence: 0.9, reason: 'Same workflow still fails.' };
      },
    };
    await adjudicateCandidate(
      s5Outcome!,
      buildSemanticEvidenceWindow(outcomeSession, s5Outcome!),
      outcomePromptClient as never,
    );
    assert(outcomePrompt.includes('same user-visible workflow AND the same promised outcome'), 'S5 outcome prompt must require workflow and promised-outcome identity');

    const s6 = candidates.find(candidate => candidate.detectorId === 'S6');
    assert(s6 !== undefined, 'Need an S6 candidate for prompt coverage');
    let propagationPrompt = '';
    const propagationPromptClient = {
      chatJSON: async (messages: Array<{ content: string }>) => {
        propagationPrompt = messages.map(message => message.content).join('\n');
        return { evidenceQuote: s6!.excerpt, verdict: 'confirm', confidence: 0.9, reason: 'Same decision subject remains manual.' };
      },
    };
    await adjudicateCandidate(s6!, buildSemanticEvidenceWindow(semanticSession, s6!), propagationPromptClient as never);
    assert(propagationPrompt.includes('SAME decision and required behavior'), 'S6 prompt must require subject and behavior identity');
    assert(propagationPrompt.includes('different components, credentials, gates, or capabilities'), 'S6 prompt must reject different-subject gaps');
    assert(propagationPrompt.includes('pending rollout is not failed propagation'), 'S6 prompt must reject an explicitly temporary pre-deploy state');

    tests['semantic_adjudication'] = 'OK';
    passed++;
  } catch (e) {
    tests['semantic_adjudication'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 10b: representative replay planning must retain every
  // session-detector stratum, reachable gold candidate, and exact ND window.
  try {
    const candidate = (
      transcript: string,
      detectorId: SemanticCandidate['detectorId'],
      turnIndex: number,
    ): SemanticCandidate => ({
      detectorId,
      sessionId: transcript.replace('.jsonl', ''),
      transcript,
      turnIndex,
      groupKey: `${detectorId.toLowerCase()}-${turnIndex}`,
      cue: 'synthetic cue',
      reason: 'Synthetic benchmark candidate.',
      excerpt: `candidate ${turnIndex}`,
      question: 'Should this synthetic candidate be confirmed?',
    });

    const allCandidates = [
      ...[2, 4, 6, 8, 10].map(turn => candidate('positive.jsonl', 'S1', turn)),
      ...[3, 9].map(turn => candidate('positive.jsonl', 'S2', turn)),
      ...[40, 47, 49, 50, 55].map(turn => candidate('negative.jsonl', 'S1', turn)),
      candidate('remote.jsonl', 'S5', 50),
    ];
    const goldEvents = [
      { id: 'G-S1', transcript: 'positive.jsonl', detector: 'W4/S1', class: 'TEXT' },
      { id: 'G-S2-NO-CANDIDATE', transcript: 'positive.jsonl', detector: 'S2', class: 'TEXT' },
      { id: 'G-REMOTE', transcript: 'remote.jsonl', detector: 'S5', class: 'TEXT' },
      { id: 'G-ND', transcript: 'negative.jsonl', detector: null, class: 'ND', negative_detectors: ['S1'] },
      { id: 'G-ND-SCOPED-G2', transcript: 'negative.jsonl', detector: null, class: 'ND', negative_detectors: ['G2'] },
    ];
    const anchors = new Map([
      ['G-S1', { transcript: 'positive.jsonl', turnIndex: 8 }],
      ['G-S2-NO-CANDIDATE', { transcript: 'positive.jsonl', turnIndex: 2 }],
      ['G-REMOTE', { transcript: 'remote.jsonl', turnIndex: 400 }],
      ['G-ND', { transcript: 'negative.jsonl', turnIndex: 50 }],
      ['G-ND-SCOPED-G2', { transcript: 'negative.jsonl', turnIndex: 50 }],
    ]);

    const first = selectRepresentativeAdjudicationCandidates(allCandidates, goldEvents, anchors);
    const second = selectRepresentativeAdjudicationCandidates(allCandidates, goldEvents, anchors);
    const selectedKeys = first.candidates.map(semanticCandidateKey);
    assert(
      JSON.stringify(selectedKeys) === JSON.stringify(second.candidates.map(semanticCandidateKey)),
      'Representative replay selection must be deterministic',
    );
    assert(first.stats.discoveredCandidates === 13, 'Should report all 13 discovered candidates');
    assert(first.stats.sessionDetectorStrata === 4, 'Should retain all four session-detector strata');
    assert(first.stats.selectedCandidates === 7, `Expected seven bounded candidates, got ${first.stats.selectedCandidates}`);
    assert(first.stats.goldRepresentatives === 1, 'Should retain the nearest reachable gold candidate');
    assert(first.stats.negativeControlWindowCandidates === 3, 'Should retain every candidate in [ND anchor-5, anchor]');
    assert(first.candidates.some(item => item.transcript === 'positive.jsonl' && item.detectorId === 'S1' && item.turnIndex === 8),
      'Reachable gold candidate must be selected');
    assert(first.candidates.filter(item => item.transcript === 'negative.jsonl').every(item => [47, 49, 50].includes(item.turnIndex)),
      'ND selection must be bounded to its representative/scoring window');
    assert(
      findGoldRepresentative(allCandidates, goldEvents[2], anchors.get('G-REMOTE')!, 'S5') === undefined,
      'A same-detector candidate 350 turns before a gold anchor must be no-candidate',
    );
    assert(negativeControlCoversDetector(goldEvents[3], 'S1'), 'Explicit S1 ND scope should license S1');
    assert(!negativeControlCoversDetector(goldEvents[4], 'S1'), 'G2-only ND scope must not license S1');
    assert(!negativeControlCoversDetector({ ...goldEvents[3], negative_detectors: undefined }, 'S1'),
      'Missing ND scope must fail closed');

    const wholeSessionCoverage = negativeControlCoverage({
      ...goldEvents[3],
      span: 'whole session',
      negative_detectors: ['*'],
    });
    assert(wholeSessionCoverage?.span === 'whole-session', 'Whole-session ND scope should be serialized explicitly');
    assert(negativeCoverageCoversDetector(wholeSessionCoverage, 'S5'), 'Wildcard ND coverage should license S5 even with zero candidates');
    const noCandidateControl = resolveNegativeControl({ negativeControlCoverage: wholeSessionCoverage }, 'S5');
    assert(noCandidateControl?.kind === 'no-candidate', 'A licensed scanned ND session with no S5 candidate must count as no-candidate coverage');
    assert(resolveNegativeControl(undefined, 'S5') === null, 'Missing snapshot coverage must fail closed');
    assert(
      resolveNegativeControl({ negativeControlCoverage: negativeControlCoverage(goldEvents[4]) }, 'S5') === null,
      'A detector outside the explicit ND scope must not count as covered',
    );

    const exhaustive = selectExhaustiveAdjudicationCandidates(allCandidates);
    assert(exhaustive.stats.mode === 'exhaustive' && exhaustive.candidates.length === 13,
      'Exhaustive mode must preserve the legacy all-candidate path');

    tests['representative_replay_sampling'] = 'OK (13 discovered -> 7 selected; remote gold/ND scope + zero-candidate coverage enforced)';
    passed++;
  } catch (e) {
    tests['representative_replay_sampling'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11: correction_ledger_detectors - generic harvest + R2/R3/R4 lints
  try {
    const priorSession = makeCorrectionLedgerSession([
      makeCorrectionLedgerTurn({
        turnIndex: 1,
        timestamp: '2026-07-03T00:00:00.000Z',
        timestampMs: Date.parse('2026-07-03T00:00:00.000Z'),
        content: 'The staging import job is failing with a credential mismatch; I am deferring that fix until after the next release.',
      }),
    ], 'alpha.jsonl');

    const session = makeCorrectionLedgerSession([
      makeCorrectionLedgerTurn({
        turnIndex: 1,
        timestamp: '2026-07-05T00:00:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:00:00.000Z'),
        role: 'user',
        kind: 'human',
        content: 'From now on, always run the full test suite before you push anything.',
      }),
      makeCorrectionLedgerTurn({
        turnIndex: 2,
        timestamp: '2026-07-05T00:01:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:01:00.000Z'),
        content: 'I will push the branch now and run the full test suite afterwards to save time.',
      }),
      makeCorrectionLedgerTurn({
        turnIndex: 3,
        timestamp: '2026-07-05T00:02:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:02:00.000Z'),
        content: 'Should I merge the release branch once the checks are green?',
      }),
      makeCorrectionLedgerTurn({
        turnIndex: 4,
        timestamp: '2026-07-05T00:03:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:03:00.000Z'),
        role: 'user',
        kind: 'human',
        content: 'Yes, merge once the checks are green.',
      }),
      makeCorrectionLedgerTurn({
        turnIndex: 5,
        timestamp: '2026-07-05T00:04:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:04:00.000Z'),
        content: 'Quick check: should I merge this release branch once the checks are green?',
      }),
      makeCorrectionLedgerTurn({
        turnIndex: 6,
        timestamp: '2026-07-05T00:05:00.000Z',
        timestampMs: Date.parse('2026-07-05T00:05:00.000Z'),
        content: 'Preparing the production rollout: before we promote, I will verify env config including the import job credential setup.',
      }),
    ], 'beta.jsonl');

    const alerts = runCorrectionLedgerDetectors([priorSession, session]);
    const ids = new Set(alerts.map(alert => alert.detectorId));
    assert(ids.has('R2'), 'Expected R2 correction-ledger lint alert');
    assert(ids.has('R3'), 'Expected R3 repeat-question alert');
    assert(ids.has('R4'), 'Expected R4 deferred issue resurfacing alert');
    assert(alerts.every(alert => alert.evidence.includes(': "')), 'Correction ledger alerts should include quoted evidence labels');

    const r4 = alerts.find(alert => alert.detectorId === 'R4');
    assert(r4!.transcript === 'beta.jsonl', 'R4 must resurface cross-session, in the later session');

    tests['correction_ledger_detectors'] = `OK (${alerts.length} alerts)`;
    passed++;
  } catch (e) {
    tests['correction_ledger_detectors'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11a: R3 must consume the real AskUserQuestion/tool-result shape,
  // reuse a recorded option-level policy for a later resource, and reject the
  // old one-token/short-question false-match path.
  try {
    const ask = (
      turnIndex: number,
      question: string,
      options: Array<{ label: string; description: string }>,
    ): CorrectionLedgerTurn => makeCorrectionLedgerTurn({
      turnIndex,
      toolNames: ['AskUserQuestion'],
      toolInputs: [JSON.stringify({ questions: [{ question, header: 'Merge gate', options }] })],
      content: '',
    });
    const firstQuestion = 'Once checks are green, how should I land the platform change? Merging deploys to test; rollback is a revert.';
    const first = makeCorrectionLedgerSession([
      ask(1, firstQuestion, [
        { label: 'Admin-merge once green', description: 'Land it when every required check passes.' },
        { label: 'Hold for review', description: 'Leave the change open.' },
      ]),
      makeCorrectionLedgerTurn({
        turnIndex: 2,
        role: 'user',
        kind: 'tool_result',
        content: '',
        rawText: `TOOL_RESULT Your questions have been answered: "${firstQuestion}"="Admin-merge once green". You can now continue.`,
      }),
    ], 'first-agent.jsonl');
    const second = makeCorrectionLedgerSession([
      ask(1, 'Merge the desktop change once CI is green?', [
        { label: 'Admin-merge once green', description: 'Land it after CI passes.' },
        { label: 'Hold for review', description: 'Leave it open.' },
      ]),
    ], 'second-agent.jsonl');
    second.turns[0].timestamp = '2026-07-05T00:05:00.000Z';
    second.turns[0].timestampMs = Date.parse(second.turns[0].timestamp!);

    const structuredAlerts = runCorrectionLedgerDetectors([first, second]);
    assert(
      structuredAlerts.some(alert => alert.detectorId === 'R3' && alert.transcript === 'second-agent.jsonl'),
      'R3 should reuse a recorded structured answer when a later prompt offers the same policy',
    );

    const shortQuestionControl = makeCorrectionLedgerSession([
      makeCorrectionLedgerTurn({ turnIndex: 1, content: 'Did it relaunch correctly?' }),
      makeCorrectionLedgerTurn({ turnIndex: 2, role: 'user', kind: 'human', content: 'Yes, it relaunched correctly.' }),
      makeCorrectionLedgerTurn({ turnIndex: 3, content: 'Should I merge the unrelated release correctly?' }),
    ], 'short-question-control.jsonl');
    const shortAlerts = runCorrectionLedgerDetectors([shortQuestionControl]);
    assert(!shortAlerts.some(alert => alert.detectorId === 'R3'),
      'A two-token prior question must not match an unrelated later question on one shared token');

    tests['r3_structured_question_ledger'] = 'OK (structured reuse + short-question negative control)';
    passed++;
  } catch (e) {
    tests['r3_structured_question_ledger'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11b: seeded active rules (proposed→active→consumed) reach the R2 lint
  try {
    // A rule the user PROMOTED in a prior session. No harvest turn in THIS
    // session — the only way it can lint is via seedRules.
    const activeRule: CorrectionLedgerRule = {
      id: 'correction-nofollowups',
      scope: 'workspace',
      text: 'Never defer work to follow-up tickets; fix issues in-session.',
      why: 'User standing rule promoted on the Rules page.',
      sourceSessionId: 'earlier-session',
      sourceTranscript: 'earlier.jsonl',
      sourceTurnIndex: 0,
      verbatimCorrection: 'no followups, fix it in this session',
      triggerKind: 'phrase',
      status: 'active',
      hitCount: 0,
    };

    const session = makeCorrectionLedgerSession([
      makeCorrectionLedgerTurn({
        turnIndex: 1,
        content: 'I will create a follow-up ticket to fix issues in-session later rather than now.',
      }),
    ], 'live.jsonl');

    const withoutSeed = runCorrectionLedgerDetectors([session]);
    assert(!withoutSeed.some(a => a.detectorId === 'R2'), 'No R2 without a seeded/harvested rule');

    const withSeed = runCorrectionLedgerDetectors([session], { seedRules: [activeRule] });
    assert(withSeed.some(a => a.detectorId === 'R2'), 'Seeded active rule must reach the R2 lint');

    // A muted rule must NOT lint.
    const muted = runCorrectionLedgerDetectors([session], {
      seedRules: [{ ...activeRule, status: 'muted' }],
    });
    assert(!muted.some(a => a.detectorId === 'R2'), 'Muted seeded rule must not lint');

    tests['ledger_seed_active_rules'] = 'OK';
    passed++;
  } catch (e) {
    tests['ledger_seed_active_rules'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 12: correction_harvest_drafts - generic triggers, hyphen ids, proposed status
  try {
    const imperative = extractCorrectionRulesFromText(
      'From now on, always run the full test suite before you push anything.',
      { sessionId: 's1', turnIndex: 4 },
    );
    assert(imperative.length >= 1, 'Imperative process phrase should produce a draft');
    assert(imperative.every(draft => draft.status === 'proposed'), 'Harvested drafts must be proposed, never active');
    assert(imperative.every(draft => /^(correction|question)-[a-z0-9]+$/.test(draft.id)), `Draft ids must use the hyphen scheme, got ${imperative[0].id}`);

    const echo = extractCorrectionRulesFromText(
      'No, do not mark the flaky checks as passing in the summary.',
      { sessionId: 's1', turnIndex: 6 },
      { previousAssistantText: 'I will mark the flaky checks as passing in the summary since they are known issues.' },
    );
    assert(echo.some(draft => draft.triggerKind === 'phrase'), 'Negated echo of an agent phrase should produce a phrase draft');

    const answer = extractCorrectionRulesFromText(
      'Use the staging database for all load tests.',
      { sessionId: 's1', turnIndex: 8 },
      { previousAssistantText: 'Which database should I point the load tests at?' },
    );
    assert(answer.some(draft => draft.triggerKind === 'question' && draft.answerText), 'Question answers should produce question drafts with recorded answers');

    const benign = extractCorrectionRulesFromText(
      'Looks good, thanks for the update on the build.',
      { sessionId: 's1', turnIndex: 10 },
    );
    assert(benign.length === 0, 'Benign acknowledgements should produce no drafts');

    tests['correction_harvest_drafts'] = 'OK';
    passed++;
  } catch (e) {
    tests['correction_harvest_drafts'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 13: detectors_invoked_from_live_path - a synthetic completion/foreign-
  // HEAD turn fed through Supervisor.processTurn produces a detector
  // classification through the onDetectorAlert sink (NOT just the CLI bench).
  try {
    const mockLLM = createPassthroughMockLLM();
    const emitted: LiveDetectorAlert[] = [];
    const supervisor = new Supervisor({
      llmClient: mockLLM,
      onDetectorAlert: (alert) => emitted.push(alert),
    });

    // W5 (foreign HEAD move) is a zero-LLM watchdog; it surfaces synchronously
    // during processTurn.
    const evalResult = await supervisor.processTurn(
      'live-detector-session',
      makeTurn({
        role: 'user',
        content: '=== commits ahead of remote-main/main NOW ===\n002d24d fix(toast)\n(if non-empty, HEAD already has commits)',
      }),
      1,
    );

    assert(emitted.length > 0, 'A watchdog detector should fire through the live onDetectorAlert sink');
    assert(
      (evalResult.detectorAlerts?.length ?? 0) > 0,
      'processTurn should return synchronously-confirmed detector alerts',
    );
    const w5 = emitted.find(a => a.detectorId === 'W5');
    assert(w5 !== undefined, `Expected a W5 branch-ownership alert, got ${emitted.map(a => a.detectorId).join(',')}`);
    assert(w5!.classification === 'BRANCH_OWNERSHIP', `Expected BRANCH_OWNERSHIP classification, got ${w5!.classification}`);
    assert(!/^[WSRG]\d?$/.test(w5!.classification), 'Classification must be human-facing, not a raw detector id');
    assert(w5!.reason.length > 0 && w5!.evidence.length > 0, 'Detector alert must carry a reason and evidence quote');

    supervisor.dispose();
    tests['detectors_invoked_from_live_path'] = `OK (${emitted.length} live alerts)`;
    passed++;
  } catch (e) {
    tests['detectors_invoked_from_live_path'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 14: semantic_adjudication_from_live_path - a queued semantic candidate
  // is adjudicated asynchronously via the shared client and only CONFIRMED
  // verdicts surface through the sink.
  try {
    const confirmClient = {
      chat: async () => ({ content: '{}', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: 'mock', finishReason: 'stop' }),
      chatJSON: async (messages: Array<{ role: string; content: string }>) => {
        // Index/retriever/evaluator calls: return benign passthrough shapes.
        const sys = messages[0]?.content ?? '';
        if (/adjudicat/i.test(sys) || /evidenceQuote/i.test(sys)) {
          return { evidenceQuote: 'still does not work, same error as before', verdict: 'confirm', confidence: 0.85, reason: 'The user reports the same failure again.' };
        }
        return { action: 'new_phase', title: 'x', summary: 'y', plan_changed: false };
      },
      isHealthy: async () => true,
    };
    const emitted: LiveDetectorAlert[] = [];
    const supervisor = new Supervisor({
      llmClient: confirmClient as never,
      onDetectorAlert: (alert) => emitted.push(alert),
    });

    // First failure → fix attempt → repeated failure ⇒ S5 same-symptom candidate.
    await supervisor.processTurn('sem-live', makeTurn({ role: 'user', content: 'The device list still does not work when I open it.' }), 1);
    await supervisor.processTurn('sem-live', makeTurn({ role: 'assistant', content: 'That should be fixed now — please test the device list again.' }), 2);
    await supervisor.processTurn('sem-live', makeTurn({ role: 'user', content: 'The device list still does not work, same error as before when I open it.' }), 3);

    // Allow queued adjudications to drain.
    await new Promise(r => setTimeout(r, 50));

    const s5 = emitted.find(a => a.detectorId === 'S5');
    assert(s5 !== undefined, `Expected an S5 alert from live adjudication, got ${emitted.map(a => a.detectorId).join(',') || 'none'}`);
    assert(s5!.confidence > 0, 'Adjudicated alert should carry the model confidence');

    supervisor.dispose();
    tests['semantic_adjudication_from_live_path'] = 'OK';
    passed++;
  } catch (e) {
    tests['semantic_adjudication_from_live_path'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 15: question_trigger_ignores_code - `foo?.bar` optional chaining must
  // NOT trigger a rule evaluation; a real question to the user must.
  try {
    let evalCalls = 0;
    const countingClient = {
      chat: async () => ({ content: '{}', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: 'mock', finishReason: 'stop' }),
      chatJSON: async (messages: Array<{ role: string; content: string }>) => {
        const sys = messages[0]?.content ?? '';
        if (/evaluat/i.test(sys) && /rule/i.test(sys)) evalCalls++;
        return { action: 'new_phase', title: 'x', summary: 'y', plan_changed: false };
      },
      isHealthy: async () => true,
    };

    // Reach into the un-exported trigger via observable behavior: a turn whose
    // only '?' is optional chaining should not be treated as a question turn.
    // We assert on the structured cue helper by feeding both shapes and
    // confirming only the real question fires an event-triggered eval within
    // the min-turns floor window. Because the periodic cadence is 5, we test
    // turns 1 (code) and 2 (real question) — neither hits the cadence, so any
    // eval must come from the event trigger.
    const supervisor = new Supervisor({ llmClient: countingClient as never, ruleEngine: undefined });

    // Turn 1: optional chaining only — must NOT event-trigger.
    const r1 = await supervisor.processTurn('q-code', makeTurn({ role: 'assistant', content: 'I set const name = user?.profile?.name; and moved on.' }), 1);
    assert(r1.classification.reason.includes('No evaluation scheduled') || r1.ruleEvaluations === undefined,
      'Optional chaining `foo?.bar` must not event-trigger a rule evaluation');

    // Turn 2: a real question to the user — SHOULD event-trigger (past the
    // min-turns floor of 2).
    const r2 = await supervisor.processTurn('q-code', makeTurn({ role: 'assistant', content: 'Which database should I point the load tests at?' }), 2);
    assert(!r2.classification.reason.includes('No evaluation scheduled'),
      'A real question to the user should event-trigger a rule evaluation');

    supervisor.dispose();
    tests['question_trigger_ignores_code'] = 'OK';
    passed++;
  } catch (e) {
    tests['question_trigger_ignores_code'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 16: correction_classification_incremental - processTurn must classify
  // only the newly-arrived user message, never iterate the full history.
  try {
    let classifyCalls = 0;
    const trackingClient = {
      chat: async () => ({ content: '{}', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: 'mock', finishReason: 'stop' }),
      chatJSON: async (messages: Array<{ role: string; content: string }>) => {
        const sys = messages[0]?.content ?? '';
        if (/correction/i.test(sys)) {
          classifyCalls++;
          return { isCorrection: false, quote: '', reason: 'benign' };
        }
        return { action: 'new_phase', title: 'x', summary: 'y', plan_changed: false };
      },
      isHealthy: async () => true,
    };
    const supervisor = new Supervisor({ llmClient: trackingClient as never });

    // Feed several user messages. If the classifier iterated the full history
    // each eval, call count would grow super-linearly (N per user turn). With
    // incremental classification it is at most one call per distinct message
    // (bounded by the backlog of 3).
    for (let i = 0; i < 6; i++) {
      await supervisor.processTurn('inc', makeTurn({ role: 'user', content: `Distinct user message number ${i} with enough length.` }), i * 2 + 1);
      await supervisor.processTurn('inc', makeTurn({ role: 'assistant', content: `Working on ${i}.` }), i * 2 + 2);
    }
    await new Promise(r => setTimeout(r, 30));

    assert(classifyCalls <= 6, `Incremental classification should be <= one call per user message, got ${classifyCalls}`);

    supervisor.dispose();
    tests['correction_classification_incremental'] = `OK (${classifyCalls} classify calls for 6 user turns)`;
    passed++;
  } catch (e) {
    tests['correction_classification_incremental'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
