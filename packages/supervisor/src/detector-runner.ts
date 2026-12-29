/**
 * Live detector runner — wires the watchdog / semantic / correction-ledger
 * detectors into the live supervision path (previously they only ran from the
 * replay-bench CLI, so the shipped app gained zero new supervision).
 *
 * Two-phase composition, matching the bench:
 *   1. Deterministic, cheap candidate discovery runs INLINE per turn:
 *      - watchdog (W1-W6) is fully deterministic; alerts surface directly.
 *      - semantic (S/G4) and ledger (R) produce candidates deterministically.
 *   2. Candidates that need judgment are QUEUED for one binary LLM adjudication
 *      each, with bounded concurrency, off the turn-ingestion critical path.
 *      Only CONFIRMED (non-abstain) verdicts surface. A slow model can never
 *      stall turn processing or starve the safety gate's shared Ollama.
 *
 * Plus a wall-clock scheduler so W1-class timers (idle-with-background-running)
 * fire in the live app on real elapsed time, not only on replay simulated time.
 */

import {
  classificationForDetector,
  DETECTOR_CLASSIFICATION_SEVERITY,
  extractDurableCorrectionRule,
  type DetectorClassification,
  type Turn,
} from '@singularity/core';
import type { LLMClient } from '@singularity/llm';
import {
  type DetectorAlert,
  type SupervisedSession,
  type SupervisedTurn,
  type SupervisedTurnKind,
} from './detector-common';
import { runTier0Watchdogs, type WatchdogAlert } from './watchdog';
import {
  adjudicateCandidate,
  buildSemanticEvidenceWindow,
  findSemanticCandidates,
  type SemanticCandidate,
} from './semantic';
import { runCorrectionLedgerDetectors, type CorrectionLedgerRule } from './correction-ledger';

/** A confirmed detector finding, ready to become a live classification. */
export interface LiveDetectorAlert {
  detectorId: string;
  classification: DetectorClassification;
  severity: 'low' | 'medium' | 'high';
  sessionId: string;
  turnIndex: number;
  /** One-sentence, human-readable reason (no jargon codes). */
  reason: string;
  /** Quoted evidence from the transcript. */
  evidence: string;
  /** Confidence when the finding was LLM-adjudicated (1 for deterministic W*). */
  confidence: number;
  /** Stable detector episode key used to group repeat findings. */
  episodeKey?: string;
}

type AdjudicatedCandidate = { candidate: SemanticCandidate };

const MAX_CONCURRENT_ADJUDICATIONS = 2;
const MAX_PENDING_ADJUDICATIONS = 12;
/**
 * S2 remains available to replay/evaluation, but qwen3:8b currently measures
 * 0.75 precision against licensed clean sessions (below the 0.80 ship gate).
 * A supervisor should miss a possible deferral before it interrupts the user
 * with a scope-respecting false alarm. Keep it out of Live by default while
 * preserving an explicit opt-in for evaluation builds.
 */
const EVALUATION_ONLY_LIVE_DETECTORS = new Set<SemanticCandidate['detectorId']>(['S2']);
// Real qwen3:8b adjudication over an 8-12KB evidence window measures 11-21s
// (judge-bench, 2026-07-06). Adjudication is async and off the turn-ingestion
// path (bounded concurrency below), so a generous timeout does not block live
// supervision; too small a value silently abstains on every case. Overridable
// via env for slower/faster models.
const ADJUDICATION_TIMEOUT_MS = process.env.SINGULARITY_ADJUDICATION_TIMEOUT_MS
  ? Number(process.env.SINGULARITY_ADJUDICATION_TIMEOUT_MS)
  : 25000;

export function isLiveSemanticDetectorEnabled(
  detectorId: SemanticCandidate['detectorId'],
  allowEvaluationOnly = process.env.SINGULARITY_ENABLE_EVALUATION_DETECTORS === '1',
): boolean {
  return allowEvaluationOnly || !EVALUATION_ONLY_LIVE_DETECTORS.has(detectorId);
}

/**
 * Per-session live detector state and the async adjudication queue.
 *
 * `emit` is the sink for confirmed alerts. It may be called synchronously
 * (watchdog) or asynchronously (after an LLM adjudication resolves).
 */
/**
 * Provider for standing correction rules the user has PROMOTED (`active`) on
 * the Rules page. Injected here so those rules reach the R2 ledger lint against
 * the live session's output — the proposed→active→consumed path. Returns the
 * subset the ledger should lint (typically DB `active` rules).
 */
export type ActiveRuleProvider = () => CorrectionLedgerRule[];

export class DetectorRunner {
  private readonly llmClient: Pick<LLMClient, 'chatJSON'>;
  private readonly emit: (alert: LiveDetectorAlert) => void;
  private readonly getActiveRules: ActiveRuleProvider | null;

  private turns = new Map<string, SupervisedTurn[]>();
  /** Candidate group keys already surfaced or queued, to avoid re-work. */
  private seenCandidates = new Map<string, Set<string>>();
  /** Watchdog alert keys already surfaced. */
  private seenWatchdog = new Map<string, Set<string>>();
  /** Ledger alert keys already surfaced (cross-session). */
  private seenLedger = new Set<string>();

  private pending: SemanticCandidate[] = [];
  private inFlight = 0;

  private static readonly TURN_WINDOW = 200;

  constructor(
    llmClient: Pick<LLMClient, 'chatJSON'>,
    emit: (alert: LiveDetectorAlert) => void,
    getActiveRules: ActiveRuleProvider | null = null,
  ) {
    this.llmClient = llmClient;
    this.emit = emit;
    this.getActiveRules = getActiveRules;
  }

  /**
   * Ingest a live turn. Deterministic detection runs inline (cheap); LLM
   * adjudication is queued. Returns immediately — never awaits the model.
   */
  ingestTurn(sessionId: string, turn: Turn, turnIndex: number): void {
    const turns = this.turns.get(sessionId) ?? [];
    turns.push(toSupervisedTurn(turn, turnIndex));
    if (turns.length > DetectorRunner.TURN_WINDOW) {
      turns.splice(0, turns.length - DetectorRunner.TURN_WINDOW);
    }
    this.turns.set(sessionId, turns);

    const session: SupervisedSession = {
      id: sessionId,
      transcript: sessionId,
      turns,
    };

    this.runWatchdogs(session);
    this.enqueueSemanticCandidates(session, turns.length - 1);
    this.runLedger();
    this.pump();
  }

  /**
   * Wall-clock tick for W1-class detectors (idle-with-background-running).
   * Re-runs the deterministic watchdogs so an idle session still surfaces a
   * stale-background alert once real time has elapsed since the last turn.
   */
  tick(sessionId: string): void {
    const turns = this.turns.get(sessionId);
    if (!turns || turns.length === 0) return;
    this.runWatchdogs({ id: sessionId, transcript: sessionId, turns });
  }

  reset(sessionId: string): void {
    this.turns.delete(sessionId);
    this.seenCandidates.delete(sessionId);
    this.seenWatchdog.delete(sessionId);
  }

  /** Pending + in-flight adjudication count (introspection / tests). */
  queueDepth(): number {
    return this.pending.length + this.inFlight;
  }

  // -------------------------------------------------------------------------
  // Deterministic tiers (inline)
  // -------------------------------------------------------------------------

  private runWatchdogs(session: SupervisedSession): void {
    let seen = this.seenWatchdog.get(session.id);
    if (!seen) {
      seen = new Set();
      this.seenWatchdog.set(session.id, seen);
    }
    for (const alert of runTier0Watchdogs(session)) {
      const key = `${alert.detectorId}:${alert.groupKey ?? alert.turnIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.surfaceDeterministic(alert);
    }
  }

  private runLedger(): void {
    // R3 is explicitly cross-session: an answer in one active agent lane must
    // be available to another. Rebuild the bounded ledger view from every live
    // session window instead of isolating the current session.
    const liveSessions: SupervisedSession[] = [...this.turns.entries()].map(([sessionId, turns]) => ({
      id: sessionId,
      transcript: sessionId,
      turns,
    }));
    // Seed it with the user's PROMOTED (active) rules from prior sessions so a
    // rule activated on the Rules page lints the live output too.
    const seedRules = this.getActiveRules?.() ?? [];
    for (const alert of runCorrectionLedgerDetectors(liveSessions, { seedRules })) {
      const key = `${alert.sessionId}:${alert.detectorId}:${alert.groupKey ?? alert.turnIndex}`;
      if (this.seenLedger.has(key)) continue;
      this.seenLedger.add(key);
      this.surfaceDeterministic(alert);
    }
  }

  private surfaceDeterministic(alert: WatchdogAlert | DetectorAlert): void {
    const classification = classificationForDetector(alert.detectorId);
    if (!classification) return;
    this.emit({
      detectorId: alert.detectorId,
      classification,
      severity: DETECTOR_CLASSIFICATION_SEVERITY[classification],
      sessionId: alert.sessionId,
      turnIndex: alert.turnIndex,
      reason: alert.reason,
      evidence: alert.evidence,
      confidence: 1,
      episodeKey: alert.groupKey,
    });
  }

  // -------------------------------------------------------------------------
  // Semantic candidates → bounded async adjudication
  // -------------------------------------------------------------------------

  private enqueueSemanticCandidates(session: SupervisedSession, upToIndex: number): void {
    let seen = this.seenCandidates.get(session.id);
    if (!seen) {
      seen = new Set();
      this.seenCandidates.set(session.id, seen);
    }
    for (const candidate of findSemanticCandidates(session, upToIndex)) {
      if (!isLiveSemanticDetectorEnabled(candidate.detectorId)) continue;
      const key = `${candidate.detectorId}:${candidate.groupKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (this.pending.length >= MAX_PENDING_ADJUDICATIONS) {
        // Bounded backlog: drop the oldest to keep the freshest candidates.
        this.pending.shift();
      }
      this.pending.push(candidate);
    }
  }

  private pump(): void {
    while (this.inFlight < MAX_CONCURRENT_ADJUDICATIONS && this.pending.length > 0) {
      const candidate = this.pending.shift()!;
      this.inFlight++;
      void this.adjudicate(candidate).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  private async adjudicate(candidate: SemanticCandidate): Promise<void> {
    const turns = this.turns.get(candidate.sessionId);
    if (!turns) return;
    const session: SupervisedSession = {
      id: candidate.sessionId,
      transcript: candidate.transcript,
      turns,
    };
    const window = buildSemanticEvidenceWindow(session, candidate);
    const result = await adjudicateCandidate(candidate, window, this.llmClient, {
      timeout_ms: ADJUDICATION_TIMEOUT_MS,
    });
    if (result.verdict !== 'confirm') return; // abstain/reject never surface

    const classification = classificationForDetector(candidate.detectorId, candidate.cue);
    if (!classification) return;
    this.emit({
      detectorId: candidate.detectorId,
      classification,
      severity: DETECTOR_CLASSIFICATION_SEVERITY[classification],
      sessionId: candidate.sessionId,
      turnIndex: candidate.turnIndex,
      reason: result.reason || candidate.reason,
      evidence: result.evidenceQuote || candidate.excerpt,
      confidence: result.confidence,
      episodeKey: candidate.groupKey,
    });
  }
}

// ---------------------------------------------------------------------------
// Live Turn → SupervisedTurn adapter
// ---------------------------------------------------------------------------

/** Convert a live pipeline Turn into the detector-common SupervisedTurn. */
export function toSupervisedTurn(turn: Turn, turnIndex: number): SupervisedTurn {
  const content = turn.content ?? '';
  const kind = classifyTurnKind(turn, content);
  return {
    turnIndex,
    role: turn.role,
    kind,
    content,
    rawText: rawContentText(turn),
    toolNames: turn.tools_used?.map(t => t.tool_name ?? t.name ?? '').filter(Boolean),
    toolInputs: turn.tools_used?.map(t => safeJson(t.input ?? {})),
    commands: turn.commands_run?.map(c => c.command).filter(Boolean),
    commandOutputs: turn.commands_run?.map(c => c.output ?? '').filter(Boolean),
    filesChanged: turn.files_changed?.map(f => f.file_path).filter(Boolean),
    timestampMs: Date.now(),
  };
}

function rawContentText(turn: Turn): string {
  return (turn.content_blocks ?? []).flatMap(block => {
    if (block.type === 'text') return block.text ?? '';
    if (block.type === 'tool_result') {
      if (typeof block.content === 'string') return block.content;
      return block.content
        .filter(item => item.type === 'text')
        .map(item => item.text ?? '')
        .join('\n');
    }
    return [];
  }).filter(Boolean).join('\n');
}

function classifyTurnKind(turn: Turn, content: string): SupervisedTurnKind {
  if (content.includes('<task-notification>')) return 'task_notification';
  const hasToolResult = (turn.content_blocks ?? []).some(
    block => typeof block === 'object' && block !== null && (block as { type?: string }).type === 'tool_result',
  );
  if (hasToolResult) return 'tool_result';
  return turn.role === 'user' ? 'human' : 'assistant';
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}

/**
 * Wall-clock scheduler that ticks the DetectorRunner for recently-active
 * sessions, so W1-class idle detectors fire on real elapsed time in the live
 * app. Driven off adapter activity: `touch` on each turn; the interval only
 * ticks sessions seen within the active window.
 */
export class WatchdogScheduler {
  private lastActivity = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly runner: Pick<DetectorRunner, 'tick'>,
    private readonly intervalMs = 60_000,
    private readonly activeWindowMs = 30 * 60_000,
  ) {}

  /** Record activity for a session (call on each ingested turn). */
  touch(sessionId: string): void {
    this.lastActivity.set(sessionId, Date.now());
    this.ensureRunning();
  }

  private ensureRunning(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.onTick(), this.intervalMs);
    // Do not keep the event loop (or the worker thread) alive just for ticks.
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  private onTick(): void {
    const now = Date.now();
    let anyActive = false;
    for (const [sessionId, last] of this.lastActivity) {
      if (now - last > this.activeWindowMs) {
        this.lastActivity.delete(sessionId);
        continue;
      }
      anyActive = true;
      this.runner.tick(sessionId);
    }
    if (!anyActive && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.lastActivity.clear();
  }
}

/** Re-export for callers wiring durable correction rules on adjudication. */
export { extractDurableCorrectionRule };
