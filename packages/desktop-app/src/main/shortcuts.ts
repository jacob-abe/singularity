/**
 * Shortcut Manager - global keyboard shortcuts
 */

import { globalShortcut, BrowserWindow } from 'electron';
import { store } from './store';
import type { PillWindow } from './pill-window';

export interface ShortcutDeps {
  mainWindow: BrowserWindow;
  pillWindow?: PillWindow;
  onToggleInterventionMode: () => void;
  onForceIntervene: () => void;
}

export const SHORTCUT_BINDINGS = {
  showDashboard: 'CommandOrControl+D',
  toggleInterventionMode: 'CommandOrControl+Shift+M',
  forceIntervene: 'CommandOrControl+Shift+F',
  togglePill: 'CommandOrControl+Shift+P',
} as const;

export class ShortcutManager {
  private deps: ShortcutDeps | null = null;

  register(deps: ShortcutDeps): void {
    this.deps = deps;

    globalShortcut.register(SHORTCUT_BINDINGS.showDashboard, () => {
      if (this.deps?.mainWindow && !this.deps.mainWindow.isDestroyed()) {
        this.deps.mainWindow.show();
        this.deps.mainWindow.focus();
      }
    });

    globalShortcut.register(SHORTCUT_BINDINGS.toggleInterventionMode, () => {
      const current = store.get('interventionMode', false);
      store.set('interventionMode', !current);
      this.deps?.onToggleInterventionMode();
    });

    globalShortcut.register(SHORTCUT_BINDINGS.forceIntervene, () => {
      this.deps?.onForceIntervene();
    });

    globalShortcut.register(SHORTCUT_BINDINGS.togglePill, () => {
      this.deps?.pillWindow?.toggle();
    });
  }

  unregister(): void {
    globalShortcut.unregisterAll();
    this.deps = null;
  }
}
