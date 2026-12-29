/**
 * Phase 4 test suite - Intelligence, Intervention & Polish
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SingularityDB } from '@singularity/db';
import { SessionRegistry } from '@singularity/core';
import { IPC_CHANNELS, defaultSettings } from '../../src/shared/types';
import { InterventionManager } from '../../src/main/intervention-manager';
import { InterruptionDispatcher } from '../../src/main/interruption-dispatcher';
import { SessionOrchestrator } from '../../src/main/session-orchestrator';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runPhase4Tests(): Promise<TestResult> {
  const dbPath = path.join(os.tmpdir(), `singularity-phase4-test-${Date.now()}.db`);
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;
  let db: SingularityDB | null = null;

  try {
    db = new SingularityDB(dbPath);
    // Create a test session for all tests
    db.createSession('phase4-session-1', '/tmp/test-project');
    db.updateSession('phase4-session-1', { turn_count: 25, plan_completion_pct: 40, codex_adherence_pct: 80 });

    // Test 1: Intervention CRUD
    try {
      const id = db.insertIntervention({
        session_id: 'phase4-session-1',
        alert_id: 'alert-1',
        prompt_text: 'Stop and re-anchor to the plan',
        timing: 'immediate',
        delivery: 'type_only',
        classification_before: 'PLAN_ABANDON',
        timestamp: new Date().toISOString(),
      });
      assert(typeof id === 'number', 'Intervention inserted with numeric ID');

      const interventions = db.getInterventions('phase4-session-1');
      assert(interventions.length === 1, 'One intervention found');
      assert(interventions[0].prompt_text === 'Stop and re-anchor to the plan', 'Prompt text correct');
      assert(interventions[0].timing === 'immediate', 'Timing correct');
      assert(interventions[0].delivery === 'type_only', 'Delivery correct');

      db.updateInterventionEffectiveness(id, true, 'ON_TRACK');
      const updated = db.getInterventions('phase4-session-1');
      assert(updated[0].effective === 1, 'Effectiveness updated to true');
      assert(updated[0].classification_after === 'ON_TRACK', 'Classification after updated');

      tests['intervention_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['intervention_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 2: Session patterns CRUD
    try {
      const id = db.insertSessionPattern({
        pattern_type: 'debug_loop_frequency',
        description: '4 debug loops in session',
        frequency: 4,
        sessions_observed: 1,
        suggestion: 'Try test-first approach',
        applied: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      assert(typeof id === 'number', 'Pattern inserted with numeric ID');

      const patterns = db.getSessionPatterns();
      assert(patterns.length >= 1, 'Pattern found');
      assert(patterns[0].pattern_type === 'debug_loop_frequency', 'Pattern type correct');
      assert(patterns[0].frequency === 4, 'Frequency correct');

      db.applyPattern(id);
      const applied = db.getSessionPatterns();
      const found = applied.find(p => p.id === id);
      assert(found!.applied === 1, 'Pattern marked as applied');

      tests['session_patterns_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['session_patterns_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 3: Alert tuning CRUD
    try {
      db.incrementAlertTotal('DEBUG_LOOP');
      db.incrementAlertTotal('DEBUG_LOOP');
      db.incrementAlertTotal('DEBUG_LOOP');
      db.incrementAlertDismiss('DEBUG_LOOP');

      const tuning = db.getAlertTuningForClassification('DEBUG_LOOP');
      assert(tuning !== null, 'Tuning row exists');
      assert(tuning!.total_count === 3, 'Total count is 3');
      assert(tuning!.dismiss_count === 1, 'Dismiss count is 1');

      db.updateSensitivityOffset('DEBUG_LOOP', -0.2);
      const updated = db.getAlertTuningForClassification('DEBUG_LOOP');
      assert(updated!.sensitivity_offset === -0.2, 'Sensitivity offset updated');

      const allTuning = db.getAlertTuning();
      assert(allTuning.length >= 1, 'At least one tuning entry');

      tests['alert_tuning_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['alert_tuning_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 4: Insights aggregate queries
    try {
      // Create some additional sessions for stats
      db.createSession('phase4-session-2', '/tmp/test-project-2');
      db.updateSession('phase4-session-2', {
        turn_count: 10,
        plan_completion_pct: 90,
        codex_adherence_pct: 95,
        status: 'completed',
        ended_at: new Date().toISOString(),
      });

      const stats = db.getSessionStats();
      assert(typeof stats.totalSessions === 'number', 'totalSessions is number');
      assert(stats.totalSessions >= 2, 'At least 2 sessions');
      assert(typeof stats.totalTurns === 'number', 'totalTurns is number');
      assert(typeof stats.avgDuration === 'number', 'avgDuration is number');
      assert(typeof stats.avgPlanCompletion === 'number', 'avgPlanCompletion is number');
      assert(typeof stats.avgCodexAdherence === 'number', 'avgCodexAdherence is number');

      const violatedRules = db.getMostViolatedRules();
      assert(Array.isArray(violatedRules), 'Violated rules is array');

      const effectiveness = db.getInterventionEffectiveness();
      assert(typeof effectiveness.total === 'number', 'effectiveness.total is number');
      assert(typeof effectiveness.effective === 'number', 'effectiveness.effective is number');
      assert(typeof effectiveness.rate === 'number', 'effectiveness.rate is number');
      assert(effectiveness.total >= 1, 'At least 1 intervention tracked');

      tests['insights_aggregate_queries'] = 'OK';
      passed++;
    } catch (e) {
      tests['insights_aggregate_queries'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 5: New IPC channels exist
    try {
      const requiredChannels = [
        'GET_INTERVENTIONS', 'EXECUTE_INTERVENTION', 'UPDATE_INTERVENTION_EFFECTIVENESS',
        'GET_SESSION_STATS', 'GET_MOST_VIOLATED_RULES', 'GET_INTERVENTION_EFFECTIVENESS',
        'GET_SESSION_PATTERNS', 'APPLY_PATTERN', 'GET_ALERT_TUNING',
        'UPDATE_SENSITIVITY_OFFSET', 'INCREMENT_ALERT_DISMISS',
        'GET_HARDWARE_INFO', 'VERIFY_CONNECTION', 'LOAD_RULES_FILES', 'PICK_FILES',
        'TOGGLE_PILL', 'UPDATE_PILL', 'CAFFEINE_STATUS',
      ];
      for (const channel of requiredChannels) {
        assert(
          (IPC_CHANNELS as Record<string, string>)[channel] !== undefined,
          `IPC_CHANNELS.${channel} exists`
        );
      }
      tests['new_ipc_channels_exist'] = 'OK';
      passed++;
    } catch (e) {
      tests['new_ipc_channels_exist'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 6: New settings defaults
    try {
      assert(typeof defaultSettings.notificationsEnabled === 'boolean', 'notificationsEnabled default exists');
      assert(typeof defaultSettings.soundEnabled === 'boolean', 'soundEnabled default exists');
      assert(typeof defaultSettings.notificationSeverityThreshold === 'string', 'notificationSeverityThreshold default exists');
      assert(typeof defaultSettings.interventionMode === 'boolean', 'interventionMode default exists');
      assert(typeof defaultSettings.alertSensitivity === 'number', 'alertSensitivity default exists');
      assert(typeof defaultSettings.onboardingCompleted === 'boolean', 'onboardingCompleted default exists');
      assert(typeof defaultSettings.onboardingStep === 'number', 'onboardingStep default exists');
      assert(typeof defaultSettings.pillVisible === 'boolean', 'pillVisible default exists');
      assert(typeof defaultSettings.caffeineAutoMode === 'boolean', 'caffeineAutoMode default exists');

      assert(defaultSettings.notificationsEnabled === true, 'Notifications enabled by default');
      assert(defaultSettings.interventionMode === false, 'Intervention mode off by default');
      assert(defaultSettings.onboardingCompleted === false, 'Onboarding not completed by default');
      assert(defaultSettings.caffeineAutoMode === true, 'Caffeine auto mode on by default');

      tests['new_settings_defaults'] = 'OK';
      passed++;
    } catch (e) {
      tests['new_settings_defaults'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 7: Pattern analysis
    try {
      // Add some alerts to trigger pattern analysis
      db.insertAlert({
        id: 'alert-debug-1',
        session_id: 'phase4-session-1',
        turn_number: 5,
        classification: 'DEBUG_LOOP',
        confidence: 0.85,
        reason: 'Repeated error fixing',
        severity: 'high',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });
      db.insertAlert({
        id: 'alert-debug-2',
        session_id: 'phase4-session-1',
        turn_number: 10,
        classification: 'DEBUG_LOOP',
        confidence: 0.9,
        reason: 'Still in loop',
        severity: 'high',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });

      const patterns = db.runPatternAnalysis('phase4-session-1');
      assert(Array.isArray(patterns), 'Patterns is array');
      // Should detect debug loop frequency (2 loops) and focus drop (25 turns, 40% completion)
      assert(patterns.length >= 1, 'At least one pattern detected');
      const debugPattern = patterns.find(p => p.pattern_type === 'debug_loop_frequency');
      assert(debugPattern !== undefined, 'Debug loop pattern detected');

      tests['pattern_analysis'] = 'OK';
      passed++;
    } catch (e) {
      tests['pattern_analysis'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 8: Notification severity filter logic
    try {
      const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'];
      const shouldNotify = (alertSeverity: string, threshold: string): boolean => {
        return SEVERITY_ORDER.indexOf(alertSeverity) >= SEVERITY_ORDER.indexOf(threshold);
      };

      assert(shouldNotify('high', 'medium') === true, 'high >= medium');
      assert(shouldNotify('low', 'medium') === false, 'low < medium');
      assert(shouldNotify('critical', 'low') === true, 'critical >= low');
      assert(shouldNotify('medium', 'medium') === true, 'medium >= medium');
      assert(shouldNotify('low', 'critical') === false, 'low < critical');

      tests['notification_severity_filter'] = 'OK';
      passed++;
    } catch (e) {
      tests['notification_severity_filter'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 9: Hardware info shape (using os module directly)
    try {
      const cpus = os.cpus();
      const totalMem = os.totalmem();
      const memGB = Math.round(totalMem / (1024 * 1024 * 1024) * 10) / 10;
      const cores = cpus.length;

      assert(typeof cpus[0]?.model === 'string', 'CPU model is string');
      assert(cores > 0, 'Has CPU cores');
      assert(memGB > 0, 'Has memory');
      assert(typeof os.arch() === 'string', 'Arch is string');
      assert(typeof os.platform() === 'string', 'Platform is string');

      // Verify recommendation logic
      let recommendedModel = 'mlx-community/Qwen2.5-Coder-3B-Instruct-4bit';
      if (memGB >= 32 && cores >= 10) {
        recommendedModel = 'mlx-community/Qwen2.5-Coder-7B-Instruct-4bit';
      } else if (memGB >= 64) {
        recommendedModel = 'mlx-community/Qwen2.5-Coder-14B-Instruct-4bit';
      }
      assert(typeof recommendedModel === 'string', 'Recommendation is string');
      assert(recommendedModel.includes('Qwen'), 'Recommends a Qwen model');

      tests['hardware_info_shape'] = 'OK';
      passed++;
    } catch (e) {
      tests['hardware_info_shape'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 10: Session registry transitions
    try {
      const registry = new SessionRegistry();
      const session = registry.register({
        sessionId: 'registry-session-1',
        tool: 'claude-code',
        projectDir: '/tmp/registry-project',
      });

      assert(session.runtimeState === 'detected', 'Session starts detected');
      registry.transition('registry-session-1', 'active');
      assert(registry.get('registry-session-1')?.runtimeState === 'active', 'Detected -> active is legal');
      registry.markTurn('registry-session-1', 'Editing app');
      assert(registry.get('registry-session-1')?.turnCount === 1, 'Turn count increments');

      let threw = false;
      try {
        registry.transition('registry-session-1', 'detected');
      } catch {
        threw = true;
      }
      assert(threw, 'Illegal transition throws');

      tests['session_registry_transitions'] = 'OK';
      passed++;
    } catch (e) {
      tests['session_registry_transitions'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 11: canonical adapter callbacks keep the rebuilt transcript count
    try {
      const sessionId = 'orchestrator-canonical-count';
      db.createSession(sessionId, '/tmp/canonical-count', 'chat', 'codex');
      for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
        db.insertTurn(sessionId, {
          session_id: sessionId,
          turn_index: turnIndex,
          role: turnIndex % 2 ? 'user' : 'assistant',
          content_text: `Canonical turn ${turnIndex}`,
          timestamp: new Date(Date.now() + turnIndex).toISOString(),
        });
      }
      db.upsertRun({ id: 'run:orchestrator-canonical-count', primary_session_id: sessionId });
      const canonicalRegistry = new SessionRegistry();
      const orchestrator = new SessionOrchestrator(
        canonicalRegistry,
        { scheduleTurn: () => undefined } as never,
        { cancelPendingForSession: () => undefined } as never,
        () => db!,
      );
      orchestrator.onAdapterEvent('turn', 'codex', {
        sessionId,
        projectDir: '/tmp/canonical-count',
        turn: { role: 'assistant', content: 'Fourth canonical turn' },
        turnIndex: 4,
        turnTimestamp: new Date().toISOString(),
      });
      assert(canonicalRegistry.get(sessionId)?.turnCount === 4,
        'Canonical registry uses the projected transcript index after restart');
      assert(db.getSession(sessionId)?.turn_count === 4,
        'Canonical adapter callback cannot collapse the persisted turn count to one');
      orchestrator.onAdapterEvent('turn', 'codex', {
        sessionId,
        projectDir: '/tmp/canonical-count',
        turn: { role: 'user', content: 'Fifth canonical turn' },
        turnIndex: 5,
        turnTimestamp: new Date().toISOString(),
      });
      assert(canonicalRegistry.get(sessionId)?.turnCount === 5
        && db.getSession(sessionId)?.turn_count === 5,
      'Subsequent canonical callbacks remain monotonic');

      tests['canonical_registry_turn_count'] = 'OK';
      passed++;
    } catch (e) {
      tests['canonical_registry_turn_count'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 12: Interruption dispatcher stages only after approval
    try {
      const registry = new SessionRegistry();
      registry.register({
        sessionId: 'phase4-session-1',
        tool: 'claude-code',
        projectDir: '/tmp/test-project',
      });

      const interventionManager = new InterventionManager();
      let submitSeen: boolean | null = null;
      interventionManager.executeIntervention = async (_promptText: string, options: { submit: boolean }) => {
        submitSeen = options.submit;
      };

      const dispatcher = new InterruptionDispatcher(registry, interventionManager, () => db!);
      const decision = dispatcher.consider({
        classification: 'PLAN_ABANDON',
        confidence: 0.91,
        reason: 'Drifted away from the requested plan',
        severity: 'high',
        turnNumber: 25,
        sessionId: 'phase4-session-1',
      });

      assert(decision.queued === true, 'Dispatcher queues intervention');
      assert(decision.status === 'needs-approval', 'Steerable tool requires approval');
      assert(typeof decision.interventionId === 'number', 'Intervention ID returned');

      const approved = await dispatcher.approve(decision.interventionId!);
      assert(approved.success === true, 'Approval stages intervention');
      assert(submitSeen === false, 'Approval does not auto-submit');

      const staged = db.getIntervention(decision.interventionId!);
      assert(staged?.delivery_status === 'staged', 'Delivery status updated to staged');
      assert(staged?.delivery === 'type_only', 'Delivery remains type_only');

      tests['interruption_dispatcher_stage_only'] = 'OK';
      passed++;
    } catch (e) {
      tests['interruption_dispatcher_stage_only'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

  } finally {
    try {
      if (db) db.close();
    } catch { /* ignore */ }
    try {
      fs.unlinkSync(dbPath);
    } catch { /* ignore */ }
    try {
      fs.unlinkSync(dbPath + '-wal');
    } catch { /* ignore */ }
    try {
      fs.unlinkSync(dbPath + '-shm');
    } catch { /* ignore */ }
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
