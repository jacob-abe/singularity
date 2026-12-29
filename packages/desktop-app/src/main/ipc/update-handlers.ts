/**
 * IPC handlers for auto-update operations
 */

import { ipcMain, app } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import type { UpdateManager } from '../update-manager';

export function registerUpdateHandlers(deps: { updateManager: UpdateManager }): void {
  const { updateManager } = deps;

  ipcMain.handle(IPC_CHANNELS.CHECK_FOR_UPDATES, async () => {
    await updateManager.checkForUpdates();
  });

  ipcMain.handle(IPC_CHANNELS.DOWNLOAD_UPDATE, async () => {
    await updateManager.downloadUpdate();
  });

  ipcMain.handle(IPC_CHANNELS.INSTALL_UPDATE, () => {
    updateManager.installUpdate();
  });

  ipcMain.handle(IPC_CHANNELS.GET_APP_VERSION, () => {
    return app.getVersion();
  });
}
