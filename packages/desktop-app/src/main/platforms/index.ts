/**
 * Platform Adapter Factory
 *
 * Returns the correct PlatformAdapter implementation based on the current OS.
 * Singleton pattern — one adapter instance per process lifetime.
 */

import type { PlatformAdapter } from './platform';

export type { PlatformAdapter, WindowInfo, ProcessInfo } from './platform';

let _instance: PlatformAdapter | null = null;

/**
 * Get the platform adapter for the current OS.
 * Lazily creates a singleton instance on first call.
 */
export function getPlatformAdapter(): PlatformAdapter {
  if (_instance) return _instance;

  switch (process.platform) {
    case 'darwin': {
      // Dynamic import to avoid loading AppleScript bindings on Windows
      const { MacOSPlatformAdapter } = require('./macos') as typeof import('./macos');
      _instance = new MacOSPlatformAdapter();
      break;
    }
    case 'win32': {
      const { WindowsPlatformAdapter } = require('./windows') as typeof import('./windows');
      _instance = new WindowsPlatformAdapter();
      break;
    }
    default: {
      // Linux or other platforms — use Windows stub (noop) for now
      const { WindowsPlatformAdapter } = require('./windows') as typeof import('./windows');
      _instance = new WindowsPlatformAdapter();
      break;
    }
  }

  return _instance;
}
