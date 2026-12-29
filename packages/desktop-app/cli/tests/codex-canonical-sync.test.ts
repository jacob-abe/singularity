import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CODEX_PROJECTION_VERSION_SETTING,
  codexCanonicalRunId,
  codexCanonicalThreadId,
  listCodexUnifiedSessions,
  syncCodexSessionFiles,
} from '@singularity/adapters';
import { SingularityDB } from '@singularity/db';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function line(type: string, payload: Record<string, unknown>, timestamp: string): string {
  return JSON.stringify({ timestamp, type, payload });
}

function metadata(
  id: string,
  rootId: string,
  timestamp: string,
  parentId?: string,
  depth?: number,
): Record<string, unknown> {
  const child = parentId !== undefined;
  return {
    id,
    session_id: rootId,
    timestamp,
    cwd: '/workspace/canonical-sync',
    thread_source: child ? 'subagent' : 'user',
    source: child
      ? {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
              depth,
              agent_path: `/root/${id}`,
              agent_nickname: `agent-${id}`,
            },
          },
        }
      : 'vscode',
    parent_thread_id: parentId,
    forked_from_id: parentId,
    agent_path: child ? `/root/${id}` : undefined,
    originator: child ? 'Codex Desktop' : undefined,
    multi_agent_version: child ? 'v2' : undefined,
  };
}

function transcript(lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

function makeFixture(root: string): {
  files: string[];
  rootFile: string;
  ids: { root: string; directA: string; directB: string; nested: string };
  childLastTimestamp: string;
} {
  const sessionDir = path.join(root, 'sessions', '2026', '07', '10');
  const archivedDir = path.join(root, 'archived_sessions');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(archivedDir, { recursive: true });
  const ids = { root: 'root-run', directA: 'direct-a', directB: 'direct-b', nested: 'nested-a1' };
  const base = Date.now() - 60_000;
  const ts = (offset: number) => new Date(base + offset * 1_000).toISOString();
  const files = {
    root: path.join(sessionDir, 'rollout-root.jsonl'),
    directA: path.join(sessionDir, 'rollout-direct-a.jsonl'),
    directB: path.join(sessionDir, 'rollout-direct-b.jsonl'),
    nested: path.join(archivedDir, 'rollout-nested-a1.jsonl'),
  };

  fs.writeFileSync(files.root, transcript([
    line('session_meta', metadata(ids.root, ids.root, ts(0)), ts(0)),
    line('event_msg', { type: 'task_started', turn_id: 'root-turn' }, ts(1)),
    line('event_msg', { type: 'user_message', client_id: 'root-user', message: 'Build the canonical experience.' }, ts(2)),
    line('event_msg', { type: 'agent_message', phase: 'commentary', message: 'I am inspecting the source graph.' }, ts(3)),
    line('response_item', { item: { type: 'function_call', call_id: 'call-1', id: 'fc-1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'pnpm test' }) } }, ts(4)),
    line('response_item', { type: 'function_call_output', call_id: 'call-1', output: 'SECRET RAW OUTPUT\nProcess exited with code 0' }, ts(5)),
    line('response_item', { type: 'custom_tool_call', call_id: 'call-2', id: 'ctc-1', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/private.ts\n+SECRET PATCH CONTENT\n*** End Patch' }, ts(6)),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'call-2', output: 'SECRET CUSTOM OUTPUT' }, ts(7)),
    line('response_item', { type: 'custom_tool_call', call_id: 'call-plan', id: 'ctc-plan', name: 'exec', input: 'const r = await tools.update_plan({explanation:"Observed plan", plan:[{step:"Project the graph",status:"completed"},{step:"Inspect Live",status:"in_progress"}]});' }, ts(7)),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'call-plan', output: 'Script completed' }, ts(7)),
    line('response_item', { type: 'reasoning', summary: [{ text: 'SECRET REASONING' }] }, ts(8)),
    line('compacted', { replacement_history: [] }, ts(9)),
    line('event_msg', { type: 'context_compacted' }, ts(9)),
    line('compacted', { replacement_history: [] }, ts(10)),
    line('event_msg', { type: 'context_compacted' }, ts(10)),
    line('compacted', { replacement_history: [] }, ts(11)),
    line('event_msg', { type: 'context_compacted' }, ts(11)),
    line('event_msg', { type: 'agent_message', phase: 'final', message: 'The root projection is complete.' }, ts(12)),
    line('event_msg', { type: 'task_complete', turn_id: 'root-turn', last_agent_message: 'DO NOT DUPLICATE THIS BLOB' }, ts(13)),
  ]));

  const childTranscript = (
    id: string,
    parentId: string,
    depth: number,
    userText: string,
    answerText: string,
    offset: number,
  ) => transcript([
    line('session_meta', metadata(id, ids.root, ts(offset), parentId, depth), ts(offset)),
    // Real Codex Desktop V2 child rollouts replay root event_msg and compaction
    // history before the first inter-agent task envelope. None of this prefix
    // belongs to the physical child's evidence lane.
    line('session_meta', metadata(ids.root, ids.root, ts(0)), ts(0)),
    line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'INHERITED ROOT CONTEXT' }] }, ts(offset + 1)),
    line('event_msg', { type: 'task_started', turn_id: 'inherited-root-turn' }, ts(offset + 1)),
    line('event_msg', { type: 'user_message', message: 'INHERITED ROOT EVENT USER' }, ts(offset + 1)),
    line('event_msg', { type: 'agent_message', message: 'INHERITED ROOT EVENT ASSISTANT' }, ts(offset + 1)),
    line('compacted', { replacement_history: [] }, ts(offset + 1)),
    line('event_msg', { type: 'context_compacted' }, ts(offset + 1)),
    line('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are an agent in a team of agents.' }] }, ts(offset + 1)),
    line('event_msg', { type: 'task_started', turn_id: `child-turn-${id}` }, ts(offset + 2)),
    line('turn_context', { turn_id: `child-turn-${id}` }, ts(offset + 2)),
    line('inter_agent_communication_metadata', { sender: '/root', recipient: `/root/${id}` }, ts(offset + 2)),
    line('response_item', { type: 'agent_message', content: [{ type: 'input_text', text: 'ENCRYPTED CHILD TASK' }] }, ts(offset + 2)),
    line('event_msg', { type: 'user_message', client_id: `user-${id}`, message: userText }, ts(offset + 2)),
    ...(id === ids.directA ? [
      line('response_item', { item: {
        type: 'function_call', id: 'fc-child-plan', call_id: 'call-child-plan', name: 'update_plan',
        arguments: JSON.stringify({
          explanation: 'This plan belongs only to the child.',
          plan: [{ step: 'Audit the child lane', status: 'in_progress' }],
        }),
      } }, ts(offset + 3)),
      line('response_item', { type: 'function_call_output', call_id: 'call-child-plan', output: 'Child plan recorded' }, ts(offset + 3)),
    ] : []),
    line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'MIRRORED CHILD MESSAGE' }] }, ts(offset + 3)),
    line('event_msg', { type: 'agent_message', phase: 'final', message: answerText }, ts(offset + 4)),
    line('event_msg', { type: 'task_complete', last_agent_message: `${answerText} duplicate` }, ts(offset + 5)),
  ]);
  fs.writeFileSync(files.directA, childTranscript(ids.directA, ids.root, 1, 'Audit the live data.', 'Direct A complete.', 20));
  fs.writeFileSync(files.directB, childTranscript(ids.directB, ids.root, 1, 'Audit the layout.', 'Direct B complete.', 30));
  fs.writeFileSync(files.nested, childTranscript(ids.nested, ids.directA, 2, 'Audit nested lineage.', 'Nested complete.', 40));

  return {
    files: Object.values(files),
    rootFile: files.root,
    ids,
    childLastTimestamp: ts(45),
  };
}

function assertCanonicalShape(db: SingularityDB, fixture: ReturnType<typeof makeFixture>): void {
  const { ids } = fixture;
  const run = db.getRun(codexCanonicalRunId(ids.root));
  assert(run !== null, 'Canonical root run should exist');
  assert(run!.primary_session_id === ids.root, 'Run should route through the raw root legacy id');
  assert(run!.thread_count === 4, `Expected root + three child threads, got ${run!.thread_count}`);
  assert(run!.agent_count === 3, `Expected three explicit subagents, got ${run!.agent_count}`);
  assert(run!.context_segment_count === 7, `Expected four root + three child context segments, got ${run!.context_segment_count}`);
  assert(run!.goal === 'Build the canonical experience.', 'Run goal should come from the first observed root user turn');
  assert(run!.title === 'Build the canonical experience', 'Run should have an immediate source-grounded title');
  const currentPlan = JSON.parse(run!.current_plan_json || '{}');
  assert(currentPlan.eventId && currentPlan.steps?.[1]?.step === 'Inspect Live',
    'Run current plan should come from the latest root update, never a child plan');

  const graph = db.getRunGraphByPrimarySession(ids.root);
  assert(graph !== null, 'Run graph should resolve through primary legacy session');
  const nested = graph!.threads.find(thread => thread.external_thread_id === ids.nested);
  assert(nested?.parent_thread_id === codexCanonicalThreadId(ids.directA), 'Nested child should attach to its direct parent');
  assert(graph!.threads.every(thread => thread.id.startsWith('codex:thread:')), 'Thread IDs should be provider-qualified');
  assert(graph!.run.id.startsWith('codex:run:'), 'Run ID should be provider-qualified');

  const rootSession = db.getSession(ids.root);
  assert(rootSession?.session_type === 'chat', 'Root legacy session should remain chat');
  assert(rootSession?.turn_count === 3, `Root should contain three message events only, got ${rootSession?.turn_count}`);
  assert(rootSession?.intent === run!.goal, 'Legacy session should expose the observed root goal immediately');
  assert(rootSession?.last_activity_at === fixture.childLastTimestamp, 'Latest child activity should propagate to root activity');
  assert(rootSession?.last_turn_at !== rootSession?.last_activity_at, 'Root last_turn_at should remain root-conversation time');
  for (const childId of [ids.directA, ids.directB, ids.nested]) {
    const child = db.getSession(childId);
    assert(child?.session_type === 'sub_agent', `${childId} should be a sub_agent legacy session`);
    assert(child?.turn_count === 2, `${childId} should only contain its two event_msg messages`);
    const content = db.getTurns(childId).map(turn => turn.content_text).join('\n');
    assert(!content.includes('INHERITED ROOT CONTEXT'), `${childId} must exclude inherited response-item context`);
    assert(!content.includes('INHERITED ROOT EVENT'), `${childId} must exclude inherited root event_msg history`);
    assert(!content.includes('MIRRORED CHILD MESSAGE'), `${childId} must exclude mirrored response-item messages`);
    assert(db.getContextSegments(codexCanonicalThreadId(childId)).length === 1, `${childId} must not inherit the root compaction as a child context`);
  }
  assert(
    [ids.directA, ids.directB, ids.nested].every(id => db.getSession(id)?.status === 'completed'),
    'task_complete and archived child executions should remain completed even when timestamps are recent',
  );
  assert(db.getSubAgents(ids.root).length === 3, 'Root compatibility side table should include direct and nested agents');
  assert(db.getAllSessions().filter(session => [ids.directA, ids.directB, ids.nested].includes(session.id)).length === 0, 'Child legacy rows should stay hidden from root session lists');

  const rootThreadId = codexCanonicalThreadId(ids.root);
  const segments = db.getContextSegments(rootThreadId);
  assert(segments.length === 4, `Three compactions should create four root segments, got ${segments.length}`);
  assert(segments[0].cause === 'initial', 'First segment should be initial');
  assert(segments.slice(1).every(segment => segment.cause === 'compaction'), 'Every later segment should be a compaction');

  const events = db.getThreadEvents(rootThreadId, 10_000);
  const persisted = JSON.stringify(events);
  assert(!persisted.includes('SECRET RAW OUTPUT'), 'Raw function output must not persist');
  assert(!persisted.includes('SECRET CUSTOM OUTPUT'), 'Raw custom output must not persist');
  assert(!persisted.includes('SECRET REASONING'), 'Reasoning must not persist');
  assert(!persisted.includes('SECRET PATCH CONTENT'), 'Raw patch bodies must not persist');
  assert(!persisted.includes('DO NOT DUPLICATE THIS BLOB'), 'task_complete message blobs must not persist');
  const settings = JSON.stringify(db.getSettings());
  assert(!settings.includes('SECRET RAW OUTPUT') && !settings.includes('SECRET REASONING'), 'Serializable restart state must not retain private output/reasoning');
  assert(events.filter(event => event.event_type === 'tool_call').length === 3, 'Modern command, patch, and plan calls should be separate canonical events');
  const planEvent = events.find(event => event.event_type === 'tool_call' && JSON.parse(event.structured_payload || '{}').name === 'update_plan');
  assert(JSON.parse(planEvent?.structured_payload || '{}').plan.steps[1].step === 'Inspect Live', 'Canonical plan payload should preserve only bounded observable steps');
  const assistant = db.getTurns(ids.root).find(turn => turn.role === 'assistant' && turn.tools_used);
  assert(assistant !== undefined, 'Tool evidence should attach once to a legacy assistant message');
  assert((JSON.parse(assistant!.tools_used!) as unknown[]).length === 3, 'Legacy assistant should contain command, patch, and plan tools exactly once');
  assert(!String(assistant!.commands_run).includes('SECRET'), 'Legacy commands must not contain raw outputs');
}

async function testCanonicalSync(tests: Record<string, string>): Promise<void> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-codex-sync-'));
  const dbPath = path.join(temp, 'singularity.db');
  const fixture = makeFixture(temp);
  let messageCallbacks = 0;
  let eventCallbacks = 0;
  const messageRoutes: Array<{ sessionId: string; agentId?: string }> = [];
  const callbacks = {
    onMessage: (message: { sessionId: string; agentId?: string }) => {
      messageCallbacks++;
      messageRoutes.push({ sessionId: message.sessionId, agentId: message.agentId });
    },
    onEvent: () => { eventCallbacks++; },
  };
  let db: SingularityDB | null = null;
  try {
    db = new SingularityDB(dbPath);
    const first = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(first.rebuilt, 'Fresh DB should perform the versioned source rebuild');
    assert(first.filesProjected === 4, 'All four rollout files should be projected');
    assert(messageCallbacks === 0 && eventCallbacks === 0, 'Historical rebuild must not flood live callbacks');
    assertCanonicalShape(db, fixture);
    db.updateSession(fixture.ids.root, { title: 'Narrow completion-only title' });
    const retitled = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(retitled.insertedEvents === 0, 'Title correction should not replay source events');
    assert(db.getRun(codexCanonicalRunId(fixture.ids.root))?.title === 'Build the canonical experience',
      'A later narrow generated title must not replace the root objective');
    assert(db.getSession(fixture.ids.root)?.title === 'Build the canonical experience',
      'Legacy session lists should share the canonical root-objective title');
    const rootEventCount = db.getThreadEventCount(codexCanonicalThreadId(fixture.ids.root));
    const rootTurnCount = db.getTurns(fixture.ids.root).length;
    const sourceOffsets = db.getThreadEvents(codexCanonicalThreadId(fixture.ids.root), 10_000).map(event => event.source_offset);

    db.close();
    db = new SingularityDB(dbPath);
    const restarted = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(!restarted.rebuilt && restarted.insertedEvents === 0, 'Restart with unchanged files should be idempotent');
    assert(db.getThreadEventCount(codexCanonicalThreadId(fixture.ids.root)) === rootEventCount, 'Restart must not duplicate canonical events');
    assert(db.getTurns(fixture.ids.root).length === rootTurnCount, 'Restart must not duplicate legacy turns');
    const restartedPlan = db.getRun(codexCanonicalRunId(fixture.ids.root))!.current_plan_json;
    assert(JSON.parse(restartedPlan || '{}').steps?.[1]?.step === 'Inspect Live',
      'Restart should preserve the durable root current plan');

    const partial = line('event_msg', { type: 'agent_message', phase: 'commentary', message: 'Appended after restart.' }, new Date().toISOString());
    fs.appendFileSync(fixture.rootFile, partial);
    const partialResult = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(partialResult.insertedEvents === 0, 'Unterminated trailing JSON must be retried, not consumed');
    assert(db.getTurns(fixture.ids.root).length === rootTurnCount, 'Partial record must not create a turn');

    fs.appendFileSync(fixture.rootFile, '\n');
    const appended = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(appended.insertedEvents === 1, `Completed appended line should insert once, got ${appended.insertedEvents}`);
    assert(db.getTurns(fixture.ids.root).length === rootTurnCount + 1, 'Completed appended message should become one legacy turn');
    assert(messageCallbacks === 1, 'A newly appended live message should emit exactly one callback');
    assert(messageRoutes[0].sessionId === fixture.ids.root && messageRoutes[0].agentId === undefined, 'Root message callback should route through the root session');
    const afterOffsets = db.getThreadEvents(codexCanonicalThreadId(fixture.ids.root), 10_000).map(event => event.source_offset);
    assert(sourceOffsets.every((offset, index) => afterOffsets[index] === offset), 'Existing source offsets should remain stable after append/restart');

    const directAFile = fixture.files.find(file => file.includes('direct-a'))!;
    fs.appendFileSync(directAFile, `${line('event_msg', { type: 'agent_message', phase: 'commentary', message: 'Child live update.' }, new Date().toISOString())}\n`);
    syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(messageCallbacks === 2, 'A newly appended child message should emit exactly one additional callback');
    assert(
      messageRoutes[1].sessionId === fixture.ids.root && messageRoutes[1].agentId === fixture.ids.directA,
      'Child persistence should route its live callback through root + agentId',
    );
    assert(db.getRun(codexCanonicalRunId(fixture.ids.root))!.current_plan_json === restartedPlan,
      'A later child update must not replace the root current plan');

    fs.appendFileSync(fixture.rootFile, `${line('response_item', { item: {
      type: 'function_call', id: 'fc-new-plan', call_id: 'call-new-plan', name: 'update_plan',
      arguments: JSON.stringify({
        explanation: 'The root plan advanced.',
        plan: [
          { step: 'Project the graph', status: 'completed' },
          { step: 'Inspect Live', status: 'completed' },
          { step: 'Ship the verified experience', status: 'in_progress' },
        ],
      }),
    } }, new Date().toISOString())}\n${line('response_item', {
      type: 'function_call_output', call_id: 'call-new-plan', output: 'Root plan recorded',
    }, new Date().toISOString())}\n`);
    const advancedPlanResult = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(advancedPlanResult.insertedEvents === 2,
      `A direct root plan update and output should project once each, got ${advancedPlanResult.insertedEvents}`);
    const advancedPlan = db.getRun(codexCanonicalRunId(fixture.ids.root))!.current_plan_json;
    assert(JSON.parse(advancedPlan || '{}').steps?.[2]?.step === 'Ship the verified experience',
      'A newer direct root update should replace the durable current plan');

    db.setSetting(CODEX_PROJECTION_VERSION_SETTING, 'stale');
    const rebuilt = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(rebuilt.rebuilt, 'Stale projection version should trigger one full rebuild');
    assert(messageCallbacks === 2, 'Forced historical rebuild must not replay message callbacks');
    assert(db.getThreadEventCount(codexCanonicalThreadId(fixture.ids.root)) === rootEventCount + 3, 'Rebuild should preserve exact canonical cardinality');
    assert(db.getTurns(fixture.ids.root).length === rootTurnCount + 1, 'Rebuild should preserve exact legacy turn cardinality');
    assert(db.getRun(codexCanonicalRunId(fixture.ids.root))!.current_plan_json === advancedPlan,
      'Forced rebuild should reproduce the exact latest root current plan');
    const idempotent = syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: fixture.files,
      projectionFiles: fixture.files,
    });
    assert(!idempotent.rebuilt && idempotent.insertedEvents === 0, 'Projection version should be marked current after rebuild');
    assert(listCodexUnifiedSessions(fixture.files).length === 1, 'Public adapter list should collapse child files into one root session');

    tests.codex_canonical_sync = 'OK';
  } finally {
    db?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function testIdleAgentStatus(tests: Record<string, string>): Promise<void> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-codex-idle-agent-'));
  const sessionDir = path.join(temp, 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });
  const rootId = 'idle-root';
  const childId = 'idle-child';
  const observed = Date.now() - 10 * 60_000;
  const ts = (seconds: number) => new Date(observed + seconds * 1_000).toISOString();
  const rootFile = path.join(sessionDir, 'root.jsonl');
  const childFile = path.join(sessionDir, 'child.jsonl');
  fs.writeFileSync(rootFile, transcript([
    line('session_meta', metadata(rootId, rootId, ts(0)), ts(0)),
    line('event_msg', { type: 'user_message', message: 'Wait while the child audits.' }, ts(1)),
  ]));
  fs.writeFileSync(childFile, transcript([
    line('session_meta', metadata(childId, rootId, ts(2), rootId, 1), ts(2)),
    line('event_msg', { type: 'user_message', message: 'INHERITED ROOT EVENT USER' }, ts(2)),
    line('inter_agent_communication_metadata', { sender: '/root', recipient: '/root/idle-child' }, ts(3)),
    line('event_msg', { type: 'agent_message', message: 'Child-owned idle checkpoint.' }, ts(4)),
  ]));

  let db: SingularityDB | null = null;
  try {
    db = new SingularityDB(path.join(temp, 'singularity.db'));
    syncCodexSessionFiles(db, undefined, {
      discoveryFiles: [rootFile, childFile],
      projectionFiles: [rootFile, childFile],
    });
    const graph = db.getRunGraphByPrimarySession(rootId);
    const childThread = graph?.threads.find(thread => thread.external_thread_id === childId);
    const execution = graph?.agent_executions.find(agent => agent.external_agent_id === childId);
    assert(childThread?.status === 'idle', `Idle child thread should remain idle, got ${childThread?.status}`);
    assert(execution?.status === 'idle', `Idle child execution should remain idle, got ${execution?.status}`);
    assert(graph?.agent_executions.filter(agent => agent.status === 'running').length === 0, 'Idle child must not inflate active-agent counts');
    assert(db.getTurns(childId).map(turn => turn.content_text).join('|') === 'Child-owned idle checkpoint.', 'Idle child transcript must still exclude its inherited prefix');
    tests.codex_canonical_idle_agent = 'OK';
  } finally {
    db?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export async function runCodexCanonicalSyncTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  try {
    await testCanonicalSync(tests);
    await testIdleAgentStatus(tests);
    return { success: true, data: { passed: 2, failed: 0, tests } };
  } catch (error) {
    tests.codex_canonical_sync = `FAIL: ${(error as Error).message}`;
    return {
      success: false,
      data: { passed: Object.values(tests).filter(value => value === 'OK').length, failed: 1, tests },
      error: '1 test(s) failed',
    };
  }
}
