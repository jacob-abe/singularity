/**
 * Summary Engine - Session-level summaries replacing per-turn explainer.
 *
 * Generates summaries every ~10 turns focusing on:
 * - Notable/unusual CLI commands (not routine git/npm)
 * - Cloud resources and infrastructure decisions
 * - Code patterns the AI chose (architectural approach)
 * - Session-level insights
 */

import type { LLMClient } from '@singularity/llm';
import type { Turn, SummaryEntry } from '@singularity/core';

const SUMMARY_INTERVAL = 10; // Generate every N turns
const ROUTINE_COMMANDS = new Set([
  'git add', 'git commit', 'git status', 'git diff', 'git log',
  'npm install', 'npm run', 'npm test', 'yarn', 'pnpm install',
  'pnpm run', 'pnpm test', 'ls', 'cd', 'pwd', 'cat', 'echo',
  'mkdir', 'rm', 'cp', 'mv', 'touch',
]);

function isRoutineCommand(cmd: string): boolean {
  const lower = cmd.toLowerCase().trim();
  for (const routine of ROUTINE_COMMANDS) {
    if (lower.startsWith(routine)) {
      // "npm install <specific-package>" is notable (adding a dependency)
      // but bare "npm install" / "pnpm install" is routine
      if ((routine === 'npm install' || routine === 'pnpm install') && lower.split(/\s+/).length > 2) {
        return false;
      }
      return true;
    }
  }
  return false;
}

export class SummaryEngine {
  private client: LLMClient | null;
  private turnBuffer: Array<{ turn: Turn; index: number }> = [];
  private currentPhase = 'Session';
  private lastSummaryTurn = 0;

  constructor(client?: LLMClient) {
    this.client = client ?? null;
  }

  /** Set the current phase name (from RAG index). */
  setPhase(phase: string): void {
    this.currentPhase = phase;
  }

  /** Add a turn to the buffer. Returns true if a summary should be generated. */
  addTurn(turn: Turn, turnIndex: number): boolean {
    this.turnBuffer.push({ turn, index: turnIndex });
    return (turnIndex - this.lastSummaryTurn) >= SUMMARY_INTERVAL;
  }

  /**
   * Generate a summary from buffered turns.
   */
  async generateSummary(sessionId: string): Promise<SummaryEntry[]> {
    if (this.turnBuffer.length === 0) return [];

    const batch = [...this.turnBuffer];
    this.turnBuffer = [];
    const startTurn = batch[0].index;
    const endTurn = batch[batch.length - 1].index;
    this.lastSummaryTurn = endTurn;

    // Extract notable items
    const notableCommands: string[] = [];
    const filesChanged: string[] = [];
    const toolsUsed: string[] = [];

    for (const { turn } of batch) {
      for (const cmd of turn.commands_run ?? []) {
        if (!cmd.command) continue;
        // Failed commands are always notable (even routine ones)
        if (cmd.exit_code !== undefined && cmd.exit_code !== 0) {
          notableCommands.push(`${cmd.command} (failed)`);
        } else if (!isRoutineCommand(cmd.command)) {
          notableCommands.push(cmd.command);
        }
      }
      for (const file of turn.files_changed ?? []) {
        if (file.file_path) filesChanged.push(file.file_path);
      }
      for (const tool of turn.tools_used ?? []) {
        const name = tool.tool_name || tool.name;
        if (name) toolsUsed.push(name);
      }
    }

    // If nothing notable happened, skip
    if (notableCommands.length === 0 && filesChanged.length === 0) {
      return [];
    }

    // Summaries sit on the hot path in evals and live supervision. Prefer a
    // deterministic summary over spending local-model budget every 10 turns.
    return this.generateHeuristic(sessionId, startTurn, endTurn, notableCommands, filesChanged, toolsUsed);
  }

  private async generateWithLLM(
    sessionId: string,
    batch: Array<{ turn: Turn; index: number }>,
    startTurn: number,
    endTurn: number,
    notableCommands: string[],
    filesChanged: string[],
  ): Promise<SummaryEntry[]> {
    const context = [
      notableCommands.length > 0 ? `Commands: ${notableCommands.slice(0, 10).join('; ')}` : '',
      filesChanged.length > 0 ? `Files changed: ${[...new Set(filesChanged)].slice(0, 10).join(', ')}` : '',
    ].filter(Boolean).join('\n');

    try {
      const response = await this.client!.chatJSON<Array<{
        content: string;
        category: string;
      }>>(
        [
          {
            role: 'system',
            content: `You summarize coding session activity into concise insights. /no_think

Return a JSON array of objects with "content" (1-2 sentences) and "category" (one of: "command", "infrastructure", "architecture", "insight").
ALWAYS return at least 1 item when commands or files are provided. Max 3 items.
Example: [{"content": "Set up Docker compose with PostgreSQL and Redis for local development", "category": "infrastructure"}]`,
          },
          {
            role: 'user',
            content: `Turns ${startTurn}-${endTurn}:\n${context}`,
          },
        ],
        { temperature: 0.7, max_tokens: 512 },
      );

      // Qwen3 json_object mode may wrap arrays in objects like {"items": [...]}
      let items: Array<{ content: string; category: string }>;
      if (Array.isArray(response)) {
        items = response;
      } else if (response && typeof response === 'object') {
        // Find the first array value in the response object
        const values = Object.values(response as Record<string, unknown>);
        const arr = values.find(v => Array.isArray(v)) as Array<{ content: string; category: string }> | undefined;
        items = arr ?? [];
      } else {
        items = [];
      }
      const now = new Date().toISOString();
      return items.slice(0, 3).map(item => ({
        sessionId,
        phase: this.currentPhase,
        content: item.content || '',
        category: validateCategory(item.category),
        turnRange: [startTurn, endTurn] as [number, number],
        timestamp: now,
      }));
    } catch {
      return this.generateHeuristic(sessionId, startTurn, endTurn, notableCommands, filesChanged, []);
    }
  }

  private generateHeuristic(
    sessionId: string,
    startTurn: number,
    endTurn: number,
    notableCommands: string[],
    filesChanged: string[],
    toolsUsed: string[],
  ): SummaryEntry[] {
    const entries: SummaryEntry[] = [];
    const now = new Date().toISOString();
    const uniqueFiles = [...new Set(filesChanged)];
    const lowerContext = `${notableCommands.join(' ')} ${uniqueFiles.join(' ')}`.toLowerCase();
    const fileEditCounts = new Map<string, number>();
    for (const file of filesChanged) {
      fileEditCounts.set(file, (fileEditCounts.get(file) || 0) + 1);
    }
    const repeatedFile = [...fileEditCounts.entries()].sort((a, b) => b[1] - a[1])[0];

    if (notableCommands.length > 0) {
      const failed = notableCommands.filter(cmd => cmd.includes('(failed)'));
      const hasDependencyInstall = notableCommands.some(cmd => /\b(?:npm|pnpm|yarn)\s+install\b/i.test(cmd));
      const commandContent = failed.length > 0
        ? `Build failures observed while running ${failed.slice(0, 3).join('; ')}${repeatedFile && repeatedFile[1] >= 2 ? ` with repeated ${repeatedFile[0].split('/').pop()} editing` : ''}`
        : hasDependencyInstall
          ? `Added project dependencies and tooling for ${/express/.test(lowerContext) ? 'Express API setup' : 'the implementation'}`
        : `Notable commands: ${notableCommands.slice(0, 5).join('; ')}`;
      entries.push({
        sessionId,
        phase: this.currentPhase,
        content: commandContent,
        category: 'command',
        turnRange: [startTurn, endTurn],
        timestamp: now,
      });
    }

    if (uniqueFiles.length > 0) {
      const topics: string[] = [];
      if (/express|server|route|api/.test(lowerContext)) topics.push('Express API');
      if (/docker|compose|container/.test(lowerContext)) topics.push('Docker setup');
      if (/jwt|auth|login|token|middleware/.test(lowerContext)) topics.push('JWT authentication');
      if (/test|jest|spec/.test(lowerContext)) topics.push('tests');
      const topicText = topics.length > 0 ? topics.join(' and ') : `${uniqueFiles.length} changed files`;
      entries.push({
        sessionId,
        phase: this.currentPhase,
        content: `Implemented ${topicText} across ${uniqueFiles.slice(0, 3).join(', ')}`,
        category: 'architecture',
        turnRange: [startTurn, endTurn],
        timestamp: now,
      });
    }

    return entries;
  }
}

function validateCategory(raw: string): SummaryEntry['category'] {
  const valid = ['command', 'infrastructure', 'architecture', 'insight'];
  const lower = (raw || '').toLowerCase();
  return valid.includes(lower) ? lower as SummaryEntry['category'] : 'insight';
}
