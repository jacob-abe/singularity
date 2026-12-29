/**
 * Rule Engine
 *
 * Manages the lifecycle of parsed rules: loading from markdown files or
 * directories, querying by category or context, toggling, and pattern
 * evaluation.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Rule, RulePrompt, EvaluationFrequency } from '@singularity/core';
import type { IRuleEngine } from './index';
import { parseMarkdownRules } from './parser';

export class RuleEngine implements IRuleEngine {
  private rules: Map<string, Rule> = new Map();
  private sourceFiles: Map<string, Rule[]> = new Map();

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  /**
   * Parse a single markdown file, add discovered rules to the internal store,
   * and return the newly added rules. Duplicate rule IDs are skipped.
   */
  async loadFromMarkdown(filePath: string): Promise<Rule[]> {
    const absolutePath = path.resolve(filePath);
    const content = fs.readFileSync(absolutePath, 'utf-8');
    const parsed = parseMarkdownRules(content, absolutePath);

    const added: Rule[] = [];
    for (const rule of parsed) {
      if (!this.rules.has(rule.id)) {
        this.rules.set(rule.id, rule);
        added.push(rule);
      }
    }

    // Track which file produced which rules
    const existing = this.sourceFiles.get(absolutePath) ?? [];
    this.sourceFiles.set(absolutePath, [...existing, ...added]);

    return added;
  }

  /**
   * Recursively discover all `.md` files in a directory and parse each one.
   * Returns the combined list of all newly added rules.
   */
  async loadFromDirectory(dirPath: string): Promise<Rule[]> {
    const absoluteDir = path.resolve(dirPath);
    const entries = fs.readdirSync(absoluteDir, { recursive: true }) as string[];

    const mdFiles = entries
      .filter((entry) => entry.endsWith('.md'))
      .map((entry) => path.join(absoluteDir, entry));

    const allAdded: Rule[] = [];
    for (const filePath of mdFiles) {
      const added = await this.loadFromMarkdown(filePath);
      allAdded.push(...added);
    }

    return allAdded;
  }

  /** Add a rule programmatically (for tests or dynamic rule creation). */
  addRule(rule: Rule): void {
    this.rules.set(rule.id, rule);
  }

  // ---------------------------------------------------------------------------
  // Query
  // ---------------------------------------------------------------------------

  /** Return all enabled rules. */
  getActiveRules(): Rule[] {
    return Array.from(this.rules.values()).filter((r) => r.enabled);
  }

  /** Return all rules regardless of enabled state. */
  getAllRules(): Rule[] {
    return Array.from(this.rules.values());
  }

  /** Filter rules by category (case-insensitive). */
  getRulesByCategory(category: string): Rule[] {
    const lower = category.toLowerCase();
    return Array.from(this.rules.values()).filter(
      (r) => r.category.toLowerCase() === lower,
    );
  }

  /** Get a single rule by its ID, or undefined if not found. */
  getRule(ruleId: string): Rule | undefined {
    return this.rules.get(ruleId);
  }

  // ---------------------------------------------------------------------------
  // Mutation
  // ---------------------------------------------------------------------------

  /** Enable or disable a rule by ID. */
  toggleRule(ruleId: string, enabled: boolean): void {
    const rule = this.rules.get(ruleId);
    if (rule) {
      rule.enabled = enabled;
    }
  }

  /** Remove a single rule by ID, including any source-file bookkeeping. */
  removeRule(ruleId: string): void {
    this.rules.delete(ruleId);
    for (const [sourceFile, rules] of this.sourceFiles) {
      const remaining = rules.filter(rule => rule.id !== ruleId);
      if (remaining.length === 0) this.sourceFiles.delete(sourceFile);
      else if (remaining.length !== rules.length) this.sourceFiles.set(sourceFile, remaining);
    }
  }

  /** Remove all rules that originated from a specific source file. */
  removeRulesFromFile(filePath: string): void {
    const absolutePath = path.resolve(filePath);
    const rulesFromFile = this.sourceFiles.get(absolutePath);
    if (!rulesFromFile) return;

    for (const rule of rulesFromFile) {
      this.rules.delete(rule.id);
    }
    this.sourceFiles.delete(absolutePath);
  }

  /** Remove all rules and reset internal state. */
  clear(): void {
    this.rules.clear();
    this.sourceFiles.clear();
  }

  // ---------------------------------------------------------------------------
  // Pattern evaluation
  // ---------------------------------------------------------------------------

  /**
   * Check if `text` matches `pattern`.
   *  - If pattern starts with `/`, treat it as a regex (e.g. `/console\.log/i`).
   *  - Otherwise, perform a case-insensitive substring match.
   */
  evaluatePattern(text: string, pattern: string): boolean {
    if (pattern.startsWith('/')) {
      // Parse regex pattern: /expression/flags
      const lastSlash = pattern.lastIndexOf('/');
      if (lastSlash > 0) {
        const expression = pattern.substring(1, lastSlash);
        const flags = pattern.substring(lastSlash + 1);
        try {
          const regex = new RegExp(expression, flags);
          return regex.test(text);
        } catch {
          // Invalid regex falls through to substring match
        }
      }
    }

    return text.toLowerCase().includes(pattern.toLowerCase());
  }

  // ---------------------------------------------------------------------------
  // Context-aware rule selection
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Frequency-based filtering for evaluation
  // ---------------------------------------------------------------------------

  /**
   * Get rules that should be evaluated given the current context.
   * Filters by evaluation frequency.
   */
  getRulesForEvaluation(context: {
    hasDetectorHint?: boolean;
    phaseChanged?: boolean;
    turnsSinceLastEval?: number;
  }): Rule[] {
    const active = this.getActiveRules();

    return active.filter(rule => {
      // If the rule has an evaluation frequency (RulePrompt), filter by it
      if (isRulePrompt(rule)) {
        switch (rule.evaluationFrequency) {
          case 'every_turn':
            return true;
          case 'every_n_turns':
            return true; // Caller controls cadence
          case 'on_detector_hint':
            return context.hasDetectorHint || (context.turnsSinceLastEval && context.turnsSinceLastEval >= 5);
          case 'on_phase_change':
            return context.phaseChanged || (context.turnsSinceLastEval && context.turnsSinceLastEval >= 10);
          default:
            return true;
        }
      }
      // Legacy rules without frequency: always evaluate
      return true;
    });
  }

  /**
   * Return rules relevant to the current working context.
   *
   * Heuristics:
   *  - Editing test files -> include quality rules
   *  - In planning/design phase -> include workflow rules
   *  - Editing source files -> include architecture rules
   *  - Otherwise return all active rules
   */
  getRulesForContext(context: {
    currentPhase?: string;
    fileBeingEdited?: string;
    toolBeingUsed?: string;
  }): Rule[] {
    const active = this.getActiveRules();
    const matched: Set<Rule> = new Set();

    const { currentPhase, fileBeingEdited, toolBeingUsed } = context;

    // Phase-based matching
    if (currentPhase) {
      const phaseLower = currentPhase.toLowerCase();
      if (
        phaseLower.includes('plan') ||
        phaseLower.includes('design') ||
        phaseLower.includes('review')
      ) {
        for (const rule of active) {
          if (rule.category === 'workflow') matched.add(rule);
        }
      }
      if (phaseLower.includes('implement') || phaseLower.includes('code')) {
        for (const rule of active) {
          if (rule.category === 'architecture' || rule.category === 'quality') {
            matched.add(rule);
          }
        }
      }
      if (phaseLower.includes('test')) {
        for (const rule of active) {
          if (rule.category === 'quality') matched.add(rule);
        }
      }
    }

    // File-based matching
    if (fileBeingEdited) {
      const fileLower = fileBeingEdited.toLowerCase();
      if (
        fileLower.includes('test') ||
        fileLower.includes('spec') ||
        fileLower.includes('.test.') ||
        fileLower.includes('.spec.')
      ) {
        for (const rule of active) {
          if (rule.category === 'quality') matched.add(rule);
        }
      }
      if (
        fileLower.endsWith('.ts') ||
        fileLower.endsWith('.tsx') ||
        fileLower.endsWith('.js') ||
        fileLower.endsWith('.jsx')
      ) {
        for (const rule of active) {
          if (rule.category === 'architecture') matched.add(rule);
        }
      }
    }

    // Tool-based matching
    if (toolBeingUsed) {
      const toolLower = toolBeingUsed.toLowerCase();
      if (toolLower.includes('git') || toolLower.includes('commit')) {
        for (const rule of active) {
          if (rule.category === 'quality' || rule.category === 'workflow') {
            matched.add(rule);
          }
        }
      }
    }

    // If no contextual match was found, return all active rules
    if (matched.size === 0) {
      return active;
    }

    // Always include behavioral and scope rules when context is provided
    for (const rule of active) {
      if (rule.category === 'behavioral' || rule.category === 'scope') {
        matched.add(rule);
      }
    }

    return Array.from(matched);
  }
}

function isRulePrompt(rule: Rule): rule is RulePrompt {
  return 'evaluationPrompt' in rule;
}
