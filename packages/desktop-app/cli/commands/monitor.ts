/**
 * Monitor command - run monitor standalone for N seconds
 */

import { ClaudeCodeMonitor } from '@singularity/extractor';
import { SingularityDB } from '@singularity/db';
import * as os from 'os';
import * as path from 'path';

export async function runMonitor(durationSeconds: number): Promise<{ success: boolean; data?: unknown; error?: string }> {
  const dbPath = path.join(os.tmpdir(), `singularity-cli-${Date.now()}.db`);
  const db = new SingularityDB(dbPath);
  const monitor = new ClaudeCodeMonitor(db);
  const events: Array<{ type: string; time: number; data: unknown }> = [];
  const startTime = Date.now();

  // Wire up event listeners
  const eventTypes = ['turn', 'new-session', 'sub-agent-turn', 'sub-agent-complete', 'task-action', 'context-compaction', 'session-idle', 'error'];
  for (const type of eventTypes) {
    monitor.on(type, (data) => {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const msg = `[${elapsed}s] ${type}: ${JSON.stringify(data).slice(0, 120)}`;
      if (process.env.JSON_OUTPUT !== 'true') {
        console.log(msg);
      }
      events.push({ type, time: Date.now() - startTime, data });
    });
  }

  console.log(`Starting monitor for ${durationSeconds}s...`);
  monitor.start();

  await new Promise<void>((resolve) => setTimeout(resolve, durationSeconds * 1000));

  monitor.stop();
  db.close();

  // Clean up temp DB
  try {
    require('fs').unlinkSync(dbPath);
  } catch { /* ignore */ }

  return {
    success: true,
    data: {
      duration: durationSeconds,
      eventsCount: events.length,
      events: events.map(e => ({ type: e.type, time: e.time })),
    },
  };
}
