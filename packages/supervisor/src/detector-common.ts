/**
 * Shared plumbing for the detector tiers (watchdog / semantic / ledger).
 *
 * One turn/session/alert shape instead of three near-identical copies, plus
 * memoized turn-blob construction so detectors do not re-lowercase the same
 * turn O(n²) times per session.
 */

export type SupervisedTurnKind =
  | 'assistant'
  | 'human'
  | 'tool_result'
  | 'task_notification'
  | 'system_notification';

export interface SupervisedTurn {
  turnIndex: number;
  line?: number;
  role: 'user' | 'assistant';
  kind: SupervisedTurnKind;
  timestamp?: string;
  timestampMs?: number;
  content: string;
  rawText?: string;
  toolNames?: string[];
  toolInputs?: string[];
  commands?: string[];
  commandOutputs?: string[];
  filesChanged?: string[];
}

export interface SupervisedSession {
  id: string;
  transcript: string;
  turns: SupervisedTurn[];
}

/**
 * One alert shape for every detector tier. No latencyMs — detection here is
 * deterministic; the bench (or the live pipeline) stamps its own timing.
 */
export interface DetectorAlert<Id extends string = string> {
  detectorId: Id;
  sessionId: string;
  transcript: string;
  turnIndex: number;
  ts?: string;
  evidence: string;
  reason: string;
  groupKey?: string;
}

// ---------------------------------------------------------------------------
// Memoized turn blobs
// ---------------------------------------------------------------------------

const blobCache = new WeakMap<SupervisedTurn, string>();
const lowerBlobCache = new WeakMap<SupervisedTurn, string>();

/** Concatenated searchable text of a turn (content + tool IO). Memoized. */
export function turnBlob(turn: SupervisedTurn): string {
  const cached = blobCache.get(turn);
  if (cached !== undefined) return cached;
  const blob = [
    turn.rawText,
    turn.content,
    ...(turn.toolNames ?? []),
    ...(turn.toolInputs ?? []),
    ...(turn.commands ?? []),
    ...(turn.commandOutputs ?? []),
    ...(turn.filesChanged ?? []),
  ].filter(Boolean).join('\n');
  blobCache.set(turn, blob);
  return blob;
}

/** Lowercased turn blob. Memoized separately so it is computed once per turn. */
export function lowerTurnBlob(turn: SupervisedTurn): string {
  const cached = lowerBlobCache.get(turn);
  if (cached !== undefined) return cached;
  const lower = turnBlob(turn).toLowerCase();
  lowerBlobCache.set(turn, lower);
  return lower;
}

/** First sentence in a window of turns matching the pattern. */
export function firstWindowExcerpt(turns: SupervisedTurn[], pattern: RegExp): string {
  for (const turn of turns) {
    const normalized = turnBlob(turn).replace(/\s+/g, ' ').trim();
    const sentences = normalized.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
    const excerpt = sentences.find(sentence => pattern.test(sentence));
    if (excerpt) return excerpt;
  }
  return turns.map(turn => turn.content).filter(Boolean).at(-1) ?? '';
}
