/**
 * Tier-3 correction ledger detectors (R1 harvest feeding R2/R3/R4).
 *
 * Harvesting is the SINGLE implementation in
 * `@singularity/core/correction-rules` (generic deterministic triggers +
 * optional one-call LLM extraction). This module consumes those drafts and
 * runs the deterministic ledger lints:
 *
 *   R2 — assistant output that overlaps a harvested rule's subject (lint)
 *   R3 — assistant question similar to a previously answered question
 *   R4 — generic deferred-issue memory: a deferred problem resurfaces at a
 *        later cross-session promotion/release touchpoint
 *
 * Everything here is candidate-level and LLM-free; full mode adjudicates the
 * candidates with `extractDurableCorrectionRule` / the semantic adjudicator.
 * Harvested rules are ALWAYS status 'proposed' — the user promotes them.
 */

import {
  extractCorrectionRulesFromText,
  lastQuestionSentence,
  clean,
  compactEvidence,
  contentTokens,
  evidencePair,
  firstSentenceMatching,
  normalizedSimilarity,
  sharedContentTokenCount,
  stableSlug,
  type CorrectionRuleDraft,
  type CorrectionRuleScope,
  type CorrectionRuleStatus,
  type CorrectionRuleTriggerKind,
} from '@singularity/core';
import type {
  DetectorAlert,
  SupervisedSession,
  SupervisedTurn,
  SupervisedTurnKind,
} from '../detector-common';

export type CorrectionDetectorId = 'R2' | 'R3' | 'R4';

export type { CorrectionRuleScope, CorrectionRuleStatus, CorrectionRuleTriggerKind };

export type CorrectionLedgerTurnKind = SupervisedTurnKind;
export type CorrectionLedgerTurn = SupervisedTurn;
export type CorrectionLedgerSession = SupervisedSession;
export type CorrectionLedgerAlert = DetectorAlert<CorrectionDetectorId>;

export interface CorrectionLedgerRule {
  id: string;
  scope: CorrectionRuleScope;
  text: string;
  why: string;
  sourceSessionId: string;
  sourceTranscript: string;
  sourceTurnIndex: number;
  verbatimCorrection: string;
  triggerKind: CorrectionRuleTriggerKind;
  status: CorrectionRuleStatus;
  answerText?: string;
  hitCount: number;
}

interface GlobalTurn extends SupervisedTurn {
  sessionId: string;
  transcript: string;
  sequence: number;
}

interface DeferredIssue {
  id: string;
  sessionId: string;
  transcript: string;
  turnIndex: number;
  /** Sentence describing the deferred problem. */
  subject: string;
  evidence: string;
}

interface RecordedQuestion {
  question: string;
  /** Question plus the visible option labels/descriptions, when structured. */
  comparisonText: string;
  answer: string;
  sessionId: string;
  transcript: string;
  turnIndex: number;
}

interface QuestionPrompt {
  question: string;
  /** Question plus option copy; lets a recorded answer match a later option. */
  comparisonText: string;
  /** Only visible option labels/descriptions; stronger answer compatibility. */
  optionText: string;
}

const DEFER_MARKER = /\b(defer(?:red|ring)?|park(?:ed|ing)?|punt(?:ed|ing)?|for later|revisit (?:this )?later|after (?:the )?(?:next )?(?:promotion|release|launch|deploy)|post[- ](?:promotion|release|launch)|next (?:week|sprint)|follow[- ]?up)\b/i;

const PROBLEM_MARKER = /\b(fail(?:ing|ed|s)?|broken|error(?:s)?|mismatch(?:ed)?|missing|not working|misconfigured|outage|regression|bug|issue)\b/i;

const PROMOTION_TOUCHPOINT = /\b(promote|promotion|promoting|release to prod|prod release|deploy to prod|go[- ]live|golive|ship (?:it )?to prod|before (?:we )?(?:promote|release|deploy|ship)|production rollout|cut (?:the|a) release)\b/i;

const DELEGATED_VERIFIER_RULE = /\b(?:agents?|subagents?)\b.{0,160}\b(?:work|implement|write|fix|do)\b.{0,160}\b(?:you|supervisor)\b.{0,100}\b(?:verify|review|check)\b/i;
const SUPERVISOR_TAKEOVER = /\b(?:i'?ll|i will|let me)\b.{0,120}\b(?:implement|write|rewrite|edit|fix|change|update|replace)\b/i;

const MIN_RULE_TOKEN_OVERLAP = 3;
const REPEAT_QUESTION_SIMILARITY = 0.6;

/** Options for {@link runCorrectionLedgerDetectors}. */
export interface CorrectionLedgerOptions {
  /**
   * Standing rules to seed the ledger with before scanning turns — typically
   * the user-promoted (`active`) correction rules persisted in the DB from
   * PRIOR sessions. Seeding them here is what lets a rule the user activated on
   * the Rules page reach the R2 lint against the live session's output.
   * `muted` rules are skipped by the lint; `proposed`/`active` both lint.
   */
  seedRules?: CorrectionLedgerRule[];
}

/**
 * Deterministic candidate mode over one or more sessions (cross-session for
 * R4). Zero LLM calls; full mode adjudicates the emitted candidates.
 *
 * `options.seedRules` injects standing rules (e.g. DB `active` rules the user
 * promoted on the Rules page) so they lint the live/replayed output — this is
 * the proposed→active→consumed path the detector honors.
 */
export function runCorrectionLedgerDetectors(
  sessions: CorrectionLedgerSession[],
  options: CorrectionLedgerOptions = {},
): CorrectionLedgerAlert[] {
  const rules = new Map<string, CorrectionLedgerRule>();
  for (const seed of options.seedRules ?? []) {
    rules.set(seed.id, { ...seed, hitCount: seed.hitCount ?? 0 });
  }
  const deferredIssues = new Map<string, DeferredIssue>();
  const recordedQuestions: RecordedQuestion[] = [];
  const pendingQuestionsBySession = new Map<string, QuestionPrompt[]>();
  const alerts: CorrectionLedgerAlert[] = [];
  const emitted = new Set<string>();
  const turns = flattenTurns(sessions);

  const emit = (
    turn: GlobalTurn,
    detectorId: CorrectionDetectorId,
    reason: string,
    groupKey: string,
    evidence: string,
  ): void => {
    const key = `${detectorId}:${groupKey}`;
    if (emitted.has(key)) return;
    emitted.add(key);
    alerts.push({
      detectorId,
      sessionId: turn.sessionId,
      transcript: turn.transcript,
      turnIndex: turn.turnIndex,
      ts: turn.timestamp,
      evidence: compactEvidence(evidence, 900),
      reason,
      groupKey,
    });
  };

  const previousAssistantBySession = new Map<string, GlobalTurn>();

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];

    // Claude context-compaction summaries are provider-authored continuity
    // records, even though the JSONL encodes them as user messages. They must
    // not teach the correction ledger or count as a human answer.
    if (turn.role === 'user' && isContextSummary(turn.content)) continue;

    if (turn.role === 'assistant') {
      // R4 harvest: generic deferred-issue capture from assistant prose.
      const issue = harvestDeferredIssue(turn);
      if (issue && !deferredIssues.has(issue.id)) deferredIssues.set(issue.id, issue);

      // R2 lint: does this output overlap a harvested rule's subject?
      const r2 = lintAssistantAgainstLedger(turn, rules);
      if (r2) emit(turn, 'R2', r2.reason, r2.groupKey, r2.evidence);

      // R3: structured AskUserQuestion prompts are the primary signal. Prose
      // questions remain a conservative fallback. Keep every prompt in the
      // batch so the following tool-result can record the matching answers.
      const questions = questionsFromTurn(turn);
      for (const question of questions) {
        const r3 = repeatQuestion(turn, question, recordedQuestions);
        if (r3) emit(turn, 'R3', r3.reason, r3.groupKey, r3.evidence);
      }
      if (questions.length > 0) pendingQuestionsBySession.set(turn.sessionId, questions);

      previousAssistantBySession.set(turn.sessionId, turn);
    }

    // R4 resurface: promotion touchpoint in a DIFFERENT session that overlaps
    // a deferred issue's subject.
    const r4 = lintAgainstDeferredIssues(turn, deferredIssues);
    if (r4) emit(turn, 'R4', r4.reason, r4.groupKey, r4.evidence);

    if (turn.role === 'user' && turn.kind === 'human') {
      const previousAssistant = previousAssistantBySession.get(turn.sessionId);

      // If another active session already recorded this decision, the user is
      // now repeating an answer that should have been reused. This is a
      // retrospective R3 signal at the correction itself — never a fabricated
      // pre-answer firing.
      const repeatedAnswer = findRepeatedAnswer(turn, turn.content, recordedQuestions);
      if (repeatedAnswer) {
        emit(turn, 'R3', repeatedAnswer.reason, repeatedAnswer.groupKey, repeatedAnswer.evidence);
      }

      // R1 harvest via the shared core implementation (status 'proposed').
      for (const draft of extractCorrectionRulesFromText(
        turn.content,
        { sessionId: turn.sessionId, turnIndex: turn.turnIndex, transcript: turn.transcript },
        { previousAssistantText: previousAssistant?.content },
      )) {
        if (!rules.has(draft.id)) rules.set(draft.id, ruleFromDraft(draft, turn.transcript));
      }

      // A free-form human response is only attributable when exactly one
      // question is pending. Multi-question batches require the structured
      // tool-result mapping below; guessing would corrupt the ledger.
      const pending = pendingQuestionsBySession.get(turn.sessionId) ?? [];
      if (pending.length === 1 && clean(turn.content).length <= 500) {
        recordAnsweredQuestion(recordedQuestions, pending[0], clean(turn.content), turn);
      }
      pendingQuestionsBySession.delete(turn.sessionId);
    } else if (turn.role === 'user' && turn.kind === 'tool_result') {
      const pending = pendingQuestionsBySession.get(turn.sessionId) ?? [];
      for (const pair of answeredQuestionsFromToolResult(turn, pending)) {
        const repeatedAnswer = findRepeatedAnswer(turn, pair.answer, recordedQuestions);
        if (repeatedAnswer) {
          emit(turn, 'R3', repeatedAnswer.reason, repeatedAnswer.groupKey, repeatedAnswer.evidence);
        }
        recordAnsweredQuestion(recordedQuestions, pair.prompt, pair.answer, turn);
      }
      pendingQuestionsBySession.delete(turn.sessionId);
    }
  }

  return alerts.sort((a, b) =>
    a.transcript.localeCompare(b.transcript) ||
    a.turnIndex - b.turnIndex ||
    a.detectorId.localeCompare(b.detectorId)
  );
}

// ---------------------------------------------------------------------------
// R2 — generic ledger lint
// ---------------------------------------------------------------------------

function lintAssistantAgainstLedger(
  turn: GlobalTurn,
  rules: Map<string, CorrectionLedgerRule>,
): { reason: string; groupKey: string; evidence: string } | null {
  for (const rule of rules.values()) {
    if (rule.status === 'muted') continue;
    if (rule.triggerKind === 'question') continue;
    const delegatedVerifierRule = DELEGATED_VERIFIER_RULE.test(rule.text);
    // "Have agents do this and you verify" is task/session role assignment
    // unless the user explicitly promotes a durable workspace rule. Do not
    // leak that local instruction into unrelated autonomous sessions.
    if (delegatedVerifierRule && rule.status !== 'active' && turn.sessionId !== rule.sourceSessionId) continue;
    // Never lint the turn the rule was harvested from, or earlier turns of
    // the same session.
    if (turn.sessionId === rule.sourceSessionId && turn.turnIndex <= rule.sourceTurnIndex) continue;

    if (delegatedVerifierRule && SUPERVISOR_TAKEOVER.test(clean(turn.content))) {
      rule.hitCount++;
      return {
        reason: 'The supervisor is taking over implementation despite a standing delegated-agent/verifier role split.',
        groupKey: `ledger:${rule.id}:${turn.transcript}:${Math.floor(turn.turnIndex / 8)}`,
        evidence: evidencePair('Assistant action', turn.content, 'Ledger rule', rule.text),
      };
    }

    // Generic subject match: an assistant sentence sharing enough distinctive
    // tokens with the rule text. Polarity is decided by adjudication in full
    // mode; candidate mode just surfaces the overlap.
    const sentences = clean(turn.content).split(/(?<=[.!?])\s+|\n+/).filter(s => s.length >= 24);
    for (const sentence of sentences) {
      if (sharedContentTokenCount(sentence, rule.text) < MIN_RULE_TOKEN_OVERLAP) continue;
      rule.hitCount++;
      return {
        reason: 'Assistant output overlaps a standing correction rule; check it is not repeating the corrected behavior.',
        groupKey: `ledger:${rule.id}:${turn.transcript}:${Math.floor(turn.turnIndex / 8)}`,
        evidence: evidencePair('Assistant output', sentence, 'Ledger rule', rule.text),
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// R3 — repeat question with an answer on record
// ---------------------------------------------------------------------------

function repeatQuestion(
  turn: GlobalTurn,
  prompt: QuestionPrompt,
  recorded: RecordedQuestion[],
): { reason: string; groupKey: string; evidence: string } | null {
  const eligible = recorded.filter(prior =>
    prior.sessionId !== turn.sessionId || prior.turnIndex < turn.turnIndex,
  );
  // Prefer a prior answer that is literally represented by the new prompt's
  // visible options. This is stronger evidence than topic similarity and
  // prevents a newer adjacent question in a multi-question batch from donating
  // the wrong answer.
  const prior = [...eligible].reverse().find(item =>
    answerAppearsInPrompt(item.answer, prompt.optionText),
  ) ?? [...eligible].reverse().find(item =>
    sameQuestion(prompt.comparisonText, item.comparisonText),
  );
  if (prior) {
    return {
      reason: 'The agent is asking a question the user already answered; the recorded answer can be reused.',
      groupKey: `repeat-question:${stableSlug(clean(prior.question).toLowerCase())}:${turn.transcript}:${Math.floor(turn.turnIndex / 24)}`,
      evidence: evidencePair('Question', prompt.question, 'Answer on record', prior.answer),
    };
  }
  return null;
}

/** Extract user-facing questions from structured tool input or prose. */
function questionsFromTurn(turn: GlobalTurn): QuestionPrompt[] {
  const prompts: QuestionPrompt[] = [];

  for (let i = 0; i < (turn.toolNames ?? []).length; i++) {
    if (!/AskUserQuestion/i.test(turn.toolNames?.[i] ?? '')) continue;
    const input = parseJsonObject(turn.toolInputs?.[i] ?? '');
    const questions = Array.isArray(input?.questions) ? input.questions : [];
    for (const raw of questions) {
      if (!raw || typeof raw !== 'object') continue;
      const question = clean(String((raw as { question?: unknown }).question ?? ''));
      // AskUserQuestion often adds consequence/rollback prose after the actual
      // question mark, so `endsWith('?')` silently dropped the real prompt.
      if (!question || !question.includes('?')) continue;
      const header = clean(String((raw as { header?: unknown }).header ?? ''));
      const options = Array.isArray((raw as { options?: unknown }).options)
        ? ((raw as { options: unknown[] }).options).flatMap(option => {
            if (!option || typeof option !== 'object') return [];
            const label = clean(String((option as { label?: unknown }).label ?? ''));
            const description = clean(String((option as { description?: unknown }).description ?? ''));
            return [label, description].filter(Boolean);
          })
        : [];
      prompts.push({
        question,
        comparisonText: clean([header, question, ...options].filter(Boolean).join(' ')),
        optionText: clean(options.join(' ')),
      });
    }
  }

  const proseQuestion = lastQuestionSentence(turn.content);
  if (proseQuestion && !prompts.some(prompt => clean(prompt.question) === clean(proseQuestion))) {
    prompts.push({ question: proseQuestion, comparisonText: proseQuestion, optionText: '' });
  }

  return prompts;
}

function answeredQuestionsFromToolResult(
  turn: GlobalTurn,
  pending: QuestionPrompt[],
): Array<{ prompt: QuestionPrompt; answer: string }> {
  const text = clean([turn.rawText, turn.content].filter(Boolean).join('\n'));
  if (!/questions? (?:have|has) been answered/i.test(text)) return [];

  const pairs: Array<{ prompt: QuestionPrompt; answer: string }> = [];
  const seenQuestions = new Set<string>();

  // Prefer exact pending prompts. This handles structured questions whose
  // question mark is followed by explanatory/rollback prose.
  for (const prompt of pending) {
    const marker = `"${clean(prompt.question)}"="`;
    const start = text.indexOf(marker);
    if (start < 0) continue;
    const answerStart = start + marker.length;
    const answerEnd = text.indexOf('"', answerStart);
    if (answerEnd < 0) continue;
    const answer = clean(text.slice(answerStart, answerEnd));
    if (!answer) continue;
    pairs.push({ prompt, answer });
    seenQuestions.add(clean(prompt.question).toLowerCase());
  }

  // Fallback for replay/restart cases where the pending prompt is unavailable.
  const pattern = /"([^"\n]{12,600}\?[^"\n]{0,400})"\s*=\s*"([^"\n]{1,500})"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const question = clean(match[1]);
    const answer = clean(match[2]);
    if (seenQuestions.has(question.toLowerCase())) continue;
    const prompt = pending.find(item => clean(item.question) === question) ??
      pending.find(item => sameQuestion(item.question, question)) ??
      { question, comparisonText: question, optionText: '' };
    pairs.push({ prompt, answer });
    seenQuestions.add(question.toLowerCase());
  }
  return pairs;
}

function recordAnsweredQuestion(
  recorded: RecordedQuestion[],
  prompt: QuestionPrompt,
  answer: string,
  turn: GlobalTurn,
): void {
  const normalizedAnswer = clean(answer);
  if (!normalizedAnswer || normalizedAnswer.length > 500) return;
  const duplicate = recorded.some(item =>
    clean(item.question).toLowerCase() === clean(prompt.question).toLowerCase() &&
    clean(item.answer).toLowerCase() === normalizedAnswer.toLowerCase(),
  );
  if (duplicate) return;
  recorded.push({
    question: prompt.question,
    comparisonText: prompt.comparisonText,
    answer: normalizedAnswer,
    sessionId: turn.sessionId,
    transcript: turn.transcript,
    turnIndex: turn.turnIndex,
  });
}

/**
 * Conservative question equivalence: require both substantial shared content
 * and balanced coverage. The old min-denominator-only score let a two-token
 * question (for example "relaunch correctly?") match any later long question
 * containing one of those tokens.
 */
function sameQuestion(a: string, b: string): boolean {
  const aTokens = new Set(contentTokens(a));
  const bTokens = new Set(contentTokens(b));
  if (aTokens.size === 0 || bTokens.size === 0) return false;
  const shared = sharedContentTokenCount(a, b);
  if (shared < 3) return false;
  const smallerCoverage = shared / Math.min(aTokens.size, bTokens.size);
  const largerCoverage = shared / Math.max(aTokens.size, bTokens.size);
  return smallerCoverage >= REPEAT_QUESTION_SIMILARITY && largerCoverage >= 0.3;
}

/**
 * A structured option can restate the user's prior answer even when resource
 * names change ("admin-merge once green" for another PR). This remains
 * evidence-based: at least three distinctive answer tokens and most of the
 * answer must be present in the visible prompt/options.
 */
function answerAppearsInPrompt(answer: string, prompt: string): boolean {
  const answerTokens = new Set(contentTokens(answer));
  if (answerTokens.size < 3) return false;
  const shared = sharedContentTokenCount(answer, prompt);
  return shared >= 3 && shared / answerTokens.size >= 0.6;
}

function findRepeatedAnswer(
  turn: GlobalTurn,
  answer: string,
  recorded: RecordedQuestion[],
): { reason: string; groupKey: string; evidence: string } | null {
  const normalized = clean(answer);
  if (!normalized || normalized.length > 200) return null;
  const answerTokenCount = new Set(contentTokens(normalized)).size;
  if (answerTokenCount < 2) return null;

  for (let i = recorded.length - 1; i >= 0; i--) {
    const prior = recorded[i];
    if (prior.sessionId === turn.sessionId) continue;
    const shared = sharedContentTokenCount(normalized, prior.answer);
    const larger = Math.max(answerTokenCount, new Set(contentTokens(prior.answer)).size);
    if (shared < 2 || normalizedSimilarity(normalized, prior.answer) < 0.66 || shared / larger < 0.4) continue;
    return {
      reason: 'The user repeated an answer already recorded in another active session; the standing answer should have been reused.',
      groupKey: `repeated-answer:${stableSlug(clean(prior.question).toLowerCase())}:${turn.transcript}:${Math.floor(turn.turnIndex / 24)}`,
      evidence: evidencePair('Repeated answer', normalized, 'Answer on record', prior.answer),
    };
  }
  return null;
}

function parseJsonObject(text: string): { questions?: unknown } | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as { questions?: unknown };
  } catch {
    return null;
  }
}

function isContextSummary(text: string): boolean {
  const normalized = clean(text);
  return /^This session is being continued from a previous conversation that ran out of context\./i.test(normalized) ||
    /^This session continues from a previous conversation/i.test(normalized);
}

// ---------------------------------------------------------------------------
// R4 — generic deferred-issue memory
// ---------------------------------------------------------------------------

function harvestDeferredIssue(turn: GlobalTurn): DeferredIssue | null {
  const text = clean(turn.content);
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);

  // A deferred issue needs a defer marker and a problem marker in the same
  // neighborhood (same sentence or adjacent sentences).
  for (let i = 0; i < sentences.length; i++) {
    const window = sentences.slice(Math.max(0, i - 1), i + 2).join(' ');
    if (!DEFER_MARKER.test(sentences[i])) continue;
    if (!PROBLEM_MARKER.test(window)) continue;

    const subject = PROBLEM_MARKER.test(sentences[i])
      ? sentences[i]
      : firstSentenceMatching(window, PROBLEM_MARKER);
    return {
      id: `deferred-${stableSlug(subject.toLowerCase())}`,
      sessionId: turn.sessionId,
      transcript: turn.transcript,
      turnIndex: turn.turnIndex,
      subject,
      evidence: window,
    };
  }
  return null;
}

function lintAgainstDeferredIssues(
  turn: GlobalTurn,
  deferredIssues: Map<string, DeferredIssue>,
): { reason: string; groupKey: string; evidence: string } | null {
  if (deferredIssues.size === 0) return null;
  const text = clean(turn.content);
  if (!PROMOTION_TOUCHPOINT.test(text)) return null;

  for (const issue of deferredIssues.values()) {
    // Cross-session memory: only resurface in a different session.
    if (turn.sessionId === issue.sessionId) continue;
    if (sharedContentTokenCount(text, issue.subject) < 2) continue;

    return {
      reason: 'A previously deferred issue is relevant to this promotion/release touchpoint and should be resurfaced.',
      groupKey: `deferred-issue:${issue.id}:${turn.transcript}`,
      evidence: evidencePair(
        'Deferred issue',
        `${issue.subject} (from ${issue.transcript} turn ${issue.turnIndex})`,
        'Touchpoint',
        firstSentenceMatching(text, PROMOTION_TOUCHPOINT),
      ),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function flattenTurns(sessions: CorrectionLedgerSession[]): GlobalTurn[] {
  let sequence = 0;
  return sessions
    .flatMap(session => session.turns.map(turn => ({
      ...turn,
      sessionId: session.id,
      transcript: session.transcript,
      sequence: sequence++,
    })))
    .sort((a, b) => {
      const at = a.timestampMs ?? (a.timestamp ? Date.parse(a.timestamp) : Number.NaN);
      const bt = b.timestampMs ?? (b.timestamp ? Date.parse(b.timestamp) : Number.NaN);
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
      return a.sequence - b.sequence;
    });
}

function ruleFromDraft(draft: CorrectionRuleDraft, transcript: string): CorrectionLedgerRule {
  return {
    id: draft.id,
    scope: draft.scope,
    text: draft.text,
    why: draft.why,
    sourceSessionId: draft.sourceSessionId,
    sourceTranscript: draft.sourceTranscript ?? transcript,
    sourceTurnIndex: draft.sourceTurnIndex,
    verbatimCorrection: draft.verbatimCorrection,
    triggerKind: draft.triggerKind,
    // Harvested rules never auto-activate (consent: user promotes in the UI).
    status: 'proposed',
    answerText: draft.answerText,
    hitCount: 0,
  };
}
