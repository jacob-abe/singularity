/**
 * Build command - builds all packages or a specific one
 */

import { execFileSync } from 'child_process';
import * as path from 'path';

const ROOT_DIR = path.resolve(__dirname, '../../../..');

export async function runBuild(packageName?: string): Promise<{ success: boolean; data?: unknown; error?: string }> {
  try {
    if (packageName) {
      execFileSync('pnpm', ['--filter', packageName, 'build'], {
        cwd: ROOT_DIR,
        stdio: 'pipe',
      });
      return { success: true, data: { built: packageName } };
    } else {
      execFileSync('pnpm', ['build'], {
        cwd: ROOT_DIR,
        stdio: 'pipe',
      });
      return { success: true, data: { built: 'all' } };
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { success: false, error };
  }
}
