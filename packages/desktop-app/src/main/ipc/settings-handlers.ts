/**
 * IPC handlers for application settings
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS, type Settings } from '../../shared/types';
import { store } from '../store';
import type { InferenceManager } from '../inference-manager';

interface SettingsDeps {
  inferenceManager: InferenceManager;
}

export function registerSettingsHandlers({ inferenceManager }: SettingsDeps): void {
  ipcMain.handle(IPC_CHANNELS.GET_SETTINGS, () => {
    return store.store;
  });

  ipcMain.handle(IPC_CHANNELS.SAVE_SETTINGS, (_event, settings: Partial<Settings>) => {
    for (const [key, value] of Object.entries(settings)) {
      store.set(key as keyof Settings, value as never);
    }
    // Forward depth changes to inference thread
    if (settings.explainerDepth) {
      inferenceManager.setExplainerDepth(settings.explainerDepth);
    }
    return store.store;
  });
}
