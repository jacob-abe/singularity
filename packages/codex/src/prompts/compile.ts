/**
 * LLM prompts for compiling session data into codex articles.
 *
 * Each prompt follows the pattern: system message with codex conventions,
 * structured session data as context, and a specific compilation instruction.
 * All prompts use /no_think for speed (extraction, not reasoning).
 */

import type { ChatMessage } from '@singularity/llm';

/** How a file was used during a session */
export type FileAction = 'read' | 'edited' | 'created' | 'deleted' | 'searched';

/** A command that exited with non-zero status */
export interface ErrorPattern {
  command: string;
  exitCode: number;
  turn: number;
  /** Truncated stderr/output if available */
  snippet: string;
}

/** Tool usage frequency */
export interface ToolUsage {
  tool: string;
  count: number;
}

/** Minimal session data needed for compilation */
export interface SessionCompileData {
  sessionId: string;
  title: string;
  projectPath: string;
  turnCount: number;
  duration: string;
  /** RAG index tree serialized as text */
  indexSummary: string;
  /** Plan trajectory: original → refined → final */
  planHistory: Array<{ turn: number; plan: string; changeType: string }>;
  /** Final plan completion */
  planCompletionPct: number;
  completedSteps: string[];
  remainingSteps: string[];
  /** Top files and commands */
  topFiles: Array<[string, number]>;
  topCommands: Array<[string, number]>;
  /** Alerts fired */
  alerts: Array<{ classification: string; turn: number; reason: string }>;
  /** Explainer entries (titles only, for cross-referencing) */
  explainerTitles: string[];
  /** First user message verbatim (gives LLM context on session purpose) */
  firstUserMessage?: string;
  /** First few user messages summarized as conversation flow */
  conversationFlow?: string[];
  /** Commands that failed with non-zero exit codes */
  errorPatterns?: ErrorPattern[];
  /** Tool usage frequency (Read, Edit, Write, Bash, Grep, etc.) */
  toolUsage?: ToolUsage[];
  /** How files were used: file path -> set of actions */
  fileActions?: Array<{ file: string; actions: FileAction[] }>;
}

const CODEX_SYSTEM = `/no_think
You are a knowledge base compiler for a software project. You write concise, factual
markdown articles based on structured session data. Follow these conventions:

- Write in third person, present tense
- Be specific: include file paths, command names, error messages
- Link related concepts with [[wikilinks]]
- Keep articles focused and scannable (use headers, bullet lists)
- Do not add speculative content or opinions
- Do not wrap output in code fences
- Output valid markdown directly`;

/**
 * Format error patterns into readable text for prompts.
 */
function formatErrorPatterns(errors: ErrorPattern[] | undefined): string {
  if (!errors || errors.length === 0) return '(none)';
  return errors
    .slice(0, 10)
    .map((e) => `- Turn ${e.turn}: \`${e.command}\` exited ${e.exitCode}${e.snippet ? ` — ${e.snippet}` : ''}`)
    .join('\n');
}

/**
 * Format tool usage into readable text for prompts.
 */
function formatToolUsage(tools: ToolUsage[] | undefined): string {
  if (!tools || tools.length === 0) return '(none)';
  return tools.map((t) => `- ${t.tool}: ${t.count}x`).join('\n');
}

/**
 * Prompt to generate a session summary page.
 */
export function buildSessionSummaryPrompt(data: SessionCompileData): ChatMessage[] {
  // Filter agent boilerplate from first user message
  let cleanFirstMsg = data.firstUserMessage || '';
  if (/^-?\s*You are agent\s/i.test(cleanFirstMsg.trim()) || /Continue your Paperclip/i.test(cleanFirstMsg)) {
    cleanFirstMsg = ''; // Agent boilerplate — not useful
  }
  cleanFirstMsg = cleanFirstMsg.replace(/^\[Request interrupted.*$/m, '').trim();

  const firstMessageSection = cleanFirstMsg
    ? `## First User Message\n${cleanFirstMsg.slice(0, 500)}`
    : '';

  const conversationFlowSection = data.conversationFlow && data.conversationFlow.length > 0
    ? `## Conversation Flow (first messages)\n${data.conversationFlow.map((m, i) => `${i + 1}. ${m}`).join('\n')}`
    : '';

  const errorSection = `## Error Patterns\n${formatErrorPatterns(data.errorPatterns)}`;
  const toolSection = `## Tool Usage\n${formatToolUsage(data.toolUsage)}`;

  const fileActionsSection = data.fileActions && data.fileActions.length > 0
    ? `## File Actions (how files were used)\n${data.fileActions.slice(0, 15).map((fa) => `- ${fa.file}: ${fa.actions.join(', ')}`).join('\n')}`
    : '';

  return [
    { role: 'system', content: CODEX_SYSTEM },
    {
      role: 'user',
      content: `Compile a session summary article from this data:

Session: ${data.title}
Project: ${data.projectPath}
Turns: ${data.turnCount} | Duration: ${data.duration}
Plan completion: ${data.planCompletionPct}%

${firstMessageSection}

${conversationFlowSection}

## Session Outline
${data.indexSummary}

## Plan History
${data.planHistory.map((p) => `Turn ${p.turn} (${p.changeType}): ${p.plan}`).join('\n') || '(no plan data)'}

## Completed Steps
${data.completedSteps.map((s) => `- ${s}`).join('\n') || '(none)'}

## Remaining Steps
${data.remainingSteps.map((s) => `- ${s}`).join('\n') || '(none)'}

## Top Files (by activity)
${data.topFiles.map(([f, c]) => `- ${f.split('/').slice(-3).join('/')} (${c} interactions)`).join('\n') || '(none)'}

${fileActionsSection}

## Top Commands
${data.topCommands.map(([c, n]) => `- ${c} (${n}x)`).join('\n') || '(none)'}

${toolSection}

${errorSection}

## Alerts
${data.alerts.map((a) => `- ${a.classification} at turn ${a.turn}: ${a.reason}`).join('\n') || '(none)'}

Write a session summary article with these sections:
# ${data.title}
## Overview (2-3 sentences: WHAT was accomplished and WHY. Do NOT quote raw user messages — synthesize the intent.)
## What Was Done (bullet list of specific accomplishments — file changes by purpose, features added, bugs fixed)
## Key Files (short paths only, with HOW each was used: created, edited, read, deleted)
## Challenges (errors, pivots, debug loops — specific error messages if available)
## Outcome & Handoff (what was completed, what remains, specific next tasks)
## Tags (comma-separated keywords for search: technologies, patterns, concepts used in this session)`,
    },
  ];
}

/**
 * Prompt to update or create an entity page for a file/module.
 */
export function buildEntityUpdatePrompt(
  entityName: string,
  existingContent: string | null,
  sessionData: SessionCompileData,
  fileActivity: Array<{ file: string; interactions: number; actions?: FileAction[] }>,
): ChatMessage[] {
  const context = existingContent
    ? `Here is the EXISTING entity page (update it, do not rewrite from scratch):\n\n${existingContent}\n\n`
    : `There is NO existing page. Create a new entity page.\n\n`;

  // Build richer file activity description showing HOW files were used
  const fileLines = fileActivity.map((f) => {
    const actionStr = f.actions && f.actions.length > 0
      ? ` — actions: ${f.actions.join(', ')}`
      : '';
    return `- ${f.file} (${f.interactions} interactions${actionStr})`;
  }).join('\n');

  // Include error patterns related to this entity's files
  const relatedErrors = (sessionData.errorPatterns ?? []).filter((e) =>
    fileActivity.some((f) => e.command.includes(f.file.split('/').pop() ?? '')),
  );
  const errorSection = relatedErrors.length > 0
    ? `\nErrors related to this entity:\n${relatedErrors.map((e) => `- Turn ${e.turn}: \`${e.command}\` exited ${e.exitCode}${e.snippet ? ` — ${e.snippet}` : ''}`).join('\n')}`
    : '';

  // Include relevant alerts
  const relatedAlerts = sessionData.alerts.filter((a) =>
    fileActivity.some((f) => a.reason.includes(f.file.split('/').pop() ?? '')),
  );

  return [
    { role: 'system', content: CODEX_SYSTEM },
    {
      role: 'user',
      content: `${context}New session data to integrate:

Session: ${sessionData.title} (${sessionData.sessionId})
Session purpose: ${sessionData.firstUserMessage?.slice(0, 200) ?? '(not available)'}

Files touched:
${fileLines}
${errorSection}

Session outline:
${sessionData.indexSummary}

${relatedAlerts.length > 0 ? `Related alerts:\n${relatedAlerts.map((a) => `- ${a.classification}: ${a.reason}`).join('\n')}\n` : ''}

${existingContent ? 'Update' : 'Create'} the entity page for "${entityName}". Include:
# ${entityName}
## Overview (describe ONLY what you can infer from the session data above — what role does this file play based on how it was used? Do NOT invent capabilities you can't verify from the evidence.)
## Key Files (short relative paths only, with HOW each was used)
## Recent Activity (from this session — what specifically changed and why)
## Common Issues (only if errors/alerts reference this entity)

IMPORTANT: Use short file paths (last 2-3 path segments). Link related entities with [[entity-name]] syntax.`,
    },
  ];
}

/**
 * Prompt to detect patterns across sessions.
 *
 * Threshold is intentionally low: a pattern can be detected from alerts
 * in a single session if they recur, or from similar issues across 2+ sessions.
 * This matches reality where we have many sessions with sparse alert data.
 */
export function buildPatternDetectionPrompt(
  recentAlerts: Array<{
    sessionId: string;
    sessionTitle: string;
    classification: string;
    reason: string;
    files: string[];
  }>,
  existingPatterns: string[],
  recentErrors?: Array<{
    sessionId: string;
    sessionTitle: string;
    command: string;
    exitCode: number;
    snippet: string;
  }>,
): ChatMessage[] {
  const errorSection = recentErrors && recentErrors.length > 0
    ? `\n\nRecent errors across sessions:\n${recentErrors.map((e) => `- Session "${e.sessionTitle}": \`${e.command}\` exited ${e.exitCode}${e.snippet ? ` — ${e.snippet}` : ''}`).join('\n')}`
    : '';

  return [
    { role: 'system', content: CODEX_SYSTEM },
    {
      role: 'user',
      content: `Analyze these recent signals across sessions to detect recurring patterns:

Alerts:
${recentAlerts.map((a) => `- Session "${a.sessionTitle}": ${a.classification} — ${a.reason}\n  Files: ${a.files.join(', ')}`).join('\n') || '(no alerts)'}
${errorSection}

Existing pattern pages (do not duplicate):
${existingPatterns.map((p) => `- ${p}`).join('\n') || '(none yet)'}

Detect a NEW recurring pattern if you see ANY of these:
- Similar alert classifications or reasons across 1+ sessions
- Similar command failures across sessions (same tool or file type)
- Recurring file patterns (same files appearing in problems)
- Workflow anti-patterns (e.g., repeated build-fail-fix cycles)

If a pattern is detected, respond with JSON:
{"detected": true, "title": "pattern-name", "description": "1-2 sentence description", "sessions": ["id1", "id2"], "files": ["file1", "file2"]}

If no new pattern is detected, respond with:
{"detected": false}

JSON only.`,
    },
  ];
}

/**
 * Prompt to write a pattern article.
 */
export function buildPatternArticlePrompt(
  patternTitle: string,
  description: string,
  sessionContexts: Array<{ title: string; id: string; relevantText: string }>,
): ChatMessage[] {
  return [
    { role: 'system', content: CODEX_SYSTEM },
    {
      role: 'user',
      content: `Write a pattern article for: "${patternTitle}"
Description: ${description}

Session evidence:
${sessionContexts.map((s) => `### ${s.title} (${s.id})\n${s.relevantText}`).join('\n\n')}

Write the article with these sections:
# ${patternTitle}
## Pattern (what happens)
## When It Occurs (conditions/triggers)
## Resolution (how to fix or avoid)
## Sessions (where this was observed, with [[wikilinks]])`,
    },
  ];
}

/**
 * Prompt to extract a decision record from a plan change.
 */
export function buildDecisionPrompt(
  planBefore: string,
  planAfter: string,
  surroundingContext: string,
): ChatMessage[] {
  return [
    { role: 'system', content: CODEX_SYSTEM },
    {
      role: 'user',
      content: `A major plan change was detected during a session. Extract a decision record.

Plan BEFORE:
${planBefore}

Plan AFTER:
${planAfter}

Session context around the change:
${surroundingContext}

Write a decision article with these sections:
# [Decision Title]
## Context (what was happening)
## Decision (what changed and why)
## Consequences (what this means going forward)`,
    },
  ];
}
