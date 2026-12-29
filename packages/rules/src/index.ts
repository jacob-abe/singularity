/**
 * @singularity/rules - Markdown Rule Parser & Engine
 *
 * Parses CLAUDE.md, codex-style, and general markdown files into structured
 * Rule objects and provides a queryable engine for rule management.
 */

import type { Rule } from '@singularity/core';

// ---------------------------------------------------------------------------
// Public interface (contract for consumers)
// ---------------------------------------------------------------------------

export interface IRuleEngine {
  loadFromMarkdown(filePath: string): Promise<Rule[]>;
  getActiveRules(): Rule[];
  evaluatePattern(text: string, pattern: string): boolean;
}

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------

export { RuleEngine } from './engine';
export { parseMarkdownRules, parseRuleFile } from './parser';

