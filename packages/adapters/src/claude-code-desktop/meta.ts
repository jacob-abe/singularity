import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface DesktopSessionMeta {
  id?: string;
  title?: string;
  cwd?: string;
  model?: string;
  cliSessionId?: string;
}

export interface DesktopSessionRef {
  metaFile: string;
  meta: DesktopSessionMeta;
  transcriptFile: string | null;
}

export function getDesktopSessionsDir(): string {
  return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
}

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    if (entry.isFile() && entry.name.startsWith('local_') && entry.name.endsWith('.json')) out.push(full);
  }
}

function resolveTranscript(cliSessionId: string | undefined): string | null {
  if (!cliSessionId) return null;
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  const target = `${cliSessionId}.jsonl`;
  const matches: string[] = [];
  walk(projectsRoot, matches);
  return matches.find(file => path.basename(file) === target) || null;
}

export function listDesktopSessions(): DesktopSessionRef[] {
  const files: string[] = [];
  walk(getDesktopSessionsDir(), files);
  return files.flatMap(metaFile => {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8')) as DesktopSessionMeta;
      return [{ metaFile, meta, transcriptFile: resolveTranscript(meta.cliSessionId) }];
    } catch {
      return [];
    }
  });
}

export function getDesktopWrappedSessionIds(): Set<string> {
  return new Set(listDesktopSessions().flatMap(ref => ref.meta.cliSessionId ? [ref.meta.cliSessionId] : []));
}
