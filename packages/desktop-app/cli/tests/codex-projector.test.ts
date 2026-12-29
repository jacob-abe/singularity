import {
  createCodexLineageState,
  parseCodexSessionMetadata,
  projectCodexLineRange,
  projectCodexTranscript,
  registerCodexRun,
  resolveCodexLineage,
  scanCodexSourceLines,
  type CodexProjectedEvent,
  type CodexProjectedMessage,
  type CodexProjectedToolCall,
  type CodexProjectedToolOutput,
  type CodexProjectorState,
  type CodexRunMetadata,
} from '@singularity/adapters';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function event(type: string, payload: Record<string, unknown>, timestamp: string): string {
  return JSON.stringify({ timestamp, type, payload });
}

function metadata(
  id: string,
  sessionId: string,
  parentThreadId?: string,
  depth?: number,
  agentPath?: string,
): Record<string, unknown> {
  const child = parentThreadId !== undefined;
  return {
    id,
    session_id: sessionId,
    forked_from_id: parentThreadId,
    parent_thread_id: parentThreadId,
    timestamp: '2026-07-10T05:00:00.000Z',
    cwd: '/workspace/singularity',
    thread_source: child ? 'subagent' : 'user',
    source: child
      ? {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentThreadId,
              depth,
              agent_path: agentPath,
              agent_nickname: child ? `agent-${depth}` : undefined,
            },
          },
        }
      : 'vscode',
    agent_path: agentPath,
    context_window: { window_id: `window-${id}` },
  };
}

function requireMetadata(payload: Record<string, unknown>): CodexRunMetadata {
  const parsed = parseCodexSessionMetadata(payload);
  assert(parsed !== null, 'Expected valid Codex session metadata');
  return parsed as CodexRunMetadata;
}

function buildTranscript(): string {
  const root = 'root-run';
  const child = 'child-run';
  const ts = (seconds: number) => `2026-07-10T05:00:${String(seconds).padStart(2, '0')}.000Z`;
  const lines = [
    event('session_meta', metadata(child, root, root, 1, '/root/live_audit'), ts(0)),
    event('event_msg', { type: 'task_started', turn_id: 'turn-1', started_at: 101, model_context_window: 4000 }, ts(1)),
    event('event_msg', { type: 'user_message', client_id: 'user-1', message: 'Review the live experience.' }, ts(2)),
    event('event_msg', { type: 'agent_message', phase: 'commentary', message: 'I am auditing the active cockpit.' }, ts(3)),
    event('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I am auditing the active cockpit.' }] }, ts(3)),
    event('compacted', { message: '', replacement_history: [] }, ts(4)),
    event('event_msg', { type: 'context_compacted' }, ts(4)),
    event('response_item', {
      item: {
        type: 'function_call',
        id: 'fc-1',
        call_id: 'call-1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'pnpm test' }),
      },
    }, ts(5)),
    event('event_msg', { type: 'agent_message', phase: 'commentary', message: 'Tests are running.' }, ts(6)),
    event('response_item', {
      type: 'function_call_output',
      call_id: 'call-1',
      output: 'Process exited with code 0\nAll tests passed',
    }, ts(7)),
    event('event_msg', { type: 'user_message', client_id: 'user-2', message: 'Check compaction handling too.' }, ts(8)),
    event('compacted', { message: '', replacement_history: [] }, ts(9)),
    event('event_msg', { type: 'context_compacted' }, ts(9)),
    event('response_item', {
      type: 'custom_tool_call',
      id: 'ctc-1',
      call_id: 'call-2',
      name: 'exec',
      input: 'const result = await tools.exec_command({ cmd: "git diff --check" });',
    }, ts(10)),
    event('response_item', {
      type: 'custom_tool_call',
      id: 'ctc-2',
      call_id: 'call-3',
      name: 'exec',
      input: 'const patch = "*** Begin Patch\\n*** Add File: packages/new.ts\\n+export {};\\n*** End Patch";\\nconst p = await tools.update_plan({plan: []});\\nconst r = await tools.apply_patch(patch);',
    }, ts(10)),
    event('response_item', {
      type: 'custom_tool_call',
      id: 'ctc-3',
      call_id: 'call-4',
      name: 'exec',
      input: 'const r = await tools.update_plan({explanation:"Ground the live plan.", plan:[{"step":"Stitch the run","status":"completed"},{"step":"Inspect Electron","status":"in_progress"},{"step":"Ship","status":"pending"}]});',
    }, ts(10)),
    event('response_item', { type: 'reasoning', summary: [{ text: 'private chain of thought' }] }, ts(11)),
    event('response_item', {
      type: 'custom_tool_call_output',
      call_id: 'call-2',
      output: [{ type: 'input_text', text: 'Script completed\n' }, { type: 'input_text', text: 'Clean' }],
    }, ts(12)),
    event('response_item', {
      type: 'custom_tool_call_output',
      call_id: 'call-3',
      output: 'Script completed\n{"exit_code":0}',
    }, ts(12)),
    event('response_item', {
      type: 'custom_tool_call_output',
      call_id: 'call-4',
      output: 'Script completed',
    }, ts(12)),
    event('response_item', {
      type: 'agent_message',
      author: '/root',
      recipient: '/root/live_audit',
      content: [{ type: 'input_text', text: 'Mirrored assistant content must not become a second message.' }],
    }, ts(13)),
    event('event_msg', { type: 'agent_message', phase: 'commentary', message: 'Compaction handling is verified.' }, ts(13)),
    event('event_msg', { type: 'user_message', client_id: 'user-3', message: 'Finish with restart coverage.' }, ts(14)),
    event('compacted', { message: '', replacement_history: [] }, ts(15)),
    event('event_msg', { type: 'context_compacted' }, ts(15)),
    // A later inherited root header must not relabel this physical child rollout.
    event('session_meta', metadata(root, root), ts(16)),
    event('event_msg', { type: 'agent_message', phase: 'final', message: 'Projection is restart-safe.' }, ts(17)),
    event('event_msg', {
      type: 'task_complete',
      turn_id: 'turn-1',
      last_agent_message: 'Projection is restart-safe. This blob must not become another message.',
    }, ts(18)),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Shape copied from a real Codex Desktop multi-agent v2 rollout: the physical
 * child starts with the parent's event stream and compaction, then crosses an
 * inter-agent envelope before any child-owned evidence is emitted.
 */
function buildV2ChildReplayTranscript(): string {
  const root = 'root-run';
  const child = 'v2-child-run';
  const ts = (seconds: number) => `2026-07-10T05:10:${String(seconds).padStart(2, '0')}.000Z`;
  const childMetadata = {
    ...metadata(child, root, root, 1, '/root/v2_child'),
    originator: 'Codex Desktop',
    multi_agent_version: 'v2',
  };
  return `${[
    event('session_meta', childMetadata, ts(0)),
    event('session_meta', metadata(root, root), ts(0)),
    event('event_msg', { type: 'task_started', turn_id: 'inherited-root-turn' }, ts(0)),
    event('event_msg', { type: 'user_message', message: 'INHERITED ROOT USER' }, ts(0)),
    event('event_msg', { type: 'agent_message', message: 'INHERITED ROOT ASSISTANT' }, ts(0)),
    event('compacted', { replacement_history: [{ type: 'message', role: 'user' }] }, ts(0)),
    event('event_msg', { type: 'context_compacted' }, ts(0)),
    event('response_item', {
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'You are an agent in a team of agents.' }],
    }, ts(0)),
    event('event_msg', { type: 'task_started', turn_id: 'child-turn' }, ts(1)),
    event('turn_context', { turn_id: 'child-turn' }, ts(1)),
    event('inter_agent_communication_metadata', { sender: '/root', recipient: '/root/v2_child' }, ts(1)),
    event('response_item', { type: 'agent_message', content: [{ type: 'input_text', text: 'ENCRYPTED CHILD ASSIGNMENT' }] }, ts(1)),
    event('event_msg', { type: 'agent_message', message: 'Child-owned progress update.' }, ts(2)),
    event('event_msg', { type: 'user_message', message: 'Genuine child follow-up.' }, ts(3)),
    event('compacted', { replacement_history: [] }, ts(4)),
    event('event_msg', { type: 'context_compacted' }, ts(4)),
    event('response_item', {
      type: 'function_call',
      id: 'child-fc',
      call_id: 'child-call',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'pnpm test' }),
    }, ts(5)),
    event('response_item', { type: 'function_call_output', call_id: 'child-call', output: 'Process exited with code 0' }, ts(6)),
    event('event_msg', { type: 'task_complete', turn_id: 'child-turn' }, ts(7)),
  ].join('\n')}\n`;
}

function assertProjection(events: readonly CodexProjectedEvent[], state: CodexProjectorState): void {
  const messages = events.filter((item): item is CodexProjectedMessage => item.kind === 'message');
  const userMessages = messages.filter(item => item.role === 'user');
  const assistantMessages = messages.filter(item => item.role === 'assistant');
  const calls = events.filter((item): item is CodexProjectedToolCall => item.kind === 'tool_call');
  const outputs = events.filter((item): item is CodexProjectedToolOutput => item.kind === 'tool_output');
  const compactions = events.filter(item => item.kind === 'context_compaction');
  const lifecycle = events.filter(item => item.kind === 'lifecycle');

  assert(userMessages.length === 3, `Expected 3 user messages, got ${userMessages.length}`);
  assert(assistantMessages.length === 4, `Expected 4 incremental assistant messages, got ${assistantMessages.length}`);
  assert(messages.every(item => !item.text.includes('This blob must not')), 'task_complete blob must not be projected as a message');
  assert(messages.every(item => !item.text.includes('Mirrored assistant content')), 'response_item agent message mirror must be ignored');
  assert(calls.length === 4, `Expected 4 separate tool calls, got ${calls.length}`);
  assert(outputs.length === 4, `Expected 4 separate tool outputs, got ${outputs.length}`);
  assert(compactions.length === 3, `Expected paired compaction records to dedupe to 3, got ${compactions.length}`);
  assert(lifecycle.length === 2, `Expected task start + complete lifecycle, got ${lifecycle.length}`);
  assert(calls[0].command?.command === 'pnpm test', 'Wrapped function_call command should be classified');
  assert(calls[1].custom && calls[1].name === 'exec_command', 'Custom exec wrapper should expose its nested command');
  assert(calls[1].command?.command === 'git diff --check', 'Custom exec command literal should be extracted without evaluation');
  assert(calls[2].name === 'apply_patch', 'Evidence-bearing patch should win over an earlier plan update');
  assert(calls[2].file?.file_path === 'packages/new.ts', 'Patch target path should be derived from the patch header');
  assert(calls[2].file?.action === 'create', 'Add File patch should preserve create semantics');
  assert(calls[3].name === 'update_plan', 'Plan-only custom wrapper should preserve the update_plan identity');
  assert((calls[3].tool.input.plan as Array<{ step: string }>)[1].step === 'Inspect Electron', 'Literal plan steps should be extracted without evaluating JavaScript');
  assert(outputs[0].exitCode === 0, 'Function output exit code should be parsed');
  assert(outputs[0].callSourceEventId === calls[0].sourceEventId, 'Function output should link to its call across ranges');
  assert(outputs[1].callSourceEventId === calls[1].sourceEventId, 'Custom output should link to its call across ranges');
  assert(outputs[1].outputPreview === 'Script completed\nClean', 'Structured custom output should produce a bounded text preview');
  assert(outputs[2].exitCode === 0, 'Structured custom output exit_code should be parsed');
  assert(state.metadata?.runId === 'child-run', 'First session_meta must remain authoritative');
  assert(Object.keys(state.pendingCalls).length === 0, 'Completed calls should not remain in restart state');
  assert(!JSON.stringify(state).includes('private chain of thought'), 'Reasoning must never enter serializable state');
}

async function testProjector(tests: Record<string, string>): Promise<void> {
  const transcript = buildTranscript();
  const full = projectCodexTranscript(transcript);
  assertProjection(full.events, full.state);

  const lines = scanCodexSourceLines(transcript);
  const first = projectCodexLineRange(lines.slice(0, 8));
  const firstState = JSON.parse(JSON.stringify(first.state)) as CodexProjectorState;
  const second = projectCodexLineRange(lines.slice(8, 12), firstState);
  const secondState = JSON.parse(JSON.stringify(second.state)) as CodexProjectorState;
  const third = projectCodexLineRange(lines.slice(12), secondState);
  const incrementalEvents = [...first.events, ...second.events, ...third.events];

  assertProjection(incrementalEvents, third.state);
  assert(JSON.stringify(incrementalEvents) === JSON.stringify(full.events), 'Full and restarted range projection must be identical');
  assert(JSON.stringify(third.state) === JSON.stringify(full.state), 'Full and restarted range state must be identical');
  assert(new Set(full.events.map(item => item.sourceEventId)).size === full.events.length, 'Every projected event needs a stable unique sourceEventId');
  assert(full.events.every(item => item.sourceOffset >= 0), 'Every event needs a stable sourceOffset');
  assert(lines[1].sourceOffset === Buffer.byteLength(`${lines[0].raw}\n`, 'utf8'), 'UTF-8 source offsets should include line separators');

  tests.codex_projector_incremental = 'OK';
}

async function testV2ChildReplayBoundary(tests: Record<string, string>): Promise<void> {
  const transcript = buildV2ChildReplayTranscript();
  const full = projectCodexTranscript(transcript);
  const messages = full.events.filter((event): event is CodexProjectedMessage => event.kind === 'message');
  const compactions = full.events.filter(event => event.kind === 'context_compaction');
  const lifecycle = full.events.filter(event => event.kind === 'lifecycle');
  const calls = full.events.filter((event): event is CodexProjectedToolCall => event.kind === 'tool_call');

  assert(
    messages.map(message => message.text).join('|') === 'Child-owned progress update.|Genuine child follow-up.',
    'V2 child projection must exclude inherited root event_msg history while retaining post-envelope child messages',
  );
  assert(compactions.length === 1 && compactions[0].ordinal === 1, 'Inherited root compaction must not create a child context segment');
  assert(lifecycle.length === 1 && lifecycle[0].status === 'complete', 'Only post-envelope child lifecycle events should survive');
  assert(calls.length === 1 && calls[0].command?.command === 'pnpm test', 'Post-envelope child tool evidence must remain projectable');
  assert(full.state.childReplayPrefix === 'complete', 'The source-native child boundary must survive projector restarts');
  assert(full.state.compactionCount === 1, 'Child compaction state must restart at the inter-agent boundary');

  const lines = scanCodexSourceLines(transcript);
  const beforeBoundary = projectCodexLineRange(lines.slice(0, 10));
  const restartedState = JSON.parse(JSON.stringify(beforeBoundary.state)) as CodexProjectorState;
  assert(beforeBoundary.events.filter(event => event.kind !== 'session').length === 0, 'An incremental read before the child envelope must not leak inherited events');
  assert(restartedState.childReplayPrefix === 'suppressing', 'Pending child-prefix suppression must be restart-safe');
  const afterBoundary = projectCodexLineRange(lines.slice(10), restartedState);
  assert(
    JSON.stringify([...beforeBoundary.events, ...afterBoundary.events]) === JSON.stringify(full.events),
    'Full and restarted V2 child projection must preserve identical source offsets and events',
  );

  tests.codex_projector_v2_child_boundary = 'OK';
}

async function testLineage(tests: Record<string, string>): Promise<void> {
  const root = requireMetadata(metadata('root-run', 'root-run'));
  const directA = requireMetadata(metadata('child-a', 'root-run', 'root-run', 1, '/root/a'));
  const directB = requireMetadata(metadata('child-b', 'root-run', 'root-run', 1, '/root/b'));
  const nested = requireMetadata(metadata('grandchild', 'root-run', 'child-a', 2, '/root/a/nested'));

  let state = createCodexLineageState();
  // Register out of order to mirror discovery/restart behavior.
  state = registerCodexRun(state, nested);
  state = registerCodexRun(state, directB);
  state = registerCodexRun(state, root);
  state = registerCodexRun(state, directA);
  state = JSON.parse(JSON.stringify(state));

  const directResolution = resolveCodexLineage(state, 'child-b');
  const nestedResolution = resolveCodexLineage(state, 'grandchild');
  assert(directResolution.rootRunId === 'root-run', 'Direct child should resolve to root run');
  assert(directResolution.depth === 1, `Direct depth should be 1, got ${directResolution.depth}`);
  assert(nestedResolution.rootRunId === 'root-run', 'Nested child should resolve recursively to root run');
  assert(nestedResolution.depth === 2, `Nested depth should be 2, got ${nestedResolution.depth}`);
  assert(nestedResolution.ancestors.join(',') === 'child-a,root-run', 'Nested ancestry should preserve nearest-parent order');
  assert(nestedResolution.complete && !nestedResolution.cycleDetected, 'Registered lineage should resolve completely without a cycle');
  assert(directA.subagent?.agentPath === '/root/a', 'Modern source.subagent.thread_spawn metadata should be typed');

  tests.codex_lineage_recursive = 'OK';
}

export async function runCodexProjectorTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  for (const [name, fn] of [
    ['codex_projector_incremental', testProjector],
    ['codex_projector_v2_child_boundary', testV2ChildReplayBoundary],
    ['codex_lineage_recursive', testLineage],
  ] as const) {
    try {
      await fn(tests);
      passed++;
    } catch (error) {
      tests[name] = `FAIL: ${(error as Error).message}`;
      failed++;
    }
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
