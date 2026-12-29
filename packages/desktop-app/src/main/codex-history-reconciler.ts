/** Run the one-time Codex history reconciliation outside Electron's UI thread. */

import * as path from 'path';
import { Worker } from 'worker_threads';
import type { CodexSyncResult } from '@singularity/adapters';

interface ReconcileCompleteMessage {
  type: 'complete';
  result: CodexSyncResult;
  durationMs: number;
}

interface ReconcileErrorMessage {
  type: 'error';
  error: string;
  durationMs: number;
}

type ReconcileWorkerMessage = ReconcileCompleteMessage | ReconcileErrorMessage;

export interface CodexHistoryReconcileResult {
  result: CodexSyncResult;
  durationMs: number;
}

/**
 * Owns at most one reconciliation worker. `run()` is idempotent for the
 * lifetime of the instance so every startup has one authoritative pass.
 */
export class CodexHistoryReconciler {
  private worker: Worker | null = null;
  private runPromise: Promise<CodexHistoryReconcileResult> | null = null;

  run(): Promise<CodexHistoryReconcileResult> {
    if (this.runPromise) return this.runPromise;

    this.runPromise = new Promise<CodexHistoryReconcileResult>((resolve, reject) => {
      const workerPath = path.join(__dirname, 'codex-reconcile-thread.js');
      const worker = new Worker(workerPath);
      this.worker = worker;
      let settled = false;

      const finish = (
        callback: () => void,
      ): void => {
        if (settled) return;
        settled = true;
        this.worker = null;
        callback();
      };

      worker.on('message', (message: ReconcileWorkerMessage) => {
        if (message.type === 'complete') {
          finish(() => resolve({ result: message.result, durationMs: message.durationMs }));
          return;
        }
        finish(() => reject(new Error(message.error)));
      });

      worker.on('error', (error) => {
        finish(() => reject(error));
      });

      worker.on('exit', (code) => {
        if (!settled) {
          finish(() => reject(new Error(
            code === 0
              ? 'Codex history reconciliation exited without a result'
              : `Codex history reconciliation worker exited with code ${code}`,
          )));
        }
      });
    });

    return this.runPromise;
  }

  async stop(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      await worker.terminate();
    }
  }
}
