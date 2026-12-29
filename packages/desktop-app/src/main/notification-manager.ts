/**
 * Notification Manager - macOS notifications and sound alerts
 *
 * Features:
 * - Human-readable classification titles
 * - Turn number context in body
 * - 3-second batching window to group rapid alerts
 */

import { Notification, BrowserWindow } from 'electron';
import { execFile } from 'child_process';
import { store } from './store';
import { IPC_CHANNELS } from '../shared/types';
import { getDbHandle } from './db-handle';
import { DETECTOR_CLASSIFICATION_LABELS } from '@singularity/core';

/** Sound tiers: gentle chime → attention → urgent */
const SOUND_MAP: Record<string, string> = {
  medium: '/System/Library/Sounds/Tink.aiff',
  high: '/System/Library/Sounds/Glass.aiff',
  critical: '/System/Library/Sounds/Hero.aiff',
};

const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'];

/** Map raw classification strings to human-readable titles */
const CLASSIFICATION_LABELS: Record<string, string> = {
  DEBUG_LOOP: 'Debug Loop Detected',
  DRIFTING: 'Agent Drifting Off Track',
  PLAN_DEVIATION: 'Plan Deviation',
  RULE_BREAK: 'Rule Violation',
  STUCK: 'Agent Appears Stuck',
  OVERENGINEERING: 'Over-Engineering Detected',
  REPETITIVE: 'Repetitive Behavior',
  WRONG_APPROACH: 'Wrong Approach',
  HALLUCINATION: 'Potential Hallucination',
  SCOPE_CREEP: 'Scope Creep',
  // Detector-tier classifications (watchdog / semantic / ledger).
  ...DETECTOR_CLASSIFICATION_LABELS,
};

interface AlertData {
  id: string;
  sessionId: string;
  classification: string;
  severity: string;
  reason: string;
  turnNumber: number;
}

export class NotificationManager {
  private mainWindow: BrowserWindow | null = null;
  /** Per-session cooldown: sessionId → last notification timestamp */
  private sessionCooldowns = new Map<string, number>();
  /** Global sound cooldown timestamp */
  private lastSoundTime = 0;
  /** Batching: pending alerts within the batch window */
  private pendingAlerts: AlertData[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;

  private static readonly SESSION_COOLDOWN_MS = 30_000; // 30s per session
  private static readonly SOUND_COOLDOWN_MS = 10_000;   // 10s between any sounds
  private static readonly BATCH_WINDOW_MS = 3_000;      // 3s batching window

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  notify(alert: AlertData): void {
    if (!store.get('notificationsEnabled', true)) return;

    // Check per-classification notification config
    try {
      const db = getDbHandle();
      const config = db.getNotificationConfig(alert.classification);
      if (config && !config.notify_enabled) return;
      // Use per-classification severity threshold if configured
      if (config) {
        const configThresholdIdx = SEVERITY_ORDER.indexOf(config.min_severity);
        const alertIdx = SEVERITY_ORDER.indexOf(alert.severity);
        if (alertIdx < configThresholdIdx) return;
      }
    } catch {
      // DB not ready — fall through to global settings
    }

    const threshold = store.get('notificationSeverityThreshold', 'medium');
    const thresholdIdx = SEVERITY_ORDER.indexOf(threshold);
    const alertIdx = SEVERITY_ORDER.indexOf(alert.severity);
    if (alertIdx < thresholdIdx) return;

    // Per-session cooldown: skip if we notified for this session recently
    const now = Date.now();
    const lastNotified = this.sessionCooldowns.get(alert.sessionId) ?? 0;
    if (now - lastNotified < NotificationManager.SESSION_COOLDOWN_MS) return;

    // Add to batch
    this.pendingAlerts.push(alert);
    if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flushBatch(), NotificationManager.BATCH_WINDOW_MS);
    }
  }

  private flushBatch(): void {
    this.batchTimer = null;
    const alerts = [...this.pendingAlerts];
    this.pendingAlerts = [];
    if (alerts.length === 0) return;

    const now = Date.now();

    // Update cooldowns for all sessions in this batch
    for (const alert of alerts) {
      this.sessionCooldowns.set(alert.sessionId, now);
    }

    // Determine highest severity in the batch
    let highestSeverity = 'low';
    for (const alert of alerts) {
      if (SEVERITY_ORDER.indexOf(alert.severity) > SEVERITY_ORDER.indexOf(highestSeverity)) {
        highestSeverity = alert.severity;
      }
    }

    let title: string;
    let body: string;

    if (alerts.length === 1) {
      // Single alert — enriched format
      const alert = alerts[0];
      const label = CLASSIFICATION_LABELS[alert.classification]
        || alert.classification.replace(/_/g, ' ');
      title = label;
      body = `[Turn ${alert.turnNumber}] ${alert.reason.slice(0, 180)}`;
    } else {
      // Grouped notification — multiple alerts in batch window
      const types = new Set(alerts.map(a =>
        CLASSIFICATION_LABELS[a.classification] || a.classification.replace(/_/g, ' ')
      ));
      title = `${alerts.length} Alerts Detected`;
      body = [...types].slice(0, 3).join(', ');
      if (types.size > 3) body += ` (+${types.size - 3} more)`;
    }

    const notification = new Notification({
      title: `Singularity: ${title}`,
      body,
      silent: true,
    });

    notification.on('click', () => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.show();
        this.mainWindow.focus();
        // Navigate to the first alert's session
        this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, {
          type: 'alert',
          sessionId: alerts[0].sessionId,
          message: 'Notification clicked',
          data: alerts[0],
        });
      }
    });

    notification.show();

    // Check sound: per-classification config overrides global
    let soundEnabled = store.get('soundEnabled', true) as boolean;
    try {
      const db = getDbHandle();
      const config = db.getNotificationConfig(alerts[0].classification);
      if (config) soundEnabled = !!config.sound_enabled;
    } catch { /* ignore */ }

    if (soundEnabled) {
      // Global sound cooldown to prevent overlapping afplay processes
      if (now - this.lastSoundTime >= NotificationManager.SOUND_COOLDOWN_MS) {
        this.lastSoundTime = now;
        this.playSound(highestSeverity);
      }
    }
  }

  private playSound(severity: string): void {
    const soundPath = SOUND_MAP[severity] || SOUND_MAP.medium;
    if (process.platform === 'darwin') {
      try {
        execFile('afplay', [soundPath], (err) => {
          if (err) console.warn('[NotificationManager] Sound playback failed:', err.message);
        });
      } catch (err) {
        console.warn('[NotificationManager] Could not spawn afplay:', (err as Error).message);
      }
    }
  }
}
