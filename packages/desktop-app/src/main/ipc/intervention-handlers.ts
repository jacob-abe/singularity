/**
 * IPC handlers for intervention execution and effectiveness tracking
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';
import { InterventionManager } from '../intervention-manager';
import type { InterruptionDispatcher } from '../interruption-dispatcher';

interface InterventionDeps {
  interventionManager?: InterventionManager;
  interruptionDispatcher?: InterruptionDispatcher;
}

export function registerInterventionHandlers({ interventionManager, interruptionDispatcher }: InterventionDeps): void {
  ipcMain.handle(IPC_CHANNELS.GET_INTERVENTIONS, (_event, sessionId: string) => {
    return dbQuery(() => getDbHandle().getInterventions(sessionId));
  });

  ipcMain.handle(IPC_CHANNELS.EXECUTE_INTERVENTION, async (_event, data: {
    sessionId: string;
    alertId?: string;
    promptText: string;
    timing: 'immediate' | 'after_next_turn';
    delivery: 'type_only' | 'type_and_submit';
    classificationBefore?: string;
  }) => {
    if (!interventionManager) {
      return { success: false, error: 'Intervention manager not available' };
    }
    try {
      await interventionManager.executeIntervention(data.promptText, {
        submit: false,
      });
      const db = getDbHandle();
      db.insertIntervention({
        session_id: data.sessionId,
        alert_id: data.alertId,
        prompt_text: data.promptText,
        timing: data.timing,
        delivery: 'type_only',
        delivery_status: 'staged',
        classification_before: data.classificationBefore,
        timestamp: new Date().toISOString(),
      });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.SEND_INTERRUPTION, async (_event, data: {
    sessionId: string;
    promptText: string;
    delivery?: 'type_only' | 'type_and_submit';
  }) => {
    const db = getDbHandle();
    const interventionId = db.insertIntervention({
      session_id: data.sessionId,
      prompt_text: data.promptText,
      timing: 'immediate',
      delivery: 'type_only',
      delivery_status: 'needs-approval',
      timestamp: new Date().toISOString(),
    });
    if (interruptionDispatcher) {
      const result = await interruptionDispatcher.approve(interventionId);
      return { ...result, interventionId };
    }
    return { success: true, interventionId };
  });

  // Approve a needs-approval interruption → stage it into the target (type, never submit).
  ipcMain.handle(IPC_CHANNELS.INTERRUPTION_APPROVE, async (_event, interventionId: number) => {
    if (!interruptionDispatcher) {
      return { success: false, error: 'Interruption dispatcher not available' };
    }
    return interruptionDispatcher.approve(interventionId);
  });

  // Dismiss/cancel a queued or needs-approval interruption from the UI.
  ipcMain.handle(IPC_CHANNELS.INTERRUPTION_DISMISS, (_event, interventionId: number) => {
    if (!interruptionDispatcher) {
      return { success: false, error: 'Interruption dispatcher not available' };
    }
    return interruptionDispatcher.cancel(interventionId);
  });

  ipcMain.handle(IPC_CHANNELS.UPDATE_INTERVENTION_EFFECTIVENESS, (_event, id: number, effective: boolean, classificationAfter: string) => {
    return dbQuery(() => getDbHandle().updateInterventionEffectiveness(id, effective, classificationAfter));
  });

  // Accessibility permission checks
  ipcMain.handle(IPC_CHANNELS.CHECK_ACCESSIBILITY, () => {
    return InterventionManager.hasAccessibilityPermission();
  });

  ipcMain.handle(IPC_CHANNELS.REQUEST_ACCESSIBILITY, () => {
    return InterventionManager.requestAccessibilityPermission();
  });
}
