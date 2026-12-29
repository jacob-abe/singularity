/**
 * Database test suite
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SingularityDB } from '@singularity/db';
import {
  buildSessionReviewEvidenceBundle,
  buildSessionReviewDataSnapshot,
  SESSION_REVIEW_LIMITS,
} from '../../src/main/session-review-data';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runDbTests(): Promise<TestResult> {
  const dbPath = path.join(os.tmpdir(), `singularity-test-${Date.now()}.db`);
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;
  let db: SingularityDB | null = null;

  try {
    // Test 1: Schema creation
    try {
      db = new SingularityDB(dbPath);
      tests['schema_creation'] = 'OK';
      passed++;
    } catch (e) {
      tests['schema_creation'] = `FAIL: ${(e as Error).message}`;
      failed++;
      return { success: false, data: { passed, failed, tests }, error: 'Schema creation failed' };
    }

    // Test 2: Session CRUD
    try {
      db.createSession('test-session-1', '/tmp/project');
      const session = db.getSession('test-session-1');
      assert(session !== null, 'Session created');
      assert(session!.project_path === '/tmp/project', 'Project path correct');
      assert(session!.status === 'active', 'Default status is active');

      db.updateSession('test-session-1', { title: 'Test Session', turn_count: 5 });
      const updated = db.getSession('test-session-1');
      assert(updated!.title === 'Test Session', 'Title updated');
      assert(updated!.turn_count === 5, 'Turn count updated');
      assert(updated!.ide_source === 'claude-code', 'Default ide_source is claude-code');
      assert(updated!.active_alert_count === 0, 'Default active alert count is zero');
      assert(updated!.live === 0, 'Default live flag is false');

      const active = db.getActiveSessions();
      assert(active.length >= 1, 'Active sessions found');

      db.createSession('test-session-codex', '/tmp/project', 'chat', 'codex', 'codex-native-id');
      const codexSession = db.getSession('test-session-codex');
      assert(codexSession !== null, 'Codex session created');
      assert(codexSession!.ide_source === 'codex', 'Widened ide_source accepts codex');
      assert(codexSession!.tool_external_id === 'codex-native-id', 'Tool external id stored');
      db.setSessionLive('test-session-codex', true);
      db.setSessionLastClassification('test-session-codex', 'DRIFTING');
      const overview = db.listSessionsForOverview({ tool: 'codex' });
      assert(overview.length === 1, 'Overview filters by tool');
      assert(overview[0].live === 1, 'Overview row includes live flag');
      assert(overview[0].last_classification === 'DRIFTING', 'Overview row includes last classification');

      tests['session_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['session_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 3: Turn insertion and retrieval
    try {
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 1,
        role: 'user',
        content_text: 'Please build the hello world feature.',
        timestamp: new Date().toISOString(),
      });
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 2,
        role: 'assistant',
        content_text: 'Hi there',
        tools_used: JSON.stringify([{ tool_name: 'Edit' }]),
        timestamp: new Date().toISOString(),
      });

      const turns = db.getTurns('test-session-1');
      assert(turns.length === 2, 'Two turns inserted');
      assert(turns[0].role === 'user', 'First turn is user');
      assert(turns[1].tools_used !== undefined, 'Assistant has tools_used');

      const pinnedAsks = db.getPinnedAsks('test-session-1');
      assert(pinnedAsks.length === 1, 'Substantive user turn pinned');
      assert(pinnedAsks[0].kind === 'task', 'Pinned ask kind defaults to task');
      assert(pinnedAsks[0].verbatim_text === 'Please build the hello world feature.', 'Pinned ask keeps verbatim text');

      const recent = db.getRecentTurns('test-session-1', 1);
      assert(recent.length === 1, 'Recent turns limited');
      assert(recent[0].turn_index === 2, 'Most recent turn first');

      tests['turn_insert_retrieve'] = 'OK';
      passed++;
    } catch (e) {
      tests['turn_insert_retrieve'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 3b: Pinned ask classification
    try {
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 3,
        role: 'user',
        content_text: 'The app is broken; the blank window still appears after launch.',
        timestamp: new Date().toISOString(),
      });
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 4,
        role: 'user',
        content_text: 'Wrong diagnosis, try again and verify the actual DMG.',
        timestamp: new Date().toISOString(),
      });
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 5,
        role: 'user',
        content_text: 'Please preserve\nthis exact\nformat in the report.',
        timestamp: new Date().toISOString(),
      });

      const bugReports = db.getPinnedAsks('test-session-1', 'bug-report');
      const corrections = db.getPinnedAsks('test-session-1', 'correction');
      const allPinnedAsks = db.getPinnedAsks('test-session-1');
      assert(bugReports.length === 1, 'Bug-report ask classified');
      assert(corrections.length === 1, 'Correction ask classified');
      assert(corrections[0].verbatim_text.includes('Wrong diagnosis'), 'Correction preserves user words');
      assert(allPinnedAsks.some(ask => ask.verbatim_text.includes('preserve\nthis exact\nformat')), 'Pinned ask preserves original whitespace');

      tests['pinned_asks'] = 'OK';
      passed++;
    } catch (e) {
      tests['pinned_asks'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 3c: Pinned asks are capped per session (pruning keeps most recent)
    try {
      const now = new Date().toISOString();
      for (let i = 0; i < 260; i++) {
        db.savePinnedAsk({
          session_id: 'test-session-1',
          turn_index: 1000 + i,
          kind: 'task',
          verbatim_text: `pinned ask number ${i}`,
          created_at: now,
        });
      }
      const all = db.getPinnedAsks('test-session-1');
      assert(all.length <= 200, `Pinned asks capped at 200, got ${all.length}`);
      // Oldest (turn_index 1000) must be pruned; newest (turn_index 1259) kept.
      assert(!all.some(a => a.turn_index === 1000), 'Oldest pinned ask pruned');
      assert(all.some(a => a.turn_index === 1259), 'Newest pinned ask retained');

      tests['pinned_asks_pruning'] = 'OK';
      passed++;
    } catch (e) {
      tests['pinned_asks_pruning'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 4: Sub-agent insert/query
    try {
      db.insertSubAgent({
        agent_id: 'agent-abc123',
        session_id: 'test-session-1',
        description: 'Test sub-agent',
        status: 'running',
        turn_count: 0,
        spawned_at: new Date().toISOString(),
      });

      const agents = db.getSubAgents('test-session-1');
      assert(agents.length === 1, 'Sub-agent inserted');
      assert(agents[0].agent_id === 'agent-abc123', 'Agent ID correct');

      db.updateSubAgent('agent-abc123', { status: 'completed', turn_count: 10 });
      const updated = db.getSubAgent('agent-abc123');
      assert(updated!.status === 'completed', 'Status updated');
      assert(updated!.turn_count === 10, 'Turn count updated');

      tests['sub_agent_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['sub_agent_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 5: Task action insert/query
    try {
      db.insertTaskAction({
        session_id: 'test-session-1',
        task_id: '1',
        action: 'create',
        subject: 'Build feature X',
        turn_index: 1,
        timestamp: new Date().toISOString(),
      });
      db.insertTaskAction({
        session_id: 'test-session-1',
        task_id: '1',
        action: 'update',
        status: 'in_progress',
        turn_index: 2,
        timestamp: new Date().toISOString(),
      });

      const actions = db.getTaskActions('test-session-1');
      assert(actions.length === 2, 'Two task actions');
      assert(actions[0].action === 'create', 'First is create');
      assert(actions[1].action === 'update', 'Second is update');

      const graph = db.getTaskGraph('test-session-1');
      assert(graph.tasks.length === 2, 'Task graph has tasks');
      assert(graph.subAgents.length === 1, 'Task graph has sub-agents');

      tests['task_action_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['task_action_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 6: Checkpoint insert/query/latest
    try {
      db.insertCheckpoint({
        session_id: 'test-session-1',
        checkpoint_type: 'phase_complete',
        turn_number: 5,
        current_phase: 'Phase 1',
        summary: 'Phase 1 complete',
        timestamp: new Date().toISOString(),
      });
      db.insertCheckpoint({
        session_id: 'test-session-1',
        checkpoint_type: 'compaction_impending',
        turn_number: 10,
        summary: 'Compaction about to happen',
        timestamp: new Date().toISOString(),
      });

      const latest = db.getLatestCheckpoint('test-session-1');
      assert(latest !== null, 'Latest checkpoint exists');
      assert(latest!.turn_number === 10, 'Latest is most recent');

      const all = db.getCheckpoints('test-session-1');
      assert(all.length === 2, 'Two checkpoints');

      const byType = db.getCheckpointsByType('test-session-1', 'phase_complete');
      assert(byType.length === 1, 'One phase_complete checkpoint');

      tests['checkpoint_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['checkpoint_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 7: Cursor persistence
    try {
      db.setCursor('/path/to/session.jsonl', 42);
      const cursor = db.getCursor('/path/to/session.jsonl');
      assert(cursor === 42, 'Cursor value correct');

      db.setCursor('/path/to/session.jsonl', 100);
      const updated = db.getCursor('/path/to/session.jsonl');
      assert(updated === 100, 'Cursor updated');

      const missing = db.getCursor('/nonexistent.jsonl');
      assert(missing === null, 'Missing cursor returns null');

      tests['cursor_persistence'] = 'OK';
      passed++;
    } catch (e) {
      tests['cursor_persistence'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 8: Settings
    try {
      db.setSetting('theme', 'dark');
      assert(db.getSetting('theme') === 'dark', 'Setting stored');

      db.setSetting('theme', 'light');
      assert(db.getSetting('theme') === 'light', 'Setting updated');

      assert(db.getSetting('nonexistent') === null, 'Missing setting returns null');

      tests['settings'] = 'OK';
      passed++;
    } catch (e) {
      tests['settings'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 9: Correction ledger rules
    try {
      const now = new Date().toISOString();
      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 6,
        role: 'user',
        content_text: 'From now on, fix pre-existing issues in this session instead of leaving them for later.',
        timestamp: now,
      });

      const harvestedRules = db.getCorrectionRules('proposed');
      const harvested = harvestedRules.find(rule => rule.id.startsWith('correction-'));
      assert(harvested !== undefined, 'Correction rule harvested from user turn');
      assert(harvested!.status === 'proposed', 'Harvested rules land as proposed, never active');
      assert(harvested!.verbatim_correction.includes('pre-existing issues'), 'Harvested rule stores source correction');
      const rulesAfterHarvest = db.getCorrectionRules().length;

      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 7,
        role: 'user',
        content_text: 'Review summary: the release checklist still has three open items; the deployment was observed carefully and the remaining checks are being watched. This is only a summary paragraph, not a standing instruction.',
        timestamp: now,
      });
      assert(
        db.getCorrectionRules().length === rulesAfterHarvest,
        'Benign summary paragraphs do not harvest correction rules',
      );

      db.insertTurn('test-session-1', {
        session_id: 'test-session-1',
        turn_index: 8,
        role: 'user',
        content_text: 'Never push directly to the release branch without a review.',
        timestamp: now,
      });
      const imperativeRule = db.getCorrectionRules('proposed')
        .find(rule => rule.verbatim_correction.includes('Never push directly'));
      assert(imperativeRule !== undefined, 'Concise imperative process instruction is harvested');

      db.upsertCorrectionRule({
        id: 'rule-fix-in-session',
        scope: 'workspace',
        text: 'Fix blocking issues in-session instead of leaving follow-ups.',
        why: 'User corrected the agent after it tried to defer a pre-existing issue.',
        source_session_id: 'test-session-1',
        source_transcript: 'test-session-1.jsonl',
        source_turn_index: 4,
        verbatim_correction: 'Wrong diagnosis, try again and verify the actual DMG.',
        trigger_kind: 'phrase',
        status: 'proposed',
        hit_count: 0,
        created_at: now,
        updated_at: now,
      });

      let correctionRules = db.getCorrectionRules();
      const manualRule = correctionRules.find(rule => rule.id === 'rule-fix-in-session');
      assert(manualRule !== undefined, 'Correction rule inserted');
      assert(manualRule!.status === 'proposed', 'Correction rule defaults to proposed in test row');
      assert(manualRule!.verbatim_correction.includes('Wrong diagnosis'), 'Correction rule stores source correction');

      db.setCorrectionRuleStatus('rule-fix-in-session', 'active');
      correctionRules = db.getCorrectionRules('active');
      assert(correctionRules.length === 1, 'Correction rule status updates to active');

      db.incrementCorrectionRuleHit('rule-fix-in-session');
      correctionRules = db.getCorrectionRules('active');
      assert(correctionRules[0].hit_count === 1, 'Correction rule hit count increments');

      db.setCorrectionRuleStatus('rule-fix-in-session', 'muted');
      assert(db.getCorrectionRules('active').length === 0, 'Muted correction rule leaves active list');

      tests['correction_rules'] = 'OK';
      passed++;
    } catch (e) {
      tests['correction_rules'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 10: Multi-tool persistence contracts
    try {
      db.insertAlert({
        id: 'test-alert-1',
        session_id: 'test-session-1',
        turn_number: 2,
        classification: 'DEBUG_LOOP',
        confidence: 0.9,
        reason: 'Looping on the same command',
        severity: 'high',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });
      let session = db.getSession('test-session-1');
      assert(session!.active_alert_count === 0, 'Legacy/no-evidence alert is excluded from attention');
      assert(!session!.last_classification, 'Legacy alert does not become the attention classification');
      const legacyAlert = db.getAlerts('test-session-1').find(alert => alert.id === 'test-alert-1');
      assert(legacyAlert?.source === 'legacy', 'Old callers default to legacy provenance');
      assert(db.getEvidenceBackedAlerts('test-session-1').length === 0, 'Legacy alert is not evidence-backed');

      db.insertAlert({
        id: 'test-alert-evidence',
        session_id: 'test-session-1',
        turn_number: 2,
        classification: 'DEBUG_LOOP',
        confidence: 0.96,
        reason: 'Completion was claimed before the verification command ran.',
        severity: 'high',
        detector_id: 'W4',
        source: 'detector',
        label: 'Completion claim needs verification',
        evidence: 'Claimed complete, but the final test had not run.',
        evidence_turns: JSON.stringify([2, 'turn:3']),
        episode_key: 'completion:test-session-1:2',
        analysis_version: 'review-v1',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });
      session = db.getSession('test-session-1');
      assert(session!.active_alert_count === 1, 'Evidence-backed alert drives attention count');
      assert(session!.last_classification === 'DEBUG_LOOP', 'Verified alert updates attention classification');
      assert(db.getUndismissedAlertCount('test-session-1') === 1, 'Evidence-backed count query excludes legacy');
      const evidenceAlerts = db.getEvidenceBackedAlerts('test-session-1');
      assert(evidenceAlerts.length === 1, 'Evidence-backed alert query returns verified finding');
      assert(db.getAlerts('test-session-1').length === 2, 'Re-analysis preserves legacy row and adds verified replacement');
      assert(evidenceAlerts[0].detector_id === 'W4', 'Detector provenance round-trips');
      assert(evidenceAlerts[0].evidence?.includes('final test'), 'Verified evidence round-trips');
      assert(evidenceAlerts[0].episode_key === 'completion:test-session-1:2', 'Episode key round-trips');
      assert(evidenceAlerts[0].analysis_version === 'review-v1', 'Analysis version round-trips');

      db.dismissAlert('test-alert-1');
      assert(db.getSession('test-session-1')!.active_alert_count === 1, 'Dismissing legacy row does not change verified count');
      db.dismissAlert('test-alert-evidence');
      session = db.getSession('test-session-1');
      assert(session!.active_alert_count === 0, 'Dismissing evidence-backed finding clears attention');

      const interventionId = db.insertIntervention({
        session_id: 'test-session-1',
        prompt_text: 'Please pause and confirm',
        timing: 'immediate',
        delivery: 'type_only',
        delivery_status: 'queued',
        target_tool: 'claude-code',
        timestamp: new Date().toISOString(),
      });
      let pending = db.getPendingInterventions('test-session-1');
      assert(pending.some(row => row.id === interventionId), 'Queued intervention is pending');
      db.updateInterventionDelivery(interventionId, 'needs-approval', { targetWindowRef: 'Terminal:1' });
      pending = db.getPendingInterventions('test-session-1');
      assert(pending.some(row => row.target_window_ref === 'Terminal:1'), 'Delivery target binding stored');
      db.updateInterventionDelivery(interventionId, 'staged');
      pending = db.getPendingInterventions('test-session-1');
      assert(!pending.some(row => row.id === interventionId), 'Staged intervention leaves pending queue');

      db.upsertToolConnection({
        source: 'codex',
        installed: 1,
        data_path_found: 1,
        enabled: 1,
        connected: 0,
        live_session_count: 1,
      });
      const tools = db.getToolConnections();
      const codex = tools.find(tool => tool.source === 'codex');
      assert(codex !== undefined, 'Tool connection row exists');
      assert(codex!.installed === 1, 'Tool installed flag stored');
      assert(tools.length >= 5, 'Tool connections seeded for canonical tools');

      const reopened = new SingularityDB(dbPath);
      const reopenedCodex = reopened.getSession('test-session-codex');
      assert(reopenedCodex!.ide_source === 'codex', 'Migration is idempotent on reopen');
      reopened.close();

      tests['multi_tool_contracts'] = 'OK';
      passed++;
    } catch (e) {
      tests['multi_tool_contracts'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 11: Bounded, stable, secret-safe post-session evidence bundle
    try {
      const reviewSessionId = 'review-session';
      const now = new Date().toISOString();
      db.createSession(reviewSessionId, '/tmp/review-project');
      db.insertTurn(reviewSessionId, {
        session_id: reviewSessionId,
        turn_index: 1,
        role: 'user',
        content_text: 'Please implement the review pipeline and verify every outcome.',
        timestamp: now,
      });
      for (let i = 2; i <= 95; i++) {
        db.insertTurn(reviewSessionId, {
          session_id: reviewSessionId,
          turn_index: i,
          role: 'assistant',
          content_text: `Material implementation turn ${i}. ${'detail '.repeat(200)}`,
          tools_used: JSON.stringify([{ tool_name: i % 2 === 0 ? 'Bash' : 'Edit' }]),
          commands_run: JSON.stringify([{
            command: `API_TOKEN=INPUT_SECRET_${i} pnpm test --token=FLAG_SECRET_${i}`,
            exit_code: i % 9 === 0 ? 1 : 0,
            output: `COMMAND_OUTPUT_SECRET_${i}`,
          }]),
          files_changed: JSON.stringify([{
            file_path: `/tmp/review-project/src/file-${i}.ts`,
            action: 'modify',
            lines_added: i,
            diff_string: `DIFF_SECRET_${i}`,
          }]),
          timestamp: now,
        });
      }

      let firstPlanId = 0;
      for (let version = 1; version <= 15; version++) {
        const id = db.saveSessionPlan({
          session_id: reviewSessionId,
          plan_text: `Plan version ${version}: implement, test, and review the evidence pipeline.`,
          plan_version: version,
          extracted_at_turn: version,
          trigger: version === 1 ? 'initial' : 'refinement',
          is_active: 1,
        });
        if (version === 1) firstPlanId = id;
      }
      for (let task = 1; task <= 45; task++) {
        db.insertTaskAction({
          session_id: reviewSessionId,
          task_id: `review-task-${task}`,
          action: 'create',
          subject: `Review task ${task}`,
          status: task <= 3 ? 'in_progress' : 'completed',
          turn_index: task,
          timestamp: now,
        });
      }
      db.upsertCorrectionRule({
        id: 'review-correction',
        scope: 'session',
        text: 'Always cite the verification turn.',
        source_session_id: reviewSessionId,
        source_turn_index: 1,
        verbatim_correction: 'Verify every outcome.',
        trigger_kind: 'phrase',
        status: 'active',
        hit_count: 0,
        created_at: now,
        updated_at: now,
      });
      db.insertAlert({
        id: 'review-alert',
        session_id: reviewSessionId,
        turn_number: 9,
        classification: 'REPEATED_FAILURE',
        confidence: 0.98,
        reason: 'A verification command failed.',
        severity: 'high',
        detector_id: 'S5',
        source: 'detector',
        label: 'Verification failed',
        evidence: 'The test command exited non-zero at turn 9.',
        evidence_turns: JSON.stringify([9]),
        episode_key: 'review:test-failure',
        analysis_version: 'review-v1',
        dismissed: 0,
        timestamp: now,
      });

      // Canonical child work is part of the same user-visible review, but its
      // transcript remains a separate agent lane rather than inflating turns.
      const reviewRunId = 'codex:run:review-bundle';
      const reviewRootThread = 'codex:thread:review-root';
      const reviewAgentThread = 'codex:thread:review-agent';
      const reviewExecution = 'codex:agent:review-agent';
      db.upsertRun({
        id: reviewRunId,
        primary_session_id: reviewSessionId,
        workspace: '/tmp/review-project',
        status: 'completed',
        started_at: now,
      });
      db.upsertThread({
        id: reviewRootThread,
        run_id: reviewRunId,
        provider: 'codex',
        external_thread_id: 'review-root',
        relation: 'root',
        source_ref: '/tmp/review-root.jsonl',
        depth: 0,
        status: 'completed',
        started_at: now,
      });
      db.upsertThread({
        id: reviewAgentThread,
        run_id: reviewRunId,
        provider: 'codex',
        external_thread_id: 'review-agent',
        parent_thread_id: reviewRootThread,
        relation: 'subagent',
        source_ref: '/tmp/review-agent.jsonl',
        depth: 1,
        agent_name: 'Verifier',
        agent_role: 'test audit',
        agent_path: '/root/verifier',
        status: 'completed',
        started_at: now,
      });
      db.upsertAgentExecution({
        id: reviewExecution,
        run_id: reviewRunId,
        thread_id: reviewAgentThread,
        provider: 'codex',
        external_agent_id: 'review-agent',
        depth: 1,
        name: 'Verifier',
        role: 'test audit',
        agent_path: '/root/verifier',
        status: 'completed',
        spawned_at: now,
        completed_at: now,
      });
      db.upsertThreadEvent({
        id: 'review-agent-claim',
        thread_id: reviewAgentThread,
        agent_execution_id: reviewExecution,
        source_ref: '/tmp/review-agent.jsonl',
        source_offset: 10,
        source_event_id: 'review-agent:claim',
        event_type: 'message',
        role: 'assistant',
        content_text: 'The isolated verification suite passed.',
        timestamp: now,
      });
      db.upsertThreadEvent({
        id: 'review-agent-command',
        thread_id: reviewAgentThread,
        agent_execution_id: reviewExecution,
        source_ref: '/tmp/review-agent.jsonl',
        source_offset: 20,
        source_event_id: 'review-agent:command',
        event_type: 'tool_call',
        role: 'tool',
        structured_payload: JSON.stringify({
          callId: 'review-agent-call',
          command: { command: 'pnpm test --filter review', block_id: 'review-agent-call' },
          file: { file_path: '/tmp/review-project/src/agent-review.ts', action: 'modify', block_id: 'review-agent-call' },
        }),
        timestamp: now,
      });
      db.upsertThreadEvent({
        id: 'review-agent-output',
        thread_id: reviewAgentThread,
        agent_execution_id: reviewExecution,
        source_ref: '/tmp/review-agent.jsonl',
        source_offset: 30,
        source_event_id: 'review-agent:output',
        event_type: 'tool_output',
        role: 'tool',
        structured_payload: JSON.stringify({ callId: 'review-agent-call', exitCode: 0, outputLength: 9000 }),
        timestamp: now,
      });
      db.refreshRunAggregates(reviewRunId);

      const snapshot = buildSessionReviewDataSnapshot(db, reviewSessionId);
      const bundle = buildSessionReviewEvidenceBundle(db, reviewSessionId);
      const serialized = JSON.stringify({ snapshot, bundle });
      assert(snapshot.turns.length <= SESSION_REVIEW_LIMITS.earlyTurns + SESSION_REVIEW_LIMITS.materialTurns + SESSION_REVIEW_LIMITS.finalTurns,
        'Selected turns respect bounded windows');
      assert(snapshot.plans.length === SESSION_REVIEW_LIMITS.plans, 'Plan versions are bounded');
      assert(snapshot.tasks.length === SESSION_REVIEW_LIMITS.tasks, 'Task states are bounded');
      assert(snapshot.commands.length === SESSION_REVIEW_LIMITS.commands, 'Command evidence is bounded');
      assert(snapshot.files.length === SESSION_REVIEW_LIMITS.files, 'File evidence is bounded');
      assert(snapshot.agents.length === 1, 'Canonical agent execution is included without merging its transcript');
      assert(snapshot.agents[0].eventCount === 3, 'Agent evidence reports canonical event count');
      assert(snapshot.textBudget.used <= snapshot.textBudget.limit, 'Shared text budget is never exceeded');
      assert(serialized.length < 150_000, `Serialized review payload remains bounded, got ${serialized.length}`);
      assert(snapshot.turns.some(turn => turn.id === 'turn:1'), 'Turn references are stable');
      assert(snapshot.plans.some(plan => plan.id === `plan:${firstPlanId}`), 'Plan references are stable');
      assert(snapshot.tasks.some(task => task.id === 'task:review-task-1'), 'Task references are stable');
      assert(snapshot.alerts.some(alert => alert.id === 'alert:review-alert'), 'Alert references are stable');
      assert(snapshot.alerts[0].evidenceTurnRefs.includes('turn:9'), 'Alert evidence carries stable turn references');
      assert(snapshot.testSignals.length > 0, 'Test/build signals are derived from command facts');
      assert(bundle.schemaVersion === 2, 'Model review bundle uses shared schema v2');
      assert(bundle.sessionId === reviewSessionId, 'Model review bundle keeps session identity');
      assert(bundle.sourceTurnCount === 95, 'Model review bundle records source turn count');
      assert(bundle.sourceRevision?.includes('events:3'), 'Review cache revision includes canonical child evidence');
      assert(bundle.evidence.some(item => item.id === 'turn:1'), 'Model bundle includes stable turn evidence');
      assert(bundle.evidence.some(item => item.id === `plan:${firstPlanId}`), 'Model bundle includes stable plan evidence');
      assert(bundle.evidence.some(item => item.id === 'task:review-task-1'), 'Model bundle includes stable task evidence');
      assert(bundle.evidence.some(item => item.id === 'alert:review-alert'), 'Model bundle includes stable alert evidence');
      assert(bundle.evidence.some(item => item.id === `agent:${reviewExecution}`), 'Model bundle includes stable agent lineage evidence');
      assert(bundle.evidence.some(item => item.id === 'agent-command:review-agent-command' && item.outcome === 'success'),
        'Agent verification command carries its structured outcome');
      assert(bundle.evidence.some(item => item.id === 'agent-file:review-agent-command'),
        'Agent file evidence remains attached to its branch');
      assert(!serialized.includes('COMMAND_OUTPUT_SECRET'), 'Raw command output never enters review bundle');
      assert(!serialized.includes('DIFF_SECRET'), 'Raw file diffs never enter review bundle');
      assert(!serialized.includes('INPUT_SECRET'), 'Inline command secrets are redacted');
      assert(!serialized.includes('FLAG_SECRET'), 'Secret command flags are redacted');

      const canonicalPlanSessionId = 'review-canonical-plan';
      db.createSession(canonicalPlanSessionId, '/tmp/review-canonical-plan', 'chat', 'codex');
      db.upsertRun({
        id: 'run:review-canonical-plan',
        primary_session_id: canonicalPlanSessionId,
        current_plan_json: JSON.stringify({
          eventId: 'event:review-current-plan',
          explanation: 'Use the provider-observed plan.',
          steps: [
            { step: 'Stitch the logical run', status: 'completed' },
            { step: 'Inspect the actual Electron render', status: 'in_progress' },
          ],
        }),
      });
      const canonicalPlanSnapshot = buildSessionReviewDataSnapshot(db, canonicalPlanSessionId);
      const canonicalPlanBundle = buildSessionReviewEvidenceBundle(db, canonicalPlanSessionId);
      assert(canonicalPlanSnapshot.coverage.planVersions === 1,
        'Review coverage counts a provider-observed plan before legacy extraction');
      assert(canonicalPlanSnapshot.plans.length === 1 && canonicalPlanSnapshot.plans[0].active,
        'Review falls back to the durable canonical current plan');
      assert(canonicalPlanSnapshot.plans[0].text.includes('[x] Stitch the logical run')
        && canonicalPlanSnapshot.plans[0].text.includes('[~] Inspect the actual Electron render'),
      'Canonical review plan preserves observed step status');
      assert(canonicalPlanBundle.currentPlan?.includes('Inspect the actual Electron render'),
        'Model review receives the durable provider-observed current plan');

      tests['session_review_evidence_bundle'] = 'OK';
      passed++;
    } catch (e) {
      tests['session_review_evidence_bundle'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 12: Status derivation, last_turn_at maintenance, sweep, counts, dedupe
    try {
      const now = Date.now();
      const iso = (agoMs: number) => new Date(now - agoMs).toISOString();

      // Synthetic fixtures: one fresh, one idle-age, one ancient session
      db.createSession('derive-fresh', '/tmp/proj-a');
      db.createSession('derive-idle', '/tmp/proj-b');
      db.createSession('derive-old', '/tmp/proj-c');
      db.createSession('derive-agent-root', '/tmp/proj-agents');
      db.createSession('derive-hidden-agent', '/tmp/proj-agents', 'sub_agent', 'codex');
      const mkTurn = (sid: string, idx: number, ts: string) => db!.insertTurn(sid, {
        session_id: sid, turn_index: idx, role: 'user', content_text: `turn ${idx}`, timestamp: ts,
      });
      mkTurn('derive-fresh', 1, iso(10 * 60_000));
      mkTurn('derive-fresh', 2, iso(60_000));       // 1 min ago → active
      mkTurn('derive-idle', 1, iso(30 * 60_000));   // 30 min ago → idle
      mkTurn('derive-old', 1, iso(48 * 3600_000));  // 2 days ago → ended (completed)
      mkTurn('derive-agent-root', 1, iso(48 * 3600_000));
      mkTurn('derive-hidden-agent', 1, iso(60_000));
      db.insertSubAgent({
        agent_id: 'derive-stale-child',
        session_id: 'derive-old',
        description: 'Legacy child without a completion event',
        status: 'running',
        turn_count: 0,
        spawned_at: iso(48 * 3600_000),
      });
      // Root conversation can be old while a child execution is active.
      db.updateSessionActivity('derive-agent-root', iso(60_000));

      // insertTurn maintains last_turn_at monotonically
      const fresh = db.getSession('derive-fresh');
      assert(fresh!.last_turn_at === iso(60_000), 'last_turn_at tracks max turn timestamp');
      mkTurn('derive-fresh', 0, iso(20 * 60_000)); // backfilled older turn
      assert(db.getSession('derive-fresh')!.last_turn_at === iso(60_000),
        'backfilled older turn does not move last_turn_at backwards');

      // Sweep: statuses derived from last turn, not stored value
      db.updateSession('derive-old', { status: 'active', live: 1 }); // simulate stuck active
      const changed = db.sweepSessionStatuses(now);
      assert(changed >= 1, 'sweep fixed at least the stuck session');
      assert(db.getSession('derive-fresh')!.status === 'active', 'fresh session derives active');
      assert(db.getSession('derive-idle')!.status === 'idle', 'recent session derives idle');
      assert(db.getSession('derive-old')!.status === 'completed', 'ancient session derives ended');
      assert(db.getSession('derive-old')!.live === 0, 'ancient session not live');
      assert(db.getSession('derive-agent-root')!.status === 'active',
        'newer child/run activity keeps an old root conversation active');
      assert(db.getSubAgent('derive-stale-child')!.status === 'completed',
        'a legacy child cannot remain running after its root completed');
      const changedAgain = db.sweepSessionStatuses(now);
      assert(changedAgain === 0, 'sweep is idempotent');

      // Backfill: started_at from MIN(turn ts) even if stored wrong
      db.updateSession('derive-old', { started_at: iso(0) }); // ingestion-time leak
      db.backfillSessionTruth(now);
      assert(db.getSession('derive-old')!.started_at === iso(48 * 3600_000),
        'backfill recomputes started_at from earliest turn');

      // Dedupe: zero-turn duplicate (same tool + title) of a session with turns
      db.updateSession('derive-fresh', { title: 'Same Title' });
      db.createSession('derive-dup', '/tmp/proj-a');
      db.updateSession('derive-dup', { title: 'Same Title' });
      const result = db.backfillSessionTruth(now);
      assert(result.duplicatesRemoved >= 1, 'zero-turn duplicate removed');
      assert(db.getSession('derive-dup') === null, 'duplicate row is gone');
      assert(db.getSession('derive-fresh') !== null, 'row with turns kept');

      // Counts
      const counts = db.getSessionCounts(now);
      assert(counts.active >= 1, 'active count includes fresh session');
      assert(counts.total >= 3, 'total count includes fixtures');
      assert(counts.today >= 2, 'today count includes sessions with activity today');
      assert(counts.total === db.getAllSessions(100_000, 0).length,
        'user-facing total excludes hidden sub-agent rows');

      tests['status_derivation_truth'] = 'OK';
      passed++;
    } catch (e) {
      tests['status_derivation_truth'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 13: Additive canonical run/thread/agent lineage foundation
    try {
      const legacySessionId = 'lineage-legacy-root';
      const runId = 'run:codex:root-1';
      const rootThreadId = 'codex:root-1';
      const childThreadId = 'codex:child-1';
      const sourceRef = '/tmp/rollout-root-1.jsonl';
      const now = new Date().toISOString();

      // Existing UI/review routing remains anchored to this untouched legacy row.
      db.createSession(legacySessionId, '/tmp/lineage-workspace', 'chat', 'codex', 'root-1');
      db.upsertRun({
        id: runId,
        primary_session_id: legacySessionId,
        workspace: '/tmp/lineage-workspace',
        title: 'Canonical lineage fixture',
        current_plan_json: JSON.stringify({
          eventId: 'event:root:plan-1',
          explanation: 'Keep the observed plan durable.',
          steps: [{ step: 'Project the canonical run', status: 'in_progress' }],
        }),
        status: 'active',
        started_at: now,
      });
      db.upsertThread({
        id: rootThreadId,
        run_id: runId,
        provider: 'codex',
        external_thread_id: 'root-1',
        relation: 'root',
        source_ref: sourceRef,
        workspace: '/tmp/lineage-workspace',
        depth: 0,
        started_at: now,
      });
      const child = db.upsertThread({
        id: childThreadId,
        run_id: runId,
        provider: 'codex',
        external_thread_id: 'child-1',
        parent_thread_id: rootThreadId,
        relation: 'subagent',
        source_ref: '/tmp/rollout-child-1.jsonl',
        workspace: '/tmp/lineage-workspace',
        depth: 1,
        agent_external_id: 'agent-child-1',
        agent_name: 'Curie',
        agent_role: 'explorer',
        agent_path: '/root/audit',
        started_at: now,
      });
      assert(child.parent_thread_id === rootThreadId, 'Child thread keeps explicit parent lineage');
      assert(db.getRun(runId)!.root_thread_id === rootThreadId, 'Root thread auto-binds to run');

      // Provider + external ID is canonical even if a replay proposes another internal ID.
      const replayedChild = db.upsertThread({
        id: 'codex:different-proposed-id',
        run_id: runId,
        provider: 'codex',
        external_thread_id: 'child-1',
        parent_thread_id: rootThreadId,
        relation: 'subagent',
        depth: 1,
        agent_name: 'Curie updated',
      });
      assert(replayedChild.id === childThreadId, 'Provider/external thread uniqueness survives replay');
      assert(replayedChild.agent_name === 'Curie updated', 'Thread metadata upserts in place');

      db.upsertContextSegment({
        id: 'segment:root:0',
        thread_id: rootThreadId,
        ordinal: 0,
        cause: 'initial',
        start_source_event_id: 'client:root:1',
        started_at: now,
      });
      db.upsertContextSegment({
        id: 'segment:root:1',
        thread_id: rootThreadId,
        ordinal: 1,
        cause: 'compaction',
        summary: 'Context compacted without splitting the thread.',
        start_source_event_id: 'compact:1',
        started_at: now,
      });
      db.upsertAgentExecution({
        id: 'execution:child-1',
        run_id: runId,
        thread_id: childThreadId,
        provider: 'codex',
        external_agent_id: 'agent-child-1',
        depth: 1,
        name: 'Curie',
        role: 'explorer',
        agent_path: '/root/audit',
        status: 'running',
        spawn_source_event_id: 'spawn:child-1',
        spawned_at: now,
      });

      const firstEvent = db.upsertThreadEvent({
        id: 'event:root:user-1',
        thread_id: rootThreadId,
        context_segment_id: 'segment:root:0',
        source_ref: sourceRef,
        source_offset: 10,
        source_event_id: 'client:root:1',
        event_type: 'user_message',
        role: 'user',
        content_text: 'Build the canonical lineage model.',
        timestamp: now,
      });
      assert(firstEvent.inserted, 'First source event inserts');
      const replayedEvent = db.upsertThreadEvent({
        id: 'event:replay-proposed-id',
        thread_id: rootThreadId,
        context_segment_id: 'segment:root:0',
        source_ref: sourceRef,
        source_offset: 11,
        source_event_id: 'client:root:1',
        event_type: 'user_message',
        role: 'user',
        content_text: 'Build the canonical lineage model with stable provenance.',
        timestamp: now,
      });
      assert(!replayedEvent.inserted, 'Stable provider event ID dedupes across changed offsets');
      assert(replayedEvent.event.id === 'event:root:user-1', 'Dedupe preserves canonical event ID');
      assert(db.getThreadEventCount(rootThreadId) === 1, 'Stable-ID replay does not duplicate events');

      db.upsertThreadEvent({
        id: 'event:child:assistant-1',
        thread_id: childThreadId,
        agent_execution_id: 'execution:child-1',
        source_ref: '/tmp/rollout-child-1.jsonl',
        source_offset: 4,
        source_event_id: 'agent:child:1',
        event_type: 'agent_message',
        role: 'assistant',
        content_text: 'Audited the lineage parser.',
        structured_payload: JSON.stringify({ files: ['packages/db/src/schema.ts'] }),
        timestamp: now,
      });

      db.refreshRunAggregates(runId);
      const mappedRun = db.getRunByPrimarySession(legacySessionId);
      assert(mappedRun?.id === runId, 'Legacy primary session resolves canonical run');
      assert(mappedRun?.current_plan_json?.includes('Project the canonical run'),
        'Canonical run persists the latest observed plan');
      db.upsertRun({ id: runId, title: 'Canonical lineage fixture, refreshed' });
      assert(db.getRun(runId)?.current_plan_json === mappedRun?.current_plan_json,
        'Sparse run refreshes preserve the durable current plan');
      assert(mappedRun!.thread_count === 2, 'Run aggregate counts root and child threads');
      assert(mappedRun!.agent_count === 1, 'Run aggregate counts agent executions');
      assert(mappedRun!.event_count === 2, 'Run aggregate counts deduped events');
      assert(mappedRun!.context_segment_count === 2, 'Run aggregate counts context segments');

      const graph = db.getRunGraphByPrimarySession(legacySessionId);
      assert(graph !== null, 'Run graph resolves through legacy session mapping');
      assert(graph!.threads.length === 2, 'Run graph includes root and child thread');
      assert(graph!.context_segments.length === 2, 'Run graph includes compaction segments');
      assert(graph!.agent_executions.length === 1, 'Run graph includes agent execution');
      assert(graph!.event_counts.reduce((sum, item) => sum + item.event_count, 0) === 2,
        'Run graph exposes bounded event counts instead of unbounded payloads');
      const summary = db.listRunSummaries().find((item) => item.id === runId);
      assert(summary?.primary_session_id === legacySessionId, 'Run summary keeps legacy route key');
      assert(summary?.root_provider === 'codex', 'Run summary includes root provider');
      assert(summary?.root_external_thread_id === 'root-1', 'Run summary includes native root identity');

      const replacement = db.replaceThreadEvents(rootThreadId, [
        {
          id: 'event:root:user-rebuilt', thread_id: rootThreadId, source_ref: sourceRef,
          source_offset: 10, source_event_id: 'client:root:1', event_type: 'user_message',
          role: 'user', content_text: 'Rebuilt user event.', timestamp: now,
        },
        {
          id: 'event:root:compact-rebuilt', thread_id: rootThreadId, source_ref: sourceRef,
          source_offset: 610, source_event_id: 'compact:1', event_type: 'context_compacted',
          role: 'system', structured_payload: JSON.stringify({ cause: 'compaction' }), timestamp: now,
        },
      ]);
      assert(replacement.inserted === 2 && replacement.updated === 0, 'Thread events rebuild transactionally');
      assert(db.getThreadEventCount(rootThreadId) === 2, 'Rebuild replaces prior thread event set');
      assert(db.deleteThreadEvent('event:root:compact-rebuilt'), 'Single thread event deletes');
      assert(db.getThreadEventCount(rootThreadId) === 1, 'Single event deletion is reflected');
      assert(db.deleteThreadEvents(rootThreadId) === 1, 'Bulk thread event deletion returns removed count');
      assert(db.getThreadEventCount(rootThreadId) === 0, 'Bulk delete leaves thread ready for re-ingest');

      // Reopening applies the additive migration idempotently and keeps legacy data intact.
      const lineageReopened = new SingularityDB(dbPath);
      assert(lineageReopened.getRunByPrimarySession(legacySessionId)?.id === runId,
        'Canonical lineage migration is idempotent on existing DB');
      assert(lineageReopened.getSession(legacySessionId) !== null,
        'Legacy session survives canonical shadow migration');
      lineageReopened.close();

      db.upsertRun({ id: 'run:delete-fixture', primary_session_id: 'delete-fixture' });
      db.upsertThread({
        id: 'codex:delete-fixture', run_id: 'run:delete-fixture', provider: 'codex',
        external_thread_id: 'delete-fixture', relation: 'root',
      });
      db.upsertThreadEvent({
        id: 'event:delete-fixture', thread_id: 'codex:delete-fixture', source_ref: '/tmp/delete.jsonl',
        source_offset: 1, event_type: 'user_message', role: 'user', content_text: 'delete me', timestamp: now,
      });
      assert(db.deleteRun('run:delete-fixture'), 'Run deletion succeeds');
      assert(db.getThread('codex:delete-fixture') === null, 'Run deletion cascades to threads');
      assert(db.getThreadEvent('event:delete-fixture') === null, 'Run deletion cascades to events');

      tests['canonical_lineage_shadow_store'] = 'OK';
      passed++;
    } catch (e) {
      tests['canonical_lineage_shadow_store'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

  } finally {
    // Test 11: Clean close
    try {
      if (db) {
        db.close();
        tests['clean_close'] = 'OK';
        passed++;
      }
    } catch (e) {
      tests['clean_close'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Cleanup temp DB
    try {
      fs.unlinkSync(dbPath);
      fs.unlinkSync(dbPath + '-wal').catch?.(() => {});
      fs.unlinkSync(dbPath + '-shm').catch?.(() => {});
    } catch { /* ignore */ }
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
