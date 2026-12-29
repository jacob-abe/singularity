/**
 * Data-truth maintenance: startup backfill + periodic status sweep.
 *
 * The sessions table is the single source of truth for the UI; this module
 * keeps it honest:
 *  - startup backfill: session dates from real turn timestamps, duplicate-row
 *    cleanup, project_path repair (dashed transcript dirs → real cwd), and a
 *    full status recompute (fixes stuck "active" rows from previous runs)
 *  - 60s sweep: demotes sessions whose derived status drifted from the stored
 *    one (active → idle → ended) so the UI never shows a dead session as live
 */

import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import type { SingularityDB } from '@singularity/db';
import { IPC_CHANNELS } from '../shared/types';

const SWEEP_INTERVAL_MS = 60_000;
const PROJECT_PATH_REPAIR_KEY = 'projectPathRepairV1';

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * One-time repair: historical claude-code sessions stored the dashed
 * transcript directory (~/.claude/projects/-Users-...) as project_path.
 * The real working directory is on every JSONL event ("cwd"); read the head
 * of each session's transcript and correct project_path. Idempotent via a
 * settings flag; individual failures are skipped.
 */
export function repairProjectPaths(db: SingularityDB): number {
  try {
    if (db.getSetting(PROJECT_PATH_REPAIR_KEY) === 'done') return 0;
  } catch {
    return 0;
  }

  let repaired = 0;
  try {
    const sessions = db.getAllSessions(100_000, 0);
    for (const session of sessions) {
      if (!/[/\\]\.claude[/\\]projects[/\\]/.test(session.project_path)) continue;
      const jsonlPath = path.join(session.project_path, `${session.id}.jsonl`);
      try {
        const fd = fs.openSync(jsonlPath, 'r');
        const buf = Buffer.alloc(32768);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const head = buf.toString('utf8', 0, bytes);
        const match = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (!match) continue;
        const cwd = JSON.parse(`"${match[1]}"`) as string;
        if (cwd && cwd.startsWith('/')) {
          db.updateSession(session.id, { project_path: cwd });
          repaired++;
        }
      } catch { /* transcript gone or unreadable — skip */ }
    }
    db.setSetting(PROJECT_PATH_REPAIR_KEY, 'done');
  } catch { /* best-effort */ }
  return repaired;
}

/** Run the startup backfill. Returns a summary for logging. */
export function runStartupDataTruth(db: SingularityDB): {
  statusesFixed: number;
  duplicatesRemoved: number;
  pathsRepaired: number;
} {
  const pathsRepaired = repairProjectPaths(db);
  const { statusesFixed, duplicatesRemoved } = db.backfillSessionTruth();
  return { statusesFixed, duplicatesRemoved, pathsRepaired };
}

/**
 * Start the periodic status sweep. When any session's status changes, the
 * renderer is nudged to refresh its session list.
 */
export function startStatusSweep(db: SingularityDB, getWindow: () => BrowserWindow | null): void {
  stopStatusSweep();
  sweepTimer = setInterval(() => {
    try {
      const changed = db.sweepSessionStatuses();
      if (changed > 0) {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.MONITOR_EVENT, {
            type: 'status-change',
            message: `Status sweep: ${changed} session(s) updated`,
          });
        }
      }
    } catch { /* DB busy — retry next tick */ }
  }, SWEEP_INTERVAL_MS);
}

export function stopStatusSweep(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
