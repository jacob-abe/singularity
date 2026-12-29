/**
 * IPC handlers for window management
 */

import { ipcMain, BrowserWindow, app } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';

interface WindowDeps {
  mainWindow: BrowserWindow;
}

export function registerWindowHandlers({ mainWindow }: WindowDeps): void {
  ipcMain.handle(IPC_CHANNELS.MINIMIZE_TO_TRAY, () => {
    mainWindow.hide();
  });

  ipcMain.handle(IPC_CHANNELS.SHOW_WINDOW, () => {
    mainWindow.show();
    mainWindow.focus();
  });

  ipcMain.handle(IPC_CHANNELS.QUIT_APP, () => {
    app.quit();
  });
}
