/**
 * IPC handlers for Command Safety Gate
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';
import { isSafetyHookInstalled, installSafetyHook, uninstallSafetyHook } from '../hook-installer';
import { startSafetyServer, stopSafetyServer } from '../safety-server';
import { store } from '../store';
import type { LLMClient } from '@singularity/llm';

export function registerSafetyHandlers(options: { llmClient?: LLMClient } = {}): void {
  ipcMain.handle(IPC_CHANNELS.GET_COMMAND_DECISIONS, (_event, sessionId: string) => {
    return dbQuery(() => getDbHandle().getCommandDecisions(sessionId));
  });

  ipcMain.handle(IPC_CHANNELS.GET_SAFETY_STATUS, () => {
    const enabled = store.get('safetyGateEnabled', true) as boolean;
    return {
      serverRunning: enabled,
      hookInstalled: isSafetyHookInstalled(),
      enabled,
    };
  });

  ipcMain.handle(IPC_CHANNELS.TOGGLE_SAFETY_GATE, async (_event, enabled: boolean) => {
    store.set('safetyGateEnabled', enabled);
    if (enabled) {
      installSafetyHook();
      await startSafetyServer({ llmClient: options.llmClient });
    } else {
      uninstallSafetyHook();
      stopSafetyServer();
    }
    return { success: true };
  });
}
