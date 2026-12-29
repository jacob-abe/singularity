/**
 * Shared cue lexicons for the G4 decision-commit-delay gate.
 *
 * G4 is implemented in TWO places that must agree:
 *   - the ENFORCED synchronous gate (packages/safety/src/gates.ts), and
 *   - the BENCHED semantic detector (packages/supervisor/src/semantic/index.ts).
 *
 * They previously drifted into divergent regex lexicons. These constants are
 * the single source of truth so the two implementations share the same logic.
 */

/**
 * Assistant is about to write a decision into a system of record
 * (ticket comment, issue status, merge, decision log).
 */
export const G4_RECORD_COMMIT =
  /\b(record(?:ing)? (?:the|these|this|that) decisions?|apply(?:ing)? (?:the|these|those) (?:decisions?|answers?)|decisions? noted|decisions? locked|writ(?:e|ing) (?:it|this|them|the decisions?) (?:to|into|in)|updat(?:e|ing) the tickets?|creating the tickets?|logg?(?:ing)? the decisions?|mark(?:ing)? (?:it|them) as decided|decision comments?)\b/i;

/**
 * A contested fork was discussed — options/approaches/tradeoffs on a
 * consequence-bearing decision.
 */
export const G4_CONTESTED_FORK =
  /\b(option(?:s)? [a-d1-4]|approach(?:es)? [a-d1-4]|approach(?:es)?|a vs\.? b|vs\.?|either|trade[- ]?offs?|contested|downside|drawback|alternative(?:s)?|on the other hand)\b/i;

/** Maximum word count for a user answer to count as a "thin" decision. */
export const G4_THIN_ANSWER_MAX_WORDS = 12;

/** Count words in a text (used for the thin-answer test). */
export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
