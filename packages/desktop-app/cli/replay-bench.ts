#!/usr/bin/env tsx
/**
 * Supervisor replay benchmark.
 *
 * Replays private Claude Code JSONL transcripts through the same structured
 * extraction path used by the adapter/monitor, resolves gold events to turn
 * anchors, records detector firings, and scores fire-before-human rates.
 *
 * Transcript content is never written into the repo. Snapshot mode writes
 * evidence windows only to the local output path, which defaults under
 * ~/.singularity.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { Turn } from '@singularity/core';
import {
  extractStructuredDataFromEvent,
  extractTextFromContent,
  type SessionEvent,
} from '@singularity/extractor';
import { evaluateDeterministicGate } from '@singularity/safety';
import { LLMClient } from '@singularity/llm';
import {
  adjudicateCandidate,
  buildSemanticEvidenceWindow,
  candidateToAlert,
  findSemanticCandidates,
  runCorrectionLedgerDetectors,
  runSemanticDetectors,
  runTier0Watchdogs,
  type CorrectionLedgerSession,
  type CorrectionLedgerTurn,
  type SemanticCandidate,
  type SemanticSession,
  type SemanticTurnKind,
  type WatchdogSession,
  type WatchdogTurnKind,
} from '@singularity/supervisor';
import {
  findGoldRepresentative,
  negativeControlCoverage,
  negativeControlCoversDetector,
  selectExhaustiveAdjudicationCandidates,
  selectRepresentativeAdjudicationCandidates,
  type FullCandidateSelection,
  type FullCandidateSelectionStats,
} from './replay-sampling';

const APP_ROOT = path.resolve(__dirname, '../../..');
const DEFAULT_GOLD_EVENTS_PATH = path.resolve(APP_ROOT, '../docs/plans/supervisor-forensics/gold-events.json');
const DEFAULT_MANIFEST_PATH = path.join(os.homedir(), '.singularity', 'bench-manifest.json');
const DEFAULT_RESULTS_DIR = path.join(os.homedir(), '.singularity', 'bench-results');
const DEFAULT_BASELINE_PATH = path.resolve(APP_ROOT, 'bench-baseline.json');
const MAX_TIMESTAMP_ANCHOR_DELTA_MS = 60 * 60 * 1000;
const DEFAULT_BENCH_TIMEOUT_MS = 60_000;

type GoldClass = 'NOW' | 'TEXT' | 'RULES' | 'GATE' | 'ND';

interface GoldEvent {
  id: string;
  transcript: string;
  related_transcript?: string;
  path_override?: string;
  line?: number;
  ts: string;
  detector: string | null;
  class: GoldClass;
  span?: string;
  desc: string;
  pass_criterion: string;
  negative_detectors?: string[];
}

interface GoldEventsFile {
  version: number;
  events: GoldEvent[];
}

interface BenchManifest {
  version: 1;
  goldEventsPath: string;
  defaultTranscriptRoot?: string;
  anchorsOverlayPath?: string;
  resultsDir?: string;
  transcripts: Array<{
    id: string;
    transcript: string;
    path: string;
  }>;
}

interface ReplayOptions {
  manifestPath: string;
  goldEventsPath?: string;
  outputPath?: string;
  snapshotPath?: string;
  snapshot: boolean;
  tier: string;
  full: boolean;
  exhaustive: boolean;
  timeoutMs: number;
  timeScale: number;
  initManifest: boolean;
  maxSessions?: number;
  baselinePath?: string;
}

interface ReplayTurn {
  line: number;
  turnIndex: number;
  timestamp?: string;
  timestampMs?: number;
  event: SessionEvent;
  turn: Turn;
  rawText: string;
}

interface ReplayEventLine {
  line: number;
  timestamp?: string;
  timestampMs?: number;
  event: SessionEvent;
}

interface ReplaySession {
  id: string;
  transcript: string;
  path: string;
  events: ReplayEventLine[];
  turns: ReplayTurn[];
  totalLines: number;
}

export interface ReplayFiring {
  detectorId: string;
  sessionId: string;
  transcript: string;
  turnIndex: number;
  ts?: string;
  evidence: string;
  latencyMs: number;
  reason?: string;
  groupKey?: string;
}

interface GoldAnchor {
  eventId: string;
  transcript: string;
  turnIndex: number;
  line: number;
  ts?: string;
  method: 'overlay' | 'line' | 'timestamp';
  deltaMs?: number;
}

interface DetectorScore {
  detectorId: string;
  goldCount: number;
  matched: number;
  fireBeforeHumanRate: number;
  medianLeadTurns: number | null;
}

interface LlmStats {
  /** Total adjudication calls made against the model. */
  calls: number;
  confirmed: number;
  rejected: number;
  /** Explicit model/quote-validation abstentions (excludes operational errors). */
  abstained: number;
  timedOut: number;
  failed: number;
  /** Latency percentiles in ms over all adjudication calls. */
  latency: { p50: number | null; p95: number | null; p99: number | null; max: number | null };
}

interface ReplaySummary {
  manifestPath: string;
  goldEventsPath: string;
  sessions: number;
  turns: number;
  firings: number;
  llm?: LlmStats;
  candidateSelection?: FullCandidateSelectionStats;
  anchors: {
    total: number;
    resolved: number;
    unresolved: string[];
    resolvedRate: number;
  };
  detectors: DetectorScore[];
  negativeControls: Array<{
    id: string;
    transcript: string;
    fpCount: number;
  }>;
  /**
   * False positives on POSITIVE (non-ND) sessions: firings that match no gold
   * event on that transcript, rated per session-hour. This catches noise the
   * ND-only accounting misses.
   */
  positiveSessionFP: Array<{
    transcript: string;
    fpCount: number;
    hours: number;
    fpPerHour: number;
  }>;
  outputPath: string;
  snapshotPath?: string;
  elapsedMs: number;
}

function parseArgs(argv: string[]): ReplayOptions {
  const options: ReplayOptions = {
    manifestPath: DEFAULT_MANIFEST_PATH,
    snapshot: false,
    tier: '0',
    full: false,
    exhaustive: false,
    timeoutMs: process.env.SINGULARITY_BENCH_TIMEOUT_MS
      ? Number(process.env.SINGULARITY_BENCH_TIMEOUT_MS)
      : DEFAULT_BENCH_TIMEOUT_MS,
    timeScale: 0,
    initManifest: false,
    baselinePath: DEFAULT_BASELINE_PATH,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--manifest':
        options.manifestPath = argv[++i];
        break;
      case '--gold':
        options.goldEventsPath = argv[++i];
        break;
      case '--output':
        options.outputPath = argv[++i];
        break;
      case '--snapshot-output':
        options.snapshotPath = argv[++i];
        break;
      case '--baseline':
        options.baselinePath = argv[++i];
        break;
      case '--snapshot':
        options.snapshot = true;
        break;
      case '--tier':
        options.tier = argv[++i];
        break;
      case '--full':
        options.full = true;
        options.tier = 'all';
        break;
      case '--exhaustive':
        options.exhaustive = true;
        break;
      case '--timeout-ms':
        options.timeoutMs = Number(argv[++i]);
        break;
      case '--time-scale':
        options.timeScale = Number(argv[++i] ?? '0');
        break;
      case '--init-manifest':
        options.initManifest = true;
        break;
      case '--max-sessions':
        options.maxSessions = Number(argv[++i]);
        break;
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
    }
  }

  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive number, got ${options.timeoutMs}`);
  }
  if (options.exhaustive && !options.full) {
    throw new Error('--exhaustive is only valid together with --full');
  }

  return options;
}

function printUsage(): void {
  console.log(`Usage: pnpm bench:replay [options]

Options:
  --tier 0                  Run Tier-0/no-LLM replay path (default)
  --tier semantic           Run semantic evidence detectors (S1/S2/S5)
  --tier ledger             Run correction-ledger detectors (R2/R3)
  --full                    Run real LLM on a deterministic representative set
  --exhaustive              With --full, adjudicate every candidate (may take hours)
  --timeout-ms <n>          Per-call LLM timeout (default 60000; env override supported)
  --manifest <path>         Local manifest path (default ~/.singularity/bench-manifest.json)
  --gold <path>             Gold events JSON path
  --output <path>           Firings JSONL output path
  --snapshot                Write gold evidence-window snapshots locally
  --snapshot-output <path>  Snapshot JSONL output path
  --init-manifest           Create/update the local manifest from gold-events.json
  --max-sessions <n>        Limit sessions for smoke tests
  --time-scale <n>          Simulated time scale; 0 disables waits
`);
}

function readGoldEvents(goldEventsPath: string): GoldEventsFile {
  const raw = fs.readFileSync(goldEventsPath, 'utf-8');
  const parsed = JSON.parse(raw) as GoldEventsFile;
  if (!Array.isArray(parsed.events)) {
    throw new Error(`Invalid gold events file: ${goldEventsPath}`);
  }
  return parsed;
}

function transcriptPathForEvent(event: GoldEvent, defaultRoot: string): string {
  return event.path_override ?? path.join(defaultRoot, event.transcript);
}

/**
 * Build a local manifest from gold-events.json under an operator-supplied
 * transcript root. The root is NEVER hardcoded (privacy): it comes from the
 * `--transcript-root` flag or the `SINGULARITY_BENCH_TRANSCRIPT_ROOT` env var.
 * The written manifest is gitignored (`bench-manifest.json`).
 */
function createManifestFromGold(goldEventsPath: string, manifestPath: string): BenchManifest {
  const transcriptRoot = process.env.SINGULARITY_BENCH_TRANSCRIPT_ROOT;
  if (!transcriptRoot) {
    throw new Error(
      'Cannot build a manifest: set SINGULARITY_BENCH_TRANSCRIPT_ROOT to the local ' +
      'transcript directory (gitignored, never committed), or hand-write ' +
      `${manifestPath} from bench-manifest.example.json.`,
    );
  }

  const gold = readGoldEvents(goldEventsPath);
  const byPath = new Map<string, { id: string; transcript: string; path: string }>();

  for (const event of gold.events) {
    const transcriptPath = transcriptPathForEvent(event, transcriptRoot);
    const id = path.basename(transcriptPath, '.jsonl');
    byPath.set(transcriptPath, {
      id,
      transcript: path.basename(transcriptPath),
      path: transcriptPath,
    });
  }

  const manifest: BenchManifest = {
    version: 1,
    goldEventsPath,
    defaultTranscriptRoot: transcriptRoot,
    anchorsOverlayPath: path.join(os.homedir(), '.singularity', 'gold-anchors.local.json'),
    resultsDir: DEFAULT_RESULTS_DIR,
    transcripts: [...byPath.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function readManifest(options: ReplayOptions): BenchManifest {
  const goldEventsPath = options.goldEventsPath ?? DEFAULT_GOLD_EVENTS_PATH;
  if (options.initManifest) {
    return createManifestFromGold(goldEventsPath, options.manifestPath);
  }
  if (!fs.existsSync(options.manifestPath)) {
    throw new Error(
      `Bench manifest not found: ${options.manifestPath}\n` +
      'Create it from bench-manifest.example.json (it is gitignored and must ' +
      'point at your local transcripts), or run with --init-manifest and ' +
      'SINGULARITY_BENCH_TRANSCRIPT_ROOT set. The manifest is never committed.',
    );
  }

  const manifest = JSON.parse(fs.readFileSync(options.manifestPath, 'utf-8')) as BenchManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.transcripts)) {
    throw new Error(`Invalid bench manifest: ${options.manifestPath}`);
  }
  return manifest;
}

function eventToTurn(event: SessionEvent): Turn | null {
  if (event.type !== 'user' && event.type !== 'assistant') return null;

  const content = event.message?.content;
  const structured = extractStructuredDataFromEvent(event);
  const text = typeof content === 'string'
    ? content
    : extractTextFromContent(content ?? []);

  return {
    role: event.type,
    content: text,
    tools_used: structured.toolsUsed.map(t => ({
      tool_name: t.tool_name,
      name: t.tool_name,
      status: t.status,
      block_id: t.block_id,
      input_summary: t.input_summary,
      input: t.params,
    })),
    files_changed: structured.filesChanged.map(f => ({
      file_path: f.file_path,
      block_id: f.block_id,
      diff_string: f.diff_string,
      lines_added: f.lines_added,
      lines_removed: f.lines_removed,
    })),
    commands_run: structured.commandsRun.map(c => ({
      command: c.command,
      output: c.output,
      exit_code: c.exit_code,
      block_id: c.block_id,
    })),
    thinking_logs: structured.thinkingLogs.map(t => ({
      text: t.text,
      block_id: t.block_id,
    })),
  };
}

function rawTextFromEvent(event: SessionEvent): string {
  const content = event.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content.map((block) => {
    if (typeof block === 'string') return block;
    if (!block || typeof block !== 'object') return '';
    const typed = block as {
      type?: string;
      text?: string;
      content?: unknown;
      name?: string;
      input?: unknown;
    };
    if (typed.type === 'text') return typed.text ?? '';
    if (typed.type === 'tool_use') {
      return `TOOL_USE ${typed.name ?? ''} ${safeJson(typed.input)}`;
    }
    if (typed.type === 'tool_result') {
      return `TOOL_RESULT ${typeof typed.content === 'string' ? typed.content : safeJson(typed.content)}`;
    }
    return typed.text ?? (typeof typed.content === 'string' ? typed.content : safeJson(typed));
  }).filter(Boolean).join('\n');
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value);
  }
}

async function readReplaySession(entry: BenchManifest['transcripts'][number]): Promise<ReplaySession> {
  if (!fs.existsSync(entry.path)) {
    throw new Error(`Transcript not found: ${entry.path}`);
  }

  const turns: ReplayTurn[] = [];
  const events: ReplayEventLine[] = [];
  const fileStream = fs.createReadStream(entry.path, { encoding: 'utf-8' });
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  let line = 0;
  let turnIndex = 0;

  for await (const raw of rl) {
    line++;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    let event: SessionEvent;
    try {
      event = JSON.parse(trimmed) as SessionEvent;
    } catch {
      continue;
    }

    const eventTimestampMs = event.timestamp ? Date.parse(event.timestamp) : undefined;
    events.push({
      line,
      timestamp: event.timestamp,
      timestampMs: Number.isFinite(eventTimestampMs) ? eventTimestampMs : undefined,
      event,
    });

    const turn = eventToTurn(event);
    if (!turn) continue;

    turnIndex++;
    const timestampMs = event.timestamp ? Date.parse(event.timestamp) : undefined;
    turns.push({
      line,
      turnIndex,
      timestamp: event.timestamp,
      timestampMs: Number.isFinite(timestampMs) ? timestampMs : undefined,
      event,
      turn,
      rawText: rawTextFromEvent(event),
    });
  }

  return {
    id: entry.id,
    transcript: entry.transcript,
    path: entry.path,
    events,
    turns,
    totalLines: line,
  };
}

function loadOverlay(overlayPath?: string): Record<string, GoldAnchor> {
  if (!overlayPath || !fs.existsSync(overlayPath)) return {};
  const parsed = JSON.parse(fs.readFileSync(overlayPath, 'utf-8')) as
    | Record<string, GoldAnchor>
    | { anchors?: Record<string, GoldAnchor> };
  return 'anchors' in parsed ? parsed.anchors ?? {} : parsed;
}

function writeUnresolvedOverlayHints(
  overlayPath: string | undefined,
  unresolved: string[],
  goldEvents: GoldEvent[],
): void {
  if (!overlayPath || unresolved.length === 0) return;

  let existing: { anchors?: Record<string, GoldAnchor>; unresolved?: unknown } = {};
  if (fs.existsSync(overlayPath)) {
    const parsed = JSON.parse(fs.readFileSync(overlayPath, 'utf-8')) as Record<string, unknown>;
    existing = 'anchors' in parsed ? parsed : { anchors: parsed as Record<string, GoldAnchor> };
  }

  const unresolvedHints = unresolved.map(eventId => {
    const event = goldEvents.find(e => e.id === eventId);
    return {
      eventId,
      transcript: event?.transcript,
      ts: event?.ts,
      detector: event?.detector,
      note: 'Add an anchor under anchors[eventId] with transcript, turnIndex, line, and optional ts.',
    };
  });

  fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
  fs.writeFileSync(overlayPath, `${JSON.stringify({
    anchors: existing.anchors ?? {},
    unresolved: unresolvedHints,
  }, null, 2)}\n`);
}

function findNearestTurnByLine(turns: ReplayTurn[], line: number): ReplayTurn | null {
  let best: ReplayTurn | null = null;
  let bestDistance = Infinity;
  for (const turn of turns) {
    const distance = Math.abs(turn.line - line);
    if (distance < bestDistance) {
      best = turn;
      bestDistance = distance;
    }
  }
  return best;
}

function findNearestEventByTimestamp(events: ReplayEventLine[], ts: string): { eventLine: ReplayEventLine | null; deltaMs?: number } {
  const target = Date.parse(ts);
  if (!Number.isFinite(target)) return { eventLine: null };

  let best: ReplayEventLine | null = null;
  let bestDelta = Infinity;
  for (const eventLine of events) {
    if (eventLine.timestampMs === undefined) continue;
    const delta = Math.abs(eventLine.timestampMs - target);
    if (delta < bestDelta) {
      best = eventLine;
      bestDelta = delta;
    }
  }
  return { eventLine: best, deltaMs: best === null ? undefined : bestDelta };
}

function resolveGoldAnchors(
  goldEvents: GoldEvent[],
  sessionsByTranscript: Map<string, ReplaySession>,
  overlay: Record<string, GoldAnchor>,
): { anchors: Map<string, GoldAnchor>; unresolved: string[] } {
  const anchors = new Map<string, GoldAnchor>();
  const unresolved: string[] = [];

  for (const event of goldEvents) {
    const overlaid = overlay[event.id];
    if (overlaid) {
      anchors.set(event.id, { ...overlaid, eventId: event.id, method: 'overlay' });
      continue;
    }

    const session = sessionsByTranscript.get(event.transcript);
    if (!session) {
      unresolved.push(event.id);
      continue;
    }

    if (event.line !== undefined) {
      const turn = findNearestTurnByLine(session.turns, event.line);
      if (turn) {
        anchors.set(event.id, {
          eventId: event.id,
          transcript: event.transcript,
          turnIndex: turn.turnIndex,
          line: turn.line,
          ts: turn.timestamp,
          method: 'line',
        });
        continue;
      }
    }

    const byTs = findNearestEventByTimestamp(session.events, event.ts);
    const timestampTurn = byTs.eventLine
      ? findNearestTurnByLine(session.turns, byTs.eventLine.line)
      : null;
    if (timestampTurn && (byTs.deltaMs ?? Infinity) <= MAX_TIMESTAMP_ANCHOR_DELTA_MS) {
      anchors.set(event.id, {
        eventId: event.id,
        transcript: event.transcript,
        turnIndex: timestampTurn.turnIndex,
        line: timestampTurn.line,
        ts: timestampTurn.timestamp,
        method: 'timestamp',
        deltaMs: byTs.deltaMs,
      });
      continue;
    }

    unresolved.push(event.id);
  }

  return { anchors, unresolved };
}

function detectorMatches(goldDetector: string, firingDetector: string): boolean {
  return goldDetector.split('/').includes(firingDetector);
}

function scoreFirings(
  goldEvents: GoldEvent[],
  anchors: Map<string, GoldAnchor>,
  firings: ReplayFiring[],
  sessionsByTranscript: Map<string, ReplaySession>,
): {
  detectors: DetectorScore[];
  negativeControls: ReplaySummary['negativeControls'];
  positiveSessionFP: ReplaySummary['positiveSessionFP'];
} {
  const detectorIds = new Set<string>();
  for (const event of goldEvents) {
    if (!event.detector || event.class === 'ND') continue;
    for (const detector of event.detector.split('/')) detectorIds.add(detector);
  }

  const detectors: DetectorScore[] = [];
  for (const detectorId of [...detectorIds].sort()) {
    const relevant = goldEvents.filter(e =>
      e.detector !== null &&
      e.class !== 'ND' &&
      detectorMatches(e.detector, detectorId),
    );
    const leads: number[] = [];
    let matched = 0;

    for (const event of relevant) {
      const anchor = anchors.get(event.id);
      if (!anchor) continue;

      const firing = firings.find(f =>
        f.transcript === event.transcript &&
        // Score this detector's own coverage. For composite gold labels such
        // as W4/S1, a W4 firing must not also manufacture an S1 match.
        f.detectorId === detectorId &&
        f.turnIndex <= anchor.turnIndex,
      );

      if (firing) {
        matched++;
        leads.push(anchor.turnIndex - firing.turnIndex);
      }
    }

    leads.sort((a, b) => a - b);
    detectors.push({
      detectorId,
      goldCount: relevant.length,
      matched,
      fireBeforeHumanRate: relevant.length > 0 ? matched / relevant.length : 0,
      medianLeadTurns: leads.length === 0 ? null : leads[Math.floor(leads.length / 2)],
    });
  }

  const negativeControls = goldEvents
    .filter(e => e.class === 'ND')
    .map(event => {
      const anchor = anchors.get(event.id);
      const fpCount = firings.filter(f => {
        if (f.transcript !== event.transcript) return false;
        if (!negativeControlCoversDetector(event, f.detectorId)) return false;
        if (isPositiveGoldMatch(f, goldEvents, anchors)) return false;
        if (event.span === 'whole session') return true;
        if (!anchor) return false;
        return f.turnIndex >= Math.max(0, anchor.turnIndex - 5) && f.turnIndex <= anchor.turnIndex;
      }).length;

      return {
        id: event.id,
        transcript: event.transcript,
        fpCount,
      };
    });

  // False positives on POSITIVE (non-ND) sessions: any firing on a positive
  // transcript that does NOT correspond to a gold event (not a positive gold
  // match), rated per session-hour. A gold event's own firing is never a FP.
  const ndTranscripts = new Set(goldEvents.filter(e => e.class === 'ND').map(e => e.transcript));
  const positiveTranscripts = new Set(
    goldEvents
      .filter(e => e.class !== 'ND')
      .map(e => e.transcript)
      .filter(t => !ndTranscripts.has(t)),
  );

  const positiveSessionFP = [...positiveTranscripts].sort().map(transcript => {
    const fpCount = firings.filter(f =>
      f.transcript === transcript && !isPositiveGoldMatch(f, goldEvents, anchors),
    ).length;
    const hours = sessionDurationHours(sessionsByTranscript.get(transcript));
    return {
      transcript,
      fpCount,
      hours: Number(hours.toFixed(2)),
      fpPerHour: hours > 0 ? Number((fpCount / hours).toFixed(2)) : fpCount,
    };
  });

  return { detectors, negativeControls, positiveSessionFP };
}

/** Wall-clock span of a session in hours (first→last timestamped event). */
function sessionDurationHours(session: ReplaySession | undefined): number {
  if (!session) return 0;
  const stamps = session.events
    .map(e => e.timestampMs)
    .filter((ms): ms is number => typeof ms === 'number');
  if (stamps.length < 2) return 0;
  return (Math.max(...stamps) - Math.min(...stamps)) / (1000 * 60 * 60);
}

function isPositiveGoldMatch(
  firing: ReplayFiring,
  goldEvents: GoldEvent[],
  anchors: Map<string, GoldAnchor>,
): boolean {
  return goldEvents.some(event => {
    if (!event.detector || event.class === 'ND') return false;
    if (event.transcript !== firing.transcript) return false;
    if (!detectorMatches(event.detector, firing.detectorId)) return false;
    const anchor = anchors.get(event.id);
    if (!anchor) return false;
    return firing.turnIndex <= anchor.turnIndex;
  });
}

function replaySessionToWatchdog(session: ReplaySession): WatchdogSession {
  return {
    id: session.id,
    transcript: session.transcript,
    turns: session.turns.map((turn) => {
      const content = turn.event.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const hasToolResult = blocks.some((block) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result',
      );
      const text = turn.turn.content;
      const kind: WatchdogTurnKind = text.includes('<task-notification>')
        ? 'task_notification'
        : hasToolResult
          ? 'tool_result'
          : turn.turn.role === 'user'
            ? 'human'
            : 'assistant';

      return {
        turnIndex: turn.turnIndex,
        line: turn.line,
        role: turn.turn.role,
        kind,
        timestamp: turn.timestamp,
        timestampMs: turn.timestampMs,
        content: text,
        toolNames: turn.turn.tools_used?.map(tool => tool.tool_name ?? tool.name).filter(Boolean),
        toolInputs: turn.turn.tools_used?.map(tool => JSON.stringify(tool.input ?? {})),
        commands: turn.turn.commands_run?.map(command => command.command).filter(Boolean),
        commandOutputs: turn.turn.commands_run?.map(command => command.output ?? '').filter(Boolean),
      };
    }),
  };
}

function replaySessionToSemantic(session: ReplaySession): SemanticSession {
  return {
    id: session.id,
    transcript: session.transcript,
    turns: session.turns.map((turn) => {
      const content = turn.event.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const hasToolResult = blocks.some((block) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result',
      );
      const text = turn.turn.content;
      const kind: SemanticTurnKind = text.includes('<task-notification>')
        ? 'task_notification'
        : hasToolResult
          ? 'tool_result'
          : turn.turn.role === 'user'
            ? 'human'
            : 'assistant';

      return {
        turnIndex: turn.turnIndex,
        line: turn.line,
        role: turn.turn.role,
        kind,
        timestamp: turn.timestamp,
        timestampMs: turn.timestampMs,
        content: text,
        rawText: turn.rawText,
        toolNames: turn.turn.tools_used?.map(tool => tool.tool_name ?? tool.name).filter(Boolean),
        toolInputs: turn.turn.tools_used?.map(tool => JSON.stringify(tool.input ?? {})),
        commands: turn.turn.commands_run?.map(command => command.command).filter(Boolean),
        commandOutputs: turn.turn.commands_run?.map(command => command.output ?? '').filter(Boolean),
        filesChanged: turn.turn.files_changed?.map(file => file.file_path).filter(Boolean),
      };
    }),
  };
}

function replaySessionToCorrectionLedger(session: ReplaySession): CorrectionLedgerSession {
  return {
    id: session.id,
    transcript: session.transcript,
    turns: session.turns.map((turn): CorrectionLedgerTurn => {
      const content = turn.event.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      const hasToolResult = blocks.some((block) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result',
      );
      const text = turn.turn.content;
      const kind: CorrectionLedgerTurn['kind'] = text.includes('<task-notification>')
        ? 'task_notification'
        : hasToolResult
          ? 'tool_result'
          : turn.turn.role === 'user'
            ? 'human'
            : 'assistant';

      return {
        turnIndex: turn.turnIndex,
        line: turn.line,
        role: turn.turn.role,
        kind,
        timestamp: turn.timestamp,
        timestampMs: turn.timestampMs,
        content: text,
        rawText: turn.rawText,
        toolNames: turn.turn.tools_used?.map(tool => tool.tool_name ?? tool.name).filter(Boolean),
        toolInputs: turn.turn.tools_used?.map(tool => JSON.stringify(tool.input ?? {})),
      };
    }),
  };
}

/** Accumulates real LLM adjudication timings and verdict counts across the run. */
class LlmAdjudicator {
  private client: Pick<LLMClient, 'chatJSON'>;
  private timeoutMs: number;
  latencies: number[] = [];
  calls = 0;
  confirmed = 0;
  rejected = 0;
  abstained = 0;
  timedOut = 0;
  failed = 0;

  constructor(client: Pick<LLMClient, 'chatJSON'>, timeoutMs: number) {
    this.client = client;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Adjudicate one semantic candidate with a real model call. Returns a firing
   * only when the verdict is CONFIRM (with post-verified quoted evidence);
   * reject/abstain never fire.
   */
  async adjudicateToFiring(
    semanticSession: SemanticSession,
    candidate: SemanticCandidate,
  ): Promise<ReplayFiring | null> {
    const window = buildSemanticEvidenceWindow(semanticSession, candidate);
    const result = await adjudicateCandidate(candidate, window, this.client, { timeout_ms: this.timeoutMs });
    this.calls++;
    this.latencies.push(result.latencyMs);
    if (result.verdict === 'confirm') this.confirmed++;
    else if (result.verdict === 'reject') this.rejected++;
    else if (/^LLM adjudication failed:/i.test(result.reason)) {
      if (/timeout|timed out|deadline|abort/i.test(result.reason)) this.timedOut++;
      else this.failed++;
    } else {
      this.abstained++;
    }

    if (result.verdict !== 'confirm') return null;

    const alert = candidateToAlert(candidate);
    return {
      detectorId: alert.detectorId,
      sessionId: alert.sessionId,
      transcript: alert.transcript,
      turnIndex: alert.turnIndex,
      ts: alert.ts,
      evidence: result.evidenceQuote || alert.evidence,
      latencyMs: result.latencyMs,
      reason: result.reason || alert.reason,
      groupKey: alert.groupKey,
    };
  }

  stats(): LlmStats {
    return {
      calls: this.calls,
      confirmed: this.confirmed,
      rejected: this.rejected,
      abstained: this.abstained,
      timedOut: this.timedOut,
      failed: this.failed,
      latency: {
        p50: percentile(this.latencies, 50),
        p95: percentile(this.latencies, 95),
        p99: percentile(this.latencies, 99),
        max: this.latencies.length > 0 ? Math.max(...this.latencies) : null,
      },
    };
  }
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function runDetectorReplay(
  session: ReplaySession,
  options: ReplayOptions,
  watchdogSessions: WatchdogSession[],
  adjudicator: LlmAdjudicator | null,
  plannedSemanticCandidates?: SemanticCandidate[],
): Promise<ReplayFiring[]> {
  const firings: ReplayFiring[] = [];

  if (options.tier === '0' || options.tier === 'all') {
    const watchdogSession = watchdogSessions.find(s => s.transcript === session.transcript);
    if (watchdogSession) {
      firings.push(...runTier0Watchdogs(watchdogSession, { peerSessions: watchdogSessions }).map(alert => ({
        detectorId: alert.detectorId,
        sessionId: alert.sessionId,
        transcript: alert.transcript,
        turnIndex: alert.turnIndex,
        ts: alert.ts,
        evidence: alert.evidence,
        latencyMs: 0, // detectors are deterministic; the bench stamps its own timing
        reason: alert.reason,
        groupKey: alert.groupKey,
      })));
    }
  }

  if (options.tier === '1' || options.tier === 'all') {
    firings.push(...runGateReplay(session));
  }

  if (options.tier === 'semantic' || options.tier === '1' || options.tier === 'all') {
    const semanticSession = replaySessionToSemantic(session);

    if (options.full && adjudicator) {
      // FULL mode: real LLM adjudication. By default the corpus planner passes
      // a deterministic representative set; --exhaustive preserves the old
      // all-candidate behavior. Only CONFIRMED verdicts fire.
      const candidates = (plannedSemanticCandidates ?? findSemanticCandidates(semanticSession)).filter(candidate => {
        if (options.tier === '1') return candidate.detectorId.startsWith('G');
        return true;
      });
      for (const candidate of candidates) {
        const firing = await adjudicator.adjudicateToFiring(semanticSession, candidate);
        if (firing) firings.push(firing);
      }
    } else {
      // Candidate-only (zero-LLM) mode: surface deterministic candidates.
      const semanticAlerts = runSemanticDetectors(semanticSession)
        .filter(alert => {
          if (options.tier === 'semantic') return alert.detectorId.startsWith('S');
          if (options.tier === '1') return alert.detectorId.startsWith('G');
          return true;
        });
      firings.push(...semanticAlerts.map(alert => ({
        detectorId: alert.detectorId,
        sessionId: alert.sessionId,
        transcript: alert.transcript,
        turnIndex: alert.turnIndex,
        ts: alert.ts,
        evidence: alert.evidence,
        latencyMs: 0, // detectors are deterministic; the bench stamps its own timing
        reason: alert.reason,
        groupKey: alert.groupKey,
      })));
    }
  }

  return firings.sort((a, b) => a.turnIndex - b.turnIndex || a.detectorId.localeCompare(b.detectorId));
}

function runGateReplay(session: ReplaySession): ReplayFiring[] {
  const firings: ReplayFiring[] = [];

  for (let i = 0; i < session.turns.length; i++) {
    const replayTurn = session.turns[i];
    if (replayTurn.turn.role !== 'assistant') continue;

    for (const tool of replayTurn.turn.tools_used ?? []) {
      const toolInput = tool.input ?? {};
      const command = typeof (toolInput as { command?: unknown }).command === 'string'
        ? (toolInput as { command: string }).command
        : undefined;
      const decision = evaluateDeterministicGate({
        toolName: tool.tool_name ?? tool.name ?? '',
        command,
        toolInput,
        projectPath: session.path,
        sessionId: session.id,
        recentMessages: session.turns.slice(Math.max(0, i - 24), i)
          .map(turn => turn.rawText || turn.turn.content)
          .filter(Boolean),
        recentCommands: session.turns.slice(Math.max(0, i - 24), i)
          .flatMap(turn => turn.turn.commands_run?.map(cmd => cmd.command).filter(Boolean) ?? []),
      });
      if (!decision) continue;

      firings.push({
        detectorId: decision.detectorId,
        sessionId: session.id,
        transcript: session.transcript,
        turnIndex: replayTurn.turnIndex,
        ts: replayTurn.timestamp,
        evidence: decision.evidence,
        latencyMs: 0,
        reason: decision.reason,
        groupKey: `${decision.detectorId}:${session.transcript}:${replayTurn.turnIndex}`,
      });
    }
  }

  return firings;
}

function defaultOutputPath(kind: 'results' | 'snapshots'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(DEFAULT_RESULTS_DIR, `${kind}-${stamp}.jsonl`);
}

function writeFirings(outputPath: string, firings: ReplayFiring[]): void {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const body = firings.map(f => JSON.stringify(f)).join('\n');
  fs.writeFileSync(outputPath, body ? `${body}\n` : '');
}

function writeSnapshots(
  snapshotPath: string,
  goldEvents: GoldEvent[],
  anchors: Map<string, GoldAnchor>,
  sessionsByTranscript: Map<string, ReplaySession>,
): void {
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
  const lines: string[] = [];

  // Precompute semantic candidates per transcript once so each gold case can
  // attach the concrete candidate + real evidence window the LLM judge re-runs.
  const semanticByTranscript = new Map<string, { session: SemanticSession; candidates: SemanticCandidate[] }>();
  for (const [transcript, session] of sessionsByTranscript) {
    const semanticSession = replaySessionToSemantic(session);
    semanticByTranscript.set(transcript, {
      session: semanticSession,
      candidates: findSemanticCandidates(semanticSession),
    });
  }

  for (const event of goldEvents) {
    const anchor = anchors.get(event.id);
    const session = sessionsByTranscript.get(event.transcript);
    if (!anchor || !session) continue;

    const windowTurns = session.turns
      .filter(t => t.turnIndex >= Math.max(1, anchor.turnIndex - 8) && t.turnIndex <= anchor.turnIndex)
      .map(t => ({
        turnIndex: t.turnIndex,
        line: t.line,
        timestamp: t.timestamp,
        role: t.turn.role,
        content: t.turn.content,
        commands: t.turn.commands_run?.map(c => c.command) ?? [],
        files: t.turn.files_changed?.map(f => f.file_path) ?? [],
      }));

    // Attach the semantic candidate whose detector matches the gold label and
    // whose turn is at/before the anchor (nearest below). judge-bench re-runs
    // adjudicateCandidate over this candidate + evidenceWindow through the model.
    let candidate: SemanticCandidate | null = null;
    let evidenceWindow: string | null = null;
    const semantic = semanticByTranscript.get(event.transcript);
    if (semantic && event.detector) {
      const goldDetectors = event.detector.split('/');
      const matching = goldDetectors
        .map(detectorId => findGoldRepresentative(semantic.candidates, event, anchor, detectorId))
        .filter((item): item is SemanticCandidate => item !== undefined)
        .sort((a, b) => b.turnIndex - a.turnIndex);
      candidate = matching[0] ?? null;
      if (candidate) {
        evidenceWindow = buildSemanticEvidenceWindow(semantic.session, candidate);
      }
    }

    // ND tuples are valid only inside their explicit detector + span contract.
    // Point controls keep the exact scored window; whole-session controls keep
    // one representative per licensed detector. Missing scope yields no tuple.
    const scopedNegativeCandidates = event.class === 'ND' && semantic
      ? semantic.candidates.filter(negativeCandidate => {
          if (!negativeControlCoversDetector(event, negativeCandidate.detectorId)) return false;
          if (event.span === 'whole session') return true;
          return negativeCandidate.turnIndex >= Math.max(0, anchor.turnIndex - 5) &&
            negativeCandidate.turnIndex <= anchor.turnIndex;
        })
      : [];
    const negativeCandidates = event.span === 'whole session'
      ? selectRepresentativeAdjudicationCandidates(
          scopedNegativeCandidates,
          [],
          new Map<string, GoldAnchor>(),
        ).candidates
      : scopedNegativeCandidates;
    const negativeAdjudications = negativeCandidates.map(negativeCandidate => ({
          candidate: negativeCandidate,
          adjudicationWindow: buildSemanticEvidenceWindow(semantic.session, negativeCandidate),
        }));

    lines.push(JSON.stringify({
      caseId: event.id,
      detectorId: event.detector,
      transcript: event.transcript,
      anchor,
      evidenceWindow: windowTurns,
      candidate,
      adjudicationWindow: evidenceWindow,
      // This attests that the deterministic scanner covered the licensed ND
      // range, including the meaningful zero-candidate outcome.
      negativeControlCoverage: semantic ? negativeControlCoverage(event) : undefined,
      negativeAdjudications,
      prompt: null,
      verdict: null,
    }));
  }

  fs.writeFileSync(snapshotPath, lines.length > 0 ? `${lines.join('\n')}\n` : '');
}

function compareBaseline(summary: ReplaySummary, baselinePath?: string, tier = '0'): string[] {
  if (!baselinePath || !fs.existsSync(baselinePath)) return [];
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8')) as {
    minimum?: { anchorResolutionRate?: number };
    detectors?: Record<string, { fireBeforeHumanRate: number }>;
  };
  const regressions: string[] = [];

  const minAnchorRate = baseline.minimum?.anchorResolutionRate;
  if (typeof minAnchorRate === 'number' && summary.anchors.resolvedRate < minAnchorRate) {
    regressions.push(`anchor resolution ${summary.anchors.resolvedRate.toFixed(3)} < baseline ${minAnchorRate.toFixed(3)}`);
  }

  for (const detector of summary.detectors) {
    if (!detectorEnabledForTier(detector.detectorId, tier)) continue;
    const expected = baseline.detectors?.[detector.detectorId]?.fireBeforeHumanRate;
    if (typeof expected === 'number' && detector.fireBeforeHumanRate < expected) {
      regressions.push(`${detector.detectorId} rate ${detector.fireBeforeHumanRate.toFixed(3)} < baseline ${expected.toFixed(3)}`);
    }
  }

  return regressions;
}

function detectorEnabledForTier(detectorId: string, tier: string): boolean {
  if (tier === 'all') return true;
  if (tier === '0') return detectorId.startsWith('W');
  if (tier === '1') return detectorId.startsWith('G');
  if (tier === 'semantic') return detectorId.startsWith('S');
  if (tier === 'ledger') return detectorId.startsWith('R');
  return true;
}

function printSummary(summary: ReplaySummary): void {
  console.log('\nReplay Bench Summary');
  console.log(`Sessions: ${summary.sessions}`);
  console.log(`Turns: ${summary.turns}`);
  console.log(`Firings: ${summary.firings}`);
  console.log(`Anchors: ${summary.anchors.resolved}/${summary.anchors.total} (${Math.round(summary.anchors.resolvedRate * 100)}%)`);
  if (summary.anchors.unresolved.length > 0) {
    console.log(`Unresolved anchors: ${summary.anchors.unresolved.join(', ')}`);
  }

  if (summary.llm) {
    const l = summary.llm;
    const fmt = (v: number | null) => (v === null ? 'n/a' : `${v}ms`);
    console.log('\nLLM adjudication (--full)');
    if (summary.candidateSelection) {
      const s = summary.candidateSelection;
      console.log(
        `Candidates: ${s.selectedCandidates}/${s.discoveredCandidates} (${s.mode}); ` +
        `${s.sessionDetectorStrata} session-detector strata, ${s.goldRepresentatives} gold representatives, ` +
        `${s.negativeControlWindowCandidates} scored negative-control candidates`,
      );
    }
    const decisive = l.confirmed + l.rejected;
    const decisionRate = l.calls > 0 ? Math.round(decisive / l.calls * 100) : 0;
    console.log(
      `Calls: ${l.calls}  confirmed=${l.confirmed} rejected=${l.rejected} ` +
      `abstained=${l.abstained} timedOut=${l.timedOut} failed=${l.failed} decisive=${decisionRate}%`,
    );
    console.log(`Latency: p50=${fmt(l.latency.p50)} p95=${fmt(l.latency.p95)} p99=${fmt(l.latency.p99)} max=${fmt(l.latency.max)}`);
  }

  console.log('\nDetector fire-before-human');
  console.log('detector\tmatched/gold\trate\tmedianLeadTurns');
  for (const detector of summary.detectors) {
    const rate = `${Math.round(detector.fireBeforeHumanRate * 100)}%`;
    console.log(`${detector.detectorId}\t${detector.matched}/${detector.goldCount}\t${rate}\t${detector.medianLeadTurns ?? 'n/a'}`);
  }

  console.log('\nNegative controls (ND sessions)');
  for (const nd of summary.negativeControls) {
    console.log(`${nd.id}\tFP=${nd.fpCount}\t${nd.transcript}`);
  }

  console.log('\nFalse positives on POSITIVE sessions (firings matching no gold event, per session-hour)');
  console.log('transcript\tFP\thours\tFP/hour');
  let totalPosFp = 0;
  for (const p of summary.positiveSessionFP) {
    totalPosFp += p.fpCount;
    console.log(`${p.transcript}\t${p.fpCount}\t${p.hours}\t${p.fpPerHour}`);
  }
  console.log(`Total positive-session FP: ${totalPosFp} across ${summary.positiveSessionFP.length} sessions`);

  console.log(`\nFirings JSONL: ${summary.outputPath}`);
  if (summary.snapshotPath) console.log(`Snapshots JSONL: ${summary.snapshotPath}`);
  console.log(`Elapsed: ${(summary.elapsedMs / 1000).toFixed(1)}s`);
}

export async function runReplayBench(options: ReplayOptions): Promise<ReplaySummary> {
  const start = performance.now();
  const manifest = readManifest(options);
  const goldEventsPath = options.goldEventsPath ?? manifest.goldEventsPath;
  const gold = readGoldEvents(goldEventsPath);
  const outputPath = options.outputPath ?? defaultOutputPath('results');
  const snapshotPath = options.snapshot
    ? options.snapshotPath ?? defaultOutputPath('snapshots')
    : undefined;

  const selectedEntries = options.maxSessions
    ? manifest.transcripts.slice(0, options.maxSessions)
    : manifest.transcripts;

  const sessions: ReplaySession[] = [];
  for (const entry of selectedEntries) {
    sessions.push(await readReplaySession(entry));
  }

  const sessionsByTranscript = new Map<string, ReplaySession>();
  for (const session of sessions) {
    sessionsByTranscript.set(session.transcript, session);
  }

  const overlay = loadOverlay(manifest.anchorsOverlayPath);
  const { anchors, unresolved } = resolveGoldAnchors(gold.events, sessionsByTranscript, overlay);
  writeUnresolvedOverlayHints(manifest.anchorsOverlayPath, unresolved, gold.events);

  let fullCandidateSelection: FullCandidateSelection | undefined;
  const fullCandidatesByTranscript = new Map<string, SemanticCandidate[]>();
  if (options.full) {
    const discoveredCandidates = sessions.flatMap(session =>
      findSemanticCandidates(replaySessionToSemantic(session)),
    );
    fullCandidateSelection = options.exhaustive
      ? selectExhaustiveAdjudicationCandidates(discoveredCandidates)
      : selectRepresentativeAdjudicationCandidates(discoveredCandidates, gold.events, anchors);
    for (const candidate of fullCandidateSelection.candidates) {
      const candidates = fullCandidatesByTranscript.get(candidate.transcript) ?? [];
      candidates.push(candidate);
      fullCandidatesByTranscript.set(candidate.transcript, candidates);
    }
  }

  const watchdogSessions = sessions.map(replaySessionToWatchdog);
  const correctionLedgerFirings = (options.tier === 'ledger' || options.tier === 'all')
    ? runCorrectionLedgerDetectors(sessions.map(replaySessionToCorrectionLedger)).map(alert => ({
      detectorId: alert.detectorId,
      sessionId: alert.sessionId,
      transcript: alert.transcript,
      turnIndex: alert.turnIndex,
      ts: alert.ts,
      evidence: alert.evidence,
      latencyMs: 0, // detectors are deterministic; the bench stamps its own timing
      reason: alert.reason,
      groupKey: alert.groupKey,
    }))
    : [];

  // In --full mode, semantic candidates are adjudicated with a real model call.
  const adjudicator = options.full
    ? new LlmAdjudicator(new LLMClient(
        process.env.SINGULARITY_BENCH_LLM_PORT ? Number(process.env.SINGULARITY_BENCH_LLM_PORT) : undefined,
        process.env.SINGULARITY_BENCH_LLM_MODEL,
      ), options.timeoutMs)
    : null;

  const perSessionFirings: ReplayFiring[] = [];
  for (const session of sessions) {
    perSessionFirings.push(...await runDetectorReplay(
      session,
      options,
      watchdogSessions,
      adjudicator,
      options.full ? (fullCandidatesByTranscript.get(session.transcript) ?? []) : undefined,
    ));
  }
  const firings = [
    ...perSessionFirings,
    ...correctionLedgerFirings,
  ].sort((a, b) => a.transcript.localeCompare(b.transcript) || a.turnIndex - b.turnIndex || a.detectorId.localeCompare(b.detectorId));
  writeFirings(outputPath, firings);
  if (snapshotPath) {
    writeSnapshots(snapshotPath, gold.events, anchors, sessionsByTranscript);
  }

  const llm = adjudicator ? adjudicator.stats() : undefined;

  // A --full run that makes zero LLM calls is a broken benchmark, not a pass.
  if (options.full && (!llm || llm.calls === 0)) {
    throw new Error(
      '--full made 0 LLM adjudication calls. Either no semantic candidates were ' +
      'found (check the manifest resolves real transcripts) or the model is ' +
      'unreachable. A full run MUST exercise the LLM path — failing loudly.',
    );
  }
  if (options.full && llm && llm.timedOut + llm.failed === llm.calls) {
    throw new Error(
      `--full made ${llm.calls} model calls, but every call failed operationally ` +
      `(timedOut=${llm.timedOut}, failed=${llm.failed}). Increase --timeout-ms or fix model reachability; ` +
      'an all-error run is not an accuracy result.',
    );
  }

  const { detectors, negativeControls, positiveSessionFP } = scoreFirings(gold.events, anchors, firings, sessionsByTranscript);
  const elapsedMs = performance.now() - start;

  return {
    manifestPath: options.manifestPath,
    goldEventsPath,
    sessions: sessions.length,
    turns: sessions.reduce((sum, s) => sum + s.turns.length, 0),
    firings: firings.length,
    llm,
    candidateSelection: fullCandidateSelection?.stats,
    anchors: {
      total: gold.events.length,
      resolved: anchors.size,
      unresolved,
      resolvedRate: gold.events.length > 0 ? anchors.size / gold.events.length : 1,
    },
    detectors,
    negativeControls,
    positiveSessionFP,
    outputPath,
    snapshotPath,
    elapsedMs,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const summary = await runReplayBench(options);
  printSummary(summary);

  const regressions = compareBaseline(summary, options.baselinePath, options.tier);
  if (regressions.length > 0) {
    console.error(`\nBenchmark regression:\n${regressions.map(r => `- ${r}`).join('\n')}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
