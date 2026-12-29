/**
 * IPC handlers for insights and analytics queries
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';

export function registerInsightsHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GET_SESSION_STATS, () => {
    return dbQuery(() => getDbHandle().getSessionStats());
  });

  ipcMain.handle(IPC_CHANNELS.GET_MOST_VIOLATED_RULES, () => {
    return dbQuery(() => getDbHandle().getMostViolatedRules());
  });

  ipcMain.handle(IPC_CHANNELS.GET_INTERVENTION_EFFECTIVENESS, () => {
    return dbQuery(() => getDbHandle().getInterventionEffectiveness());
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_PATTERNS, () => {
    return dbQuery(() => getDbHandle().getSessionPatterns());
  });

  ipcMain.handle(IPC_CHANNELS.APPLY_PATTERN, (_event, id: number) => {
    return dbQuery(() => getDbHandle().applyPattern(id));
  });

  ipcMain.handle(IPC_CHANNELS.GET_ALERT_TUNING, () => {
    return dbQuery(() => getDbHandle().getAlertTuning());
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_SENSITIVITY_OFFSET, (_event, classification: string, offset: number) => {
    return dbQuery(() => getDbHandle().updateSensitivityOffset(classification, offset));
  });

  ipcMain.handle(IPC_CHANNELS.INCREMENT_ALERT_DISMISS, (_event, classification: string) => {
    return dbQuery(() => getDbHandle().incrementAlertDismiss(classification));
  });
}
