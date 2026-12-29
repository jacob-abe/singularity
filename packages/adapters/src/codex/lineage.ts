import type { CodexRunMetadata } from './metadata';

export interface CodexLineageState {
  version: 1;
  runs: Record<string, CodexRunMetadata>;
}

export interface ResolvedCodexLineage {
  runId: string;
  rootRunId: string;
  parentRunId?: string;
  /** Nearest parent first, root last. */
  ancestors: string[];
  depth: number;
  cycleDetected: boolean;
  /** False when resolution stops at a parent/root hint whose metadata is absent. */
  complete: boolean;
}

export function createCodexLineageState(
  metadata: readonly CodexRunMetadata[] = [],
): CodexLineageState {
  const runs: Record<string, CodexRunMetadata> = {};
  for (const item of metadata) runs[item.runId] = item;
  return { version: 1, runs };
}

/** Return a serializable next state; the caller's state is never mutated. */
export function registerCodexRun(
  state: CodexLineageState,
  metadata: CodexRunMetadata,
): CodexLineageState {
  return {
    version: 1,
    runs: { ...state.runs, [metadata.runId]: metadata },
  };
}

function parentOf(metadata: CodexRunMetadata): string | undefined {
  return metadata.parentRunId
    || metadata.forkedFromRunId
    || (metadata.sessionId !== metadata.runId ? metadata.sessionId : undefined);
}

/** Recursively resolve direct and nested sub-agent rollouts to one root run. */
export function resolveCodexLineage(
  state: CodexLineageState,
  runId: string,
): ResolvedCodexLineage {
  const ancestors: string[] = [];
  const visited = new Set<string>([runId]);
  let current = runId;
  let cycleDetected = false;
  let complete = true;

  while (true) {
    const metadata = state.runs[current];
    if (!metadata) {
      complete = false;
      break;
    }
    const parent = parentOf(metadata);
    if (!parent) break;
    if (visited.has(parent)) {
      cycleDetected = true;
      complete = false;
      break;
    }
    ancestors.push(parent);
    visited.add(parent);
    current = parent;
    if (!state.runs[current]) {
      complete = false;
      break;
    }
  }

  return {
    runId,
    rootRunId: current,
    parentRunId: parentOf(state.runs[runId]) || undefined,
    ancestors,
    depth: ancestors.length,
    cycleDetected,
    complete,
  };
}

export function resolveCodexRootRunId(
  state: CodexLineageState,
  runId: string,
): string {
  return resolveCodexLineage(state, runId).rootRunId;
}

export function resolveAllCodexLineages(
  state: CodexLineageState,
): Record<string, ResolvedCodexLineage> {
  return Object.fromEntries(
    Object.keys(state.runs).map(runId => [runId, resolveCodexLineage(state, runId)]),
  );
}
