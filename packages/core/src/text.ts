/**
 * Shared text utilities for detectors, evidence handling, and quote
 * verification. Single implementation — supervisor, safety, and db layers
 * import from here instead of re-declaring local copies.
 */

/** Collapse whitespace and trim. */
export function clean(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Single evidence-compaction cap shared by every detector tier. */
export const MAX_EVIDENCE_CHARS = 700;

/** Compact a detector evidence string to the shared cap. */
export function compactEvidence(text: string, maxChars: number = MAX_EVIDENCE_CHARS): string {
  return clean(text).slice(0, maxChars);
}

/**
 * Normalize text for containment/similarity checks: lowercase, strip
 * punctuation and smart quotes, collapse whitespace.
 */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’“”]/g, "'")
    .replace(/[^a-z0-9\s']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalized containment: does `haystack` contain `needle` after both are
 * normalized (case, punctuation, whitespace)? Falls back to a token-sequence
 * check so lightly paraphrased quotes (dropped punctuation, curly quotes,
 * minor spacing) still verify, while invented quotes do not.
 */
export function containsNormalized(haystack: string, needle: string): boolean {
  const h = normalizeForMatch(haystack);
  const n = normalizeForMatch(needle);
  if (n.length === 0) return false;
  if (h.includes(n)) return true;

  // Fuzzy fallback: at least 80% of the needle's distinctive tokens must
  // appear in the haystack, and the needle must have enough substance for
  // the ratio to mean anything.
  const needleTokens = n.split(' ').filter(token => token.length >= 3);
  if (needleTokens.length < 3) return false;
  const haystackTokens = new Set(h.split(' '));
  const present = needleTokens.filter(token => haystackTokens.has(token)).length;
  return present / needleTokens.length >= 0.8;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was',
  'were', 'have', 'has', 'had', 'not', 'but', 'all', 'can', 'will', 'would',
  'should', 'could', 'they', 'them', 'then', 'than', 'its', 'it\'s', 'into',
  'out', 'about', 'just', 'also', 'been', 'from', 'when', 'what', 'which',
  'who', 'how', 'why', 'where', 'there', 'here', 'does', 'did', 'done',
  'let', 'lets', 'let\'s', 'get', 'got', 'our', 'their', 'his', 'her',
]);

/** Distinctive content tokens of a text (stop words and short tokens removed). */
export function contentTokens(text: string): string[] {
  return normalizeForMatch(text)
    .split(' ')
    .filter(token => token.length >= 3 && !STOP_WORDS.has(token));
}

/**
 * Symmetric token-overlap similarity in [0, 1] over distinctive content
 * tokens. Used for repeat-question detection and topic matching.
 */
export function normalizedSimilarity(a: string, b: string): number {
  const ta = new Set(contentTokens(a));
  const tb = new Set(contentTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const token of ta) {
    if (tb.has(token)) shared++;
  }
  return shared / Math.min(ta.size, tb.size);
}

/** Count of shared distinctive content tokens between two texts. */
export function sharedContentTokenCount(a: string, b: string): number {
  const ta = new Set(contentTokens(a));
  const tb = new Set(contentTokens(b));
  let shared = 0;
  for (const token of ta) {
    if (tb.has(token)) shared++;
  }
  return shared;
}

/**
 * Does `text` echo a token n-gram (default 3 consecutive content-bearing
 * tokens) from `source`? Used by the negated-echo correction trigger.
 */
export function sharesNgram(text: string, source: string, n = 3): boolean {
  const sourceTokens = normalizeForMatch(source).split(' ').filter(Boolean);
  if (sourceTokens.length < n) return false;
  const textNorm = ` ${normalizeForMatch(text)} `;
  for (let i = 0; i + n <= sourceTokens.length; i++) {
    const gram = sourceTokens.slice(i, i + n).join(' ');
    // Skip grams made entirely of stop words — they match everything.
    if (sourceTokens.slice(i, i + n).every(token => STOP_WORDS.has(token) || token.length < 3)) continue;
    if (textNorm.includes(` ${gram} `)) return true;
  }
  return false;
}

/** Split into sentences and return the first one matching the pattern. */
export function firstSentenceMatching(text: string, pattern: RegExp, fallbackChars = 280): string {
  const normalized = clean(text);
  const sentences = normalized.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
  return sentences.find(sentence => pattern.test(sentence)) ?? normalized.slice(0, fallbackChars);
}

/** Like firstSentenceMatching but returns '' when nothing matches. */
export function matchingSentence(text: string, pattern: RegExp): string {
  const normalized = clean(text);
  const sentences = normalized.split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
  return sentences.find(sentence => pattern.test(sentence)) ?? '';
}

/** Extract a window of text around the first match of the pattern. */
export function excerptAroundPattern(text: string, pattern: RegExp, radius: number): string {
  const match = pattern.exec(text);
  if (!match || match.index === undefined) return '';
  const start = Math.max(0, match.index - radius);
  const end = Math.min(text.length, match.index + match[0].length + radius);
  return clean(text.slice(start, end));
}

/** Format a labelled quote pair for detector evidence strings. */
export function evidencePair(leftLabel: string, left: string, rightLabel: string, right: string): string {
  return `${leftLabel}: "${cleanQuote(left)}" | ${rightLabel}: "${cleanQuote(right)}"`;
}

function cleanQuote(text: string): string {
  return clean(text).slice(0, 320).replace(/"/g, "'");
}

/** Stable short slug for deterministic ids derived from text. */
export function stableSlug(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}
