/**
 * UI test suite - verifies IPC channels, DB handle, and data shapes
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SingularityDB } from '@singularity/db';
import { IPC_CHANNELS } from '../../src/shared/types';
import { deriveLiveCockpitData } from '../../src/renderer/components/live/liveSessionModel';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

export async function runUiTests(): Promise<TestResult> {
  const dbPath = path.join(os.tmpdir(), `singularity-ui-test-${Date.now()}.db`);
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;
  let db: SingularityDB | null = null;

  try {
    // Test 1: All new IPC channels exist
    try {
      const requiredChannels = [
        'GET_SESSIONS', 'GET_SESSION', 'GET_SESSION_TURNS', 'GET_SESSION_ALERTS',
        'GET_RUN_GRAPH', 'GET_THREAD_EVENTS',
        'DISMISS_ALERT', 'GET_SESSION_EXPLAINERS', 'SEARCH_EXPLAINERS',
        'GET_SESSION_REPORT', 'GET_TASK_GRAPH', 'GET_RULES', 'TOGGLE_RULE',
        'GET_CORRECTION_RULES', 'SAVE_CORRECTION_RULE', 'SET_CORRECTION_RULE_STATUS',
        'LIST_SESSIONS_OVERVIEW', 'SESSION_UPDATE_EVENT', 'SUBSCRIBE_SESSION',
        'UNSUBSCRIBE_SESSION', 'TOOLS_DETECT', 'TOOLS_TOGGLE', 'TOOLS_LIST',
        'SEND_INTERRUPTION', 'INTERRUPTION_DELIVERY_EVENT',
      ];
      for (const ch of requiredChannels) {
        assert(
          ch in IPC_CHANNELS,
          `IPC_CHANNELS.${ch} exists`
        );
        assert(
          typeof (IPC_CHANNELS as Record<string, string>)[ch] === 'string',
          `IPC_CHANNELS.${ch} is a string`
        );
      }
      const values = Object.values(IPC_CHANNELS);
      assert(new Set(values).size === values.length, 'IPC channel strings are unique');
      tests['ipc_channels_exist'] = 'OK';
      passed++;
    } catch (e) {
      tests['ipc_channels_exist'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 2: DB handle opens and schemas exist
    try {
      db = new SingularityDB(dbPath);
      assert(db !== null, 'DB opened successfully');
      tests['db_handle_open'] = 'OK';
      passed++;
    } catch (e) {
      tests['db_handle_open'] = `FAIL: ${(e as Error).message}`;
      failed++;
      return { success: false, data: { passed, failed, tests }, error: 'DB open failed' };
    }

    // Test 3: Session list query returns expected shape
    try {
      db.createSession('ui-test-session-1', '/tmp/ui-test-project');
      db.updateSession('ui-test-session-1', {
        title: 'UI Test Session',
        turn_count: 3,
        plan_completion_pct: 50,
        codex_adherence_pct: 95,
      });

      const sessions = db.getAllSessions();
      assert(Array.isArray(sessions), 'Sessions is array');
      assert(sessions.length >= 1, 'At least one session');

      const session = sessions.find(s => s.id === 'ui-test-session-1');
      assert(session !== undefined, 'Test session found');
      assert(session!.title === 'UI Test Session', 'Session title matches');
      assert(session!.turn_count === 3, 'Turn count matches');
      assert(typeof session!.plan_completion_pct === 'number', 'plan_completion_pct is number');
      assert(session!.ide_source === 'claude-code', 'Session ide_source is canonical default');
      assert(session!.active_alert_count === 0, 'Session active alert count present');

      // Single session get
      const single = db.getSession('ui-test-session-1');
      assert(single !== null, 'Single session found');
      assert(single!.project_path === '/tmp/ui-test-project', 'Project path matches');

      tests['session_list_shape'] = 'OK';
      passed++;
    } catch (e) {
      tests['session_list_shape'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 4: Alert dismiss updates DB
    try {
      db.insertAlert({
        id: 'ui-test-alert-1',
        session_id: 'ui-test-session-1',
        turn_number: 2,
        classification: 'DEBUG_LOOP',
        confidence: 0.85,
        reason: 'Test alert reason',
        severity: 'high',
        detector_id: 'S5',
        source: 'detector',
        label: 'Repeated verification failure',
        evidence: 'The same failing verification command repeated at turn 2.',
        evidence_turns: JSON.stringify([2]),
        episode_key: 'ui-test-session-1:S5:2',
        analysis_version: 'ui-test-v1',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });

      let alerts = db.getAlerts('ui-test-session-1');
      assert(alerts.length >= 1, 'Alert inserted');
      assert(alerts[0].dismissed === 0, 'Alert not dismissed');
      assert(alerts[0].evidence?.includes('turn 2'), 'Alert evidence is available to the UI query');
      let session = db.getSession('ui-test-session-1');
      assert(session!.active_alert_count === 1, 'Active alert count increments');

      db.dismissAlert('ui-test-alert-1');
      alerts = db.getAlerts('ui-test-session-1');
      const alert = alerts.find(a => a.id === 'ui-test-alert-1');
      assert(alert !== undefined, 'Alert still exists');
      assert(alert!.dismissed === 1, 'Alert dismissed');
      session = db.getSession('ui-test-session-1');
      assert(session!.active_alert_count === 0, 'Active alert count decrements');

      tests['alert_dismiss'] = 'OK';
      passed++;
    } catch (e) {
      tests['alert_dismiss'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 5: Explainer search returns results
    try {
      db.insertExplainer({
        session_id: 'ui-test-session-1',
        turn_index: 1,
        category: 'architecture',
        title: 'React Component Patterns',
        content: 'Using composition over inheritance for flexible component design',
        depth: 'mid',
        timestamp: new Date().toISOString(),
      });

      const explainers = db.getExplainers('ui-test-session-1');
      assert(explainers.length >= 1, 'Explainer inserted');
      assert(explainers[0].title === 'React Component Patterns', 'Explainer title matches');

      const searchResults = db.searchExplainers('composition');
      assert(searchResults.length >= 1, 'Search found results');
      assert(searchResults[0].content.includes('composition'), 'Search result content matches');

      const emptySearch = db.searchExplainers('xyznonexistent123');
      assert(emptySearch.length === 0, 'Empty search returns no results');

      tests['explainer_search'] = 'OK';
      passed++;
    } catch (e) {
      tests['explainer_search'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 6: Rules CRUD
    try {
      db.upsertRule({
        id: 'ui-test-rule-1',
        name: 'No force push',
        description: 'Prevent force pushing to main',
        category: 'git',
        detection_method: 'pattern',
        pattern: 'push.*--force',
        enabled: 1,
      });

      const allRules = db.getAllRules();
      assert(allRules.length >= 1, 'Rule inserted');
      const rule = allRules.find(r => r.id === 'ui-test-rule-1');
      assert(rule !== undefined, 'Test rule found');
      assert(rule!.enabled === 1, 'Rule enabled');

      db.toggleRule('ui-test-rule-1', false);
      const updated = db.getAllRules().find(r => r.id === 'ui-test-rule-1');
      assert(updated!.enabled === 0, 'Rule disabled after toggle');

      db.toggleRule('ui-test-rule-1', true);
      const restored = db.getAllRules().find(r => r.id === 'ui-test-rule-1');
      assert(restored!.enabled === 1, 'Rule re-enabled after toggle');

      tests['rules_crud'] = 'OK';
      passed++;
    } catch (e) {
      tests['rules_crud'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 7: Correction rules shape
    try {
      const now = new Date().toISOString();
      db.upsertCorrectionRule({
        id: 'ui-correction-rule',
        scope: 'workspace',
        text: 'Use the recorded answer instead of asking again.',
        why: 'The user already answered this operational question.',
        source_session_id: 'ui-test-session-1',
        source_transcript: 'ui-test-session-1.jsonl',
        source_turn_index: 1,
        verbatim_correction: 'Admin-merge once green.',
        trigger_kind: 'question',
        status: 'proposed',
        answer_text: 'Admin-merge once green.',
        hit_count: 0,
        created_at: now,
        updated_at: now,
      });

      const correctionRules = db.getCorrectionRules();
      const correctionRule = correctionRules.find(r => r.id === 'ui-correction-rule');
      assert(correctionRule !== undefined, 'Correction rule found');
      assert(correctionRule!.status === 'proposed', 'Correction rule status is proposed');
      assert(correctionRule!.verbatim_correction.includes('Admin-merge'), 'Correction rule source correction present');

      tests['correction_rules_shape'] = 'OK';
      passed++;
    } catch (e) {
      tests['correction_rules_shape'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 8: Report and task graph
    try {
      // Task graph
      db.insertSubAgent({
        agent_id: 'ui-test-agent',
        session_id: 'ui-test-session-1',
        description: 'Test agent',
        status: 'completed',
        turn_count: 5,
        spawned_at: new Date().toISOString(),
      });

      db.insertTaskAction({
        session_id: 'ui-test-session-1',
        task_id: 'task-1',
        action: 'create',
        subject: 'Build UI',
        turn_index: 1,
        timestamp: new Date().toISOString(),
      });

      const graph = db.getTaskGraph('ui-test-session-1');
      assert(graph.tasks.length >= 1, 'Task graph has tasks');
      assert(graph.subAgents.length >= 1, 'Task graph has sub-agents');

      // Report (no report yet should return null)
      const noReport = db.getReport('ui-test-session-1');
      assert(noReport === null, 'No report returns null');

      tests['report_task_graph'] = 'OK';
      passed++;
    } catch (e) {
      tests['report_task_graph'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 9: Turns query for session detail
    try {
      db.insertTurn('ui-test-session-1', {
        session_id: 'ui-test-session-1',
        turn_index: 1,
        role: 'user',
        content_text: 'Build the UI for the dashboard',
        timestamp: new Date().toISOString(),
      });
      db.insertTurn('ui-test-session-1', {
        session_id: 'ui-test-session-1',
        turn_index: 2,
        role: 'assistant',
        content_text: 'I will create the components...',
        tools_used: JSON.stringify([{ tool_name: 'Write' }, { tool_name: 'Edit' }]),
        files_changed: JSON.stringify(['App.tsx', 'styles.css']),
        classification: 'ON_TRACK',
        timestamp: new Date().toISOString(),
      });

      const turns = db.getTurns('ui-test-session-1');
      assert(turns.length === 2, 'Two turns');
      assert(turns[0].role === 'user', 'First turn is user');
      assert(turns[1].tools_used !== undefined, 'Assistant has tools_used');
      assert(turns[1].classification === 'ON_TRACK', 'Classification set');

      // Limited query
      const limited = db.getTurns('ui-test-session-1', 1);
      assert(limited.length === 1, 'Limited to 1 turn');

      tests['turns_query'] = 'OK';
      passed++;
    } catch (e) {
      tests['turns_query'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 10: Canonical run graph and paged event shapes used by the renderer
    try {
      const now = new Date().toISOString();
      db.upsertRun({
        id: 'run:ui-test-session-1',
        primary_session_id: 'ui-test-session-1',
        workspace: '/tmp/ui-test-project',
        started_at: now,
      });
      db.upsertThread({
        id: 'thread:ui-test-session-1',
        run_id: 'run:ui-test-session-1',
        provider: 'codex',
        external_thread_id: 'ui-test-session-1',
        relation: 'root',
        started_at: now,
      });
      db.upsertContextSegment({
        id: 'segment:ui-test-session-1:0',
        thread_id: 'thread:ui-test-session-1',
        ordinal: 0,
        cause: 'initial',
        started_at: now,
      });
      db.upsertThreadEvent({
        id: 'event:ui-test-session-1:user',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:0',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 1,
        source_event_id: 'ui-user-1',
        event_type: 'user_message',
        role: 'user',
        content_text: 'Keep this as one run across compaction.',
        timestamp: now,
      });
      db.refreshRunAggregates('run:ui-test-session-1');

      const runGraph = db.getRunGraphByPrimarySession('ui-test-session-1');
      assert(runGraph?.run.id === 'run:ui-test-session-1', 'Run graph resolves from primary session');
      assert(runGraph!.threads.length === 1, 'Run graph exposes thread structure');
      assert(runGraph!.context_segments.length === 1, 'Run graph exposes context boundaries');
      assert(runGraph!.event_counts[0]?.event_count === 1, 'Run graph exposes bounded event counts');

      const events = db.getThreadEvents('thread:ui-test-session-1', 1, 0);
      assert(events.length === 1, 'Thread event page respects limit');
      assert(events[0].role === 'user', 'Thread event preserves renderer role');
      assert(events[0].context_segment_id === 'segment:ui-test-session-1:0', 'Thread event preserves segment identity');

      tests['canonical_run_graph_shape'] = 'OK';
      passed++;
    } catch (e) {
      tests['canonical_run_graph_shape'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

    // Test 11: Live cockpit derives one run with separate agent lanes and evidence-only signals
    try {
      const base = '2026-07-10T05:00:00.000Z';
      db.upsertContextSegment({
        id: 'segment:ui-test-session-1:1',
        thread_id: 'thread:ui-test-session-1',
        ordinal: 1,
        cause: 'compaction',
        started_at: '2026-07-10T05:01:00.000Z',
      });
      db.upsertThread({
        id: 'thread:ui-test-child',
        run_id: 'run:ui-test-session-1',
        provider: 'codex',
        external_thread_id: 'ui-test-child',
        parent_thread_id: 'thread:ui-test-session-1',
        relation: 'subagent',
        depth: 1,
        agent_name: 'verification_agent',
        status: 'active',
        started_at: '2026-07-10T05:01:30.000Z',
      });
      db.upsertAgentExecution({
        id: 'agent:ui-test-child',
        run_id: 'run:ui-test-session-1',
        thread_id: 'thread:ui-test-child',
        provider: 'codex',
        external_agent_id: 'ui-test-child',
        depth: 1,
        name: 'verification_agent',
        status: 'running',
        spawned_at: '2026-07-10T05:01:30.000Z',
      });
      db.upsertContextSegment({
        id: 'segment:ui-test-child:0',
        thread_id: 'thread:ui-test-child',
        ordinal: 0,
        cause: 'initial',
        started_at: '2026-07-10T05:01:30.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-root-message',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:0',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 10,
        event_type: 'message',
        role: 'user',
        content_text: 'Keep this one run and show the child agent separately.',
        timestamp: base,
      });
      db.upsertThreadEvent({
        id: 'event:ui-compaction',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:1',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 20,
        event_type: 'context_compaction',
        structured_payload: JSON.stringify({ ordinal: 1 }),
        timestamp: '2026-07-10T05:01:00.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-plan',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:1',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 25,
        event_type: 'tool_call',
        role: 'tool',
        structured_payload: JSON.stringify({
          callId: 'call-plan',
          name: 'update_plan',
          plan: {
            explanation: 'Keep the plan visible.',
            steps: [
              { step: 'Stitch one run', status: 'completed' },
              { step: 'Inspect the real app', status: 'in_progress' },
            ],
          },
        }),
        timestamp: '2026-07-10T05:01:10.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-old-failed-call',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:1',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 26,
        event_type: 'tool_call',
        role: 'tool',
        structured_payload: JSON.stringify({
          callId: 'call-old-failure',
          name: 'exec_command',
          command: { command: 'pnpm test --type ui', block_id: 'call-old-failure' },
        }),
        timestamp: '2026-07-10T05:01:20.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-old-failed-output',
        thread_id: 'thread:ui-test-session-1',
        context_segment_id: 'segment:ui-test-session-1:1',
        source_ref: '/tmp/ui-test-session-1.jsonl',
        source_offset: 27,
        event_type: 'tool_output',
        role: 'tool',
        structured_payload: JSON.stringify({ callId: 'call-old-failure', exitCode: 2 }),
        timestamp: '2026-07-10T05:01:21.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-test-call',
        thread_id: 'thread:ui-test-child',
        agent_execution_id: 'agent:ui-test-child',
        context_segment_id: 'segment:ui-test-child:0',
        source_ref: '/tmp/ui-test-child.jsonl',
        source_offset: 10,
        event_type: 'tool_call',
        role: 'tool',
        structured_payload: JSON.stringify({
          callId: 'call-test',
          name: 'exec_command',
          command: { command: 'API_TOKEN=supersecret pnpm test --type ui', block_id: 'call-test' },
        }),
        timestamp: '2026-07-10T05:02:00.000Z',
      });
      db.upsertThreadEvent({
        id: 'event:ui-test-output',
        thread_id: 'thread:ui-test-child',
        agent_execution_id: 'agent:ui-test-child',
        context_segment_id: 'segment:ui-test-child:0',
        source_ref: '/tmp/ui-test-child.jsonl',
        source_offset: 20,
        event_type: 'tool_output',
        role: 'tool',
        structured_payload: JSON.stringify({
          callId: 'call-test',
          exitCode: 0,
          outputPreview: 'SECRET RAW TOOL OUTPUT MUST NOT RENDER',
        }),
        timestamp: '2026-07-10T05:02:05.000Z',
      });
      db.insertAlert({
        id: 'ui-live-verified-alert',
        session_id: 'ui-test-session-1',
        turn_number: 4,
        classification: 'PLAN_DEVIATION',
        confidence: 0.91,
        reason: 'The implementation moved outside the explicit plan.',
        severity: 'high',
        detector_id: 'S4',
        source: 'detector',
        label: 'Plan drift observed',
        evidence: 'The plan named the UI only; the agent began changing an unrelated package.',
        evidence_turns: JSON.stringify([4]),
        dismissed: 0,
        timestamp: '2026-07-10T05:02:10.000Z',
      });
      db.insertTaskAction({
        session_id: 'ui-test-session-1',
        task_id: 'task-1',
        action: 'update',
        subject: 'Build UI',
        status: 'in_progress',
        turn_index: 4,
        timestamp: '2026-07-10T05:02:15.000Z',
      });
      db.upsertRun({
        id: 'run:ui-test-session-1',
        title: 'Observed canonical objective',
        goal: 'Keep the root objective visible after its first event leaves the loaded page.',
        current_plan_json: JSON.stringify({
          eventId: 'event:ui-plan',
          available: true,
          explanation: 'Keep the plan visible.',
          steps: [
            { step: 'Stitch one run', status: 'completed' },
            { step: 'Inspect the real app', status: 'in_progress' },
          ],
        }),
      });
      db.refreshRunAggregates('run:ui-test-session-1');

      const graph = db.getRunGraphByPrimarySession('ui-test-session-1');
      assert(graph !== null, 'Canonical graph is available to the live model');
      const eventsByThread = Object.fromEntries(graph!.threads.map((thread) => [
        thread.id,
        db!.getThreadEvents(thread.id, 80, 0).filter(event => event.id !== 'event:ui-plan'),
      ]));
      const data = deriveLiveCockpitData({
        session: {
          id: 'ui-test-session-1',
          project_path: '/tmp/ui-test-project',
          title: 'Canonical live run',
          started_at: base,
          status: 'active',
          supervised: 1,
          ide_source: 'codex',
          turn_count: 4,
          plan_completion_pct: 0,
          codex_adherence_pct: 0,
        },
        graph,
        eventsByThread,
        hasOlderByThread: {},
        alerts: db.getAlerts('ui-test-session-1'),
        taskActions: db.getTaskActions('ui-test-session-1'),
        plans: [],
        legacyTurns: [],
        now: new Date('2026-07-10T05:03:00.000Z'),
      });

      assert(data.run.id === 'run:ui-test-session-1', 'Live cockpit exposes one canonical run');
      assert(data.run.title === 'Observed canonical objective', 'Canonical run title wins over a stale legacy title');
      assert(data.run.goal === 'Keep the root objective visible after its first event leaves the loaded page.', 'Canonical goal stays visible outside the recent event page');
      assert(data.activityLanes.length === 2, 'Primary and child activity remain separate lanes');
      assert(data.agents.length === 2, 'Agent lineage includes primary and child agents');
      assert(data.agents[1].parentId === data.agents[0].id, 'Direct child is attached to the primary agent');
      assert(data.continuity.compactionCount === 1, 'Compaction is a context boundary, not another run');
      assert(data.plan.length === 2 && data.plan[1].state === 'active', 'Durable update_plan steps survive outside the loaded event page');
      const clearedPlan = deriveLiveCockpitData({
        session: {
          id: 'ui-test-session-1',
          project_path: '/tmp/ui-test-project',
          title: 'Canonical live run',
          started_at: base,
          status: 'active',
          supervised: 1,
          ide_source: 'codex',
          turn_count: 4,
          plan_completion_pct: 0,
          codex_adherence_pct: 0,
        },
        graph: {
          ...graph!,
          run: {
            ...graph!.run,
            current_plan_json: JSON.stringify({
              eventId: 'event:ui-plan-cleared',
              available: true,
              explanation: 'The explicit plan was cleared.',
              steps: [],
            }),
          },
        },
        eventsByThread: Object.fromEntries(graph!.threads.map((thread) => [
          thread.id,
          db!.getThreadEvents(thread.id, 80, 0),
        ])),
        hasOlderByThread: {},
        alerts: [],
        taskActions: db.getTaskActions('ui-test-session-1'),
        plans: [],
        legacyTurns: [],
        now: new Date('2026-07-10T05:03:00.000Z'),
      });
      assert(clearedPlan.plan.length === 0,
        'An authoritative empty update must not resurrect older event or task-derived plan steps');
      assert(data.verifications.some((check) => check.state === 'passed'), 'Exit-zero test becomes observed verification');
      const checksChannel = data.evidenceHorizon.find((channel) => channel.id === 'checks');
      assert(checksChannel?.state === 'verified' && checksChannel.summary.includes('passed'), 'A newer passing check resolves an older failure in the live horizon');
      assert(data.attentions.length === 1 && data.attentions[0].certainty === 'confirmed', 'Only evidence-backed active finding reaches attention');
      assert(!JSON.stringify(data).includes('SECRET RAW TOOL OUTPUT'), 'Raw tool output is never copied into renderer data');
      assert(!JSON.stringify(data).includes('supersecret'), 'Command credentials are redacted from renderer data');
      assert(JSON.stringify(data).includes('API_TOKEN=<redacted>'), 'Redacted command still provides useful evidence');

      tests['live_cockpit_evidence_model'] = 'OK';
      passed++;
    } catch (e) {
      tests['live_cockpit_evidence_model'] = `FAIL: ${(e as Error).message}`;
      failed++;
    }

  } finally {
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
