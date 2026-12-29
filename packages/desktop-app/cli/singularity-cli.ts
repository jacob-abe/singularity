#!/usr/bin/env tsx
/**
 * Singularity CLI - Verification and testing tool
 *
 * Commands:
 *   build [--package <name>]    Build all or specific package
 *   status                      Check build state, monitor, Claude data
 *   test [--type <type>]        Run test suites (extractor, db, monitor)
 *   verify [--skip-build]       Full verification suite
 *   electron build              Build all + rebuild native modules for Electron
  electron start              Launch the Electron app
  electron stop               Stop the Electron app
 *   monitor --duration <sec>    Run monitor standalone
 *   screenshot <name.png>       Capture window screenshot
 *   clean                       Remove dist/ and node_modules
 */

import { runBuild } from './commands/build';
import { runStatus } from './commands/status';
import { runTest } from './commands/test';
import { runVerify } from './commands/verify';
import { runElectron } from './commands/electron';
import { runMonitor } from './commands/monitor';
import { runScreenshot } from './commands/screenshot';

const isJson = process.env.JSON_OUTPUT === 'true';

function output(data: { success: boolean; data?: unknown; error?: string | null }): void {
  if (isJson) {
    console.log(JSON.stringify(data));
  } else {
    if (data.success) {
      console.log('OK:', JSON.stringify(data.data, null, 2));
    } else {
      console.error('FAIL:', data.error);
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  try {
    switch (command) {
      case 'build': {
        const pkgIdx = args.indexOf('--package');
        const pkg = pkgIdx >= 0 ? args[pkgIdx + 1] : undefined;
        const result = await runBuild(pkg);
        output(result);
        break;
      }
      case 'status': {
        const result = await runStatus();
        output(result);
        break;
      }
      case 'test': {
        const typeIdx = args.indexOf('--type');
        const type = typeIdx >= 0 ? args[typeIdx + 1] : undefined;
        const result = await runTest(type);
        output(result);
        process.exitCode = result.success ? 0 : 1;
        break;
      }
      case 'verify': {
        const skipBuild = args.includes('--skip-build');
        const result = await runVerify(skipBuild);
        output(result);
        break;
      }
      case 'electron': {
        const action = args[1] as 'start' | 'stop' | 'build';
        const result = await runElectron(action);
        output(result);
        break;
      }
      case 'monitor': {
        const durIdx = args.indexOf('--duration');
        const duration = durIdx >= 0 ? parseInt(args[durIdx + 1], 10) : 10;
        const result = await runMonitor(duration);
        output(result);
        break;
      }
      case 'screenshot': {
        const name = args[1] || 'screenshot.png';
        const result = await runScreenshot(name);
        output(result);
        break;
      }
      case 'clean': {
        const { execFileSync } = await import('child_process');
        const rootDir = require('path').resolve(__dirname, '../../..');
        execFileSync('pnpm', ['-r', 'exec', 'rm', '-rf', 'dist'], { cwd: rootDir, stdio: 'inherit' });
        output({ success: true, data: { cleaned: true } });
        break;
      }
      default:
        console.log(`Usage: singularity-cli <command>

Commands:
  build [--package <name>]    Build all or specific package
  status                      Check build state, monitor, Claude data
  test [--type <type>]        Run tests (extractor, db, monitor)
  verify [--skip-build]       Full verification suite
  electron build              Build all + rebuild native modules for Electron
  electron start              Launch the Electron app
  electron stop               Stop the Electron app
  monitor --duration <sec>    Run monitor standalone for N seconds
  screenshot <name.png>       Capture window screenshot
  clean                       Remove all dist/ directories

Environment:
  JSON_OUTPUT=true            Output JSON for programmatic parsing
`);
        process.exit(command ? 1 : 0);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    output({ success: false, error });
    process.exit(1);
  }
}

main();
