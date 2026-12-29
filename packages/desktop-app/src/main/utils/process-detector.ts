/**
 * ProcessDetector - Detects running Claude Code processes
 *
 * Uses `ps aux` on macOS/Linux and `tasklist` on Windows to find Claude processes.
 * Frontmost-app detection is delegated to the PlatformAdapter.
 */

import { execFileSync } from 'child_process';

export interface ClaudeProcess {
  pid: number;
  tty: string;
  command: string;
}

export class ProcessDetector {
  /**
   * Find running Claude Code processes by parsing process list output.
   * Looks for processes whose command line contains "claude" (the CLI binary).
   */
  static findClaudeProcesses(): ClaudeProcess[] {
    if (process.platform === 'win32') {
      return this.findClaudeProcessesWindows();
    }
    return this.findClaudeProcessesUnix();
  }

  private static findClaudeProcessesUnix(): ClaudeProcess[] {
    try {
      const output = execFileSync('ps', ['aux'], {
        encoding: 'utf-8',
        timeout: 5000,
      });

      const lines = output.split('\n');
      const results: ClaudeProcess[] = [];

      for (const line of lines) {
        // Match claude CLI processes (not grep, not this app)
        if (
          line.includes('claude') &&
          !line.includes('grep') &&
          !line.includes('Singularity') &&
          !line.includes('singularity') &&
          // Match the actual Claude Code CLI binary or node process running claude
          (line.includes('/claude') || line.includes('claude '))
        ) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 11) {
            const pid = parseInt(parts[1], 10);
            const tty = parts[6];
            const command = parts.slice(10).join(' ');
            if (!isNaN(pid)) {
              results.push({ pid, tty, command });
            }
          }
        }
      }

      return results;
    } catch {
      return [];
    }
  }

  private static findClaudeProcessesWindows(): ClaudeProcess[] {
    try {
      // Use tasklist in CSV format for reliable parsing
      const output = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
        encoding: 'utf-8',
        timeout: 5000,
      });

      const lines = output.split('\n');
      const results: ClaudeProcess[] = [];

      for (const line of lines) {
        const lower = line.toLowerCase();
        if (
          lower.includes('claude') &&
          !lower.includes('singularity')
        ) {
          // CSV format: "Image Name","PID","Session Name","Session#","Mem Usage"
          const match = line.match(/"([^"]+)","(\d+)"/);
          if (match) {
            const pid = parseInt(match[2], 10);
            if (!isNaN(pid)) {
              results.push({
                pid,
                tty: 'Console',
                command: match[1],
              });
            }
          }
        }
      }

      return results;
    } catch {
      return [];
    }
  }

  /**
   * Check if any Claude Code process is currently running.
   */
  static isClaudeRunning(): boolean {
    return this.findClaudeProcesses().length > 0;
  }

  /**
   * Get the count of active Claude processes.
   */
  static getActiveProcessCount(): number {
    return this.findClaudeProcesses().length;
  }

  /**
   * Get the name of the frontmost application.
   * On macOS, uses osascript (synchronous). On Windows, returns null (async-only
   * via PlatformAdapter — callers that need Windows support should use the
   * PlatformAdapter.getActiveWindow() async method directly).
   */
  static getFrontmostApp(): string | null {
    if (process.platform === 'darwin') {
      try {
        const result = execFileSync('osascript', [
          '-e', 'tell application "System Events" to get name of first process whose frontmost is true',
        ], {
          encoding: 'utf-8',
          timeout: 3000,
        });
        return result.trim();
      } catch {
        return null;
      }
    }
    // On Windows, active window detection requires the async PlatformAdapter.
    // This sync API returns null — callers handle null gracefully.
    return null;
  }

  /**
   * Check if the frontmost application is a known terminal emulator.
   */
  static isTerminalFrontmost(): boolean {
    const appName = this.getFrontmostApp();
    if (!appName) return false;
    const terminals = ['Terminal', 'iTerm2', 'iTerm', 'Alacritty', 'kitty', 'Warp', 'Hyper', 'WezTerm', 'Ghostty'];
    return terminals.some(t => appName.toLowerCase().includes(t.toLowerCase()));
  }
}
