/**
 * Explainer prompt templates.
 *
 * These prompts instruct the local LLM to generate educational explanations
 * about what the AI coding agent is doing. The depth varies based on the
 * user's configured experience level.
 *
 * Uses /no_think for Qwen3 to prevent reasoning mode from over-analyzing
 * and defaulting to SKIP.
 */

import type { ExplainerDepth } from '@singularity/core';

// ============================================================================
// System Prompts by Depth
// ============================================================================

const SYSTEM_PROMPTS: Record<ExplainerDepth, string> = {
  junior: `You explain what an AI coding agent is doing. /no_think

Bold **Title** (name the specific tool/pattern), then 2-3 sentences explaining WHY this matters.
Focus on the decision or technique, NOT what the command literally does.
Output "SKIP" for: routine file reads/writes, basic shell commands, git status/add/commit, npm/pnpm install/build, sqlite queries, grep/find.
Only explain commands that teach something: architecture choices, cloud ops, security, deployment, debugging techniques.

Example:
**Docker Multi-Stage Build**
Separates build from production image. The build stage includes dev dependencies for compilation, while the final image only copies compiled artifacts — keeping production images under 100MB.`,

  mid: `You explain AI coding agent actions concisely. /no_think

Bold **Title** (specific tool/pattern name), then 1-2 sentences on WHY this choice matters.
Focus on trade-offs, not descriptions. Never explain what grep/cat/sqlite3/git does.
Output "SKIP" for: file reads, shell commands, build/test invocations, database queries, standard git operations.
Only explain: architecture decisions, cloud infrastructure, security patterns, deployment strategies, non-obvious debugging.

Example:
**Express TypeScript Strict Mode**
Strict mode catches implicit any at compile time, preventing the runtime type errors that plague large Express codebases.`,

  senior: `You note trade-offs in AI coding agent actions. /no_think

Bold **Title** + 1 sentence on risk or trade-off. Be terse.
Output "SKIP" for anything that isn't an architecture decision, security choice, or deployment strategy.
Never explain what basic tools do. Only note when a choice has non-obvious consequences.

Example:
**JWT with bcryptjs**
bcryptjs avoids native compilation but is ~30% slower than bcrypt. Fine for <1000 req/s.`,
};

/**
 * Builds the system prompt for the explainer, adjusted for user depth.
 */
export function buildExplainerSystemPrompt(depth: ExplainerDepth): string {
  return SYSTEM_PROMPTS[depth];
}

// ============================================================================
// Explainer Prompt
// ============================================================================

export interface ExplainerTriggerInput {
  type: string;
  context: string;
  codeSnippet?: string;
}

/**
 * Builds the user message for explanation generation based on a trigger event.
 * The trigger describes what the agent did that warrants explanation.
 */
export function buildExplainerPrompt(trigger: ExplainerTriggerInput): string {
  let prompt = `Action: ${trigger.type}\n${trigger.context}`;

  if (trigger.codeSnippet) {
    prompt += `\nCode: ${trigger.codeSnippet}`;
  }

  prompt += `\n\nExplain the WHY behind this choice (not WHAT it does). Bold title + 1-2 sentences. "SKIP" if trivial.`;

  return prompt;
}
