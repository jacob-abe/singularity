/**
 * Windows Platform Adapter (Stub)
 *
 * Stub implementation for Windows. Returns null/noop for all operations.
 * Real implementation will use:
 * - @paymoapp/active-window for window detection
 * - PowerShell SendKeys or win32-api SendInput for intervention
 *
 * This stub allows the app to compile and run on Windows in read-only mode
 * (monitoring works via JSONL polling, but terminal intervention is disabled).
 */

import type { PlatformAdapter, WindowInfo, ProcessInfo } from './platform';

export class WindowsPlatformAdapter implements PlatformAdapter {
  readonly platformName = 'Windows';

  // ===========================================================================
  // Window detection (stub — will use @paymoapp/active-window in Phase 2)
  // ===========================================================================

  async getActiveWindow(): Promise<WindowInfo | null> {
    // TODO: Implement via @paymoapp/active-window
    return null;
  }

  async isTerminalActive(): Promise<boolean> {
    // TODO: Check against WINDOWS_TERMINALS list
    return false;
  }

  async findProcessByName(_name: string): Promise<ProcessInfo | null> {
    // TODO: Implement via tasklist or active-window
    return null;
  }

  async getRunningProcesses(): Promise<ProcessInfo[]> {
    // TODO: Implement via tasklist
    return [];
  }

  // ===========================================================================
  // Terminal intervention (stub — will use SendKeys/SendInput in Phase 5)
  // ===========================================================================

  async activateWindow(_identifier: string): Promise<void> {
    // TODO: Implement via SetForegroundWindow
  }

  async pasteText(_text: string): Promise<void> {
    // TODO: Implement via clipboard + Ctrl+V (PowerShell SendKeys or win32-api)
  }

  async pressEnter(): Promise<void> {
    // TODO: Implement via SendKeys or win32-api SendInput
  }

  // ===========================================================================
  // Permissions
  // ===========================================================================

  hasRequiredPermissions(): boolean {
    // Windows has no equivalent to macOS Accessibility permissions.
    // SendInput works without special permissions (except across elevation boundaries).
    return true;
  }

  async requestPermissions(): Promise<boolean> {
    // No-op on Windows — permissions are always granted.
    return true;
  }
}
