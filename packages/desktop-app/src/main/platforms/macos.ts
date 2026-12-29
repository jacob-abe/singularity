/**
 * macOS Platform Adapter
 *
 * Implements PlatformAdapter using AppleScript (osascript) and System Events.
 * This is a refactor of existing code from process-detector.ts and
 * intervention-manager.ts — no new functionality, just a clean interface.
 *
 * Preserves all existing behavior:
 * - 9 terminal emulator detection
 * - Accessibility permission checking/requesting
 * - AppleScript keystroke injection for interventions
 * - Process enumeration via System Events
 */

import { execFile, execFileSync } from 'child_process';
import { systemPreferences } from 'electron';
import type { PlatformAdapter, WindowInfo, ProcessInfo } from './platform';

/** Known macOS terminal emulators. Order matters for priority matching. */
const MACOS_TERMINALS = [
  'Terminal',
  'iTerm2',
  'iTerm',
  'Alacritty',
  'kitty',
  'Warp',
  'Hyper',
  'WezTerm',
  'Ghostty',
];

export class MacOSPlatformAdapter implements PlatformAdapter {
  readonly platformName = 'macOS';

  // ===========================================================================
  // Window detection
  // ===========================================================================

  async getActiveWindow(): Promise<WindowInfo | null> {
    try {
      const result = execFileSync('osascript', [
        '-e',
        'tell application "System Events" to get name of first process whose frontmost is true',
      ], {
        encoding: 'utf-8',
        timeout: 3000,
      });

      const processName = result.trim();
      if (!processName) return null;

      return {
        title: processName,
        processName,
        processId: 0, // System Events doesn't easily give PID for frontmost
      };
    } catch {
      return null;
    }
  }

  async isTerminalActive(): Promise<boolean> {
    const activeWindow = await this.getActiveWindow();
    if (!activeWindow) return false;

    return MACOS_TERMINALS.some(
      t => activeWindow.processName.toLowerCase().includes(t.toLowerCase())
    );
  }

  async findProcessByName(name: string): Promise<ProcessInfo | null> {
    const processes = await this.getRunningProcesses();
    return processes.find(
      p => p.name.toLowerCase().includes(name.toLowerCase())
    ) ?? null;
  }

  async getRunningProcesses(): Promise<ProcessInfo[]> {
    try {
      const output = execFileSync('osascript', [
        '-e',
        `tell application "System Events"
  set appNames to name of every application process whose background only is false
end tell
return appNames as text`,
      ], { encoding: 'utf-8', timeout: 3000 });

      return output.split(',').map(s => ({
        name: s.trim(),
        pid: 0,
      }));
    } catch {
      return [];
    }
  }

  // ===========================================================================
  // Terminal detection helpers (used by InterventionManager)
  // ===========================================================================

  /**
   * Find which terminal app is running and return its name.
   * First checks the frontmost app, then scans all running apps.
   */
  async findTerminalApp(): Promise<string | null> {
    // First check if a terminal is already frontmost
    const activeWindow = await this.getActiveWindow();
    if (activeWindow) {
      const match = MACOS_TERMINALS.find(
        t => activeWindow.processName.toLowerCase().includes(t.toLowerCase())
      );
      if (match) return activeWindow.processName;
    }

    // Check which terminal apps are running
    const processes = await this.getRunningProcesses();
    for (const terminal of MACOS_TERMINALS) {
      const found = processes.find(
        p => p.name.toLowerCase().includes(terminal.toLowerCase())
      );
      if (found) return found.name;
    }

    return null;
  }

  // ===========================================================================
  // Terminal intervention
  // ===========================================================================

  async activateWindow(identifier: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('osascript', [
        '-e', `tell application "${identifier}" to activate`,
      ], { timeout: 5000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async pasteText(text: string): Promise<void> {
    // Escape for AppleScript string literal
    const escaped = text
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');

    const script = `
set savedClip to the clipboard
set the clipboard to "${escaped}"
delay 0.15
tell application "System Events"
  set frontApp to name of first application process whose frontmost is true
  tell process frontApp
    keystroke "v" using command down
  end tell
end tell
delay 0.3
set the clipboard to savedClip`;

    return new Promise((resolve, reject) => {
      execFile('osascript', ['-e', script], { timeout: 15000 }, (err) => {
        if (err) reject(new Error(`AppleScript paste failed: ${err.message}`));
        else resolve();
      });
    });
  }

  async pressEnter(): Promise<void> {
    const script = `
tell application "System Events"
  set frontApp to name of first application process whose frontmost is true
  tell process frontApp
    keystroke return
  end tell
end tell
delay 0.1`;

    return new Promise((resolve, reject) => {
      execFile('osascript', ['-e', script], { timeout: 5000 }, (err) => {
        if (err) reject(new Error(`AppleScript enter failed: ${err.message}`));
        else resolve();
      });
    });
  }

  // ===========================================================================
  // Permissions
  // ===========================================================================

  hasRequiredPermissions(): boolean {
    return systemPreferences.isTrustedAccessibilityClient(false);
  }

  async requestPermissions(): Promise<boolean> {
    // Passing true triggers the macOS permission prompt
    return systemPreferences.isTrustedAccessibilityClient(true);
  }
}
