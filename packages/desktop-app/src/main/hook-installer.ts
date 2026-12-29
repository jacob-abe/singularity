/**
 * Hook Installer — Manages Claude Code PreToolUse hook registration.
 *
 * On app startup, checks ~/.claude/settings.json for safety hook.
 * If not registered, adds the PreToolUse hook entry pointing to safety-gate.sh.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const DEFAULT_SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');

/** Tools the safety gate evaluates: Bash + write-capable + dispatch tools. */
const SAFETY_HOOK_MATCHER = 'Bash|Write|Edit|MultiEdit|NotebookEdit|Task';

function getSettingsFile(): string {
  return process.env.SINGULARITY_CLAUDE_SETTINGS_FILE ?? DEFAULT_SETTINGS_FILE;
}

function getSafetyGatePath(): string {
  // Resolve path to safety-gate.sh relative to the app package
  const candidates = [
    // Production: relative to desktop-app dist
    path.resolve(__dirname, '../../../../safety/scripts/safety-gate.sh'),
    // Dev: from source
    path.resolve(__dirname, '../../../safety/scripts/safety-gate.sh'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // Fallback: use the path we know exists in the monorepo
  return candidates[0];
}

interface ClaudeSettings {
  hooks?: {
    PreToolUse?: Array<{
      matcher?: string;
      hooks?: Array<{
        type: string;
        command: string;
        timeout?: number;
      }>;
    }>;
  };
  [key: string]: unknown;
}

function readSettings(): ClaudeSettings {
  try {
    const settingsFile = getSettingsFile();
    if (fs.existsSync(settingsFile)) {
      return JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    }
  } catch {
    console.warn('[HookInstaller] Failed to read settings, starting fresh');
  }
  return {};
}

function writeSettings(settings: ClaudeSettings): void {
  const settingsFile = getSettingsFile();
  const settingsDir = path.dirname(settingsFile);
  if (!fs.existsSync(settingsDir)) {
    fs.mkdirSync(settingsDir, { recursive: true });
  }
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
}

function isHookInstalled(settings: ClaudeSettings): boolean {
  const preToolUse = settings.hooks?.PreToolUse;
  if (!Array.isArray(preToolUse)) return false;

  return preToolUse.some((entry) =>
    entry.hooks?.some((hook) => hook.command?.includes('safety-gate.sh'))
  );
}

export function installSafetyHook(): boolean {
  const settings = readSettings();

  if (isHookInstalled(settings)) {
    console.log('[HookInstaller] Safety hook already registered');
    return true;
  }

  const gatePath = getSafetyGatePath();
  if (!fs.existsSync(gatePath)) {
    console.warn(`[HookInstaller] safety-gate.sh not found at ${gatePath} — skipping install`);
    return false;
  }

  // Ensure executable
  try {
    fs.chmodSync(gatePath, 0o755);
  } catch { /* may not need chmod */ }

  // Build hook entry
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = [];

  // Gate Bash commands AND write-capable tools. G3 (deletion-scope) targets
  // file edits/deletes and subagent dispatch, not just Bash, so the matcher
  // must cover those tools too or G3 never runs in production.
  settings.hooks.PreToolUse.push({
    matcher: SAFETY_HOOK_MATCHER,
    hooks: [{
      type: 'command',
      command: `bash ${gatePath}`,
      timeout: 8,
    }],
  });

  writeSettings(settings);
  console.log('[HookInstaller] Safety hook registered in', getSettingsFile());
  return true;
}

export function uninstallSafetyHook(): boolean {
  const settings = readSettings();

  if (!isHookInstalled(settings)) {
    return true; // Already uninstalled
  }

  const preToolUse = settings.hooks?.PreToolUse;
  if (!Array.isArray(preToolUse)) return true;

  // Filter out safety-gate hooks
  settings.hooks!.PreToolUse = preToolUse
    .map((entry) => ({
      ...entry,
      hooks: entry.hooks?.filter((hook) => !hook.command?.includes('safety-gate.sh')),
    }))
    .filter((entry) => entry.hooks && entry.hooks.length > 0);

  writeSettings(settings);
  console.log('[HookInstaller] Safety hook uninstalled');
  return true;
}

export function isSafetyHookInstalled(): boolean {
  return isHookInstalled(readSettings());
}
