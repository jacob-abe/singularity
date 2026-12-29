/**
 * Screenshot command - capture Singularity window via AppleScript (macOS)
 */

import { execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

export async function runScreenshot(name: string): Promise<{ success: boolean; data?: unknown; error?: string }> {
  if (process.platform !== 'darwin') {
    return { success: false, error: 'Screenshots only supported on macOS' };
  }

  const outputPath = path.resolve(name);

  try {
    // Use screencapture to capture the frontmost window
    execFileSync('screencapture', ['-l', getWindowId(), outputPath]);

    if (fs.existsSync(outputPath)) {
      return { success: true, data: { path: outputPath, size: fs.statSync(outputPath).size } };
    }

    // Fallback: capture entire screen
    execFileSync('screencapture', [outputPath]);
    return { success: true, data: { path: outputPath, size: fs.statSync(outputPath).size, fallback: true } };
  } catch (err) {
    // Last resort fallback
    try {
      execFileSync('screencapture', [outputPath]);
      return { success: true, data: { path: outputPath, fallback: true } };
    } catch {
      return { success: false, error: `Screenshot failed: ${err instanceof Error ? err.message : err}` };
    }
  }
}

function getWindowId(): string {
  try {
    // Use AppleScript to find Singularity window ID
    const script = `
      tell application "System Events"
        set windowId to ""
        repeat with proc in (every process whose name contains "Singularity" or name contains "Electron")
          if exists (window 1 of proc) then
            set windowId to id of window 1 of proc
          end if
        end repeat
        return windowId
      end tell
    `;
    const result = execFileSync('osascript', ['-e', script], { encoding: 'utf-8' }).trim();
    return result || '0';
  } catch {
    return '0';
  }
}
