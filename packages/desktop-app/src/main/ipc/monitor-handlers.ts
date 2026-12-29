/**
 * IPC handlers for monitor start/stop/status
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import type { MonitorManager } from '../monitor-manager';
import type { TrayManager } from '../tray';

interface MonitorDeps {
  monitorManager: MonitorManager;
  trayManager: TrayManager;
}

export function registerMonitorHandlers({ monitorManager, trayManager }: MonitorDeps): void {
  ipcMain.handle(IPC_CHANNELS.GET_MONITOR_STATUS, () => {
    return monitorManager.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.START_MONITOR, async () => {
    const result = await monitorManager.start();
    trayManager.updateStatus();
    return { ...result, status: monitorManager.getStatus() };
  });

  ipcMain.handle(IPC_CHANNELS.STOP_MONITOR, async () => {
    const result = await monitorManager.stop();
    trayManager.updateStatus();
    return { ...result, status: monitorManager.getStatus() };
  });
}
