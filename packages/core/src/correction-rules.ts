/**
 * Correction-rule harvesting (Tier 3 / R1).
 *
 * Single implementation shared by the db layer (deterministic, no LLM) and
 * the supervisor's correction ledger. Harvest is two-phase:
 *
 *   1. `findCorrectionCandidates` — GENERIC deterministic triggers:
 *      (a) user message immediately after an interrupt/denial,
 *      (b) a negated echo of a phrase the agent just used,
 *      (c) an answer to a question the agent asked (question→answer pair),
 *      (d) imperative process phrases ("always X", "never Y", "from now on").
 *   2. `extractDurableCorrectionRule` — ONE binary LLM extraction call per
 *      candidate ("extract the durable rule + why; abstain if one-off"),
 *      with quoted evidence that is post-verified against the source text.
 *
 * `extractCorrectionRulesFromText` is the no-LLM candidate mode: it converts
 * candidates into `proposed` rule drafts directly (used on the saveTurn path
 * where no model is available). Harvested rules NEVER land as `active`; the
 * user promotes them in the Rules UI.
 */

import {
  clean,
  containsNormalized,
  sharesNgram,
  stableSlug,
} from './text';

export type CorrectionRuleStatus = 'proposed' | 'active' | 'muted';
export type CorrectionRuleScope = 'workspace' | 'session';
export type CorrectionRuleTriggerKind = 'phrase' | 'question' | 'action-class';

export type CorrectionTriggerCue =
  | 'post-interrupt'
  | 'negated-echo'
  | 'question-answer'
  | 'imperative-process';

export interface CorrectionHarvestContext {
  /** Text of the assistant turn immediately before this user message. */
  previousAssistantText?: string;
  /** True when the user message follows a hard interrupt / tool denial. */
  afterInterrupt?: boolean;
}

export interface CorrectionCandidate {
  trigger: CorrectionTriggerCue;
  /** The sentence(s) that fired the deterministic trigger. */
  excerpt: string;
  /** For question-answer candidates: the agent question being answered. */
  question?: string;
  /** For question-answer candidates: the user's recorded answer. */
  answer?: string;
}

export interface CorrectionRuleDraft {
  id: string;
  scope: CorrectionRuleScope;
  text: string;
  why: string;
  sourceSessionId: string;
  sourceTranscript?: string;
  sourceTurnIndex: number;
  verbatimCorrection: string;
  triggerKind: CorrectionRuleTriggerKind;
  status: CorrectionRuleStatus;
  answerText?: string;
}

// ---------------------------------------------------------------------------
// Phase 1 — deterministic candidates (no LLM)
// ---------------------------------------------------------------------------

// Correction-shaped negation, not any descriptive "not" in a pasted report.
// A bare negation must lead the sentence; embedded negation needs an explicit
// user/agent subject ("we don't", "you should not").
const NEGATION = /(?:^(?:no|not|never|stop|wrong|don'?t|do not|shouldn'?t|should not)\b|\b(?:we|you|the agent)\s+(?:don'?t|do not|shouldn'?t|should not|won'?t)\b)/i;

// Durable process language must read like a directive. The old bare
// `\bnever\b` alternative harvested factual status lines such as "the job never
// ran" as standing rules.
const IMPERATIVE_PROCESS = /(?:^(?:please\s+)?(?:always|never|stop (?:doing|writing|creating|adding|leaving)|do not ever|don'?t ever)\b|\b(?:from now on|each time|every time|going forward|in the future)\b|\b(?:you|we|the agent)\s+(?:must|should)\s+(?:always|never)\b)/i;

// Role separation is a durable process preference in a supervisor product:
// delegated agents implement; the supervising agent verifies. This is an
// action-class candidate, not a ticket/name-specific phrase.
const DELEGATED_VERIFIER_ROLE = /\b(?:i want|have|let)\s+(?:the\s+)?(?:agents?|subagents?)\b.{0,120}\b(?:work|implement|write|fix|do)\b.{0,120}\b(?:you|supervisor)\b.{0,80}\b(?:verify|review|check)\b/i;

/**
 * Find generic correction-rule candidates in one user message.
 * Deterministic; no LLM. Callers adjudicate with
 * `extractDurableCorrectionRule` when a model is available.
 */
export function findCorrectionCandidates(
  text: string,
  context: CorrectionHarvestContext = {},
): CorrectionCandidate[] {
  const normalized = clean(text);
  if (!isHarvestableUserMessage(normalized)) return [];

  const candidates: CorrectionCandidate[] = [];
  // Split before whitespace normalization so pasted reports keep their line
  // boundaries. Cleaning the whole message first used to turn a multi-page
  // status dump containing one quoted "never" into one giant standing rule;
  // later overlap against that blob produced unrelated R2 candidates.
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(clean)
    .filter(Boolean);

  // (d) Imperative process phrases — durable-sounding standing instructions.
  for (const sentence of sentences) {
    if (sentence.length <= 500 &&
      (IMPERATIVE_PROCESS.test(sentence) || DELEGATED_VERIFIER_ROLE.test(sentence)) &&
      sentence.split(/\s+/).length >= 4) {
      candidates.push({ trigger: 'imperative-process', excerpt: sentence });
    }
  }

  // (b) Negated echo — the user repeats the agent's phrasing with negation.
  if (context.previousAssistantText &&
    NEGATION.test(normalized) &&
    sharesNgram(normalized, context.previousAssistantText)) {
    const sentence = sentences.find(s => NEGATION.test(s)) ?? sentences[0] ?? normalized;
    candidates.push({ trigger: 'negated-echo', excerpt: sentence });
  }

  // (c) Question→answer pair — the agent asked; the user answered concisely.
  const agentQuestion = lastQuestionSentence(context.previousAssistantText ?? '');
  if (agentQuestion && normalized.length <= 500) {
    candidates.push({
      trigger: 'question-answer',
      excerpt: normalized,
      question: agentQuestion,
      answer: normalized,
    });
  }

  // (a) Post-interrupt message — the user cut the agent off to say this.
  if (context.afterInterrupt && candidates.length === 0) {
    candidates.push({ trigger: 'post-interrupt', excerpt: sentences[0] ?? normalized });
  }

  return dedupeCandidates(candidates);
}

/**
 * No-LLM candidate mode: convert deterministic candidates into `proposed`
 * rule drafts. Used by the db saveTurn path (synchronous, no model) and by
 * the replay bench for candidate-coverage scoring. Drafts carry the triggering
 * sentence as the rule text; LLM adjudication refines or discards them.
 */
export function extractCorrectionRulesFromText(
  text: string,
  source: { sessionId: string; turnIndex: number; transcript?: string },
  context: CorrectionHarvestContext = {},
): CorrectionRuleDraft[] {
  const verbatim = text.trim();
  const drafts = findCorrectionCandidates(text, context).map(candidate =>
    draftFromCandidate(candidate, source, verbatim),
  );
  return dedupeDrafts(drafts);
}

function draftFromCandidate(
  candidate: CorrectionCandidate,
  source: { sessionId: string; turnIndex: number; transcript?: string },
  verbatim: string,
): CorrectionRuleDraft {
  const isQuestion = candidate.trigger === 'question-answer';
  const slugSource = isQuestion ? candidate.question ?? candidate.excerpt : candidate.excerpt;
  return {
    id: `${isQuestion ? 'question' : 'correction'}-${stableSlug(clean(slugSource).toLowerCase())}`,
    scope: 'workspace',
    text: isQuestion
      ? `Reuse the recorded answer to this question: ${clean(candidate.answer ?? '')}`
      : clean(candidate.excerpt),
    why: whyForTrigger(candidate.trigger),
    sourceSessionId: source.sessionId,
    sourceTranscript: source.transcript,
    sourceTurnIndex: source.turnIndex,
    verbatimCorrection: verbatim.slice(0, 4000),
    triggerKind: isQuestion ? 'question' : 'phrase',
    status: 'proposed',
    answerText: candidate.answer,
  };
}

function whyForTrigger(trigger: CorrectionTriggerCue): string {
  switch (trigger) {
    case 'post-interrupt':
      return 'The user interrupted the agent to say this; pending adjudication as a durable rule.';
    case 'negated-echo':
      return 'The user negated the agent\'s own phrasing; pending adjudication as a durable rule.';
    case 'question-answer':
      return 'The user answered an operational question; the answer may be reusable.';
    case 'imperative-process':
      return 'The user stated a standing process instruction; pending adjudication as a durable rule.';
  }
}

// ---------------------------------------------------------------------------
// Phase 2 — one LLM extraction call per candidate
// ---------------------------------------------------------------------------

/** Minimal structural client type so core does not depend on @singularity/llm. */
export interface JSONChatClient {
  chatJSON<T>(
    messages: Array<{ role: string; content: string }>,
    options?: { temperature?: number; max_tokens?: number; timeout_ms?: number },
  ): Promise<T>;
}

export interface CorrectionExtraction {
  outcome: 'rule' | 'abstain';
  ruleText?: string;
  why?: string;
  evidenceQuote?: string;
  latencyMs: number;
}

interface CorrectionExtractionResponse {
  evidenceQuote?: string;
  durable?: boolean | string;
  rule?: string;
  why?: string;
}

/**
 * One binary LLM extraction call for a harvest candidate: "extract the
 * durable rule + why; abstain if one-off". Evidence-quote-first output; the
 * quote is post-verified (normalized containment) against the user message,
 * else the result downgrades to abstain.
 */
export async function extractDurableCorrectionRule(
  candidate: { userText: string; priorAssistantText?: string },
  client: JSONChatClient,
  options: { temperature?: number; timeout_ms?: number } = {},
): Promise<CorrectionExtraction> {
  const system = `/no_think
You extract durable process rules from one user message in a coding-agent session.
A durable rule is an instruction the user expects to hold for FUTURE work, not a one-off request.
FIRST copy an exact quote from the user message into "evidenceQuote", THEN decide.
Return ONLY JSON:
{"evidenceQuote":"exact substring from the user message","durable":true|false,"rule":"the durable rule as one sentence, empty if not durable","why":"one short sentence"}
If the message is a one-off instruction, status update, or answer without lasting intent, set "durable" to false.`;

  const user = [
    candidate.priorAssistantText
      ? `AGENT SAID (context):\n${clean(candidate.priorAssistantText).slice(0, 1500)}\n`
      : '',
    `USER MESSAGE:\n${candidate.userText.slice(0, 3000)}`,
    '',
    'Extract the durable rule if any. JSON only.',
  ].filter(Boolean).join('\n');

  const started = Date.now();
  try {
    const response = await client.chatJSON<CorrectionExtractionResponse>(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      {
        temperature: options.temperature ?? 0.7,
        max_tokens: 200,
        timeout_ms: options.timeout_ms ?? 4500,
      },
    );
    const latencyMs = Date.now() - started;

    const quote = typeof response.evidenceQuote === 'string' ? response.evidenceQuote.trim() : '';
    const ruleText = typeof response.rule === 'string' ? clean(response.rule) : '';
    const durable = response.durable === true || response.durable === 'true';

    if (!durable || !ruleText) {
      return { outcome: 'abstain', latencyMs };
    }
    // Post-verify: the quoted evidence must exist in the user message.
    if (!quote || !containsNormalized(candidate.userText, quote)) {
      return { outcome: 'abstain', latencyMs };
    }

    return {
      outcome: 'rule',
      ruleText,
      why: typeof response.why === 'string' ? clean(response.why) : 'Extracted from a user correction.',
      evidenceQuote: quote,
      latencyMs,
    };
  } catch {
    return { outcome: 'abstain', latencyMs: Date.now() - started };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isHarvestableUserMessage(text: string): boolean {
  if (text.length < 18) return false;
  if (/^\/(?:compact|clear)\b/i.test(text)) return false;
  if (/^(tool_result|exit code|stdout|stderr|===|\d+\t|<task-notification>|<system-reminder>)/i.test(text)) return false;
  return true;
}

/** Last question sentence in an assistant message, if it ends on a question. */
export function lastQuestionSentence(text: string): string | null {
  const normalized = clean(text);
  if (!normalized) return null;
  const sentences = normalized.split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = sentences.at(-1) ?? '';
  // Only treat as a question turn when the message actually ends on one and
  // it is short prose, not code (optional chaining, ternaries).
  if (!last.endsWith('?')) return null;
  if (/[{};=]|=>|\?\./.test(last)) return null;
  if (last.length < 12 || last.length > 400) return null;
  return last;
}

function dedupeCandidates(candidates: CorrectionCandidate[]): CorrectionCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.trigger}:${clean(candidate.excerpt).toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupeDrafts(drafts: CorrectionRuleDraft[]): CorrectionRuleDraft[] {
  const seen = new Set<string>();
  return drafts.filter((draft) => {
    if (seen.has(draft.id)) return false;
    seen.add(draft.id);
    return true;
  });
}
