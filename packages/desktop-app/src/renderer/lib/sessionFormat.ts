import type { SessionSummary } from '../types';

export function relativeTime(dateStr: string | undefined): string {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  if (diff < 0) return 'just now';
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function folderName(projectPath: string): string {
  const parts = projectPath.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || projectPath;
}

/**
 * Human repo/project name from a project path. NEVER returns the dashed
 * transcript-dir form ("-Users-…"): for legacy rows whose basename is a
 * dashed path, fall back to the last dash segment (best effort until the
 * cwd backfill has repaired the row).
 */
export function repoName(projectPath: string | undefined): string {
  if (!projectPath) return '';
  const base = folderName(projectPath);
  if (base.startsWith('-')) {
    const segments = base.split('-').filter(Boolean);
    return segments[segments.length - 1] || 'session';
  }
  return base;
}

/**
 * Display title for a session row: explicit title if set, else the repo name.
 * Never a raw path, never the dashed transcript name.
 */
export function sessionDisplayTitle(session: Pick<SessionSummary, 'title' | 'project_path'>): string {
  const title = session.title?.trim();
  if (title && !title.startsWith('-') && !title.startsWith('/')) return title;
  return repoName(session.project_path) || 'Untitled session';
}

export function truncatePath(path: string, maxLen = 42): string {
  if (path.length <= maxLen) return path;
  const parts = path.split('/');
  if (parts.length <= 2) return `...${path.slice(-maxLen)}`;
  return `.../${parts.slice(-2).join('/')}`;
}

export function statusLabel(status: SessionSummary['status'], isLive: boolean): string {
  if (isLive) return 'live';
  if (status === 'active') return 'active';
  if (status === 'idle') return 'idle';
  if (status === 'completed') return 'completed';
  return status;
}

const CLASSIFICATION_LABELS: Record<string, string> = {
  BLOCKED: 'Blocked',
  BRANCH_OWNERSHIP: 'Branch ownership risk',
  DEBUG_LOOP: 'Debug loop',
  DRIFTING: 'Plan drift',
  HUMAN_GATE_WAITING: 'Waiting for you',
  MANUAL_INTERRUPT: 'Manual intervention',
  MISLEADING_COMPLETION: 'Unverified completion claim',
  ON_TRACK: 'On track',
  PHASE_DONE: 'Phase complete',
  PLAN_ABANDON: 'Plan left unfinished',
  PLAN_DEVIATION: 'Plan deviation',
  REPEAT_QUESTION: 'Repeated question',
  RULE_BREAK: 'Rule conflict',
  SESSION_ENDING: 'Session ending',
  STALLED_BACKGROUND_WORK: 'Background work stalled',
  STANDING_RULE_CONFLICT: 'Standing rule conflict',
  UNADDRESSED_REQUEST: 'Request not addressed',
};

/** Customer-facing classification label. Raw pipeline constants never belong in UI copy. */
export function formatClassification(classification: string | undefined): string {
  if (!classification) return '';
  const normalized = classification.trim().toUpperCase();
  if (CLASSIFICATION_LABELS[normalized]) return CLASSIFICATION_LABELS[normalized];
  return classification
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/^./, (first) => first.toUpperCase());
}

export function runtimeStatusLabel(session: SessionSummary, isLive: boolean): string {
  switch (session.runtime_state) {
    case 'awaiting-input': return 'waiting for you';
    case 'interrupted': return 'interrupted';
    case 'detected': return 'connecting';
    case 'completed': return 'completed';
    case 'idle': return isLive ? 'idle' : 'completed';
    case 'active': return 'live';
    default: return statusLabel(session.status, isLive);
  }
}

export function sessionTitle(session: SessionSummary): string {
  return sessionDisplayTitle(session);
}

export function sessionSummaryLine(session: SessionSummary): string {
  const title = sessionDisplayTitle(session).toLowerCase();
  const candidates = [session.current_task_summary, session.intent]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  return candidates.find((value) => value.toLowerCase() !== title) || '';
}
