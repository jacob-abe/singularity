/**
 * Verify command - full verification suite (build + status + test)
 */

import { runBuild } from './build';
import { runStatus } from './status';
import { runTest } from './test';

type Result = { success: boolean; data?: unknown; error?: string };

export async function runVerify(skipBuild: boolean = false): Promise<Result> {
  const steps: Record<string, Result> = {};

  // Step 1: Build (unless skipped)
  if (!skipBuild) {
    console.log('[verify] Building all packages...');
    steps.build = await runBuild();
    if (!steps.build.success) {
      return { success: false, data: { steps }, error: 'Build failed' };
    }
    console.log('[verify] Build: OK');
  }

  // Step 2: Status
  console.log('[verify] Checking status...');
  steps.status = await runStatus();
  console.log('[verify] Status: OK');

  // Step 3: Tests
  console.log('[verify] Running tests...');
  steps.test = await runTest();
  if (!steps.test.success) {
    return { success: false, data: { steps }, error: 'Tests failed' };
  }
  console.log('[verify] Tests: OK');

  return { success: true, data: { steps } };
}
