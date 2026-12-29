/**
 * One-shot worker for rebuilding Codex history into the canonical run model.
 *
 * History projection is deliberately isolated from both Electron's UI thread
 * and the long-lived monitor worker. The worker owns its database connection,
 * closes it before reporting completion, then exits.
 */

import { parentPort } from 'worker_threads';
import { reconcileCodexHistory, type CodexSyncResult } from '@singularity/adapters';
import { SingularityDB } from '@singularity/db';

if (!parentPort) {
  throw new Error('This file must be run as a worker thread');
}

const port = parentPort;
const startedAt = Date.now();
let db: SingularityDB | null = null;

try {
  // No path override: startup reconciliation must target the same default
  // ~/.singularity/singularity.db used by the desktop app and monitor worker.
  db = new SingularityDB();
  const result: CodexSyncResult = reconcileCodexHistory(db);

  // Release the writer connection before the monitor startup barrier opens.
  db.close();
  db = null;

  port.postMessage({
    type: 'complete',
    result,
    durationMs: Date.now() - startedAt,
  });
} catch (error) {
  try {
    db?.close();
  } catch {
    // Preserve the projection error; connection cleanup is best effort.
  }
  db = null;

  port.postMessage({
    type: 'error',
    error: error instanceof Error ? error.message : String(error),
    durationMs: Date.now() - startedAt,
  });
} finally {
  port.close();
}
