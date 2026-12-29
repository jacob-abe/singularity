/**
 * Caffeine Manager - prevents macOS sleep during active Claude sessions.
 * Uses Electron's powerSaveBlocker API to prevent system sleep
 * while there is active AI activity (responses, thinking, user input).
 */

import { powerSaveBlocker } from 'electron';
import { store } from './store';

export class CaffeineManager {
  private blockerId: number | null = null;
  private activityTimeout: ReturnType<typeof setTimeout> | null = null;
  private readonly IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes of no activity

  get isActive(): boolean {
    if (this.blockerId === null) return false;
    return powerSaveBlocker.isStarted(this.blockerId);
  }

  /**
   * Call on any activity signal: turn event, new session, user input
   */
  onActivity(): void {
    if (!store.get('caffeineAutoMode', true)) return;

    // Start blocking if not already
    if (this.blockerId === null || !powerSaveBlocker.isStarted(this.blockerId)) {
      this.blockerId = powerSaveBlocker.start('prevent-display-sleep');
    }

    // Reset idle timer
    if (this.activityTimeout) {
      clearTimeout(this.activityTimeout);
    }
    this.activityTimeout = setTimeout(() => {
      this.stopBlocking();
    }, this.IDLE_TIMEOUT_MS);
  }

  /**
   * Force stop - called on app quit or when monitor stops
   */
  stopBlocking(): void {
    try {
      if (this.blockerId !== null && powerSaveBlocker.isStarted(this.blockerId)) {
        powerSaveBlocker.stop(this.blockerId);
      }
    } catch {
      // EPIPE or other errors during shutdown — safe to ignore
    }
    this.blockerId = null;
    if (this.activityTimeout) {
      clearTimeout(this.activityTimeout);
      this.activityTimeout = null;
    }
  }

  destroy(): void {
    this.stopBlocking();
  }
}
