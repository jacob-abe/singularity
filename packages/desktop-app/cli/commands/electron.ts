/**
 * Electron command - start/stop the Electron app
 */

import { execFile, execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

const ROOT_DIR = path.resolve(__dirname, '../../../..');
const PID_FILE = path.join(ROOT_DIR, '.electron.pid');

function getElectronBinary(): string {
  const pathFile = path.join(ROOT_DIR, 'node_modules/electron/path.txt');
  if (!fs.existsSync(pathFile)) {
    throw new Error('Electron not installed. Run pnpm install.');
  }
  const relPath = fs.readFileSync(pathFile, 'utf-8').trim();
  return path.join(ROOT_DIR, 'node_modules/electron/dist', relPath);
}

function rebuildNativeModules(): void {
  const betterSqlite3Dir = path.join(ROOT_DIR, 'node_modules/better-sqlite3');
  if (!fs.existsSync(betterSqlite3Dir)) return;

  // Check if already built for Electron by testing the ABI
  // Always rebuild to be safe — takes ~5s
  execFileSync('pnpm', [
    'dlx', 'node-gyp@11', 'rebuild',
    '--target=30.5.1',
    '--arch=arm64',
    '--dist-url=https://electronjs.org/headers',
    '--runtime=electron',
  ], {
    cwd: betterSqlite3Dir,
    stdio: 'pipe',
  });
}

export async function runElectron(action: 'start' | 'stop' | 'build'): Promise<{ success: boolean; data?: unknown; error?: string }> {
  if (action === 'build') {
    try {
      // 1. Build all packages (TypeScript + Vite)
      execFileSync('pnpm', ['build'], { cwd: ROOT_DIR, stdio: 'pipe' });
      // 2. Rebuild native modules for Electron
      rebuildNativeModules();
      return { success: true, data: { built: 'all', nativeModules: 'rebuilt' } };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (action === 'start') {
    // Check if already running
    if (fs.existsSync(PID_FILE)) {
      const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
      try {
        process.kill(pid, 0);
        return { success: true, data: { pid, status: 'already-running' } };
      } catch {
        fs.unlinkSync(PID_FILE);
      }
    }

    const electronBin = getElectronBinary();
    const appDir = path.join(ROOT_DIR, 'packages/desktop-app');

    const child = execFile(electronBin, [appDir], {
      env: { ...process.env, NODE_ENV: 'production' },
    });

    if (child.pid) {
      fs.writeFileSync(PID_FILE, String(child.pid));
      child.unref();
    }

    return { success: true, data: { pid: child.pid, status: 'started' } };
  }

  if (action === 'stop') {
    if (!fs.existsSync(PID_FILE)) {
      return { success: true, data: { status: 'not-running' } };
    }

    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already dead
    }
    fs.unlinkSync(PID_FILE);
    return { success: true, data: { pid, status: 'stopped' } };
  }

  return { success: false, error: `Unknown action: ${action}. Use 'build', 'start', or 'stop'.` };
}
