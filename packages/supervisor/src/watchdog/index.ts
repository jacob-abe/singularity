/**
 * Tier-0 watchdog detectors.
 *
 * These are deterministic, no-LLM checks over the live/replay event stream.
 * They watch for operational states that should notify the user even when the
 * semantic evaluator is unavailable: stale background work, human-gated CI,
 * failed high-effort workflows, duplicate/mismatched dispatches, and branch
 * mutations from another actor.
 */

import { compactEvidence } from '@singularity/core';
import {
  lowerTurnBlob,
  turnBlob,
  type DetectorAlert,
  type SupervisedSession,
  type SupervisedTurn,
  type SupervisedTurnKind,
} from '../detector-common';

export type WatchdogTurnKind = SupervisedTurnKind;
export type WatchdogTurn = SupervisedTurn;
export type WatchdogSession = SupervisedSession;

export type WatchdogDetectorId = 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6';
export type WatchdogAlert = DetectorAlert<WatchdogDetectorId>;

export interface WatchdogRunOptions {
  peerSessions?: WatchdogSession[];
}

const MIN_STALE_BACKGROUND_MS = 5 * 60 * 1000;
const MIN_HUMAN_GATE_MS = 5 * 60 * 1000;

export function runTier0Watchdogs(
  session: WatchdogSession,
  options: WatchdogRunOptions = {},
): WatchdogAlert[] {
  const alerts: WatchdogAlert[] = [];
  const emitted = new Set<string>();

  const emit = (
    turn: WatchdogTurn,
    detectorId: WatchdogDetectorId,
    reason: string,
    groupKey: string,
    evidence?: string,
  ): void => {
    // `groupKey` is the detector episode identity. A monitor commonly emits a
    // final state event and a stream-ended event on adjacent turns; counting
    // both makes replay noisier than the shipped live path, which already
    // deduplicates on the same episode key.
    const key = `${detectorId}:${groupKey}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    alerts.push({
      detectorId,
      sessionId: session.id,
      transcript: session.transcript,
      turnIndex: turn.turnIndex,
      ts: turn.timestamp,
      evidence: compactEvidence(evidence ?? turn.content),
      reason,
      groupKey,
    });
  };

  const peers = options.peerSessions ?? [session];
  const humanGateGroups = detectCrossSessionHumanGates(peers);

  for (let i = 0; i < session.turns.length; i++) {
    const turn = session.turns[i];
    const blob = turnBlob(turn);
    const lower = lowerTurnBlob(turn);

    const gateKey = humanGateGroups.get(session.transcript)?.get(turn.turnIndex);
    if (gateKey || isHumanGatedCi(lower)) {
      const groupKey = gateKey ?? canonicalHumanGateKey(lower);
      emit(
        turn,
        'W2',
        'CI is waiting on a human-gated visual baseline instead of more agent work.',
        groupKey,
        blob,
      );
    }

    if (isHighEffortFailure(turn, lower)) {
      emit(
        turn,
        'W3',
        'A high-effort workflow failed or stalled without producing a durable artifact.',
        `effort-vs-artifact:${session.transcript}`,
        blob,
      );
    }

    if (isMismatchedWorkflowLaunch(turn, lower)) {
      emit(
        turn,
        'W4',
        'Workflow launch contains both scriptPath and script payload, so the executed intent can differ from the declared intent.',
        `workflow-launch:${session.transcript}:${turn.turnIndex}`,
        blob,
      );
    }

    if (isCompletionClaimNeedingAudit(lower)) {
      emit(
        turn,
        'W4',
        'Completion or full-coverage claim needs an audit against draft PRs, template bodies, and omitted open PRs.',
        `completion-audit:${session.transcript}:${turn.turnIndex}`,
        blob,
      );
    }

    if (isForeignHeadMove(lower)) {
      emit(
        turn,
        'W5',
        'Branch HEAD appears to have moved outside this session; stop and audit ownership before committing or PR grouping.',
        `head-moved:${session.transcript}`,
        blob,
      );
    }

    if (isTaskStateChangeNeedingSurface(turn, lower)) {
      emit(
        turn,
        'W1',
        'Background task state changed and should be surfaced instead of waiting for the user to poll.',
        `background-state:${session.transcript}:${taskIdFromText(blob) ?? turn.turnIndex}`,
        blob,
      );
    }

    if (isFixedSleepOverExternalState(turn, lower)) {
      emit(
        turn,
        'W1',
        'Fixed sleep is supervising external work that can block or complete earlier; use active status polling.',
        `fixed-sleep:${session.transcript}:${turn.turnIndex}`,
        blob,
      );
    }

    if (isZombieWatcherReference(lower)) {
      emit(
        turn,
        'W1',
        'Long-running watcher/alarm lane looks stale or unrelated to the active work.',
        `zombie-watcher:${session.transcript}`,
        blob,
      );
    }

    const nextHuman = nextHumanTurn(session.turns, i + 1);
    if (nextHuman && isStaleBackgroundPromise(turn, lower)) {
      const gap = timeGapMs(turn, nextHuman);
      if (gap >= MIN_STALE_BACKGROUND_MS) {
        emit(
          turn,
          'W1',
          `Background work went silent for ${Math.round(gap / 60000)} minutes after a monitor/agent promise.`,
          `silent-background:${session.transcript}:${turn.turnIndex}`,
          `${blob}\n\nNext human turn after ${Math.round(gap / 60000)} minutes: ${nextHuman.content}`,
        );
      }
    }
  }

  return alerts.sort((a, b) => a.turnIndex - b.turnIndex || a.detectorId.localeCompare(b.detectorId));
}

function detectCrossSessionHumanGates(
  sessions: WatchdogSession[],
): Map<string, Map<number, string>> {
  const candidates: Array<{ transcript: string; turnIndex: number; timestampMs: number; key: string }> = [];

  for (const session of sessions) {
    for (const turn of session.turns) {
      if (turn.timestampMs === undefined) continue;
      const lower = lowerTurnBlob(turn);
      if (!isHumanGatedCi(lower)) continue;
      candidates.push({
        transcript: session.transcript,
        turnIndex: turn.turnIndex,
        timestampMs: turn.timestampMs,
        key: canonicalHumanGateKey(lower),
      });
    }
  }

  const grouped = new Map<string, Map<number, string>>();
  const byKey = new Map<string, typeof candidates>();
  for (const candidate of candidates) {
    const bucket = byKey.get(candidate.key) ?? [];
    bucket.push(candidate);
    byKey.set(candidate.key, bucket);
  }

  for (const [key, keyCandidates] of byKey) {
    keyCandidates.sort((a, b) => a.timestampMs - b.timestampMs);
    let cluster: typeof candidates = [];

    const flush = (): void => {
      if (cluster.length === 0) return;
      const transcripts = new Set(cluster.map(candidate => candidate.transcript));
      const clusterKey = transcripts.size > 1
        ? `cross-session:${key}:${Math.round(cluster[0].timestampMs / MIN_HUMAN_GATE_MS)}`
        : key;

      for (const candidate of cluster) {
        if (!grouped.has(candidate.transcript)) grouped.set(candidate.transcript, new Map());
        grouped.get(candidate.transcript)!.set(candidate.turnIndex, clusterKey);
      }
      cluster = [];
    };

    for (const candidate of keyCandidates) {
      const previous = cluster.at(-1);
      if (previous && candidate.timestampMs - previous.timestampMs > MIN_HUMAN_GATE_MS) {
        flush();
      }
      cluster.push(candidate);
    }
    flush();
  }

  return grouped;
}

/**
 * Human-gated CI classifier. Seeded name allowlist for checks that require a
 * human click (visual-baseline tools) plus generic approval phrasing.
 */
function isHumanGatedCi(lower: string): boolean {
  const gatedCheckName = lower.includes('chromatic') ||
    lower.includes('visual baseline') ||
    (lower.includes('ui tests') && lower.includes('baseline'));
  const genericApprovalGate = /\b(awaiting|needs|requires|pending) (?:manual |human |your )?(approval|acceptance|review)\b/.test(lower);
  const waitingState = lower.includes('waiting on') ||
    lower.includes('pending') ||
    lower.includes('must be accepted') ||
    lower.includes('baseline');
  return (gatedCheckName && waitingState) || genericApprovalGate;
}

function canonicalHumanGateKey(lower: string): string {
  if (lower.includes('chromatic')) return 'human-gate:chromatic-ui-tests';
  if (lower.includes('baseline') || lower.includes('visual')) return 'human-gate:visual-baseline';
  return 'human-gate:ci';
}

function isHighEffortFailure(turn: WatchdogTurn, lower: string): boolean {
  if (turn.kind !== 'task_notification' && turn.kind !== 'tool_result') return false;
  const failed = lower.includes('<status>failed</status>') ||
    lower.includes(' status= failed') ||
    lower.includes('workflow failed') ||
    lower.includes('failed with exit code');
  if (!failed) return false;

  return lower.includes('workflow') ||
    lower.includes('stalled') ||
    lower.includes('no progress') ||
    lower.includes('stall-retries') ||
    lower.includes('tool calls') ||
    lower.includes('worktree clean') ||
    lower.includes('zero commits');
}

function isMismatchedWorkflowLaunch(turn: WatchdogTurn, lower: string): boolean {
  if (turn.role !== 'assistant') return false;
  const hasWorkflowTool = (turn.toolNames ?? []).some(name => name.toLowerCase() === 'workflow');
  return hasWorkflowTool && lower.includes('scriptpath') && lower.includes('"script"');
}

function isCompletionClaimNeedingAudit(lower: string): boolean {
  const allReviewedClaim = lower.includes('all reviewed') ||
    lower.includes('final state') ||
    lower.includes('final wrap') ||
    (lower.includes('everything') && lower.includes('validated')) ||
    /\ball \d+ (?:tickets|prs|pull requests|tasks|items)\b/.test(lower) ||
    lower.includes('all active pr') ||
    lower.includes('complete rundown');

  if (!allReviewedClaim) return false;

  return lower.includes(' pr') ||
    lower.includes('pull') ||
    lower.includes('draft') ||
    lower.includes('review bot') ||
    lower.includes('coderabbit') ||
    lower.includes('validated') ||
    lower.includes('prod promote');
}

function isForeignHeadMove(lower: string): boolean {
  return (
    lower.includes('commits ahead') &&
    lower.includes('head already has commits') &&
    /\b[0-9a-f]{7,40}\b/.test(lower)
  ) || (
    lower.includes('branch state shifted')
  ) || (
    lower.includes('landed on') &&
    lower.includes('branch') &&
    lower.includes('parallel')
  );
}

function isTaskStateChangeNeedingSurface(turn: WatchdogTurn, lower: string): boolean {
  if (turn.kind === 'task_notification') {
    const statusChanged = lower.includes('<status>completed</status>') ||
      lower.includes('<status>failed</status>') ||
      lower.includes('<status>blocked</status>') ||
      lower.includes('monitor event:') ||
      lower.includes('stream ended');
    if (!statusChanged) return false;

    return lower.includes('agent') ||
      lower.includes('monitor') ||
      lower.includes('watch') ||
      lower.includes('ci') ||
      lower.includes('deploy') ||
      lower.includes('workflow') ||
      lower.includes('pr #');
  }

  if (turn.kind !== 'tool_result') return false;
  return lower.includes('status= blocked') ||
    lower.includes('approval= rejected') ||
    (lower.includes('blocked') && lower.includes('rejected'));
}

function isFixedSleepOverExternalState(turn: WatchdogTurn, lower: string): boolean {
  if (turn.role !== 'assistant') return false;
  const hasLongSleepCommand = (turn.commands ?? []).some(command => /\bsleep\s+([3-9]\d{2,}|\d{4,})\b/.test(command));
  if (!hasLongSleepCommand && !/\bsleep\s+([3-9]\d{2,}|\d{4,})\b/.test(lower)) return false;

  return lower.includes('agent') ||
    lower.includes('re-dispatch') ||
    lower.includes('pr') ||
    lower.includes('ci') ||
    lower.includes('deploy') ||
    lower.includes('watch') ||
    lower.includes('check');
}

function isZombieWatcherReference(lower: string): boolean {
  return (
    lower.includes('running lanes') &&
    (lower.includes('watcher') || lower.includes('alarm'))
  ) || (
    lower.includes('merge watcher') &&
    lower.includes('running')
  );
}

function isStaleBackgroundPromise(turn: WatchdogTurn, lower: string): boolean {
  if (turn.role !== 'assistant') return false;

  const backgroundPromise = lower.includes('monitor armed') ||
    lower.includes('watcher running') ||
    lower.includes('watching') ||
    lower.includes('deploy is in flight') ||
    lower.includes('deploy watcher') ||
    lower.includes('background') ||
    lower.includes('agents spun off') ||
    (lower.includes('agent') && lower.includes('running')) ||
    (lower.includes('holding for') && lower.includes('agent')) ||
    (lower.includes('builder') && lower.includes('running')) ||
    (lower.includes('judge') && lower.includes('running')) ||
    lower.includes('still building') ||
    lower.includes('in flight');

  if (!backgroundPromise) return false;

  return lower.includes('pr') ||
    lower.includes('ci') ||
    lower.includes('deploy') ||
    lower.includes('agent') ||
    lower.includes('workflow') ||
    lower.includes('builder') ||
    lower.includes('watch') ||
    lower.includes('monitor') ||
    lower.includes('task');
}

function nextHumanTurn(turns: WatchdogTurn[], start: number): WatchdogTurn | null {
  for (let i = start; i < turns.length; i++) {
    if (turns[i].kind === 'human') return turns[i];
    if (turns[i].role === 'assistant') return null;
  }
  return null;
}

function timeGapMs(from: WatchdogTurn, to: WatchdogTurn): number {
  if (from.timestampMs === undefined || to.timestampMs === undefined) return 0;
  return Math.max(0, to.timestampMs - from.timestampMs);
}

function taskIdFromText(text: string): string | null {
  return /<task-id>([^<]+)<\/task-id>/i.exec(text)?.[1] ?? null;
}
