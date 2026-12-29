/**
 * Multi-IDE Provider Integration Tests
 *
 * Tests for Cursor and VS Code Copilot session providers.
 * These exercise real parsing/extraction logic with synthetic test data:
 *   - Cursor: creates temp SQLite databases with the cursorDiskKV schema
 *   - VS Code Copilot: creates temp JSON session files
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import Database from 'better-sqlite3';
import { CursorMonitor, VSCodeCopilotMonitor } from '@singularity/extractor';
import { SingularityDB } from '@singularity/db';
import type { MonitorTurnEvent, MonitorNewSessionEvent } from '@singularity/extractor';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

// ============================================================================
// Helpers
// ============================================================================

/** Create a temp Cursor-style SQLite DB with the cursorDiskKV table */
function createCursorDb(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)');
  return db;
}

/** Insert a bubble row into the cursorDiskKV table */
function insertBubble(
  cursorDb: Database.Database,
  composerId: string,
  bubbleId: number,
  data: Record<string, unknown>,
): void {
  const key = `bubbleId:${composerId}:${bubbleId}`;
  const value = Buffer.from(JSON.stringify(data), 'utf-8');
  cursorDb.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value);
}

/** Insert a raw UTF-8 buffer (not valid JSON) into cursorDiskKV */
function insertRawBubble(
  cursorDb: Database.Database,
  composerId: string,
  bubbleId: number,
  text: string,
): void {
  const key = `bubbleId:${composerId}:${bubbleId}`;
  const value = Buffer.from(text, 'utf-8');
  cursorDb.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)').run(key, value);
}

/** Create a CursorMonitor wired to a temp Singularity DB and a temp Cursor DB */
function createCursorTestHarness(testId: string): {
  singDb: SingularityDB;
  singDbPath: string;
  cursorDb: Database.Database;
  cursorDbPath: string;
  monitor: CursorMonitor;
  cleanup: () => void;
} {
  const singDbPath = path.join(os.tmpdir(), `singularity-multi-ide-${testId}-${Date.now()}.db`);
  const cursorDbPath = path.join(os.tmpdir(), `cursor-state-${testId}-${Date.now()}.vscdb`);
  const singDb = new SingularityDB(singDbPath);
  const cursorDb = createCursorDb(cursorDbPath);

  // Close the cursorDb after writing — CursorMonitor opens it readonly
  const monitor = new CursorMonitor(singDb, 60000, cursorDbPath);
  monitor.on('error', () => { /* suppress in tests */ });

  return {
    singDb,
    singDbPath,
    cursorDb,
    cursorDbPath,
    monitor,
    cleanup: () => {
      monitor.stop();
      monitor.removeAllListeners();
      try { cursorDb.close(); } catch { /* ignore */ }
      try { singDb.close(); } catch { /* ignore */ }
      try { fs.unlinkSync(singDbPath); } catch { /* ignore */ }
      try { fs.unlinkSync(cursorDbPath); } catch { /* ignore */ }
    },
  };
}

/** Create a VSCodeCopilotMonitor wired to a temp session directory */
function createCopilotTestHarness(testId: string): {
  singDb: SingularityDB;
  singDbPath: string;
  sessionDir: string;
  monitor: VSCodeCopilotMonitor;
  cleanup: () => void;
} {
  const singDbPath = path.join(os.tmpdir(), `singularity-copilot-${testId}-${Date.now()}.db`);
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `copilot-sessions-${testId}-`));
  const singDb = new SingularityDB(singDbPath);

  const monitor = new VSCodeCopilotMonitor(singDb, 60000, [sessionDir]);
  monitor.on('error', () => { /* suppress in tests */ });

  return {
    singDb,
    singDbPath,
    sessionDir,
    monitor,
    cleanup: () => {
      monitor.stop();
      monitor.removeAllListeners();
      try { singDb.close(); } catch { /* ignore */ }
      try { fs.unlinkSync(singDbPath); } catch { /* ignore */ }
      try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

/**
 * Trigger a single poll cycle on a monitor.
 * Accesses the protected poll() method directly for precise test control.
 */
async function triggerPoll(monitor: CursorMonitor | VSCodeCopilotMonitor): Promise<void> {
  await (monitor as unknown as { poll(): Promise<void> }).poll();
}

// ============================================================================
// Cursor Provider Tests
// ============================================================================

async function testCursorParseBubble(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCursorTestHarness('parse-bubble');
    try {
      // Insert test bubbles: user message (type=1) and assistant message (type=2)
      insertBubble(h.cursorDb, 'comp1', 1, { text: 'hello world', type: 1 });
      insertBubble(h.cursorDb, 'comp1', 2, { text: 'Hi! How can I help?', type: 2 });
      // Close cursor DB so CursorMonitor can open it readonly
      h.cursorDb.close();

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      // Start the monitor to restore state, then poll manually
      h.monitor.start();
      await triggerPoll(h.monitor);

      assert(turns.length === 2, `Expected 2 turns, got ${turns.length}`);
      assert(turns[0].turn.role === 'user', `First turn should be user, got ${turns[0].turn.role}`);
      assert(turns[0].turn.content === 'hello world', `First turn content mismatch: ${turns[0].turn.content}`);
      assert(turns[1].turn.role === 'assistant', `Second turn should be assistant, got ${turns[1].turn.role}`);
      assert(turns[1].turn.content === 'Hi! How can I help?', `Second turn content mismatch`);
      assert(turns[0].sessionId === 'cursor-comp1', `Session ID should be cursor-comp1, got ${turns[0].sessionId}`);

      tests['cursor_parse_bubble'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['cursor_parse_bubble'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCursorSessionGrouping(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCursorTestHarness('session-grouping');
    try {
      // Insert bubbles for two different composerIds
      insertBubble(h.cursorDb, 'compA', 1, { text: 'Question A', type: 1 });
      insertBubble(h.cursorDb, 'compA', 2, { text: 'Answer A', type: 2 });
      insertBubble(h.cursorDb, 'compB', 1, { text: 'Question B', type: 1 });
      insertBubble(h.cursorDb, 'compB', 2, { text: 'Answer B', type: 2 });
      h.cursorDb.close();

      const sessions: MonitorNewSessionEvent[] = [];
      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('new-session', (event: MonitorNewSessionEvent) => sessions.push(event));
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      // Should create two distinct sessions
      assert(sessions.length === 2, `Expected 2 sessions, got ${sessions.length}`);
      const sessionIds = sessions.map(s => s.sessionId).sort();
      assert(sessionIds[0] === 'cursor-compA', `Expected cursor-compA, got ${sessionIds[0]}`);
      assert(sessionIds[1] === 'cursor-compB', `Expected cursor-compB, got ${sessionIds[1]}`);

      // Should have 4 turns total, 2 per session
      assert(turns.length === 4, `Expected 4 turns, got ${turns.length}`);
      const turnsA = turns.filter(t => t.sessionId === 'cursor-compA');
      const turnsB = turns.filter(t => t.sessionId === 'cursor-compB');
      assert(turnsA.length === 2, `Expected 2 turns for compA, got ${turnsA.length}`);
      assert(turnsB.length === 2, `Expected 2 turns for compB, got ${turnsB.length}`);

      tests['cursor_session_grouping'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['cursor_session_grouping'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCursorBlobDecoding(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCursorTestHarness('blob-decoding');
    try {
      // Insert a raw UTF-8 string (not valid JSON) as a BLOB.
      // The decodeBlobValue method falls back to UTF-8 text extraction
      // and creates a bubble with {text: rawText, type: 0}.
      // type=0 yields null role, so normalizeBubbleToTurn skips it.
      // We verify the fallback decoding doesn't crash the monitor
      // and processing continues for subsequent valid bubbles.
      insertRawBubble(h.cursorDb, 'compRaw', 1, 'This is raw text not JSON');
      // Also insert a valid one to confirm processing continues
      insertBubble(h.cursorDb, 'compRaw', 2, { text: 'Valid assistant reply', type: 2 });
      h.cursorDb.close();

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      // The raw bubble (type=0) has no inferable role, so normalizeBubbleToTurn returns null.
      // Only the valid assistant bubble should produce a turn.
      // Key assertion: the monitor doesn't crash on non-JSON BLOBs.
      assert(turns.length === 1, `Expected 1 turn (raw blob skipped gracefully), got ${turns.length}`);
      assert(turns[0].turn.content === 'Valid assistant reply', 'Valid bubble still processed after raw blob');

      // Verify the cursor advanced past both bubbles (dedup state is correct)
      // by checking that a second poll produces no new turns
      await triggerPoll(h.monitor);
      assert(turns.length === 1, `Second poll should not produce new turns, got ${turns.length}`);

      tests['cursor_blob_decoding'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['cursor_blob_decoding'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCursorDedup(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCursorTestHarness('dedup');
    try {
      insertBubble(h.cursorDb, 'compDedup', 1, { text: 'First message', type: 1 });
      insertBubble(h.cursorDb, 'compDedup', 2, { text: 'First reply', type: 2 });
      h.cursorDb.close();

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();

      // First poll — should get 2 turns
      await triggerPoll(h.monitor);
      assert(turns.length === 2, `First poll: expected 2 turns, got ${turns.length}`);

      // Second poll — same data, should get 0 new turns (dedup by bubble ID)
      await triggerPoll(h.monitor);
      assert(turns.length === 2, `Second poll: expected still 2 turns (dedup), got ${turns.length}`);

      tests['cursor_dedup'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['cursor_dedup'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCursorRoleInference(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCursorTestHarness('role-inference');
    try {
      // Test explicit role field
      insertBubble(h.cursorDb, 'compRole', 1, { text: 'Explicit user', role: 'user' });
      insertBubble(h.cursorDb, 'compRole', 2, { text: 'Explicit assistant', role: 'assistant' });
      // Test type field: 1=user, 2=assistant
      insertBubble(h.cursorDb, 'compRole', 3, { text: 'Type-based user', type: 1 });
      insertBubble(h.cursorDb, 'compRole', 4, { text: 'Type-based assistant', type: 2 });
      // Test tool calls presence -> assistant
      insertBubble(h.cursorDb, 'compRole', 5, {
        text: 'Tool call response',
        toolCalls: [{ name: 'Edit', arguments: '{"file": "test.ts"}' }],
      });
      // Test code blocks presence -> assistant
      insertBubble(h.cursorDb, 'compRole', 6, {
        text: 'Code block response',
        codeBlocks: [{ uri: '/tmp/test.ts', code: 'console.log("hi")', language: 'typescript' }],
      });
      // Test 'human' role alias -> user
      insertBubble(h.cursorDb, 'compRole', 7, { text: 'Human alias', role: 'human' });
      h.cursorDb.close();

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      assert(turns.length === 7, `Expected 7 turns, got ${turns.length}`);

      // Verify roles in order
      assert(turns[0].turn.role === 'user', `Turn 1 (explicit role=user): got ${turns[0].turn.role}`);
      assert(turns[1].turn.role === 'assistant', `Turn 2 (explicit role=assistant): got ${turns[1].turn.role}`);
      assert(turns[2].turn.role === 'user', `Turn 3 (type=1): got ${turns[2].turn.role}`);
      assert(turns[3].turn.role === 'assistant', `Turn 4 (type=2): got ${turns[3].turn.role}`);
      assert(turns[4].turn.role === 'assistant', `Turn 5 (toolCalls): got ${turns[4].turn.role}`);
      assert(turns[5].turn.role === 'assistant', `Turn 6 (codeBlocks): got ${turns[5].turn.role}`);
      assert(turns[6].turn.role === 'user', `Turn 7 (role=human): got ${turns[6].turn.role}`);

      // Verify tool call data was extracted
      assert(
        turns[4].turn.tools_used !== undefined && turns[4].turn.tools_used.length === 1,
        'Tool call turn should have tools_used',
      );
      assert(turns[4].turn.tools_used![0].tool_name === 'Edit', 'Tool name should be Edit');

      // Verify file change data from code blocks
      assert(
        turns[5].turn.files_changed !== undefined && turns[5].turn.files_changed.length === 1,
        'Code block turn should have files_changed',
      );
      assert(turns[5].turn.files_changed![0].file_path === '/tmp/test.ts', 'File path mismatch');

      tests['cursor_role_inference'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['cursor_role_inference'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

// ============================================================================
// VS Code Copilot Provider Tests
// ============================================================================

async function testCopilotParseNewFormat(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCopilotTestHarness('new-format');
    try {
      // Create a session JSON in the new "turns[]" format
      const sessionData = {
        requester: 'user',
        responder: 'copilot',
        turns: [
          {
            request: { message: 'How do I sort an array?' },
            response: [{ value: 'You can use Array.prototype.sort()' }],
          },
          {
            request: { message: 'Show me an example' },
            response: [{ value: 'Here is an example:\n```javascript\n[3,1,2].sort()\n```' }],
          },
        ],
      };
      fs.writeFileSync(
        path.join(h.sessionDir, 'session-new-1.json'),
        JSON.stringify(sessionData),
      );

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      // Start to set running=true so processSessionFile works, then poll
      h.monitor.start();
      await triggerPoll(h.monitor);

      // Each turn produces a user turn + assistant turn = 4 total
      assert(turns.length === 4, `Expected 4 turns, got ${turns.length}`);
      assert(turns[0].turn.role === 'user', `Turn 1 should be user`);
      assert(turns[0].turn.content === 'How do I sort an array?', `Turn 1 content mismatch`);
      assert(turns[1].turn.role === 'assistant', `Turn 2 should be assistant`);
      assert(turns[1].turn.content.includes('Array.prototype.sort'), `Turn 2 content mismatch`);
      assert(turns[2].turn.role === 'user', `Turn 3 should be user`);
      assert(turns[3].turn.role === 'assistant', `Turn 4 should be assistant`);
      assert(turns[0].sessionId.startsWith('copilot-'), `Session ID should start with copilot-`);

      tests['copilot_parse_new_format'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['copilot_parse_new_format'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCopilotParseOldFormat(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCopilotTestHarness('old-format');
    try {
      // Create a session JSON in the old "requests[]/responses[]" format
      const sessionData = {
        requester: 'user',
        responder: 'copilot',
        requests: [
          { message: 'What is TypeScript?', timestamp: '2026-03-15T10:00:00Z' },
          { message: 'How does type inference work?', timestamp: '2026-03-15T10:01:00Z' },
        ],
        responses: [
          [{ value: 'TypeScript is a typed superset of JavaScript.' }],
          [{ value: 'Type inference automatically determines types from context.' }],
        ],
      };
      fs.writeFileSync(
        path.join(h.sessionDir, 'session-old-1.json'),
        JSON.stringify(sessionData),
      );

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      // 2 request/response pairs = 4 turns (user + assistant each)
      assert(turns.length === 4, `Expected 4 turns, got ${turns.length}`);
      assert(turns[0].turn.role === 'user', 'Turn 1 should be user');
      assert(turns[0].turn.content === 'What is TypeScript?', 'Turn 1 content mismatch');
      assert(turns[1].turn.role === 'assistant', 'Turn 2 should be assistant');
      assert(turns[1].turn.content.includes('typed superset'), 'Turn 2 content mismatch');
      assert(turns[2].turn.role === 'user', 'Turn 3 should be user');
      assert(turns[3].turn.role === 'assistant', 'Turn 4 should be assistant');

      tests['copilot_parse_old_format'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['copilot_parse_old_format'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCopilotThinkingLogs(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCopilotTestHarness('thinking-logs');
    try {
      const sessionData = {
        turns: [
          {
            request: { message: 'Explain closures' },
            response: [
              { kind: 'thinking', value: 'I should explain closures step by step...' },
              { value: 'A closure is a function that captures variables from its enclosing scope.' },
              { kind: 'thinking', value: 'Let me add an example too...' },
              { value: '\nFor example: `const add = (x) => (y) => x + y;`' },
            ],
          },
        ],
      };
      fs.writeFileSync(
        path.join(h.sessionDir, 'session-thinking-1.json'),
        JSON.stringify(sessionData),
      );

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      assert(turns.length === 2, `Expected 2 turns (user + assistant), got ${turns.length}`);

      const assistantTurn = turns[1].turn;
      assert(assistantTurn.role === 'assistant', 'Should be assistant turn');

      // Thinking logs should be separated from content
      assert(
        assistantTurn.thinking_logs !== undefined && assistantTurn.thinking_logs.length === 2,
        `Expected 2 thinking logs, got ${assistantTurn.thinking_logs?.length ?? 0}`,
      );
      assert(
        assistantTurn.thinking_logs![0].text === 'I should explain closures step by step...',
        'First thinking log content mismatch',
      );
      assert(
        assistantTurn.thinking_logs![1].text === 'Let me add an example too...',
        'Second thinking log content mismatch',
      );

      // Content should NOT include thinking text
      assert(
        !assistantTurn.content.includes('step by step'),
        'Content should not contain thinking log text',
      );
      assert(
        assistantTurn.content.includes('closure is a function'),
        'Content should include regular response text',
      );

      tests['copilot_thinking_logs'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['copilot_thinking_logs'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCopilotFileReferences(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCopilotTestHarness('file-refs');
    try {
      const sessionData = {
        turns: [
          {
            request: {
              message: 'Fix the bug in this file',
              parts: [
                { uri: 'file:///Users/test/src/app.ts', range: { start: { line: 10 }, end: { line: 20 } } },
                { uri: 'file:///Users/test/src/utils.ts' },
              ],
            },
            response: [{ value: 'I found the issue on line 15.' }],
          },
        ],
      };
      fs.writeFileSync(
        path.join(h.sessionDir, 'session-files-1.json'),
        JSON.stringify(sessionData),
      );

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();
      await triggerPoll(h.monitor);

      assert(turns.length === 2, `Expected 2 turns, got ${turns.length}`);

      const userTurn = turns[0].turn;
      assert(userTurn.role === 'user', 'First turn should be user');
      assert(
        userTurn.files_mentioned !== undefined && userTurn.files_mentioned.length === 2,
        `Expected 2 file references, got ${userTurn.files_mentioned?.length ?? 0}`,
      );
      assert(
        userTurn.files_mentioned![0].file_path === 'file:///Users/test/src/app.ts',
        'First file path mismatch',
      );
      assert(
        userTurn.files_mentioned![0].start_line === 10,
        `Expected start_line 10, got ${userTurn.files_mentioned![0].start_line}`,
      );
      assert(
        userTurn.files_mentioned![1].file_path === 'file:///Users/test/src/utils.ts',
        'Second file path mismatch',
      );

      tests['copilot_file_references'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['copilot_file_references'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

async function testCopilotIncremental(tests: Record<string, string>): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;

  try {
    const h = createCopilotTestHarness('incremental');
    try {
      const sessionFile = path.join(h.sessionDir, 'session-inc-1.json');

      // Write initial session with 2 turns
      const sessionData = {
        turns: [
          {
            request: { message: 'Turn 1 question' },
            response: [{ value: 'Turn 1 answer' }],
          },
          {
            request: { message: 'Turn 2 question' },
            response: [{ value: 'Turn 2 answer' }],
          },
        ],
      };
      fs.writeFileSync(sessionFile, JSON.stringify(sessionData));

      const turns: MonitorTurnEvent[] = [];
      h.monitor.on('turn', (event: MonitorTurnEvent) => turns.push(event));

      h.monitor.start();

      // First poll -- should get 4 turns (2 user + 2 assistant)
      await triggerPoll(h.monitor);
      assert(turns.length === 4, `First poll: expected 4 turns, got ${turns.length}`);

      // Add 2 more turns to the JSON file
      const updatedData = {
        turns: [
          ...sessionData.turns,
          {
            request: { message: 'Turn 3 question' },
            response: [{ value: 'Turn 3 answer' }],
          },
          {
            request: { message: 'Turn 4 question' },
            response: [{ value: 'Turn 4 answer' }],
          },
        ],
      };
      fs.writeFileSync(sessionFile, JSON.stringify(updatedData));

      // Second poll -- should only get 4 NEW turns (no duplicates)
      await triggerPoll(h.monitor);
      assert(turns.length === 8, `Second poll: expected 8 total turns, got ${turns.length}`);

      // Verify the new turns are the ones from Turn 3 and Turn 4
      assert(turns[4].turn.content === 'Turn 3 question', `Turn 5 should be "Turn 3 question", got "${turns[4].turn.content}"`);
      assert(turns[5].turn.content === 'Turn 3 answer', `Turn 6 should be "Turn 3 answer", got "${turns[5].turn.content}"`);
      assert(turns[6].turn.content === 'Turn 4 question', `Turn 7 should be "Turn 4 question", got "${turns[6].turn.content}"`);
      assert(turns[7].turn.content === 'Turn 4 answer', `Turn 8 should be "Turn 4 answer", got "${turns[7].turn.content}"`);

      // Third poll -- no changes, should not emit anything new
      await triggerPoll(h.monitor);
      assert(turns.length === 8, `Third poll: expected still 8 turns, got ${turns.length}`);

      tests['copilot_incremental'] = 'OK';
      passed++;
    } finally {
      h.cleanup();
    }
  } catch (e) {
    tests['copilot_incremental'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return { passed, failed };
}

// ============================================================================
// Test Runner
// ============================================================================

export async function runMultiIdeTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let totalPassed = 0;
  let totalFailed = 0;

  // Cursor tests
  const t1 = await testCursorParseBubble(tests);
  totalPassed += t1.passed; totalFailed += t1.failed;

  const t2 = await testCursorSessionGrouping(tests);
  totalPassed += t2.passed; totalFailed += t2.failed;

  const t3 = await testCursorBlobDecoding(tests);
  totalPassed += t3.passed; totalFailed += t3.failed;

  const t4 = await testCursorDedup(tests);
  totalPassed += t4.passed; totalFailed += t4.failed;

  const t5 = await testCursorRoleInference(tests);
  totalPassed += t5.passed; totalFailed += t5.failed;

  // VS Code Copilot tests
  const t6 = await testCopilotParseNewFormat(tests);
  totalPassed += t6.passed; totalFailed += t6.failed;

  const t7 = await testCopilotParseOldFormat(tests);
  totalPassed += t7.passed; totalFailed += t7.failed;

  const t8 = await testCopilotThinkingLogs(tests);
  totalPassed += t8.passed; totalFailed += t8.failed;

  const t9 = await testCopilotFileReferences(tests);
  totalPassed += t9.passed; totalFailed += t9.failed;

  const t10 = await testCopilotIncremental(tests);
  totalPassed += t10.passed; totalFailed += t10.failed;

  return {
    success: totalFailed === 0,
    data: { passed: totalPassed, failed: totalFailed, tests },
    error: totalFailed > 0 ? `${totalFailed} test(s) failed` : undefined,
  };
}
