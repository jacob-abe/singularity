import { BrowserWindow } from 'electron';
import type { InterruptionDeliveryStatus, ToolSource } from '@singularity/core';
import { SessionRegistry } from '@singularity/core';
import { IPC_CHANNELS } from '../shared/types';
import { getDbHandle } from './db-handle';
import { InterventionManager } from './intervention-manager';

export interface AlertContext {
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  turnNumber: number;
  sessionId: string;
  violatedRules?: string[];
}

export interface InterruptionDecision {
  queued: boolean;
  interventionId?: number;
  status?: InterruptionDeliveryStatus;
  reason?: string;
}

export class InterruptionDispatcher {
  private mainWindow: BrowserWindow | null = null;
  private readonly recent = new Map<string, number>();
  private static readonly DEDUP_MS = 120_000;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly interventionManager: InterventionManager,
    private readonly getDb = getDbHandle,
  ) {}

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  consider(alert: AlertContext): InterruptionDecision {
    const session = this.registry.get(alert.sessionId);
    if (!session) {
      this.interventionManager.notifyComposer(alert);
      return { queued: false, reason: 'session-not-registered' };
    }

    // Never queue an interruption for a session that has already completed (D7 §4.4.4).
    if (session.runtimeState === 'completed') {
      return { queued: false, reason: 'session-completed' };
    }

    const key = `${alert.sessionId}:${alert.classification}`;
    const now = Date.now();
    const last = this.recent.get(key) || 0;
    if (now - last < InterruptionDispatcher.DEDUP_MS) {
      return { queued: false, reason: 'deduped' };
    }
    this.recent.set(key, now);

    const prompt = this.interventionManager.composePrompt(alert, alert.violatedRules);
    const status: InterruptionDeliveryStatus = session.capabilities.steerable
      ? 'needs-approval'
      : 'advisory';

    const db = this.getDb();
    const interventionId = db.insertIntervention({
      session_id: alert.sessionId,
      prompt_text: prompt,
      timing: 'immediate',
      delivery: 'type_only',
      delivery_status: status,
      target_tool: session.tool,
      classification_before: alert.classification,
      timestamp: new Date().toISOString(),
    });

    if (status === 'advisory') {
      db.updateInterventionDelivery(interventionId, 'advisory', { targetTool: session.tool });
    }

    this.emitDelivery(interventionId, alert.sessionId, status);
    this.emitSupervisorAlert(alert, interventionId, status, session.tool);

    return { queued: true, interventionId, status };
  }

  async approve(interventionId: number): Promise<{ success: boolean; error?: string }> {
    const db = this.getDb();
    const intervention = db.getIntervention(interventionId);
    if (!intervention) {
      return { success: false, error: 'Intervention not found' };
    }

    try {
      await this.interventionManager.executeIntervention(intervention.prompt_text, { submit: false });
      db.updateInterventionDelivery(interventionId, 'staged', {
        targetTool: intervention.target_tool as ToolSource | undefined,
      });
      this.emitDelivery(interventionId, intervention.session_id, 'staged');
      return { success: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      db.updateInterventionDelivery(interventionId, 'failed', {
        targetTool: intervention.target_tool as ToolSource | undefined,
        error,
      });
      this.emitDelivery(interventionId, intervention.session_id, 'failed', error);
      return { success: false, error };
    }
  }

  cancel(interventionId: number): { success: boolean; error?: string } {
    const db = this.getDb();
    const intervention = db.getIntervention(interventionId);
    if (!intervention) {
      return { success: false, error: 'Intervention not found' };
    }

    db.updateInterventionDelivery(interventionId, 'cancelled', {
      targetTool: intervention.target_tool as ToolSource | undefined,
    });
    this.emitDelivery(interventionId, intervention.session_id, 'cancelled');
    return { success: true };
  }

  /**
   * Cancel any not-yet-delivered interruptions for a session — called when the session
   * completes so a stale steer never lands in a finished (or reused) terminal (G14).
   */
  cancelPendingForSession(sessionId: string): void {
    const db = this.getDb();
    let pending: Array<{ id: number; delivery_status?: string; target_tool?: string | null }>;
    try {
      pending = db.getInterventions(sessionId) as typeof pending;
    } catch {
      return;
    }
    for (const iv of pending) {
      if (iv.delivery_status === 'needs-approval' || iv.delivery_status === 'queued') {
        db.updateInterventionDelivery(iv.id, 'cancelled', {
          targetTool: (iv.target_tool || undefined) as ToolSource | undefined,
        });
        this.emitDelivery(iv.id, sessionId, 'cancelled');
      }
    }
  }

  private emitDelivery(
    interventionId: number,
    sessionId: string,
    deliveryStatus: InterruptionDeliveryStatus,
    error?: string,
  ): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(IPC_CHANNELS.INTERRUPTION_DELIVERY_EVENT, {
      interventionId,
      sessionId,
      deliveryStatus,
      error,
    });
  }

  private emitSupervisorAlert(
    alert: AlertContext,
    interventionId: number,
    status: InterruptionDeliveryStatus,
    tool: ToolSource,
  ): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
      type: 'alert',
      sessionId: alert.sessionId,
      message: status === 'advisory'
        ? `Advisory interruption prepared: ${alert.classification}`
        : `Interruption awaiting approval: ${alert.classification}`,
      data: {
        ...alert,
        interventionId,
        deliveryStatus: status,
        advisoryOnly: status === 'advisory',
        targetTool: tool,
      },
    });
  }
}
