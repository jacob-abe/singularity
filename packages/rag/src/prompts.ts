/**
 * Prompt templates for RAG index operations.
 *
 * All prompts are heavily JSON-constrained with concrete examples
 * for reliable Qwen 7B output.
 */

/**
 * Build the prompt for incremental index building.
 * Takes the current tree (titles+summaries only) and a batch of new turns.
 * Includes explicit decision criteria so the LLM doesn't always default to extend_topic.
 */
export function buildIndexPrompt(
  treeSummary: string,
  batchSummary: string,
  currentPlan: string | undefined,
  currentTopicTurns?: number,
  currentPhaseTurns?: number,
  enrichment?: {
    /** What changed compared to the previous topic */
    topicDiff?: string;
    /** Titles already used — LLM must not repeat these */
    usedTitles?: string[];
    /** Jaccard similarity to previous topic (0-1) */
    similarity?: number;
  },
): string {
  const topicAge = currentTopicTurns ?? 0;
  const phaseAge = currentPhaseTurns ?? 0;

  let hint = '';
  if (phaseAge > 200) {
    hint = `\nIMPORTANT: Current phase spans ${phaseAge} turns — this is TOO LONG. You MUST use "new_phase". Phases should be 80-150 turns maximum.`;
  } else if (phaseAge > 100) {
    hint = `\nNote: Current phase spans ${phaseAge} turns. Use "new_phase" if there is a clear shift in goals, tools, or file sets.`;
  } else if (topicAge > 25) {
    hint = `\nNote: Current topic spans ${topicAge} turns. Use "new_topic" if the focus changed (different files, different commands, or different subtask).`;
  }

  const isFirstBatch = !treeSummary;
  const planSection = currentPlan
    ? `\nCurrent Plan: ${currentPlan}`
    : '';

  // Enrichment: topic diff + title blacklist
  let diffSection = '';
  if (enrichment?.topicDiff) {
    diffSection = `\n## What Changed From Previous Topic\n${enrichment.topicDiff}`;
    if (enrichment.similarity !== undefined && enrichment.similarity > 0.7) {
      diffSection += `\nWARNING: This batch is very similar to the previous topic (${Math.round(enrichment.similarity * 100)}% overlap). If creating a new topic, the title MUST highlight what is DIFFERENT.`;
    }
  }

  let blacklistSection = '';
  if (enrichment?.usedTitles?.length) {
    blacklistSection = `\n## Titles Already Used (DO NOT repeat these)\n${enrichment.usedTitles.map(t => `- "${t}"`).join('\n')}`;
  }

  return `Analyze new turns in a coding session. Decide where they fit in the session tree.

## Session Tree
${treeSummary || '(empty - first turns of session)'}
${planSection}

## New Turns
${batchSummary}
${diffSection}${blacklistSection}

## Decision Rules
Choose ONE action based on what changed between the current topic and the new turns:

"extend_topic" — SAME task, same files, same approach. The agent is continuing what it was doing.
"new_topic" — DIFFERENT task or focus, but same overall work area. Examples: switching from "fixing bug A" to "fixing bug B", or from "writing code" to "running tests".
"new_phase" — MAJOR shift. Examples: "setup" → "implementation", "coding" → "debugging", "backend" → "frontend", or user gave entirely new instructions.

Signals for new_topic or new_phase:
- Different files being edited than before
- Different commands being run (e.g., was running tests, now running builds)
- User gave new instructions or changed direction
- Agent explicitly said it's moving to a different task${hint}

## Title Guidelines
DO:
- Include specific file names, technology names, or error types
- Describe the TASK or GOAL, not list what was touched
- Include key technologies: Electron, Docker, Python, pnpm, git, Neo4j, Azure, etc.
- Make each title unique — never duplicate an existing title
- Good: "Project Scaffolding & Monorepo Setup", "Electron Build & Python Path Fix", "Neo4j Migration PR Merge"

DON'T:
- Use generic titles like "Debugging", "Fixing Issues", "Working on Code", "Implementation"
- Repeat titles from the blacklist above
- Bad: "Session Accuracy, Window Detection & LLM Setup", "Implementation of Steps", "Update Service Bus Configuration"

## Plan Tracking
Set "planChanged" and "newPlan" to track what the session is trying to accomplish:
${isFirstBatch ? '- This is the FIRST batch. Set planChanged:true and newPlan to a 10-30 word description of the session goal (extracted from user instructions).' : `- If the user changed direction or there is a major task shift, set planChanged:true and newPlan to the updated goal.
- Otherwise set planChanged:false.`}

Respond with ONLY JSON. No explanation.
${isFirstBatch ? '{"action":"new_phase","title":"short descriptive title","summary":"1-2 sentence summary","planChanged":true,"newPlan":"10-30 word session goal"}' : '{"action":"extend_topic","title":"short title","summary":"1-2 sentence summary","planChanged":false}'}`;
}

/**
 * Build the prompt for context retrieval - phase selection.
 * Shows phase titles and asks which are relevant to a query.
 */
export function buildPhaseSelectionPrompt(
  phaseTitles: string[],
  query: string,
): string {
  const phases = phaseTitles.map((t, i) => `${i}: ${t}`).join('\n');
  return `Given these session phases and a question, pick the relevant phase numbers.

## Phases
${phases}

## Question
${query}

Respond with ONLY a JSON array of phase indices, e.g. [0, 2]
Always include the last phase (most recent work).`;
}

/**
 * Build the prompt for context retrieval - topic selection.
 * Shows topics within selected phases and asks which are relevant.
 */
export function buildTopicSelectionPrompt(
  topics: Array<{ phaseTitle: string; topicTitle: string; index: number }>,
  query: string,
): string {
  const topicList = topics.map(t => `${t.index}: [${t.phaseTitle}] ${t.topicTitle}`).join('\n');
  return `Given these session topics and a question, pick the most relevant topic numbers (max 8).

## Topics
${topicList}

## Question
${query}

Respond with ONLY a JSON array of topic indices, e.g. [1, 3, 4]`;
}
