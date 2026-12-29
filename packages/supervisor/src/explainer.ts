/**
 * Explainer Engine - Live Explanation Generation
 *
 * Watches agent turns for interesting actions (file edits, commands, tool
 * usage) and generates educational explanations tailored to the user's
 * experience level. Explanations are batched for efficiency and generated
 * asynchronously so they never block the supervisor pipeline.
 */

import type { LLMClient } from '@singularity/llm';
import {
  buildExplainerSystemPrompt,
  buildExplainerPrompt,
} from '@singularity/llm';
import type {
  Turn,
  ExplainerCategory,
  ExplainerDepth,
  ExplainerEntry,
  ExplainerTrigger,
} from '@singularity/core';

// ============================================================================
// Constants
// ============================================================================

/** Default number of triggers to process in a single batch. */
const DEFAULT_BATCH_SIZE = 10;

/** Maximum explanations generated per session to cap LLM calls. */
const MAX_EXPLANATIONS = 100;

/** Trivial commands that don't warrant explanation. */
const TRIVIAL_COMMANDS = new Set([
  'cd',
  'ls',
  'pwd',
  'echo',
  'cat',
  'head',
  'tail',
  'clear',
  'which',
  'whoami',
  'mkdir',
  'cp',
  'mv',
  'rm',
  'touch',
  'chmod',
  'chown',
  'ln',
  'test',
  'true',
  'false',
  'exit',
  'sleep',
  'date',
  'env',
  'export',
  'source',
  'wc',
  'sort',
  'uniq',
  'diff',
  'find',
  'xargs',
  'tee',
  'less',
  'more',
  'file',
  'stat',
  'du',
  'df',
  'kill',
  'ps',
  'top',
  'lsof',
  'sqlite3',
  'python3',
  'python',
  'node',
  'npx',
  'tsx',
]);

/** Tools that are too common/simple to explain. */
const SKIP_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'Edit',
  'Write',
  'Bash',
  'Agent',
  'NotebookEdit',
  'ToolSearch',
  'TaskList',
  'TaskGet',
  'TaskCreate',
  'TaskUpdate',
  'TaskOutput',
  'TaskStop',
  'AskUserQuestion',
  'WebFetch',
  'WebSearch',
  'Skill',
]);

/** Commands containing these keywords are worth explaining. */
const LEARNABLE_COMMAND_KEYWORDS = new Set([
  'docker',
  'aws',
  'gcloud',
  'az',
  'curl',
  'wget',
  'ssh',
  'scp',
  'terraform',
  'kubectl',
  'helm',
  'make',
  'cmake',
  'cargo',
  'go',
  'brew',
  'apt',
  'systemctl',
  'nginx',
  'redis',
  'postgres',
  'mongo',
  'mysql',
  'ffmpeg',
  'openssl',
  'certbot',
  'nmap',
  'gh',
]);

/** Commands that look significant but aren't worth explaining */
const SKIP_COMMAND_PATTERNS = [
  /^git\s+(status|add|diff|log|show|branch|checkout|stash|pull|push|commit|fetch|merge|rebase)/i,
  /^(npm|pnpm|yarn|bun)\s+(install|build|test|start|run|dev)/i,
  /^(pip|pip3)\s+install/i,
  /^(node|npx|tsx|ts-node)\s/i,
  /^sqlite3\s/i,
  /^python3?\s/i,
  /^(cat|head|tail|wc|sort|grep|find|ls|tree)\s/i,
];

// ============================================================================
// ExplainerEngine
// ============================================================================

export class ExplainerEngine {
  private client: LLMClient;
  private depth: ExplainerDepth;
  private pendingTriggers: ExplainerTrigger[] = [];
  private batchSize: number;
  private processing = false;
  private generatedCount = 0;

  /**
   * Per-session dedup: tracks normalized command/file patterns already seen.
   * Key = normalized pattern, Value = count of times seen.
   */
  private explainedPatterns = new Map<string, { count: number }>();

  constructor(
    client: LLMClient,
    depth?: ExplainerDepth,
    batchSize?: number,
  ) {
    this.client = client;
    this.depth = depth ?? 'mid';
    this.batchSize = batchSize ?? DEFAULT_BATCH_SIZE;
  }

  // -------------------------------------------------------------------------
  // Depth management
  // -------------------------------------------------------------------------

  setDepth(depth: ExplainerDepth): void {
    this.depth = depth;
  }

  getDepth(): ExplainerDepth {
    return this.depth;
  }

  // -------------------------------------------------------------------------
  // Trigger extraction
  // -------------------------------------------------------------------------

  /**
   * Analyse a turn and extract explanation triggers.
   *
   * Only assistant turns produce triggers. The types of triggers are:
   * - code_approach: when files are created or edited
   * - command: when non-trivial shell commands are run
   * - architecture / code_approach: when interesting tools are used
   */
  extractTriggers(turn: Turn, turnIndex: number): ExplainerTrigger[] {
    const triggers: ExplainerTrigger[] = [];

    // Only explain assistant actions
    if (turn.role !== 'assistant') return triggers;

    // Extract assistant's text description for richer context
    const turnText = turn.content?.slice(0, 200) || '';

    // File creation/edit -> code_approach or architecture trigger
    if (turn.files_changed?.length) {
      const filePaths = turn.files_changed.map((f) => f.file_path);
      const hasInterestingFile = filePaths.some(isInterestingFile);

      // 3+ files in one turn = architecture decision (cross-cutting change)
      if (filePaths.length >= 3) {
        triggers.push({
          type: 'architecture',
          turnIndex,
          context: {
            filePath: filePaths.join(', '),
            description: `Cross-cutting change across ${filePaths.length} files:\n${filePaths.map(f => f.split('/').pop()).join(', ')}\n${turnText}`,
          },
        });
      } else if (hasInterestingFile) {
        triggers.push({
          type: 'code_approach',
          turnIndex,
          context: {
            filePath: filePaths.join(', '),
            description: `${turnText}\nFiles changed: ${filePaths.join(', ')}`,
          },
        });
      }
    }

    // Non-trivial commands -> command trigger
    // Also include failed commands even if they'd normally be skipped
    if (turn.commands_run?.length) {
      for (const cmd of turn.commands_run) {
        const isFailed = cmd.exit_code !== undefined && cmd.exit_code !== 0;
        if (isSignificantCommand(cmd.command) || isFailed) {
          triggers.push({
            type: 'command',
            turnIndex,
            context: {
              command: cmd.command,
              description: `${turnText}\nCommand: ${cmd.command}${isFailed ? ` (exit code ${cmd.exit_code})` : ''}`,
            },
          });
        }
      }
    }

    // Interesting tool usage -> varies by tool
    if (turn.tools_used?.length) {
      for (const tool of turn.tools_used) {
        if (tool.tool_name && isExplainableTool(tool.tool_name)) {
          triggers.push({
            type: categorizeFromTool(tool.tool_name),
            turnIndex,
            context: {
              toolName: tool.tool_name,
              description: `Tool used: ${tool.tool_name}`,
            },
          });
        }
      }
    }

    return triggers;
  }

  // -------------------------------------------------------------------------
  // Trigger queue management
  // -------------------------------------------------------------------------

  /**
   * Enqueue triggers for later processing, applying dedup.
   *
   * Dedup rules (Principle 5: Deduplicate Before LLM):
   * - 1st occurrence of a normalized pattern: KEEP
   * - 2nd occurrence with different exit code: KEEP (failure after success is interesting)
   * - 3rd+ occurrence: DROP
   *
   * This filters repeated commands/files/tools so the LLM
   * only sees novel content, preventing inflated SKIP rates.
   */
  addTriggers(triggers: ExplainerTrigger[]): void {
    for (const trigger of triggers) {
      const pattern = normalizeForDedup(trigger);
      const existing = this.explainedPatterns.get(pattern);

      if (!existing) {
        // First occurrence — always keep
        this.explainedPatterns.set(pattern, { count: 1 });
        this.pendingTriggers.push(trigger);
      } else if (existing.count === 1) {
        // Second occurrence — keep if context differs (e.g. failed vs succeeded)
        existing.count++;
        this.pendingTriggers.push(trigger);
      } else {
        // 3rd+ occurrence — drop
        existing.count++;
      }
    }
  }

  /** Number of triggers waiting to be processed. */
  getPendingCount(): number {
    return this.pendingTriggers.length;
  }

  /** Discard all pending triggers. */
  clearPending(): void {
    this.pendingTriggers = [];
  }

  // -------------------------------------------------------------------------
  // Batch processing
  // -------------------------------------------------------------------------

  /**
   * Process pending triggers and generate explanations.
   *
   * Takes up to `batchSize` triggers from the queue and generates an
   * explanation for each. Skips any trigger whose LLM call fails.
   * Re-entrant safe: returns immediately if already processing.
   */
  async processPending(sessionId: string): Promise<ExplainerEntry[]> {
    if (this.processing || this.pendingTriggers.length === 0) return [];
    // Cap total explanations per session
    if (this.generatedCount >= MAX_EXPLANATIONS) {
      this.pendingTriggers = [];
      return [];
    }
    this.processing = true;

    try {
      const remaining = MAX_EXPLANATIONS - this.generatedCount;
      const batch = this.pendingTriggers.splice(0, Math.min(this.batchSize, remaining));
      const entries: ExplainerEntry[] = [];

      for (const trigger of batch) {
        try {
          const entry = await this.generateExplanation(sessionId, trigger);
          if (entry) {
            entries.push(entry);
            this.generatedCount++;
          }
        } catch {
          // Skip failed explanations - non-critical
        }
      }

      return entries;
    } finally {
      this.processing = false;
    }
  }

  // -------------------------------------------------------------------------
  // Single explanation generation
  // -------------------------------------------------------------------------

  /**
   * Generate a single explanation entry for a trigger.
   *
   * Sends a depth-adjusted system prompt + trigger context to the LLM,
   * then parses the response into a structured ExplainerEntry.
   */
  private async generateExplanation(
    sessionId: string,
    trigger: ExplainerTrigger,
  ): Promise<ExplainerEntry | null> {
    const systemPrompt = buildExplainerSystemPrompt(this.depth);

    const contextStr = Object.entries(trigger.context)
      .filter(([, v]) => v != null)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n');

    const userPrompt = buildExplainerPrompt({
      type: trigger.type,
      context: contextStr,
    });

    const response = await this.client.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { temperature: 0.7, max_tokens: 300 },
    );

    // LLM may respond with SKIP for routine/non-educational actions
    const content = response.content.trim();
    if (content.toUpperCase().startsWith('SKIP') || content.length < 10) return null;

    // Parse the response: first line is the title, rest is the body
    const lines = content.split('\n').filter(l => l.trim());
    let title = lines[0]
      .replace(/^#+\s*/, '')
      .replace(/\*\*/g, '')  // Strip all bold markers
      .replace(/^["']|["']$/g, '')
      .trim();
    if (title.toUpperCase() === 'SKIP') return null;
    const body = lines.slice(1).join('\n').trim().slice(0, 400); // Cap at 400 chars

    return {
      sessionId,
      turnIndex: trigger.turnIndex,
      category: trigger.type,
      title: title || `${trigger.type} explanation`,
      content: body || content,
      depth: this.depth,
      trigger: trigger.context.description || trigger.type,
      timestamp: new Date().toISOString(),
    };
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Files worth explaining — configs, infra, test setup, auth, schemas, migrations, etc. */
const INTERESTING_FILE_PATTERNS = [
  /dockerfile/i, /docker-compose/i, /\.yml$/i, /\.yaml$/i,
  /package\.json$/i, /tsconfig/i, /jest\.config/i, /\.env/i,
  /webpack/i, /vite\.config/i, /rollup/i, /babel/i,
  /auth/i, /jwt/i, /middleware/i, /config\//i,
  /\.test\./i, /\.spec\./i, /__tests__/i,
  /\.github\//i, /\.circleci/i, /nginx/i,
  /schema/i, /migration/i, /seed/i, /\.sql$/i,
  /\.sh$/i, /makefile/i, /\.toml$/i,
  /route/i, /controller/i, /handler/i, /service/i,
  /\.proto$/i, /\.graphql$/i, /openapi/i, /swagger/i,
];

/** Returns true if a file path is interesting enough to explain. */
function isInterestingFile(filePath: string): boolean {
  return INTERESTING_FILE_PATTERNS.some(p => p.test(filePath));
}

/** Returns true if the command is non-trivial and contains a learnable keyword. */
function isSignificantCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  const words = trimmed.split(/\s+/);
  const first = words[0];
  if (TRIVIAL_COMMANDS.has(first)) return false;
  // Skip common dev commands that aren't worth explaining
  if (SKIP_COMMAND_PATTERNS.some(p => p.test(trimmed))) return false;
  return (first !== undefined && LEARNABLE_COMMAND_KEYWORDS.has(first))
    || words.some((w) => LEARNABLE_COMMAND_KEYWORDS.has(w));
}

/** Returns true if the tool is interesting enough to explain. */
function isExplainableTool(toolName: string): boolean {
  return !SKIP_TOOLS.has(toolName);
}

/** Map a tool name to the most appropriate ExplainerCategory. */
function categorizeFromTool(toolName: string): ExplainerCategory {
  if (toolName === 'Bash') return 'command';
  if (toolName === 'Edit' || toolName === 'Write') return 'code_approach';
  if (toolName === 'Task' || toolName === 'TaskCreate') return 'architecture';
  return 'code_approach';
}

/**
 * Normalize a trigger into a dedup key.
 *
 * For commands: strip arguments, env values, keep base command pattern.
 *   "export APP_INSIGHTS_KEY=abc123" → "export [ENV_VAR]"
 *   "az monitor app-insights query --app X" → "az monitor app-insights query"
 * For files: use the base filename (strip path variations).
 * For tools: use tool name directly.
 */
function normalizeForDedup(trigger: ExplainerTrigger): string {
  const ctx = trigger.context;

  if (trigger.type === 'command' && ctx.command) {
    return normalizeCommandForDedup(ctx.command);
  }

  if (trigger.type === 'code_approach' && ctx.filePath) {
    // Normalize file paths to base names to catch the same file in different dirs
    const files = ctx.filePath.split(', ').map(f => f.split('/').pop() || f).sort();
    return `file:${files.join(',')}`;
  }

  if (ctx.toolName) {
    return `tool:${ctx.toolName}`;
  }

  // Fallback: use description prefix
  return `other:${(ctx.description || trigger.type).slice(0, 50)}`;
}

/**
 * Normalize a command string for dedup comparison.
 * Strips arguments, env variable values, and keeps the base command pattern.
 */
function normalizeCommandForDedup(cmd: string): string {
  if (!cmd) return 'cmd:empty';

  const trimmed = cmd.trim();

  // "export VAR=value" → "export [ENV_VAR]"
  if (/^export\s+\w+=/i.test(trimmed)) {
    return 'cmd:export [ENV_VAR]';
  }

  // "az <subcommand> <subcommand> ..." → keep first 3 tokens
  // "docker <subcommand> ..." → keep first 3 tokens
  // "kubectl <subcommand> ..." → keep first 3 tokens
  const tokens = trimmed.split(/\s+/);
  const base = tokens[0].toLowerCase();

  // Cloud CLI / container tools: keep base subcommand group only, strip specific args
  // "az monitor app-insights query --app X" → "cmd:az monitor app-insights"
  // "az containerapp logs show --name Y" → "cmd:az containerapp logs"
  const multiTokenTools = ['az', 'docker', 'kubectl', 'helm', 'gcloud', 'aws', 'terraform'];
  if (multiTokenTools.includes(base)) {
    const subTokens = tokens.filter(t => !t.startsWith('-') && !t.startsWith('--')).slice(0, 3);
    return `cmd:${subTokens.join(' ')}`;
  }

  // Git commands: keep subcommand only
  if (base === 'git') {
    return `cmd:git ${tokens[1] || ''}`.trim();
  }

  // Package managers: keep subcommand
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(base)) {
    const sub = tokens.slice(0, 3).filter(t => !t.startsWith('-')).join(' ');
    return `cmd:${sub}`;
  }

  // General: keep first 2 tokens, strip the rest
  return `cmd:${tokens.slice(0, 2).join(' ')}`;
}

