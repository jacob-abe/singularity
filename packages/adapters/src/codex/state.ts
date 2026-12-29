import { createHash } from 'crypto';
import type { SingularityDB } from '@singularity/db';
import {
  createCodexProjectorState,
  type CodexProjectorState,
} from './projector';

/**
 * Bump when the Codex source projection or legacy compatibility projection
 * changes. A bump deliberately triggers one source-of-truth rebuild.
 */
export const CODEX_PROJECTION_VERSION = 8;
export const CODEX_PROJECTION_VERSION_SETTING = 'codex.projection.version';

interface PersistedCodexProjectionState {
  projectionVersion: number;
  sourcePath: string;
  sourceRunId: string;
  sourceSize: number;
  projector: CodexProjectorState;
}

function stateKey(sourcePath: string): string {
  const digest = createHash('sha256').update(sourcePath).digest('hex');
  return `codex.projection.state.${digest}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validProjectorState(value: unknown): value is CodexProjectorState {
  if (!isRecord(value)) return false;
  return value.version === 1
    && Number.isInteger(value.nextSourceLine)
    && Number(value.nextSourceLine) >= 1
    && Number.isInteger(value.nextSourceOffset)
    && Number(value.nextSourceOffset) >= 0
    && Number.isInteger(value.compactionCount)
    && Number(value.compactionCount) >= 0
    && (value.childReplayPrefix === undefined
      || value.childReplayPrefix === 'suppressing'
      || value.childReplayPrefix === 'complete')
    && isRecord(value.pendingCalls);
}

/** Load a restart-safe projector cursor. Corrupt/stale state fails closed. */
export function loadCodexProjectionState(
  db: SingularityDB,
  sourcePath: string,
  sourceRunId: string,
  sourceSize: number,
): CodexProjectorState | null {
  const raw = db.getSetting(stateKey(sourcePath));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedCodexProjectionState;
    if (parsed.projectionVersion !== CODEX_PROJECTION_VERSION
      || parsed.sourcePath !== sourcePath
      || parsed.sourceRunId !== sourceRunId
      || parsed.sourceSize > sourceSize
      || !validProjectorState(parsed.projector)
      || parsed.projector.nextSourceOffset > sourceSize
      || (parsed.projector.nextSourceOffset > 0 && !parsed.projector.metadata)) {
      return null;
    }
    return parsed.projector;
  } catch {
    return null;
  }
}

/** Persist only bounded, JSON-safe projector state; never transcript content. */
export function saveCodexProjectionState(
  db: SingularityDB,
  sourcePath: string,
  sourceRunId: string,
  sourceSize: number,
  projector: CodexProjectorState,
): void {
  const value: PersistedCodexProjectionState = {
    projectionVersion: CODEX_PROJECTION_VERSION,
    sourcePath,
    sourceRunId,
    sourceSize,
    projector,
  };
  db.setSetting(stateKey(sourcePath), JSON.stringify(value));
}

export function codexProjectionNeedsRebuild(db: SingularityDB): boolean {
  return db.getSetting(CODEX_PROJECTION_VERSION_SETTING) !== String(CODEX_PROJECTION_VERSION);
}

export function markCodexProjectionCurrent(db: SingularityDB): void {
  db.setSetting(CODEX_PROJECTION_VERSION_SETTING, String(CODEX_PROJECTION_VERSION));
}

/** Explicit reset value used when a file is new, truncated, or being rebuilt. */
export function resetCodexProjectorState(): CodexProjectorState {
  return createCodexProjectorState();
}
