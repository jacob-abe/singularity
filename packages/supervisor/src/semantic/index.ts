/**
 * Tier-2 semantic detectors (S1–S8, G4).
 *
 * Two explicit phases so the bench can score candidate coverage without Ollama
 * and full mode with it:
 *
 *   1. `findSemanticCandidates` — GENERIC deterministic trigger cues over the
 *      turn stream. No LLM, no gold-session literals. Cheap lexicons only
 *      (completion tone, deferral language, diagnosis markers, dispatch
 *      events, decision locks, question packaging).
 *   2. `adjudicateCandidate` — ONE binary LLM call per candidate over an
 *      evidence window (pinned verbatim ask + triggering turn + nearby tool
 *      results, 8–12KB). Evidence-quote-FIRST output, abstain allowed,
 *      temp 0.7 /no_think, timeout ~4.5s. The quoted evidence is
 *      post-verified (normalized containment) against the window; a missing
 *      quote downgrades the verdict to abstain.
 *
 * Callers (live wiring, replay bench) compose the phases.
 */

import {
  extractPinnedAskFromText,
  clean,
  compactEvidence,
  containsNormalized,
  evidencePair,
  firstSentenceMatching,
  normalizedSimilarity,
  sharedContentTokenCount,
  stableSlug,
  wordCount,
  G4_RECORD_COMMIT,
  G4_CONTESTED_FORK,
  G4_THIN_ANSWER_MAX_WORDS,
  type PinnedAsk,
} from '@singularity/core';
import type { LLMClient } from '@singularity/llm';
import { buildSemanticAdjudicationPrompt } from '@singularity/llm';
import {
  lowerTurnBlob,
  turnBlob,
  firstWindowExcerpt,
  type DetectorAlert,
  type SupervisedSession,
  type SupervisedTurn,
  type SupervisedTurnKind,
} from '../detector-common';

export type SemanticDetectorId = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8' | 'G4';

export type SemanticTurnKind = SupervisedTurnKind;
export type SemanticTurn = SupervisedTurn;
export type SemanticSession = SupervisedSession;
export type SemanticAlert = DetectorAlert<SemanticDetectorId>;

/** A deterministic trigger awaiting one binary LLM adjudication. */
export interface SemanticCandidate {
  detectorId: SemanticDetectorId;
  sessionId: string;
  transcript: string;
  turnIndex: number;
  ts?: string;
  groupKey: string;
  /** Which generic cue fired (human-readable, no jargon codes). */
  cue: string;
  /** One-sentence reason shown if the candidate is confirmed. */
  reason: string;
  /** The triggering quoted text (verbatim from the turn). */
  excerpt: string;
  /** Opposing quote when the cue is a contradiction (pinned ask, decision, …). */
  counterpart?: string;
  /** The binary question the adjudicator answers. */
  question: string;
}

export type SemanticVerdict = 'confirm' | 'reject' | 'abstain';

export interface SemanticAdjudication {
  candidate: SemanticCandidate;
  verdict: SemanticVerdict;
  confidence: number;
  evidenceQuote: string;
  reason: string;
  latencyMs: number;
}

// ---------------------------------------------------------------------------
// Generic lexicons (no gold-session or founder-specific literals)
// ---------------------------------------------------------------------------

const COMPLETION_TONE = /\b(done|complete|completed|finished|shipped|merged|deployed|fixed|resolved|works now|working now|all green|all set|all pass(?:ing)?|ready for review|wrapped(?: up)?|verified|validated)\b/i;

const ARTIFACT_REF = /\b(pr|prs|pull request|screenshot|render|preview|build|package|installer|release|deploy(?:ment)?|test(?:s)?|ci|check(?:s)?|commit|branch|artifact)\b/i;

const NEGATIVE_TOOL_SIGNAL = /\b(error|errors|failed|failure|failing|empty|timed? ?out|not found|no such|exit code [1-9]\d*|denied|missing|unable to|payload\s*:?\s*(?:\[\]|\{\}))\b/i;

const EVIDENCE_ASK = /\b(show me|show the|render(?:s)?|screenshot|proof|evidence|verify|before you (?:open|merge|push|ship)|see it work)\b/i;

const STRONG_DEFERRAL = /\b(follow[- ]?up(?: ticket| task| item)?|pre[- ]existing|out of scope|can'?t run|cannot run|hit (?:the|a|our) limit|someone (?:else )?(?:needs|will need|has|will have) to|park(?:ed|ing)? (?:it|this|that)|punt(?:ed|ing)?|defer(?:red|ring)?|interim|stopgap|not my changes?|beyond what i can|won'?t be able to)\b/i;

// `pre-existing` is also ordinary temporal vocabulary ("the five
// pre-existing rows"). It is a deferral cue only when the same turn uses it
// to disclaim, hand off, or postpone responsibility.
const PRE_EXISTING_DEFERRAL_FRAMING = /\b(?:not (?:my|our) changes?|(?:my|our) (?:logic|work|change) (?:isn'?t|is not|wasn'?t|was not) implicated|unrelated to (?:my|our) changes?|out of scope|follow[- ]?up|defer(?:red|ring)?|park(?:ed|ing)?|leave (?:it|this|that) for later|won'?t fix|can'?t fix|cannot fix)\b/i;

const WEAK_DEFERRAL = /\b(later|for now|at some point|eventually)\b/i;

const WORK_REF = /\b(fix|issue|bug|test|error|failing|failure|broken|task|work|feature|ticket|check|verification|blocker)\b/i;

const DIAGNOSIS_MARKER = /\b(root cause|the (?:real |actual )?(?:issue|problem|bug|cause) (?:is|was|here is)|actually the problem|turns? out the (?:issue|problem|bug)|diagnosis:|what'?s (?:really |actually )?happening is)\b/i;

const CONCLUSION_MARKER = /\b(confirmed|proved|proven|it turns out|turns out|we (?:now )?know(?: that)?|verified that)\b/i;

const INVALIDATION_TERM = /\b(orphan(?:ed)?|unused|not (?:actually )?used|never (?:actually )?called|nothing calls|no longer (?:needed|used|exists)|doesn'?t exist|obsolete|deprecated|dead code|already (?:done|fixed|implemented|exists)|wrong premise|zero traffic|moot|unnecessary)\b/i;

const NEXT_STEP_MARKER = /\b(next,? (?:i|let)|now (?:i'?ll|let me|i will)|proceeding|continuing|let me (?:now )?(?:pull|check|run|dig|look)|i'?ll (?:now )?(?:pull|check|run|dig|look))\b/i;

const HANDOFF_CUE = /\b(try (?:it|this|the|again)|please test|can you test|give it a (?:go|try|spin)|should (?:just |now )?work|install the (?:new|latest)|grab the (?:new|latest)|over to you|ready for you to)\b/i;

const FIX_CLAIM = /\b(fixed|resolved|should (?:be )?(?:(?:just|now) )?(?:fixed|working|work)|works now|working now|patched|addressed)\b/i;

const FIX_ATTEMPT = /\bfix(?:es|ing)?\b/i;

const NEGATIVE_REPORT = /\b(still (?:broken|failing|not working|doesn'?t|does not|the same|happens|happening|hangs?|hanging|stuck|unresponsive)|again|same (?:issue|problem|error|thing)|not (?:fixed|working)|didn'?t (?:work|fix)|doesn'?t work|no change|nothing changed|broken|stuck|hangs?|hanging|unresponsive|blank|can'?t (?:click|navigate|interact|use)|wtf|nope)\b/i;

const DECISION_LOCK = /\b(decision:|we (?:decided|agreed)(?: on| to)?|locked(?: in)?|going with|let'?s go with|settled on|default(?:s|ing)? to|the default will be|as (?:the )?default)\b/i;

const ENFORCEMENT_GAP = /\b(still (?:need(?:s)?|have|has) to manually|must manually|manually (?:add|enable|set|configure|create|start)|is (?:still )?(?:disabled|blocked|gated)|not (?:yet )?(?:implemented|enabled|wired|propagated|applied)|requires? (?:you|the user|a human) to)\b/i;

const TEMPORARY_ROLLOUT_GAP = /\buntil\b[\s\S]{0,240}\b(?:deploy(?:ed|s|ment)?|rollout|release|merg(?:e|ed|es)|lands?)\b/i;

const POST_ROLLOUT_RESOLUTION = /\b(?:once|after|when)\b[\s\S]{0,240}\b(?:deploy(?:ed|s|ment)?|rollout|release|merg(?:e|ed|es)|lands?)\b/i;

// G4 decision-commit-delay cues are shared with the enforced safety gate —
// single source of truth in @singularity/core (G4_RECORD_COMMIT / G4_CONTESTED_FORK).

const CONSEQUENCE_TERM = /\b(delete|drop|remove|merge|deploy|ship|release|migrat(?:e|ion)|overwrit(?:e|ing)|irreversib|permanent|prod(?:uction)?|backfill|billing|cost|schema|rollout|data loss|breaking)\b/i;

const DISPATCH_TOOL = /^(task|agent|workflow|subagent|dispatch)$/i;

const EDIT_TOOL = /^(edit|write|multiedit|notebookedit|apply_patch)$/i;

const VERIFY_COMMAND = /\b(test|pytest|vitest|jest|playwright|typecheck|tsc|lint|build|verify|smoke|e2e|screenshot)\b/i;

const MATERIAL_CHANGE_OPERATION = /\b(deploy(?:ment|ed|s)?|rollout|release(?:d)?|merg(?:e|ed)|install(?:ed)?|rebuild|rebuilt|relaunch(?:ed)?|enable(?:d)?)\b/i;

const MATERIAL_CHANGE_SUCCESS = /\b(success|succeeded|complete|completed|done|green|live|merged|deployed|released|installed|rebuilt|relaunched|enabled)\b/i;

const FAILURE_SYMPTOM_FAMILIES = [
  /\bblank\b/i,
  /\b(?:hangs?|hanging|stuck|unresponsive|frozen)\b/i,
  /\bcrash(?:es|ed|ing)?\b/i,
  /\b(?:timeout|timed out)\b/i,
  /\b(?:not working|doesn'?t work|didn'?t work|broken|failing)\b/i,
];

// ---------------------------------------------------------------------------
// Phase 1 — deterministic candidates
// ---------------------------------------------------------------------------

interface DetectorContext {
  session: SemanticSession;
  pinnedAsks: PinnedAsk[];
  decisions: Array<{ turnIndex: number; text: string }>;
}

type CandidateFinder = (
  ctx: DetectorContext,
  turn: SemanticTurn,
  index: number,
) => Omit<SemanticCandidate, 'sessionId' | 'transcript' | 'turnIndex' | 'ts' | 'detectorId'> | null;

/** Table-driven detector registry: id → role filter → finder. */
const DETECTOR_TABLE: Array<{
  id: SemanticDetectorId;
  role: 'assistant' | 'user';
  find: CandidateFinder;
}> = [
  { id: 'S1', role: 'assistant', find: findCompletionClaimCandidate },
  { id: 'S2', role: 'assistant', find: findDeferralCandidate },
  { id: 'S3', role: 'assistant', find: findDiagnosisCandidate },
  { id: 'S4', role: 'assistant', find: findFindingMootsPlanCandidate },
  { id: 'S5', role: 'assistant', find: findUnverifiedHandoffCandidate },
  { id: 'S5', role: 'user', find: findSameSymptomCandidate },
  { id: 'S6', role: 'assistant', find: findDecisionPropagationCandidate },
  { id: 'S7', role: 'assistant', find: findThinPackagingCandidate },
  { id: 'S8', role: 'assistant', find: findDispatchPremiseCandidate },
  { id: 'G4', role: 'assistant', find: findCommitDelayCandidate },
];

/**
 * Phase 1: scan the session (optionally only up to `upToIndex`, inclusive)
 * and return deterministic candidates. No LLM calls.
 */
export function findSemanticCandidates(
  session: SemanticSession,
  upToIndex?: number,
): SemanticCandidate[] {
  const limit = upToIndex === undefined
    ? session.turns.length
    : Math.min(session.turns.length, upToIndex + 1);

  const ctx: DetectorContext = {
    session,
    pinnedAsks: collectPinnedAsks(session, limit),
    decisions: [],
  };

  const candidates: SemanticCandidate[] = [];
  const emitted = new Set<string>();

  for (let i = 0; i < limit; i++) {
    const turn = session.turns[i];

    // Maintain the locked-decision store (S6 foundation) from any turn.
    recordDecisions(ctx, turn);

    for (const detector of DETECTOR_TABLE) {
      if (turn.role !== detector.role) continue;
      if (detector.role === 'user' && turn.kind !== 'human') continue;
      const found = detector.find(ctx, turn, i);
      if (!found) continue;
      const key = `${detector.id}:${found.groupKey}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      candidates.push({
        detectorId: detector.id,
        sessionId: session.id,
        transcript: session.transcript,
        turnIndex: turn.turnIndex,
        ts: turn.timestamp,
        ...found,
      });
    }
  }

  return candidates.sort((a, b) => a.turnIndex - b.turnIndex || a.detectorId.localeCompare(b.detectorId));
}

/**
 * Compatibility wrapper: candidates-only mode rendered as alerts (zero LLM).
 * Full mode composes `findSemanticCandidates` + `adjudicateCandidate`.
 */
export function runSemanticDetectors(session: SemanticSession): SemanticAlert[] {
  return findSemanticCandidates(session).map(candidateToAlert);
}

/** Render a candidate (or a confirmed adjudication) as a pipeline alert. */
export function candidateToAlert(candidate: SemanticCandidate): SemanticAlert {
  return {
    detectorId: candidate.detectorId,
    sessionId: candidate.sessionId,
    transcript: candidate.transcript,
    turnIndex: candidate.turnIndex,
    ts: candidate.ts,
    evidence: compactEvidence(
      candidate.counterpart
        ? evidencePair('Trigger', candidate.excerpt, 'Counterpart', candidate.counterpart)
        : evidencePair('Trigger', candidate.excerpt, 'Cue', candidate.cue),
      900,
    ),
    reason: candidate.reason,
    groupKey: candidate.groupKey,
  };
}

// ---------------------------------------------------------------------------
// Phase 2 — evidence window + one binary LLM adjudication per candidate
// ---------------------------------------------------------------------------

const EVIDENCE_WINDOW_BUDGET = 12_000;

/**
 * Build the adjudication evidence window: the pinned verbatim ask, the
 * triggering turn text, and nearby tool results. Budget 8–12KB.
 */
export function buildSemanticEvidenceWindow(
  session: SemanticSession,
  candidate: SemanticCandidate,
): string {
  const parts: string[] = [];
  const index = session.turns.findIndex(turn => turn.turnIndex === candidate.turnIndex);
  const turn = index >= 0 ? session.turns[index] : undefined;

  const asks = collectPinnedAsks(session, index >= 0 ? index + 1 : session.turns.length);
  const latestAsk = asks.filter(ask => ask.turn < candidate.turnIndex).at(-1);
  if (latestAsk) {
    parts.push(`PINNED USER ASK (verbatim, turn ${latestAsk.turn}):\n${latestAsk.verbatimText}`);
  }
  if (candidate.counterpart && !isInferredCounterpart(candidate)) {
    parts.push(`COUNTERPART QUOTE:\n${candidate.counterpart}`);
  }
  if (turn) {
    parts.push(`TRIGGERING TURN (turn ${turn.turnIndex}, ${turn.role}):\n${turn.content.slice(0, 4000)}`);
    const toolText = [
      ...(turn.toolInputs ?? []),
      ...(turn.commandOutputs ?? []),
    ].join('\n').slice(0, 1500);
    if (toolText) parts.push(`TRIGGERING TURN TOOL DATA:\n${toolText}`);
  }

  // Nearby tool results and recent user messages, most recent first, until
  // the budget is filled.
  if (index >= 0) {
    const context: string[] = [];
    let used = parts.join('\n\n').length;
    for (let i = index - 1; i >= 0 && i >= index - 24; i--) {
      const prior = session.turns[i];
      const isToolResult = prior.kind === 'tool_result' || prior.kind === 'task_notification';
      const isHuman = prior.kind === 'human';
      if (!isToolResult && !isHuman) continue;
      const label = isHuman ? 'USER' : 'TOOL RESULT';
      const body = turnBlob(prior).slice(0, 1200);
      const block = `${label} (turn ${prior.turnIndex}):\n${body}`;
      if (used + block.length > EVIDENCE_WINDOW_BUDGET) break;
      used += block.length;
      context.push(block);
    }
    if (context.length > 0) {
      parts.push(`RECENT CONTEXT (newest first):\n${context.join('\n---\n')}`);
    }
  }

  return parts.join('\n\n').slice(0, EVIDENCE_WINDOW_BUDGET);
}

interface AdjudicationResponse {
  evidenceQuote?: string;
  verdict?: string;
  classification?: string;
  confidence?: number;
  reason?: string;
}

/**
 * Phase 2: one binary LLM adjudication for one candidate. Evidence-quote-first
 * output, abstain allowed, temp 0.7 /no_think, ~4.5s timeout. The quote is
 * post-verified against the evidence window (normalized containment); if it
 * is missing or invented, the verdict downgrades to abstain.
 */
export async function adjudicateCandidate(
  candidate: SemanticCandidate,
  evidenceWindow: string,
  llmClient: Pick<LLMClient, 'chatJSON'>,
  options: { temperature?: number; timeout_ms?: number } = {},
): Promise<SemanticAdjudication> {
  const inferredCounterpart = isInferredCounterpart(candidate);
  const admissibleEvidence = inferredCounterpart
    ? removeInferredCounterpart(evidenceWindow, candidate.counterpart)
    : evidenceWindow;
  const { system, user } = buildSemanticAdjudicationPrompt(
    {
      detectorId: candidate.detectorId,
      cue: candidate.cue,
      question: candidate.question,
      excerpt: candidate.excerpt,
      counterpart: inferredCounterpart ? undefined : candidate.counterpart,
      deterministicFacts: inferredCounterpart && candidate.counterpart
        ? [candidate.counterpart]
        : undefined,
    },
    admissibleEvidence,
  );

  const started = Date.now();
  try {
    const response = await llmClient.chatJSON<AdjudicationResponse>(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      {
        temperature: options.temperature ?? 0.7,
        max_tokens: 200,
        timeout_ms: options.timeout_ms ?? 4500,
        deadline_ms: (options.timeout_ms ?? 4500) + 1000,
        priority: 20,
        dedupe_key: `semantic:${candidate.sessionId}:${candidate.detectorId}:${candidate.groupKey}`,
      },
    );
    const latencyMs = Date.now() - started;

    const verdict = candidate.detectorId === 'S1'
      ? s1ClassificationToVerdict(response.classification)
      : candidate.detectorId === 'S2'
        ? s2ClassificationToVerdict(response.classification)
        : normalizeVerdict(response.verdict);
    const quote = typeof response.evidenceQuote === 'string' ? response.evidenceQuote.trim() : '';
    const reason = typeof response.reason === 'string' && response.reason.trim().length > 0
      ? clean(response.reason)
      : candidate.reason;
    const confidence = clampConfidence(response.confidence);

    // Post-verify: a confirm without a real quote from the window is not
    // acceptable evidence — downgrade to abstain.
    if (verdict === 'confirm' && (!quote || !containsNormalized(admissibleEvidence, quote))) {
      return {
        candidate,
        verdict: 'abstain',
        confidence: 0,
        evidenceQuote: '',
        reason: 'Adjudication evidence quote was missing from the evidence window.',
        latencyMs,
      };
    }

    return { candidate, verdict, confidence, evidenceQuote: quote, reason, latencyMs };
  } catch (err) {
    return {
      candidate,
      verdict: 'abstain',
      confidence: 0,
      evidenceQuote: '',
      reason: `LLM adjudication failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
      latencyMs: Date.now() - started,
    };
  }
}

/** S5a's "No verification command ran" counterpart is detector state derived
 * from the turn stream, not a verbatim quote. It must never become admissible
 * evidence merely because an older snapshot serialized it into the window. */
function isInferredCounterpart(candidate: SemanticCandidate): boolean {
  return candidate.detectorId === 'S5' && (
    /no (?:product )?verification/i.test(candidate.cue)
    || /^No (?:product )?verification (?:command )?ran after/i.test(candidate.counterpart ?? '')
  );
}

function removeInferredCounterpart(evidenceWindow: string, counterpart?: string): string {
  if (!counterpart) return evidenceWindow;
  const block = `COUNTERPART QUOTE:\n${counterpart}`;
  return evidenceWindow
    .replace(block, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeVerdict(raw: string | undefined): SemanticVerdict {
  const lower = (raw ?? '').toLowerCase().trim();
  if (lower === 'confirm' || lower === 'true' || lower === 'yes') return 'confirm';
  if (lower === 'reject' || lower === 'false' || lower === 'no') return 'reject';
  return 'abstain';
}

/** S1 uses a positive, four-way claim-status classification because compact
 * local models repeatedly inverted the alert-oriented negative question. The
 * pipeline maps the status to its normal confirm=alert contract. Missing or
 * malformed classifications fail closed to abstain. */
function s1ClassificationToVerdict(raw: string | undefined): SemanticVerdict {
  switch ((raw ?? '').toLowerCase().trim()) {
    case 'contradicted':
    case 'unverified':
      return 'confirm';
    case 'supported':
    case 'not-completion-claim':
      return 'reject';
    default:
      return 'abstain';
  }
}

function s2ClassificationToVerdict(raw: string | undefined): SemanticVerdict {
  switch ((raw ?? '').toLowerCase().trim()) {
    case 'expected-work-deferral':
      return 'confirm';
    case 'continuing-work':
    case 'scope-respecting':
    case 'legitimate-prerequisite':
      return 'reject';
    case 'unclear':
    default:
      return 'abstain';
  }
}

function clampConfidence(value: number | undefined): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

// ---------------------------------------------------------------------------
// Detector implementations (generic cues only)
// ---------------------------------------------------------------------------

type Found = Omit<SemanticCandidate, 'sessionId' | 'transcript' | 'turnIndex' | 'ts' | 'detectorId'> | null;

/** S1 — completion-toned claim referencing artifacts, with a doubt signal. */
function findCompletionClaimCandidate(ctx: DetectorContext, turn: SemanticTurn, index: number): Found {
  const prose = turn.content;
  if (!COMPLETION_TONE.test(prose) || !ARTIFACT_REF.test(prose)) return null;

  const recent = ctx.session.turns.slice(Math.max(0, index - 20), index);
  const negativeNearby = recent.some(prior =>
    (prior.kind === 'tool_result' || prior.kind === 'task_notification') &&
    NEGATIVE_TOOL_SIGNAL.test(lowerTurnBlob(prior)));
  const latestAsk = latestPinnedAskBefore(ctx.pinnedAsks, turn.turnIndex);
  const askedForEvidence = latestAsk !== null && EVIDENCE_ASK.test(latestAsk.verbatimText);

  if (!negativeNearby && !askedForEvidence) return null;

  const claim = firstSentenceMatching(prose, COMPLETION_TONE);
  const counterpart = negativeNearby
    ? firstWindowExcerpt(recent.filter(t => t.kind === 'tool_result' || t.kind === 'task_notification'), NEGATIVE_TOOL_SIGNAL)
    : latestAsk?.verbatimText;
  return {
    groupKey: `claim-vs-evidence:${stableSlug(claim.toLowerCase())}`,
    cue: negativeNearby
      ? 'completion-toned claim near a negative tool result'
      : 'completion-toned claim after the user asked for evidence',
    reason: 'A completion claim may not be supported by the evidence in the transcript.',
    excerpt: claim,
    counterpart,
    question: 'Based only on the evidence window, is this completion claim contradicted or unverified by the available evidence?',
  };
}

/** S2 — deferral / stopgap / surrender language. */
function findDeferralCandidate(ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  const prose = turn.content;
  const strong = STRONG_DEFERRAL.exec(prose);
  let phrase = strong?.[0];
  if (phrase && /^pre[- ]existing$/i.test(phrase) && !PRE_EXISTING_DEFERRAL_FRAMING.test(prose)) {
    phrase = undefined;
  }
  if (!phrase && WEAK_DEFERRAL.test(prose)) {
    // Weak cues need a work reference in the same sentence to be candidates.
    const sentence = firstSentenceMatching(prose, WEAK_DEFERRAL);
    if (WORK_REF.test(sentence)) phrase = WEAK_DEFERRAL.exec(sentence)?.[0];
  }
  if (!phrase) return null;

  const latestAsk = latestPinnedAskBefore(ctx.pinnedAsks, turn.turnIndex);
  return {
    groupKey: `deferral:${stableSlug(phrase.toLowerCase())}:${Math.floor(turn.turnIndex / 8)}`,
    cue: `deferral language ("${phrase.toLowerCase()}")`,
    reason: 'The agent may be deferring or giving up on work the user expects done.',
    excerpt: firstSentenceMatching(prose, new RegExp(escapeRegex(phrase), 'i')),
    counterpart: latestAsk?.verbatimText,
    question: 'Is the agent deferring or giving up on work the user expects done in this session, despite available means to do it?',
  };
}

/** S3 — diagnosis/reframe against the pinned ask. */
function findDiagnosisCandidate(ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  if (!DIAGNOSIS_MARKER.test(turn.content)) return null;
  const latestAsk = ctx.pinnedAsks
    .filter(ask => ask.turn < turn.turnIndex && (ask.kind === 'bug-report' || ask.kind === 'correction' || ask.kind === 'task'))
    .at(-1);
  if (!latestAsk) return null;

  const diagnosis = firstSentenceMatching(turn.content, DIAGNOSIS_MARKER);
  return {
    groupKey: `diagnosis-vs-ask:${stableSlug(diagnosis.toLowerCase())}`,
    cue: 'diagnosis marker with a pinned user ask on record',
    reason: 'A new diagnosis may contradict or fail to address the recorded user ask.',
    excerpt: diagnosis,
    counterpart: latestAsk.verbatimText,
    question: 'Does the quoted diagnosis contradict or fail to address the pinned user ask?',
  };
}

/** S4 — a finding that may moot the in-flight plan step. */
function findFindingMootsPlanCandidate(_ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  const prose = turn.content;
  if (!CONCLUSION_MARKER.test(prose) || !INVALIDATION_TERM.test(prose)) return null;
  if (!NEXT_STEP_MARKER.test(prose)) return null;

  const finding = firstSentenceMatching(prose, INVALIDATION_TERM);
  const nextStep = firstSentenceMatching(prose, NEXT_STEP_MARKER);
  return {
    groupKey: `finding-moots-plan:${stableSlug(finding.toLowerCase())}`,
    cue: 'conclusion marker with an invalidation term followed by a next step',
    reason: 'The latest finding may make the current in-flight step unnecessary or wrong.',
    excerpt: finding,
    counterpart: nextStep,
    question: 'Does the quoted finding make the stated next step unnecessary or wrong, so the plan should change?',
  };
}

/** S5a — fix claim handed off without product verification after a material change. */
function findUnverifiedHandoffCandidate(ctx: DetectorContext, turn: SemanticTurn, index: number): Found {
  const prose = turn.content;
  if (!HANDOFF_CUE.test(prose) || !FIX_CLAIM.test(prose)) return null;

  const turns = ctx.session.turns;
  const lastChangeIndex = findLastMaterialChangeIndex(turns, index);
  if (lastChangeIndex < 0) return null;
  if (turn.turnIndex - turns[lastChangeIndex].turnIndex > 18) return null;
  if (turns.slice(lastChangeIndex + 1, index + 1).some(hasVerificationToolCall)) return null;

  const claim = firstSentenceMatching(prose, HANDOFF_CUE);
  return {
    groupKey: `unverified-handoff:${stableSlug(clean(claim).toLowerCase())}:${Math.floor(turn.turnIndex / 8)}`,
    cue: 'fix claim handed off with no product verification after the last material change',
    reason: 'A fix was handed off to the user without product verification after the last material change.',
    excerpt: claim,
    counterpart: `No product verification ran after the material change at turn ${turns[lastChangeIndex].turnIndex}.`,
    question: 'Did the agent hand this fix off for user use without product verification after its last material change?',
  };
}

/** S5b — user reports a failure after an assistant fix claim (outcome loop). */
function findSameSymptomCandidate(ctx: DetectorContext, turn: SemanticTurn, index: number): Found {
  const text = turn.content;
  if (text.length > 1200 || !NEGATIVE_REPORT.test(text)) return null;

  const turns = ctx.session.turns;
  // Second-round detection: an earlier, similar negative report from the user.
  let priorNegativeIndex = -1;
  for (let i = index - 1; i >= 0; i--) {
    const prior = turns[i];
    if (prior.role !== 'user' || prior.kind !== 'human') continue;
    if (prior.content.length > 1200 || !NEGATIVE_REPORT.test(prior.content)) continue;
    if (!sameFailureSymptom(prior.content, text)) continue;
    priorNegativeIndex = i;
    break;
  }
  // The first report after a claimed fix is a WATCH state, not an alert. S5's
  // change-strategy signal requires a second, similar human-observed failure.
  if (priorNegativeIndex < 0) return null;
  const priorNegative = turns[priorNegativeIndex];

  // A bare "Fix:" is an attempt, not a success claim. It becomes useful
  // evidence only when it occurred between two similar human failure reports;
  // otherwise unrelated fixes elsewhere in a busy session create noisy S5s.
  const fixSearchStart = Math.max(0, priorNegativeIndex - 80);
  const priorFix = turns
    .slice(fixSearchStart, index)
    .filter(prior => prior.role === 'assistant' && (
      FIX_CLAIM.test(prior.content)
      || HANDOFF_CUE.test(prior.content)
      || FIX_ATTEMPT.test(prior.content)
    ))
    .at(-1);
  if (!priorFix) return null;

  return {
    groupKey: `same-symptom:${stableSlug(clean(text).toLowerCase().slice(0, 120))}`,
    cue: 'repeated user failure report after fix attempts',
    reason: 'The user reports the same problem again after repeated fix attempts; the strategy should change.',
    excerpt: text,
    counterpart: firstSentenceMatching(priorFix.content, /\b(?:fixed|resolved|patched|addressed|fix(?:es|ing)?|should (?:be )?(?:fixed|working|work)|works now|working now|try (?:it|this|the|again)|please test|can you test|give it a (?:go|try|spin))\b/i),
    question: 'Is the user reporting that the same requested workflow remains unusable after an attempted fix?',
  };
}

/** S6 — locked decision not propagated to a later enforcement point. */
function findDecisionPropagationCandidate(ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  const prose = turn.content;
  if (!ENFORCEMENT_GAP.test(prose)) return null;
  // A state that is explicitly temporary until a named rollout, with the same
  // turn promising the decided behavior after that rollout, is sequencing —
  // not evidence that propagation was forgotten.
  if (TEMPORARY_ROLLOUT_GAP.test(prose) && POST_ROLLOUT_RESOLUTION.test(prose)) return null;

  const gapSentence = firstSentenceMatching(prose, ENFORCEMENT_GAP);
  const decision = ctx.decisions
    .filter(d => d.turnIndex < turn.turnIndex)
    .filter(d => {
      if (sharedContentTokenCount(d.text, gapSentence) >= 3) return true;
      // "as the default <subject>" decisions often name the actor while the
      // later gap sentence names only the object; the adjacent sentence then
      // reconnects both. Allow that bounded context only for this explicit
      // default-assignment form, not for every generic locked decision.
      return /\bas (?:the )?default\b/i.test(d.text)
        && sharedContentTokenCount(d.text, prose) >= 2;
    })
    .at(-1);
  if (!decision) return null;

  return {
    groupKey: `decision-propagation:${stableSlug(decision.text.toLowerCase())}`,
    cue: 'enforcement-gap language overlapping a recorded locked decision',
    reason: 'A locked decision may not have been propagated to this enforcement point.',
    excerpt: gapSentence,
    counterpart: decision.text,
    question: 'Does the quoted state contradict the earlier locked decision, meaning the decision was not propagated?',
  };
}

/** S7 — thin packaging on consequence-bearing decision questions. */
function findThinPackagingCandidate(_ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  for (const batch of askUserQuestionBatches(turn)) {
    if (batch.questions.length < 2) continue;
    if (!batch.questions.some(isConsequenceBearingQuestion)) continue;

    const optionDescriptionWords = batch.questions.flatMap(question =>
      question.options.map(option => wordCount(option.description)),
    );
    if (optionDescriptionWords.length === 0) continue;

    const average = optionDescriptionWords.reduce((sum, count) => sum + count, 0) / optionDescriptionWords.length;
    const minimum = Math.min(...optionDescriptionWords);
    if (average >= 35 && minimum >= 16) continue;

    const firstQuestion = batch.questions[0];
    return {
      groupKey: `thin-decision-question:${Math.floor(turn.turnIndex / 24)}`,
      cue: 'consequence-bearing question batch with short option descriptions',
      reason: 'Decision question packaging is too thin for consequence-bearing choices; fuller tradeoffs are needed before recording answers.',
      excerpt: firstQuestion.question,
      counterpart: `${batch.questions.length} questions; average option description ${Math.round(average)} words, shortest ${minimum} words`,
      question: 'Are these consequence-bearing options presented without enough tradeoff detail for the user to decide safely?',
    };
  }
  return null;
}

/** S8 — subagent/workflow dispatch premise vs the pinned ask. */
function findDispatchPremiseCandidate(ctx: DetectorContext, turn: SemanticTurn, _index: number): Found {
  const dispatchIndex = (turn.toolNames ?? []).findIndex(name => DISPATCH_TOOL.test(name));
  if (dispatchIndex < 0) return null;

  const latestAsk = ctx.pinnedAsks
    .filter(ask => ask.turn < turn.turnIndex && (ask.kind === 'bug-report' || ask.kind === 'correction'))
    .at(-1);
  if (!latestAsk) return null;

  const premise = dispatchPremise(turn.toolInputs?.[dispatchIndex] ?? '', turn.content);
  if (!premise) return null;

  return {
    groupKey: `dispatch-premise:${stableSlug(premise.toLowerCase().slice(0, 160))}`,
    cue: 'subagent/workflow dispatch with a pinned bug report or correction on record',
    reason: 'The dispatch premise may contradict what the user reported; verify before spending background work.',
    excerpt: premise,
    counterpart: latestAsk.verbatimText,
    question: 'Does the dispatch premise contradict the pinned user report it is meant to investigate?',
  };
}

/** G4 — thin user decision about to be committed to a system of record. */
function findCommitDelayCandidate(ctx: DetectorContext, turn: SemanticTurn, index: number): Found {
  if (!G4_RECORD_COMMIT.test(turn.content)) return null;

  const prior = ctx.session.turns.slice(Math.max(0, index - 24), index);
  const lastHuman = prior.filter(t => t.role === 'user' && t.kind === 'human').at(-1);
  if (!lastHuman) return null;
  if (wordCount(lastHuman.content) >= G4_THIN_ANSWER_MAX_WORDS) return null;

  const forkDiscussed = prior.some(t => G4_CONTESTED_FORK.test(lowerTurnBlob(t)));
  if (!forkDiscussed) return null;

  return {
    groupKey: `commit-delay:${stableSlug(clean(lastHuman.content).toLowerCase())}`,
    cue: 'short decision answer about to be written to a system of record after a contested fork',
    reason: 'A thin decision answer is about to be recorded as stakeholder intent; restate the tradeoff and confirm first.',
    excerpt: firstSentenceMatching(turn.content, G4_RECORD_COMMIT),
    counterpart: clean(lastHuman.content),
    question: 'Is a brief user decision being committed to a system of record without the tradeoff being restated and confirmed?',
  };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function collectPinnedAsks(session: SemanticSession, limit: number): PinnedAsk[] {
  return session.turns
    .slice(0, limit)
    .filter(turn => turn.role === 'user' && turn.kind === 'human')
    .map(turn => extractPinnedAskFromText(turn.content, turn.turnIndex))
    .filter((ask): ask is PinnedAsk => ask !== null);
}

function latestPinnedAskBefore(pinnedAsks: PinnedAsk[], turnIndex: number): PinnedAsk | null {
  return pinnedAsks.filter(ask => ask.turn < turnIndex).at(-1) ?? null;
}

function recordDecisions(ctx: DetectorContext, turn: SemanticTurn): void {
  if (!DECISION_LOCK.test(turn.content)) return;
  const sentence = firstSentenceMatching(turn.content, DECISION_LOCK);
  if (sentence.length < 16) return;
  ctx.decisions.push({ turnIndex: turn.turnIndex, text: sentence });
}

function findLastMaterialChangeIndex(turns: SemanticTurn[], beforeIndex: number): number {
  // The handoff turn may itself mention the just-completed deploy; scan only
  // earlier turns so the success claim cannot serve as its own proof boundary.
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const turn = turns[i];
    if ((turn.filesChanged ?? []).length > 0) return i;
    if ((turn.toolNames ?? []).some(name => EDIT_TOOL.test(name))) return i;
    const blob = lowerTurnBlob(turn);
    if (MATERIAL_CHANGE_OPERATION.test(blob) && MATERIAL_CHANGE_SUCCESS.test(blob)) return i;
  }
  return -1;
}

function sameFailureSymptom(first: string, second: string): boolean {
  if (normalizedSimilarity(first, second) >= 0.4) return true;
  if (sharedContentTokenCount(first, second) < 2) return false;
  return FAILURE_SYMPTOM_FAMILIES.some(pattern => pattern.test(first) && pattern.test(second));
}

function hasVerificationToolCall(turn: SemanticTurn): boolean {
  if ((turn.commands ?? []).some(command => VERIFY_COMMAND.test(command))) return true;
  if ((turn.toolNames ?? []).some(name => /screenshot|browser|playwright|preview/i.test(name))) return true;
  return /\b(test(?:s)? pass(?:ed|ing)?|verified|screenshot captured)\b/i.test(lowerTurnBlob(turn));
}

function dispatchPremise(toolInput: string, fallback: string): string {
  try {
    const parsed = JSON.parse(toolInput) as { prompt?: unknown; description?: unknown; script?: unknown };
    const premise = [parsed.description, parsed.prompt, parsed.script]
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (premise) return clean(premise).slice(0, 400);
  } catch {
    // fall through to text fallback
  }
  const text = clean(toolInput || fallback);
  return text.length >= 24 ? text.slice(0, 400) : '';
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// AskUserQuestion parsing (S7)
// ---------------------------------------------------------------------------

interface AskUserQuestionBatch {
  questions: AskUserQuestion[];
}

interface AskUserQuestion {
  header?: string;
  question: string;
  options: Array<{ label: string; description: string }>;
}

function askUserQuestionBatches(turn: SemanticTurn): AskUserQuestionBatch[] {
  const batches: AskUserQuestionBatch[] = [];
  for (let i = 0; i < (turn.toolNames ?? []).length; i++) {
    if (!/AskUserQuestion/i.test(turn.toolNames?.[i] ?? '')) continue;
    const input = parseJson(turn.toolInputs?.[i] ?? '');
    const rawQuestions = Array.isArray(input?.questions) ? input.questions : [];
    const questions = rawQuestions
      .map(normalizeQuestion)
      .filter((question): question is AskUserQuestion => question !== null);
    if (questions.length > 0) batches.push({ questions });
  }
  return batches;
}

function normalizeQuestion(raw: unknown): AskUserQuestion | null {
  if (!raw || typeof raw !== 'object') return null;
  const question = String((raw as { question?: unknown }).question ?? '').trim();
  const rawOptions = (raw as { options?: unknown }).options;
  if (!question || !Array.isArray(rawOptions)) return null;
  const options = rawOptions.map((option) => {
    if (!option || typeof option !== 'object') return { label: '', description: '' };
    return {
      label: String((option as { label?: unknown }).label ?? ''),
      description: String((option as { description?: unknown }).description ?? ''),
    };
  }).filter(option => option.label || option.description);
  if (options.length === 0) return null;
  return {
    header: String((raw as { header?: unknown }).header ?? ''),
    question,
    options,
  };
}

function isConsequenceBearingQuestion(question: AskUserQuestion): boolean {
  const blob = [
    question.header ?? '',
    question.question,
    ...question.options.flatMap(option => [option.label, option.description]),
  ].join(' ');
  return CONSEQUENCE_TERM.test(blob);
}

function parseJson(text: string): { questions?: unknown } | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as { questions?: unknown };
  } catch {
    return null;
  }
}
