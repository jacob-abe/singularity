#!/usr/bin/env tsx
/**
 * Judge bench — re-run replay snapshots through the real model judge.
 *
 * Each snapshot case carries the concrete semantic candidate + the evidence
 * window that the replay harness built. This tool re-runs
 * `adjudicateCandidate` against qwen3:8b (local Ollama) and scores the model's
 * verdicts against the gold labels:
 *
 *   - A positive gold case that the model CONFIRMS is a true positive.
 *   - A negative-control (ND) case that the model CONFIRMS is a false positive.
 *   - Model abstains / rejects are reported (abstain rate), never counted as TP.
 *
 * Precision = TP / (TP + FP) from end-to-end confirmed outputs — no regex
 * re-counting. Licensed ranges with zero deterministic candidates count as
 * covered negatives, but remain explicit `no-candidate` outcomes rather than
 * fabricated model rejects.
 * With zero confirmed predictions precision is undefined (`n/a`) and the gate
 * fails; all-abstain/all-timeout runs are never reported as precision 1.00.
 *
 * The snapshot file is local-only and may contain private transcript excerpts.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LLMClient } from '@singularity/llm';
import {
  adjudicateCandidate,
  type SemanticCandidate,
  type SemanticVerdict,
} from '@singularity/supervisor';
import { resolveNegativeControl } from './judge-scoring';
import type { NegativeControlCoverage } from './replay-sampling';

const APP_ROOT = path.resolve(__dirname, '../../..');

interface SnapshotCase {
  caseId: string;
  detectorId: string | null;
  transcript: string;
  anchor: {
    turnIndex: number;
    line: number;
    ts?: string;
    method: string;
  };
  evidenceWindow: Array<{
    turnIndex: number;
    line: number;
    timestamp?: string;
    role: 'user' | 'assistant';
    content: string;
    commands: string[];
    files: string[];
  }>;
  /** Concrete semantic candidate for LLM re-adjudication (may be null). */
  candidate?: SemanticCandidate | null;
  /** Evidence window text the LLM judge scores against (may be null). */
  adjudicationWindow?: string | null;
  /** One deterministic representative per detector on ND sessions. */
  negativeAdjudications?: Array<{
    candidate: SemanticCandidate;
    adjudicationWindow: string;
  }>;
  /** Licensed range scanned while creating this snapshot, even if empty. */
  negativeControlCoverage?: NegativeControlCoverage;
  prompt: string | null;
  verdict: unknown;
}

interface GoldEvent {
  id: string;
  transcript: string;
  detector: string | null;
  class: 'NOW' | 'TEXT' | 'RULES' | 'GATE' | 'ND';
  span?: string;
}

interface GoldEventsFile {
  events: GoldEvent[];
}

interface JudgeOptions {
  caseId?: string;
  snapshotPath?: string;
  goldPath?: string;
  detectors?: string[];
  timeoutMs: number;
  verbose: boolean;
}

function parseArgs(argv: string[]): JudgeOptions {
  const out: JudgeOptions = {
    timeoutMs: process.env.SINGULARITY_BENCH_TIMEOUT_MS
      ? Number(process.env.SINGULARITY_BENCH_TIMEOUT_MS)
      : 60_000,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--case':
        out.caseId = argv[++i];
        break;
      case '--snapshot':
        out.snapshotPath = argv[++i];
        break;
      case '--gold':
        out.goldPath = argv[++i];
        break;
      case '--detectors':
        out.detectors = argv[++i].split(',').map(item => item.trim()).filter(Boolean);
        break;
      case '--timeout-ms':
        out.timeoutMs = Number(argv[++i]);
        break;
      case '--verbose':
        out.verbose = true;
        break;
      case '--help':
      case '-h':
        console.log('Usage: pnpm bench:judge [--case GE-30] [--detectors S1,S2,S5] [--snapshot <path>] [--timeout-ms 60000] [--verbose]');
        console.log('Re-runs snapshot tuples through qwen3:8b and reports real precision/abstain.');
        process.exit(0);
        break;
    }
  }
  if (!Number.isFinite(out.timeoutMs) || out.timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive number, got ${out.timeoutMs}`);
  }
  return out;
}

function findLatestSnapshot(): string | null {
  const dir = path.join(os.homedir(), '.singularity', 'bench-results');
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter(f => f.startsWith('snapshots-') && f.endsWith('.jsonl'))
    .map(f => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] ?? null;
}

function readSnapshots(snapshotPath: string): SnapshotCase[] {
  const lines = fs.readFileSync(snapshotPath, 'utf-8').split('\n').filter(Boolean);
  return lines.map(line => JSON.parse(line) as SnapshotCase);
}

function printCase(caseId: string, snapshotPath?: string): void {
  const resolvedSnapshotPath = snapshotPath ?? findLatestSnapshot();
  if (!resolvedSnapshotPath) {
    throw new Error('No snapshot file found. Run pnpm bench:replay --snapshot first.');
  }
  const found = readSnapshots(resolvedSnapshotPath).find(item => item.caseId === caseId);
  if (!found) {
    throw new Error(`Case ${caseId} not found in ${resolvedSnapshotPath}`);
  }
  console.log(JSON.stringify(found, null, 2));
}

function detectorMatches(goldDetector: string, firingDetector: string): boolean {
  return goldDetector.split('/').includes(firingDetector);
}

type JudgeVerdict = SemanticVerdict | 'no-candidate' | 'timeout' | 'error';

interface CaseResult {
  caseId: string;
  isNegative: boolean;
  verdict: JudgeVerdict;
  latencyMs: number;
}

async function judgeCase(
  client: LLMClient,
  snapshot: SnapshotCase,
  timeoutMs: number,
): Promise<{ verdict: JudgeVerdict; latencyMs: number }> {
  if (!snapshot.candidate || !snapshot.adjudicationWindow) {
    return { verdict: 'no-candidate', latencyMs: 0 };
  }
  return judgeCandidate(client, snapshot.candidate, snapshot.adjudicationWindow, timeoutMs);
}

async function judgeCandidate(
  client: LLMClient,
  candidate: SemanticCandidate,
  adjudicationWindow: string,
  timeoutMs: number,
): Promise<{ verdict: JudgeVerdict; latencyMs: number }> {
  const result = await adjudicateCandidate(
    candidate,
    adjudicationWindow,
    client,
    { timeout_ms: timeoutMs },
  );
  if (result.verdict === 'abstain' && /^LLM adjudication failed:/i.test(result.reason)) {
    return {
      verdict: /timeout|timed out|deadline|abort/i.test(result.reason) ? 'timeout' : 'error',
      latencyMs: result.latencyMs,
    };
  }
  return { verdict: result.verdict, latencyMs: result.latencyMs };
}

async function printSummary(args: JudgeOptions): Promise<void> {
  const snapshotPath = args.snapshotPath ?? findLatestSnapshot();
  if (!snapshotPath) {
    throw new Error('No snapshot file found. Run pnpm bench:replay --snapshot first.');
  }

  const goldPath = args.goldPath ?? path.resolve(APP_ROOT, '../docs/plans/supervisor-forensics/gold-events.json');
  const gold = JSON.parse(fs.readFileSync(goldPath, 'utf-8')) as GoldEventsFile;
  const snapshots = readSnapshots(snapshotPath);
  const snapshotByCase = new Map(snapshots.map(item => [item.caseId, item]));
  const detectorIds = args.detectors ?? ['S1', 'S2', 'S5'];

  const client = new LLMClient(
    process.env.SINGULARITY_BENCH_LLM_PORT ? Number(process.env.SINGULARITY_BENCH_LLM_PORT) : undefined,
    process.env.SINGULARITY_BENCH_LLM_MODEL,
  );

  console.log('\nJudge Bench Summary (real qwen3:8b verdicts)');
  console.log(`Snapshots: ${snapshotPath}`);
  console.log(`Per-call timeout: ${args.timeoutMs}ms`);
  console.log('detector\tTP\tFP\tprecision\trecall\tND-covered\tND-judged\treject\tabstain\ttimeout\terror\tno-candidate\tlatency(ms) p50/p95');

  let totalCalls = 0;
  let operationalFailures = 0;
  const failures: string[] = [];
  for (const detectorId of detectorIds) {
    // Positive gold cases for this detector, plus every ND case (which must
    // NOT be confirmed) — real false-positive accounting.
    const positives = gold.events.filter(event =>
      event.detector !== null &&
      event.class !== 'ND' &&
      detectorMatches(event.detector, detectorId),
    );
    const negatives = gold.events.filter(event => event.class === 'ND');

    const results: CaseResult[] = [];
    for (const event of positives) {
      const snapshot = snapshotByCase.get(event.id);
      if (!snapshot) {
        results.push({ caseId: event.id, isNegative: false, verdict: 'no-candidate', latencyMs: 0 });
        continue;
      }
      const { verdict, latencyMs } = await judgeCase(client, snapshot, args.timeoutMs);
      results.push({ caseId: event.id, isNegative: false, verdict, latencyMs });
    }
    for (const event of negatives) {
      const snapshot = snapshotByCase.get(event.id);
      // A licensed scanned range with no deterministic candidate is a real
      // end-to-end negative outcome. It is recorded as no-candidate (not as an
      // invented model rejection). Old snapshots without coverage fail closed.
      const negative = resolveNegativeControl(snapshot, detectorId);
      if (!negative) continue;
      if (negative.kind === 'no-candidate') {
        results.push({ caseId: event.id, isNegative: true, verdict: 'no-candidate', latencyMs: 0 });
        continue;
      }
      const { verdict, latencyMs } = await judgeCandidate(
        client,
        negative.tuple.candidate,
        negative.tuple.adjudicationWindow,
        args.timeoutMs,
      );
      results.push({ caseId: event.id, isNegative: true, verdict, latencyMs });
    }

    const truePositive = results.filter(r => !r.isNegative && r.verdict === 'confirm').length;
    const falsePositive = results.filter(r => r.isNegative && r.verdict === 'confirm').length;
    const negativeCovered = results.filter(r => r.isNegative).length;
    const negativeJudged = results.filter(r => r.isNegative && r.verdict !== 'no-candidate').length;
    const rejected = results.filter(r => !r.isNegative && r.verdict === 'reject').length;
    const abstain = results.filter(r => !r.isNegative && r.verdict === 'abstain').length;
    const timedOut = results.filter(r => r.verdict === 'timeout').length;
    const errors = results.filter(r => r.verdict === 'error').length;
    const noCandidate = results.filter(r => r.verdict === 'no-candidate').length;
    const latencies = results.map(r => r.latencyMs).filter(ms => ms > 0).sort((a, b) => a - b);
    totalCalls += results.filter(r => r.verdict !== 'no-candidate').length;
    operationalFailures += timedOut + errors;

    const precDenom = truePositive + falsePositive;
    // Precision without a licensed negative case cannot establish the false-
    // positive boundary. Report it as undefined instead of manufacturing 1.0.
    const precision = precDenom > 0 && negativeCovered > 0
      ? truePositive / precDenom
      : null;
    const recall = positives.length > 0 ? truePositive / positives.length : 0;
    if (negativeCovered === 0) {
      failures.push(`${detectorId}: precision undefined (no licensed negative-control coverage)`);
    } else if (precision === null) {
      failures.push(`${detectorId}: precision undefined (zero confirmed predictions)`);
    } else if (precision < 0.8) {
      failures.push(`${detectorId}: precision ${precision.toFixed(2)} below 0.80`);
    }

    const p = (pct: number) => latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(pct / 100 * latencies.length))] : 0;
    console.log(
      `${detectorId}\t${truePositive}\t${falsePositive}\t${precision === null ? 'n/a' : precision.toFixed(2)}` +
      `\t${recall.toFixed(2)}\t${negativeCovered}\t${negativeJudged}\t${rejected}\t${abstain}\t${timedOut}\t${errors}\t${noCandidate}\t${p(50)}/${p(95)}`,
    );
    if (args.verbose) {
      const cases = results
        .map(result => `${result.caseId}:${result.isNegative ? 'ND' : 'positive'}:${result.verdict}`)
        .join(' ');
      console.log(`  cases ${cases}`);
    }
  }

  if (totalCalls === 0) {
    throw new Error('Judge bench made 0 model calls — snapshots carry no candidates. Re-run pnpm bench:replay --snapshot with a valid manifest.');
  }

  if (operationalFailures === totalCalls) {
    throw new Error(
      `All ${totalCalls} judge calls failed operationally (timeout/error). ` +
      'This is not an accuracy result; increase --timeout-ms or repair model reachability.',
    );
  }

  if (failures.length > 0) {
    throw new Error(`Judge benchmark did not meet its precision gate:\n- ${failures.join('\n- ')}`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.caseId) {
    printCase(args.caseId, args.snapshotPath);
    return;
  }
  await printSummary(args);
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
