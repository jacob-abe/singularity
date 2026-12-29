import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function getCodexDir(): string {
  return path.join(os.homedir(), '.codex');
}

export function getSessionsDir(): string {
  return path.join(getCodexDir(), 'sessions');
}

export function getArchivedSessionsDir(): string {
  return path.join(getCodexDir(), 'archived_sessions');
}

export function isCodexInstalled(): boolean {
  return fs.existsSync(getSessionsDir()) || fs.existsSync(getArchivedSessionsDir());
}

export function findCodexSessionFiles(includeArchived = false): string[] {
  const roots = [getSessionsDir()];
  if (includeArchived) roots.push(getArchivedSessionsDir());
  const files: string[] = [];
  for (const root of roots) {
    walk(root, files);
  }
  return files;
}

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}
