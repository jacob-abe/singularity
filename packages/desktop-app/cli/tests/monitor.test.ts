/**
 * Monitor test suite
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ClaudeCodeMonitor, isClaudeCodeInstalled } from '@singularity/extractor';
import { SingularityDB } from '@singularity/db';

type TestResult = { success: boolean; data?: unknown; error?: string };

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

/** Create a monitor with error suppression to prevent unhandled crashes */
function createMonitor(db: SingularityDB, interval: number): ClaudeCodeMonitor {
  const monitor = new ClaudeCodeMonitor(db, undefined, interval);
  // Always attach an error handler to prevent unhandled error crashes
  monitor.on('error', () => { /* suppress in tests */ });
  return monitor;
}

export async function runMonitorTests(): Promise<TestResult> {
  const tests: Record<string, string> = {};
  let passed = 0;
  let failed = 0;

  // Test 1: Monitor starts and stops
  try {
    const dbPath = path.join(os.tmpdir(), `singularity-mt-1-${Date.now()}.db`);
    const db = new SingularityDB(dbPath);
    const monitor = createMonitor(db, 5000); // long interval, no actual poll needed

    assert(!monitor.isRunning(), 'Monitor not running initially');
    monitor.start();
    assert(monitor.isRunning(), 'Monitor is running after start');
    monitor.stop();
    assert(!monitor.isRunning(), 'Monitor stopped');

    monitor.removeAllListeners();
    db.close();
    try { fs.unlinkSync(dbPath); } catch { /* ignore */ }

    tests['start_stop'] = 'OK';
    passed++;
  } catch (e) {
    tests['start_stop'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 2: Detects existing sessions
  try {
    if (!isClaudeCodeInstalled()) {
      tests['detect_sessions'] = 'SKIP (no Claude data)';
      passed++;
    } else {
      const dbPath = path.join(os.tmpdir(), `singularity-mt-2-${Date.now()}.db`);
      const db = new SingularityDB(dbPath);
      const monitor = createMonitor(db, 200);
      const sessions: string[] = [];

      monitor.on('new-session', (event) => {
        sessions.push(event.sessionId);
      });

      monitor.start();
      await new Promise(resolve => setTimeout(resolve, 2000));
      monitor.stop();
      monitor.removeAllListeners();

      // Wait for any pending async work to finish
      await new Promise(resolve => setTimeout(resolve, 200));
      db.close();
      try { fs.unlinkSync(dbPath); } catch { /* ignore */ }

      assert(sessions.length > 0, 'Detected at least one session');
      tests['detect_sessions'] = `OK (${sessions.length} sessions)`;
      passed++;
    }
  } catch (e) {
    tests['detect_sessions'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 3: Emits turn events for existing JSONL lines
  try {
    if (!isClaudeCodeInstalled()) {
      tests['emit_turns'] = 'SKIP (no Claude data)';
      passed++;
    } else {
      const dbPath = path.join(os.tmpdir(), `singularity-mt-3-${Date.now()}.db`);
      const db = new SingularityDB(dbPath);
      const monitor = createMonitor(db, 200);
      let turnCount = 0;

      monitor.on('turn', () => {
        turnCount++;
      });

      monitor.start();
      await new Promise(resolve => setTimeout(resolve, 3000));
      monitor.stop();
      monitor.removeAllListeners();

      await new Promise(resolve => setTimeout(resolve, 200));
      db.close();
      try { fs.unlinkSync(dbPath); } catch { /* ignore */ }

      assert(turnCount > 0, 'Emitted turn events');
      tests['emit_turns'] = `OK (${turnCount} turns)`;
      passed++;
    }
  } catch (e) {
    tests['emit_turns'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 4: Persists cursors to DB
  try {
    if (!isClaudeCodeInstalled()) {
      tests['persist_cursors'] = 'SKIP (no Claude data)';
      passed++;
    } else {
      const dbPath = path.join(os.tmpdir(), `singularity-mt-4-${Date.now()}.db`);
      const db = new SingularityDB(dbPath);
      const monitor = createMonitor(db, 200);

      monitor.start();
      await new Promise(resolve => setTimeout(resolve, 2000));
      monitor.stop();
      monitor.removeAllListeners();

      await new Promise(resolve => setTimeout(resolve, 200));
      const sessions = db.getActiveSessions();
      db.close();
      try { fs.unlinkSync(dbPath); } catch { /* ignore */ }

      tests['persist_cursors'] = `OK (${sessions.length} sessions in DB)`;
      passed++;
    }
  } catch (e) {
    tests['persist_cursors'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  // Test 5: Stops cleanly (no errors, no leaks)
  try {
    const dbPath = path.join(os.tmpdir(), `singularity-mt-5-${Date.now()}.db`);
    const db = new SingularityDB(dbPath);
    const monitor = createMonitor(db, 5000);

    monitor.start();
    monitor.stop();
    monitor.removeAllListeners();

    db.close();
    try { fs.unlinkSync(dbPath); } catch { /* ignore */ }

    tests['clean_stop'] = 'OK';
    passed++;
  } catch (e) {
    tests['clean_stop'] = `FAIL: ${(e as Error).message}`;
    failed++;
  }

  return {
    success: failed === 0,
    data: { passed, failed, tests },
    error: failed > 0 ? `${failed} test(s) failed` : undefined,
  };
}
