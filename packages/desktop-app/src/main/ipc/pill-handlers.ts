/**
 * IPC handlers for pill window and caffeine status
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import { store } from '../store';
import type { PillWindow } from '../pill-window';

interface PillDeps {
  pillWindow?: PillWindow;
}

export function registerPillHandlers({ pillWindow }: PillDeps): void {
  ipcMain.handle(IPC_CHANNELS.TOGGLE_PILL, () => {
    if (pillWindow) {
      pillWindow.toggle();
    }
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_PILL, (_event, data: unknown) => {
    if (pillWindow) {
      pillWindow.updateData(data as Record<string, unknown>);
    }
  });

  ipcMain.handle(IPC_CHANNELS.SET_PILL_EXPANDED, (_event, expanded: boolean) => {
    if (pillWindow) {
      pillWindow.setExpanded(expanded);
    }
  });

  // Caffeine status is managed in main/index.ts via powerSaveBlocker
  ipcMain.handle(IPC_CHANNELS.CAFFEINE_STATUS, () => {
    return { active: store.get('caffeineAutoMode', true) };
  });
}
