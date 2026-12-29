/**
 * Markdown Rule File Parser
 *
 * Parses markdown files (CLAUDE.md, codex-style, general, and new evaluation
 * prompt format) and extracts structured Rule objects.
 *
 * Supports four formats:
 *   1. CLAUDE.md - headers as categories, bullets as rules
 *   2. Codex-style - structured metadata (Category, Detection, Pattern)
 *   3. General markdown - headers as categories, bullets as rules
 *   4. Evaluation prompt format - full rule with evaluation prompt, frequency,
 *      and on-violation behavior
 */

import * as fs from 'fs';
import * as crypto from 'crypto';
import type { Rule, RuleDetectionMethod, RulePrompt, EvaluationFrequency } from '@singularity/core';

// ---------------------------------------------------------------------------
// Category inference
// ---------------------------------------------------------------------------

const CATEGORY_MAP: Record<string, string> = {
  'quality': 'quality',
  'code quality': 'quality',
  'testing': 'quality',
  'tests': 'quality',
  'testing guidelines': 'quality',
  'workflow': 'workflow',
  'process': 'workflow',
  'steps': 'workflow',
  'architecture': 'architecture',
  'design': 'architecture',
  'structure': 'architecture',
  'architecture rules': 'architecture',
  'behavioral': 'behavioral',
  'behavior': 'behavioral',
  'rules': 'behavioral',
  'scope': 'scope',
  'boundaries': 'scope',
};

/**
 * Map a markdown header string to a normalized category.
 */
export function inferCategory(headerText: string): string {
  const normalized = headerText.replace(/^#+\s*/, '').trim().toLowerCase();
  return CATEGORY_MAP[normalized] ?? normalized;
}

// ---------------------------------------------------------------------------
// Detection method inference
// ---------------------------------------------------------------------------

const HEURISTIC_KEYWORDS = /\b(always|never|must|require|required|before|after)\b/i;

/**
 * Infer detection method from the rule text.
 */
export function inferDetectionMethod(ruleText: string): RuleDetectionMethod {
  if (/pattern\s*:/i.test(ruleText) || /\/[^/]+\/[gimsuy]*/.test(ruleText)) {
    return 'pattern';
  }
  if (HEURISTIC_KEYWORDS.test(ruleText)) {
    return 'heuristic';
  }
  return 'llm';
}

// ---------------------------------------------------------------------------
// Pattern extraction
// ---------------------------------------------------------------------------

/**
 * Extract an explicit pattern from rule text.
 */
export function extractPattern(ruleText: string): string | undefined {
  const backtickMatch = ruleText.match(/pattern\s*:\s*`([^`]+)`/i);
  if (backtickMatch) {
    return backtickMatch[1];
  }

  const plainMatch = ruleText.match(/pattern\s*:\s*(.+)/i);
  if (plainMatch) {
    return plainMatch[1].trim();
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// ID generation
// ---------------------------------------------------------------------------

function generateRuleId(content: string): string {
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  return `rule-${hash.substring(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Codex-style metadata extraction
// ---------------------------------------------------------------------------

interface CodexMeta {
  category?: string;
  detection?: RuleDetectionMethod;
  pattern?: string;
}

function extractCodexMeta(lines: string[]): CodexMeta {
  const meta: CodexMeta = {};

  for (const line of lines) {
    const categoryMatch = line.match(/\*\*category\*\*\s*:\s*(.+)/i);
    if (categoryMatch) {
      meta.category = categoryMatch[1].trim().toLowerCase();
      continue;
    }

    const detectionMatch = line.match(/\*\*detection\*\*\s*:\s*(.+)/i);
    if (detectionMatch) {
      const value = detectionMatch[1].trim().toLowerCase();
      if (['pattern', 'llm', 'heuristic', 'composite'].includes(value)) {
        meta.detection = value as RuleDetectionMethod;
      }
      continue;
    }

    const patternMatch = line.match(/\*\*pattern\*\*\s*:\s*(.+)/i);
    if (patternMatch) {
      meta.pattern = patternMatch[1].trim();
    }
  }

  return meta;
}

// ---------------------------------------------------------------------------
// New evaluation prompt format parser
// ---------------------------------------------------------------------------

interface EvalMeta {
  category?: string;
  severity?: string;
  frequency?: EvaluationFrequency;
  description?: string;
  evaluationPrompt?: string;
  action?: string;
  interventionTemplate?: string;
}

/**
 * Check if this markdown content uses the new evaluation prompt format.
 * Detected by the presence of "## Evaluation Prompt" section.
 */
function isEvaluationPromptFormat(content: string): boolean {
  return /^##\s+Evaluation Prompt/mi.test(content);
}

/**
 * Parse a single rule file in the new evaluation prompt format.
 */
function parseEvaluationPromptRule(content: string, sourceFile: string): RulePrompt | null {
  const lines = content.split('\n');
  const meta: EvalMeta = {};
  let ruleName = '';

  // Parse the H1 title
  const titleMatch = content.match(/^#\s+(.+)/m);
  if (titleMatch) {
    ruleName = titleMatch[1].trim();
  }

  // Parse metadata fields (bold key-value pairs)
  const categoryMatch = content.match(/\*\*Category\*\*\s*:\s*(.+)/i);
  if (categoryMatch) meta.category = categoryMatch[1].trim().toLowerCase();

  const severityMatch = content.match(/\*\*Severity\*\*\s*:\s*(.+)/i);
  if (severityMatch) meta.severity = severityMatch[1].trim().toLowerCase();

  const frequencyMatch = content.match(/\*\*Frequency\*\*\s*:\s*(.+)/i);
  if (frequencyMatch) {
    const freq = frequencyMatch[1].trim().toLowerCase().replace(/\s+/g, '_');
    if (['every_turn', 'every_n_turns', 'on_detector_hint', 'on_phase_change'].includes(freq)) {
      meta.frequency = freq as EvaluationFrequency;
    }
  }

  // Extract sections by H2 headers
  const sections: Record<string, string> = {};
  let currentSection = '';
  let sectionContent: string[] = [];

  for (const line of lines) {
    const h2Match = line.match(/^##\s+(.+)/);
    if (h2Match) {
      if (currentSection) {
        sections[currentSection] = sectionContent.join('\n').trim();
      }
      currentSection = h2Match[1].trim();
      sectionContent = [];
      continue;
    }
    if (currentSection) {
      sectionContent.push(line);
    }
  }
  if (currentSection) {
    sections[currentSection] = sectionContent.join('\n').trim();
  }

  meta.description = sections['Description'];
  meta.evaluationPrompt = sections['Evaluation Prompt'];

  // Parse On Violation section
  const onViolation = sections['On Violation'] || '';
  const actionMatch = onViolation.match(/\*\*Action\*\*\s*:\s*(.+)/i);
  if (actionMatch) meta.action = actionMatch[1].trim().toLowerCase();

  const interventionMatch = onViolation.match(/\*\*Intervention\*\*\s*:\s*(.+)/i);
  if (interventionMatch) meta.interventionTemplate = interventionMatch[1].trim();

  if (!ruleName) return null;

  const validSeverities = ['low', 'medium', 'high', 'critical'];
  const parsedSeverity = validSeverities.includes(meta.severity || '')
    ? meta.severity as 'low' | 'medium' | 'high' | 'critical'
    : 'medium';

  return {
    id: generateRuleId(`${sourceFile}:${ruleName}`),
    name: ruleName,
    description: meta.description,
    category: meta.category || 'behavioral',
    severity: parsedSeverity,
    detectionMethod: 'llm',
    sourceFile,
    enabled: true,
    evaluationPrompt: meta.evaluationPrompt || `Check if "${ruleName}" is being followed.`,
    evaluationFrequency: meta.frequency || 'on_detector_hint',
    onViolation: {
      action: (meta.action === 'intervene' ? 'intervene' : meta.action === 'log' ? 'log' : 'alert') as 'alert' | 'intervene' | 'log',
      interventionTemplate: meta.interventionTemplate,
    },
  };
}

// ---------------------------------------------------------------------------
// Main parser
// ---------------------------------------------------------------------------

/**
 * Parse markdown content into an array of Rule objects.
 *
 * If the content uses the new evaluation prompt format (has "## Evaluation Prompt"),
 * it returns RulePrompt objects. Otherwise, uses the legacy parsing strategies.
 */
export function parseMarkdownRules(content: string, sourceFile: string): Rule[] {
  // Check for new evaluation prompt format
  if (isEvaluationPromptFormat(content)) {
    const rule = parseEvaluationPromptRule(content, sourceFile);
    return rule ? [rule] : [];
  }

  // Legacy parsing
  const rules: Rule[] = [];
  const lines = content.split('\n');

  let currentCategory = 'general';
  let currentHeaderText = '';

  let codexRuleName: string | null = null;
  let codexBulletLines: string[] = [];

  function flushCodexBlock(): void {
    if (!codexRuleName) return;

    const meta = extractCodexMeta(codexBulletLines);
    const ruleText = codexBulletLines
      .filter((l) => !l.match(/\*\*(category|detection|pattern)\*\*/i))
      .map((l) => l.replace(/^-\s*/, '').trim())
      .filter(Boolean)
      .join(' ');

    const fullText = ruleText || codexRuleName;
    const description = ruleText || undefined;

    const rule: Rule = {
      id: generateRuleId(`${sourceFile}:${codexRuleName}`),
      name: codexRuleName,
      description,
      category: meta.category ?? inferCategory(currentHeaderText),
      detectionMethod: meta.detection ?? inferDetectionMethod(fullText),
      pattern: meta.pattern ?? extractPattern(fullText),
      sourceFile,
      enabled: true,
    };

    rules.push(rule);

    codexRuleName = null;
    codexBulletLines = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // --- Header lines ---
    const headerMatch = line.match(/^(#{1,6})\s+(.+)/);
    if (headerMatch) {
      flushCodexBlock();

      const headerText = headerMatch[2].trim();
      currentHeaderText = headerText;

      const codexMatch = headerText.match(/^rule:\s*(.+)/i);
      if (codexMatch) {
        codexRuleName = codexMatch[1].trim();
        codexBulletLines = [];
      } else {
        currentCategory = inferCategory(headerText);
      }

      continue;
    }

    // --- Bullet lines ---
    const bulletMatch = line.match(/^\s*[-*]\s+(.+)/);
    if (bulletMatch) {
      const bulletText = bulletMatch[1].trim();

      if (codexRuleName !== null) {
        codexBulletLines.push(bulletText);
        continue;
      }

      if (!bulletText) continue;

      const name = bulletText
        .replace(/\*\*/g, '')
        .replace(/`[^`]*`/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!name) continue;

      const rule: Rule = {
        id: generateRuleId(`${sourceFile}:${bulletText}`),
        name: name.length > 120 ? name.substring(0, 117) + '...' : name,
        description: bulletText !== name ? bulletText : undefined,
        category: currentCategory,
        detectionMethod: inferDetectionMethod(bulletText),
        pattern: extractPattern(bulletText),
        sourceFile,
        enabled: true,
      };

      rules.push(rule);
      continue;
    }
  }

  flushCodexBlock();

  return rules;
}

// ---------------------------------------------------------------------------
// File-level parser
// ---------------------------------------------------------------------------

/**
 * Read a markdown file from disk and parse it into rules.
 */
export async function parseRuleFile(filePath: string): Promise<Rule[]> {
  const content = fs.readFileSync(filePath, 'utf-8');
  return parseMarkdownRules(content, filePath);
}
