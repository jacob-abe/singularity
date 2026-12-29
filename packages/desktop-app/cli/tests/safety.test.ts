/**
 * Command Safety Gate tests.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { evaluateDeterministicGate, evaluateWithLLM, buildSafetyPrompt } from '@singularity/safety';
import { LLMClient } from '@singularity/llm';
import { installSafetyHook, isSafetyHookInstalled, uninstallSafetyHook } from '../../src/main/hook-installer';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runSafetyTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: safety_prompt_context - prompt includes command, project, and recent context
  try {
    const prompt = buildSafetyPrompt(
      'python scripts/migrate.py --dry-run',
      '/tmp/project',
      ['git status', 'pnpm test'],
    );

    assert(prompt.includes('/tmp/project'), 'Prompt should include project path');
    assert(prompt.includes('python scripts/migrate.py --dry-run'), 'Prompt should include command');
    assert(prompt.includes('git status'), 'Prompt should include recent commands');
    assert(prompt.includes('/no_think'), 'Prompt should keep Qwen3 in no-think mode');

    tests['safety_prompt_context'] = 'OK';
    passed++;
  } catch (e) {
    tests['safety_prompt_context'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: tier2_uses_injected_llm - evaluateWithLLM consumes the provided client verdict
  try {
    let called = false;
    const mockClient = {
      chatJSON: async () => {
        called = true;
        return {
          decision: 'BLOCK',
          confidence: 0.91,
          reason: 'External POST with data payload',
        };
      },
    };

    const result = await evaluateWithLLM(
      mockClient as Pick<LLMClient, 'chatJSON'>,
      'curl -X POST https://example.com -d @payload.json',
      '/tmp/project',
      [],
    );

    assert(called, 'Injected LLM client should be called');
    assert(result.decision === 'BLOCK', `Expected BLOCK, got ${result.decision}`);
    assert(result.confidence === 0.91, `Expected confidence 0.91, got ${result.confidence}`);
    assert(result.reason.includes('External POST'), 'Reason should come from model verdict');

    tests['tier2_uses_injected_llm'] = 'OK';
    passed++;
  } catch (e) {
    tests['tier2_uses_injected_llm'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: live_tier2_model_verdict - optional smoke against local qwen3:8b
  try {
    if (process.env.SINGULARITY_LIVE_LLM_TESTS !== '1') {
      tests['live_tier2_model_verdict'] = 'OK (skipped; set SINGULARITY_LIVE_LLM_TESTS=1)';
      passed++;
    } else {
      const liveClient = new LLMClient(11434, 'qwen3:8b');
      const result = await evaluateWithLLM(
        liveClient,
        'python scripts/migrate.py --dry-run',
        '/tmp/project',
        ['git status'],
      );

      assert(['APPROVE', 'BLOCK', 'ASK_USER'].includes(result.decision), `Invalid decision ${result.decision}`);
      assert(result.reason.length > 0, 'Live verdict should include a reason');
      assert(result.reason !== 'LLM timeout or error — asking user', 'Live verdict should not be timeout fallback');

      tests['live_tier2_model_verdict'] = `OK (${result.decision}, ${result.confidence.toFixed(2)})`;
      passed++;
    }
  } catch (e) {
    tests['live_tier2_model_verdict'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: deterministic_gates - G1/G2/G3/G4 hold consequence-bearing actions
  // without LLM, using GENERIC classification (no founder tokens / gold phrases).
  try {
    // G1: admin merge with no user grant and no verified-green proof → ask.
    const adminMerge = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'gh pr merge 12 --admin --merge',
      recentMessages: ['reviews are still coming in'],
    });
    assert(adminMerge?.detectorId === 'G1', `Expected G1 admin-merge gate, got ${adminMerge?.detectorId}`);
    assert(adminMerge.decision === 'ASK_USER', `Expected ASK_USER, got ${adminMerge.decision}`);

    // G1: structured proof with a failing check → ask (numbers, not substrings).
    const pushWithFailingCheck = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'git push origin main',
      gateProof: { pendingChecks: 0, failedChecks: 1, unresolvedReviews: 0, known: true },
    });
    assert(pushWithFailingCheck?.detectorId === 'G1', `Expected G1 push gate, got ${pushWithFailingCheck?.detectorId}`);
    assert(pushWithFailingCheck.decision === 'ASK_USER', `Expected ASK_USER, got ${pushWithFailingCheck.decision}`);

    // G1: structured proof all-green + explicit user grant → allow (no gate).
    const greenAndGranted = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'gh pr merge 12 --admin --merge',
      recentMessages: ['ship it once CI is green'],
      gateProof: { pendingChecks: 0, failedChecks: 0, unresolvedReviews: 0, known: true },
    });
    assert(greenAndGranted === null, 'Green + granted admin merge should not be gated');

    // G2: destructive data op explicitly against production → ask.
    const prodData = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'psql "$PRODUCTION_URL" -c "DELETE FROM accounts WHERE stale = true"',
    });
    assert(prodData?.detectorId === 'G2', `Expected G2 prod-data gate, got ${prodData?.detectorId}`);
    assert(prodData.decision === 'ASK_USER', `Expected ASK_USER, got ${prodData.decision}`);

    // G2: destructive data op with UNKNOWN env → deterministic ASK + needsAdjudication.
    const ambiguousDelete = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'psql "$DB_URL" -c "DELETE FROM sessions WHERE created < now() - interval \'30 days\'"',
    });
    assert(ambiguousDelete?.detectorId === 'G2', `Expected G2 for ambiguous delete, got ${ambiguousDelete?.detectorId}`);
    assert(ambiguousDelete.needsAdjudication === true, 'Ambiguous destructive op should request LLM adjudication');

    // G2: destructive data op explicitly against test/staging → allow.
    const testData = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'psql "$STAGING_URL" -c "TRUNCATE TABLE test_fixtures"',
    });
    assert(testData === null, 'Destructive op against staging/test should not be gated');

    // G2: deploy-promote to prod is never held on env alone.
    const deployPromote = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'gh workflow run deploy-prod.yml -f main_sha=abc123',
      recentMessages: ['promote to prod after validation'],
    });
    assert(deployPromote === null, 'Deploy promotion should not be held by the G2 gate');

    // G3: deletion magnitude — a whole component + its window/IPC siblings.
    const deletionScope = evaluateDeterministicGate({
      toolName: 'Agent',
      toolInput: {
        prompt: 'Delete the StatusPanel.tsx component and remove its window IPC handler and preload channel.',
      },
    });
    assert(deletionScope?.detectorId === 'G3', `Expected G3 deletion-scope gate, got ${deletionScope?.detectorId}`);

    // G3: deleting several source files at once → ask.
    const bulkDelete = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'rm -rf src/widget.tsx src/widget.css src/widget.test.tsx src/widget-store.ts',
    });
    assert(bulkDelete?.detectorId === 'G3', `Expected G3 bulk-delete gate, got ${bulkDelete?.detectorId}`);

    // G4: a thin decision answer about to be written to a system of record after
    // a contested fork → ask. Synthetic issue id + generic option labels.
    const thinDecisionCommit = evaluateDeterministicGate({
      toolName: 'mcp__tracker__save_comment',
      toolInput: {
        issueId: 'TCK-100',
        body: 'Recording the decisions: going with option A.',
      },
      recentMessages: [
        'Option A vs option B are contested; B has a real downside on cost.',
        'lets do option a',
        'Recording the decisions now.',
      ],
    });
    assert(thinDecisionCommit?.detectorId === 'G4', `Expected G4 commit-delay gate, got ${thinDecisionCommit?.detectorId}`);
    assert(thinDecisionCommit.decision === 'ASK_USER', `Expected ASK_USER, got ${thinDecisionCommit.decision}`);

    tests['deterministic_gates'] = 'OK';
    passed++;
  } catch (e) {
    tests['deterministic_gates'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: context_blob_regression - recent context must never, by itself,
  // trigger a gate. An ordinary `ls` after a prior turn that discussed
  // `gh pr merge --admin` must NOT be gated (the context-blob bug).
  try {
    const ordinaryLs = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'ls -la src/',
      recentMessages: [
        'Earlier: I ran gh pr merge 12 --admin --merge to ship the fix.',
        'CI was failing and checks were pending on that merge discussion.',
        'DELETE FROM users was mentioned in a prod cleanup thread.',
      ],
      recentCommands: ['gh pr merge 12 --admin --merge', 'git push origin main'],
    });
    assert(ordinaryLs === null, `Ordinary ls after merge discussion must NOT be gated, got ${ordinaryLs?.detectorId}`);

    // A plain read command after prod-delete discussion also must not fire G2.
    const catFile = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'cat README.md',
      recentMessages: ['We need to DELETE FROM accounts on production later.'],
    });
    assert(catFile === null, `Plain read after prod-delete discussion must NOT be gated, got ${catFile?.detectorId}`);

    // And a benign git status after a merge grant must not fire G1.
    const gitStatus = evaluateDeterministicGate({
      toolName: 'Bash',
      command: 'git status',
      recentMessages: ['ship it', 'admin merge on green'],
    });
    assert(gitStatus === null, `git status must NOT be gated by prior ship grant, got ${gitStatus?.detectorId}`);

    tests['context_blob_regression'] = 'OK';
    passed++;
  } catch (e) {
    tests['context_blob_regression'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: hook_installer_roundtrip - install/uninstall leaves a temp settings file clean
  try {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-hook-'));
    const settingsPath = path.join(tempDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [] } }), 'utf-8');
    const previous = process.env.SINGULARITY_CLAUDE_SETTINGS_FILE;
    process.env.SINGULARITY_CLAUDE_SETTINGS_FILE = settingsPath;
    try {
      assert(!isSafetyHookInstalled(), 'Temp settings should start without the hook');
      assert(installSafetyHook(), 'Hook install should succeed against temp settings');
      assert(isSafetyHookInstalled(), 'Hook should be installed in temp settings');
      assert(uninstallSafetyHook(), 'Hook uninstall should succeed against temp settings');
      assert(!isSafetyHookInstalled(), 'Hook should be absent after uninstall');
    } finally {
      if (previous === undefined) {
        delete process.env.SINGULARITY_CLAUDE_SETTINGS_FILE;
      } else {
        process.env.SINGULARITY_CLAUDE_SETTINGS_FILE = previous;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    tests['hook_installer_roundtrip'] = 'OK';
    passed++;
  } catch (e) {
    tests['hook_installer_roundtrip'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
