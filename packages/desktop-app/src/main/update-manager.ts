/**
 * UpdateManager - handles auto-updates via electron-updater
 */

import { autoUpdater } from 'electron-updater';
import { BrowserWindow } from 'electron';
import { store } from './store';
import type { UpdateStatusData } from '../shared/types';

export class UpdateManager {
  private mainWindow: BrowserWindow | null = null;

  setMainWindow(win: BrowserWindow): void {
    this.mainWindow = win;
  }

  initialize(): void {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      this.sendStatus({ status: 'checking' });
    });

    autoUpdater.on('update-available', (info) => {
      this.sendStatus({
        status: 'available',
        version: info.version,
        releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : null,
      });
    });

    autoUpdater.on('update-not-available', (info) => {
      this.sendStatus({ status: 'up-to-date', version: info.version });
    });

    autoUpdater.on('download-progress', (progress) => {
      this.sendStatus({ status: 'downloading', percent: progress.percent });
    });

    autoUpdater.on('update-downloaded', (info) => {
      this.sendStatus({
        status: 'downloaded',
        version: info.version,
      });
    });

    autoUpdater.on('error', (err) => {
      this.sendStatus({ status: 'error', error: err.message });
    });

    // Auto-check on startup if enabled (5s delay)
    if (store.get('autoCheckUpdates', true)) {
      setTimeout(() => this.checkForUpdates(), 5000);
    }
  }

  async checkForUpdates(): Promise<void> {
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      console.warn('[UpdateManager] Check failed:', e);
    }
  }

  async downloadUpdate(): Promise<void> {
    await autoUpdater.downloadUpdate();
  }

  installUpdate(): void {
    autoUpdater.quitAndInstall(false, true);
  }

  private sendStatus(data: UpdateStatusData): void {
    this.mainWindow?.webContents.send('update-status', data);
  }
}
