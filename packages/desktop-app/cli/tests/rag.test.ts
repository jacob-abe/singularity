/**
 * RAG (Builder + Retriever) Test Suite
 *
 * Tests the SessionIndexBuilder and ContextRetriever with MockLLMClient.
 * LLM is required for both builder and retriever.
 */

import { SessionIndexBuilder, ContextRetriever } from '@singularity/rag';
import type { Turn, IndexNode, SessionIndex } from '@singularity/core';
import { createMockLLM } from './mock-llm';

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

/**
 * Create a mock LLM that returns builder responses for batch processing.
 * Each call returns the next response in sequence.
 */
function createBuilderMockLLM(responses?: Record<string, unknown>[]) {
  return createMockLLM(responses || [
    // First batch: new_phase
    { action: 'new_phase', title: 'Session Start', summary: 'Starting the session', plan_changed: false },
    // Second batch: extend_topic
    { action: 'extend_topic', title: 'Continuing Work', summary: 'Continuing the task', plan_changed: false },
    // Third batch: new_phase (for gap tests)
    { action: 'new_phase', title: 'New Work Phase', summary: 'New phase after gap', plan_changed: false },
    // Fourth batch: new_topic (for pivot tests)
    { action: 'new_topic', title: 'New Topic', summary: 'Pivoted to new topic', plan_changed: true },
  ]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

export async function runRagTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: builder_requires_llm -- builder throws without client
  try {
    let threw = false;
    try {
      new SessionIndexBuilder('test', undefined as never);
    } catch {
      threw = true;
    }
    assert(threw, 'Builder should throw without LLM client');

    tests['builder_requires_llm'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_requires_llm'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: builder_init -- builder creates an empty index
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('test-session', mockLLM);
    const index = builder.getIndex();
    assert(index.sessionId === 'test-session', 'Session ID should match');
    assert(index.root.length === 0, 'Root should be empty initially');
    assert(index.lastProcessedTurn === -1, 'lastProcessedTurn should be -1');

    tests['builder_init'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_init'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: builder_batch_trigger -- adding 4 turns triggers batch ready
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('batch-test', mockLLM);
    assert(!builder.addTurn(makeTurn(), 0), 'Turn 0 should not trigger batch');
    assert(!builder.addTurn(makeTurn(), 1), 'Turn 1 should not trigger batch');
    assert(!builder.addTurn(makeTurn(), 2), 'Turn 2 should not trigger batch');
    assert(builder.addTurn(makeTurn(), 3), 'Turn 3 should trigger batch (BATCH_SIZE=4)');

    tests['builder_batch_trigger'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_batch_trigger'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: builder_first_batch_creates_phase -- LLM returns new_phase for first batch
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('first-phase', mockLLM);

    for (let i = 0; i < 4; i++) {
      builder.addTurn(makeTurn({
        content: `Implementing step ${i}`,
        files_changed: [{ file_path: `src/file-${i}.ts`, block_id: `b-${i}` }],
        tools_used: [{ tool_name: 'Edit', status: 'completed', block_id: `b-${i}` }],
      }), i);
    }

    await builder.processBatch();
    const index = builder.getIndex();

    assert(index.root.length === 1, `Expected 1 phase, got ${index.root.length}`);
    assert(index.root[0].level === 'phase', 'First node should be a phase');
    assert(index.root[0].title === 'Session Start', 'First phase should be "Session Start"');
    assert(index.root[0].turnRange[0] === 0, 'Phase start turn should be 0');
    assert(index.root[0].turnRange[1] === 3, 'Phase end turn should be 3');
    assert(index.lastProcessedTurn === 3, 'lastProcessedTurn should be 3');

    // Metadata should include tools and files
    assert(index.root[0].metadata?.files?.length === 4, 'Should have 4 files in metadata');
    assert(index.root[0].metadata?.tools?.includes('Edit'), 'Should include Edit tool');

    tests['builder_first_batch_creates_phase'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_first_batch_creates_phase'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: builder_extend_topic -- second batch extends existing topic
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('extend-test', mockLLM);

    // First batch
    for (let i = 0; i < 4; i++) {
      builder.addTurn(makeTurn({
        files_changed: [{ file_path: `src/a-${i}.ts`, block_id: `a-${i}` }],
      }), i);
    }
    await builder.processBatch();

    // Second batch (consecutive turns, LLM returns extend_topic)
    for (let i = 4; i < 8; i++) {
      builder.addTurn(makeTurn({
        files_changed: [{ file_path: `src/a-${i}.ts`, block_id: `a-${i}` }],
      }), i);
    }
    await builder.processBatch();

    const index = builder.getIndex();
    assert(index.root.length === 1, `Expected 1 phase, got ${index.root.length}`);
    assert(index.lastProcessedTurn === 7, 'lastProcessedTurn should be 7');
    assert(index.root[0].turnRange[1] === 7, 'Phase end turn should be 7');

    tests['builder_extend_topic'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_extend_topic'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 6: builder_gap_creates_phase -- LLM returns new_phase for large gap
  try {
    const mockLLM = createBuilderMockLLM([
      // First batch: new_phase
      { action: 'new_phase', title: 'Session Start', summary: 'Starting', plan_changed: false },
      // Second batch with large gap: new_phase
      { action: 'new_phase', title: 'New Work Phase', summary: 'New phase after gap', plan_changed: false },
    ]);
    const builder = new SessionIndexBuilder('gap-test', mockLLM);

    // First batch: turns 0-3
    for (let i = 0; i < 4; i++) {
      builder.addTurn(makeTurn(), i);
    }
    await builder.processBatch();

    // Second batch with large gap: turns 15-18
    for (let i = 15; i < 19; i++) {
      builder.addTurn(makeTurn(), i);
    }
    await builder.processBatch();

    const index = builder.getIndex();
    assert(index.root.length === 2, `Expected 2 phases, got ${index.root.length}`);
    assert(index.root[1].title === 'New Work Phase', 'Second phase should be "New Work Phase"');

    tests['builder_gap_creates_phase'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_gap_creates_phase'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 7: builder_plan_change_creates_topic -- LLM returns new_topic for pivot
  try {
    const mockLLM = createBuilderMockLLM([
      // First batch: new_phase
      { action: 'new_phase', title: 'Session Start', summary: 'Starting', plan_changed: false },
      // Second batch with pivot: new_topic
      { action: 'new_topic', title: 'New Topic', summary: 'Pivoted', plan_changed: true },
    ]);
    const builder = new SessionIndexBuilder('pivot-test', mockLLM);

    // First batch
    for (let i = 0; i < 4; i++) {
      builder.addTurn(makeTurn(), i);
    }
    await builder.processBatch();

    // Second batch with user "pivot" message
    builder.addTurn(makeTurn({ role: 'user', content: "Actually let's pivot to auth" }), 10);
    builder.addTurn(makeTurn({ content: 'Working on auth now' }), 11);
    builder.addTurn(makeTurn(), 12);
    builder.addTurn(makeTurn(), 13);
    await builder.processBatch();

    const index = builder.getIndex();
    const lastPhase = index.root[index.root.length - 1];
    assert(lastPhase.children.length >= 1, 'Phase should have at least 1 child topic/action');

    tests['builder_plan_change_creates_topic'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_plan_change_creates_topic'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 8: builder_load_index -- can load and resume from saved index
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('load-test', mockLLM);
    const savedIndex: SessionIndex = {
      sessionId: 'load-test',
      root: [{
        id: 'p1',
        level: 'phase',
        title: 'Existing Phase',
        summary: 'Previously built',
        turnRange: [0, 10],
        children: [],
        metadata: {},
      }],
      currentPlan: 'Build the API',
      lastProcessedTurn: 10,
    };

    builder.loadIndex(savedIndex);
    const index = builder.getIndex();
    assert(index.root.length === 1, 'Should have loaded 1 phase');
    assert(index.currentPlan === 'Build the API', 'Plan should be loaded');
    assert(index.lastProcessedTurn === 10, 'lastProcessedTurn should be 10');

    tests['builder_load_index'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_load_index'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 9: retriever_empty_index -- returns empty context for empty index
  try {
    const mockLLM = createBuilderMockLLM();
    const retriever = new ContextRetriever(mockLLM);
    const ctx = await retriever.retrieve({
      sessionId: 'empty',
      root: [],
      lastProcessedTurn: 0,
    }, 'anything');

    assert(ctx.relevantSummaries.length === 0, 'No summaries for empty index');
    assert(ctx.recentActions.length === 0, 'No actions for empty index');
    assert(ctx.turnRange[0] === 0 && ctx.turnRange[1] === 0, 'Turn range should be [0,0]');

    tests['retriever_empty_index'] = 'OK';
    passed++;
  } catch (e) {
    tests['retriever_empty_index'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 10: retriever_small_index -- returns all context for ≤3 phases
  try {
    const mockLLM = createBuilderMockLLM();
    const retriever = new ContextRetriever(mockLLM);
    const index: SessionIndex = {
      sessionId: 'small',
      root: [
        {
          id: 'p1', level: 'phase', title: 'Setup', summary: 'Project scaffolding',
          turnRange: [0, 5], metadata: {},
          children: [{
            id: 't1', level: 'topic', title: 'Init', summary: 'npm init, add deps',
            turnRange: [0, 3], metadata: {},
            children: [{
              id: 'a1', level: 'action', title: 'Create files', summary: 'Created package.json',
              turnRange: [0, 1], metadata: {}, children: [],
            }],
          }],
        },
        {
          id: 'p2', level: 'phase', title: 'Implementation', summary: 'Building features',
          turnRange: [6, 15], metadata: {},
          children: [{
            id: 't2', level: 'topic', title: 'Auth', summary: 'JWT middleware',
            turnRange: [6, 10], metadata: {},
            children: [{
              id: 'a2', level: 'action', title: 'Write middleware', summary: 'Added auth.ts',
              turnRange: [6, 8], metadata: {}, children: [],
            }],
          }],
        },
      ],
      currentPlan: 'Build auth system',
      lastProcessedTurn: 15,
    };

    const ctx = await retriever.retrieve(index, 'Is the agent on track?');
    assert(ctx.relevantSummaries.length > 0, 'Should have summaries');
    assert(ctx.relevantSummaries.some(s => s.includes('Setup')), 'Should include Setup phase');
    assert(ctx.relevantSummaries.some(s => s.includes('Implementation')), 'Should include Implementation phase');
    assert(ctx.currentPlan === 'Build auth system', 'Plan should be included');
    assert(ctx.recentActions.length > 0, 'Should have recent actions');

    tests['retriever_small_index'] = 'OK';
    passed++;
  } catch (e) {
    tests['retriever_small_index'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 11: retriever_large_index_uses_llm -- LLM navigates large index
  try {
    const mockLLM = createMockLLM([
      // Phase selection: pick phases 3 and 4
      [3, 4],
      // Topic selection: pick topics 0 and 1
      [0, 1],
    ]);
    const retriever = new ContextRetriever(mockLLM);
    const phases: IndexNode[] = [];
    for (let i = 0; i < 5; i++) {
      phases.push({
        id: `p${i}`, level: 'phase', title: `Phase ${i}`, summary: `Work ${i}`,
        turnRange: [i * 10, (i + 1) * 10 - 1], metadata: {},
        children: [{
          id: `t${i}`, level: 'topic', title: `Topic ${i}`, summary: `Topic ${i} summary`,
          turnRange: [i * 10, (i + 1) * 10 - 1], metadata: {}, children: [],
        }],
      });
    }

    const index: SessionIndex = {
      sessionId: 'large',
      root: phases,
      lastProcessedTurn: 49,
    };

    const ctx = await retriever.retrieve(index, 'anything');
    // Should have summaries from LLM-selected phases
    assert(ctx.relevantSummaries.length > 0, 'Should have summaries');
    assert(ctx.relevantSummaries.some(s => s.includes('Phase 4')), 'Should include last phase');

    tests['retriever_large_index_uses_llm'] = 'OK';
    passed++;
  } catch (e) {
    tests['retriever_large_index_uses_llm'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 12: builder_metadata_extraction -- tools, files, commands are captured
  try {
    const mockLLM = createBuilderMockLLM();
    const builder = new SessionIndexBuilder('metadata-test', mockLLM);

    builder.addTurn(makeTurn({
      tools_used: [{ tool_name: 'Edit', status: 'completed', block_id: 'e1' }],
      files_changed: [{ file_path: 'src/app.ts', block_id: 'e1' }],
      commands_run: [{ command: 'npm test', exit_code: 0 }],
    }), 0);
    builder.addTurn(makeTurn({
      tools_used: [{ tool_name: 'Bash', status: 'completed', block_id: 'b1' }],
      commands_run: [{ command: 'docker-compose up', exit_code: 0 }],
    }), 1);
    builder.addTurn(makeTurn(), 2);
    builder.addTurn(makeTurn(), 3);

    await builder.processBatch();
    const index = builder.getIndex();
    const phase = index.root[0];

    assert(phase.metadata?.tools?.includes('Edit'), 'Metadata should include Edit');
    assert(phase.metadata?.tools?.includes('Bash'), 'Metadata should include Bash');
    assert(phase.metadata?.files?.includes('src/app.ts'), 'Metadata should include src/app.ts');
    assert(phase.metadata?.commands?.includes('npm test'), 'Metadata should include npm test');
    assert(phase.metadata?.commands?.includes('docker-compose up'), 'Metadata should include docker-compose up');

    tests['builder_metadata_extraction'] = 'OK';
    passed++;
  } catch (e) {
    tests['builder_metadata_extraction'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
