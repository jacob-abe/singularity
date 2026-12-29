/**
 * Status command - check build state, monitor, Claude data
 */

import * as fs from 'fs';
import * as path from 'path';
import { findProjectDirectories } from '@singularity/extractor';

const ROOT_DIR = path.resolve(__dirname, '../../../..');

export async function runStatus(): Promise<{ success: boolean; data?: unknown; error?: string }> {
  const packages = ['core', 'db', 'extractor', 'supervisor', 'rules', 'llm'];
  const buildStatus: Record<string, boolean> = {};

  for (const pkg of packages) {
    const distDir = path.join(ROOT_DIR, 'packages', pkg, 'dist');
    buildStatus[pkg] = fs.existsSync(distDir) && fs.readdirSync(distDir).length > 0;
  }

  // Check desktop-app build
  const desktopMain = path.join(ROOT_DIR, 'packages/desktop-app/dist/main');
  buildStatus['desktop-app'] = fs.existsSync(desktopMain);

  const allBuilt = Object.values(buildStatus).every(Boolean);

  // Check Claude data
  let claudeDataFound = false;
  let projectCount = 0;
  try {
    const dirs = findProjectDirectories();
    claudeDataFound = dirs.length > 0;
    projectCount = dirs.length;
  } catch {
    // extractor not built yet
  }

  return {
    success: true,
    data: {
      built: allBuilt,
      packages: buildStatus,
      claudeDataFound,
      projectCount,
    },
  };
}
