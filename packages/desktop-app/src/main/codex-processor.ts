/**
 * CodexProcessor — idle-state background processor for the Singularity Codex.
 *
 * When the app is idle (no active coding sessions being monitored), this
 * processor automatically compiles unprocessed sessions into the codex
 * knowledge base. Processing pauses immediately when a session becomes
 * active and resumes when idle again.
 */

import { BrowserWindow } from 'electron';
import * as path from 'path';
import * as os from 'os';
import { CodexEngine, CodexCompiler } from '@singularity/codex';
import type { SessionCompileData } from '@singularity/codex';
import { LLMClient, DEFAULT_PORT } from '@singularity/llm';
import type { ChatMessage } from '@singularity/llm';
import type { SingularityDB } from '@singularity/db';
import type { SessionRow } from '@singularity/db';
import type { Turn } from '@singularity/core';
import { IPC_CHANNELS, type CodexProcessingProgress, type SupervisorEventData } from '../shared/types';
import type { MonitorManager } from './monitor-manager';
import type { InferenceManager } from './inference-manager';

/** Minimum seconds of idle before starting background processing */
const IDLE_THRESHOLD_MS = 60_000;
/** Delay between session compiles to avoid overloading the LLM */
const COMPILE_DELAY_MS = 2_000;
/** Minimum turns for a session to be worth compiling */
const MIN_TURN_COUNT = 2;
/** Default codex directory */
const DEFAULT_CODEX_DIR = path.join(os.homedir(), '.singularity', 'codex', 'default');
/** Max sessions to backfill titles per cycle */
const TITLE_BATCH_SIZE = 10;
/** Max sessions to build RAG indices per cycle */
const INDEX_BATCH_SIZE = 3;
/** Max turns for RAG index batch processing (avoids long sessions) */
const INDEX_MAX_TURNS = 400;

export class CodexProcessor {
  private db: SingularityDB;
  private monitorManager: MonitorManager;
  private inferenceManager: InferenceManager;
  private mainWindow: BrowserWindow | null = null;

  private engine: CodexEngine | null = null;
  private compiler: CodexCompiler | null = null;
  private llmClient: LLMClient | null = null;

  private running = false;
  private paused = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivityTime = Date.now();
  private currentSessionTitle: string | undefined;

  // Progress tracking
  private processedCount = 0;
  private totalCount = 0;

  constructor(
    db: SingularityDB,
    monitorManager: MonitorManager,
    inferenceManager: InferenceManager,
  ) {
    this.db = db;
    this.monitorManager = monitorManager;
    this.inferenceManager = inferenceManager;
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  /**
   * Begin the idle processing loop.
   * On first launch, detects unprocessed sessions and reports catchup progress.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    this.lastActivityTime = Date.now();

    // Detect catchup state: how many sessions need processing
    const allSessions = this.db.getAllSessions(2000, 0);
    const untitled = allSessions.filter(s => !s.title || s.title === '').length;
    const unindexed = allSessions.filter(s => {
      if ((s.turn_count ?? 0) < 20) return false;
      const idx = this.db.getSessionIndex(s.id);
      return !idx;
    }).length;
    const unprocessed = this.db.getUnprocessedSessionCount(MIN_TURN_COUNT);

    if (untitled > 0 || unindexed > 0 || unprocessed > 0) {
      console.log(`[CodexProcessor] Catchup needed: ${untitled} untitled, ${unindexed} unindexed, ${unprocessed} uncompiled`);
      this.emitCatchupProgress(untitled, unindexed, unprocessed);
    }

    console.log('[CodexProcessor] Started — waiting for idle period');
    this.scheduleCheck();
  }

  /**
   * Stop all processing and clean up.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.paused = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.engine) {
      await this.engine.close();
      this.engine = null;
    }
    this.compiler = null;
    this.llmClient = null;
    console.log('[CodexProcessor] Stopped');
  }

  /**
   * Pause processing because a session became active.
   * If a compile is in progress, it will finish but no new compile starts.
   */
  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.lastActivityTime = Date.now();
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    console.log('[CodexProcessor] Paused — active session detected');
    this.emitProgress();
  }

  /**
   * Resume processing after sessions go idle.
   * Resets the idle timer — won't start compiling until idle threshold passes.
   */
  resume(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.lastActivityTime = Date.now();
    console.log('[CodexProcessor] Resumed — will start after idle threshold');
    this.scheduleCheck();
  }

  /**
   * Notify the processor of session activity (call on every turn event).
   * Resets the idle timer.
   */
  onSessionActivity(): void {
    this.lastActivityTime = Date.now();
  }

  /**
   * Get current processing progress.
   */
  getProgress(): CodexProcessingProgress {
    return {
      processed: this.processedCount,
      total: this.totalCount,
      currentSession: this.currentSessionTitle,
      running: this.running && !this.paused,
    };
  }

  // ==========================================================================
  // Private — processing loop
  // ==========================================================================

  private scheduleCheck(): void {
    if (!this.running || this.paused) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
    }
    // Check every 10 seconds whether we've been idle long enough
    this.loopTimer = setTimeout(() => this.checkAndProcess(), 10_000);
  }

  private async checkAndProcess(): Promise<void> {
    if (!this.running || this.paused) return;

    // Check idle threshold
    if (!this.isIdle()) {
      this.scheduleCheck();
      return;
    }

    // Check if LLM is available
    // Ollama listening is not enough: background work may only start after the
    // worker has completed a real model readiness probe.
    if (!this.inferenceManager.getStatus().available) {
      this.scheduleCheck();
      return;
    }

    // Ensure LLM client is initialized
    if (!this.llmClient) {
      this.llmClient = new LLMClient(DEFAULT_PORT);
    }

    // === Pre-step 1: Backfill titles and plans for untitled sessions ===
    await this.backfillTitlesAndPlans();

    // Check if still idle after backfill
    if (!this.running || this.paused || !this.isIdle()) {
      this.scheduleCheck();
      return;
    }

    // === Pre-step 2: Build RAG indices for sessions that don't have them ===
    await this.backfillIndices();

    // Check if still idle after index building
    if (!this.running || this.paused || !this.isIdle()) {
      this.scheduleCheck();
      return;
    }

    // Ensure engine and compiler are initialized
    if (!this.engine || !this.compiler) {
      await this.initEngine();
    }

    // Refresh counts from DB
    this.totalCount = this.db.getUnprocessedSessionCount(MIN_TURN_COUNT)
      + this.db.getProcessedSessionCount(MIN_TURN_COUNT);
    this.processedCount = this.db.getProcessedSessionCount(MIN_TURN_COUNT);

    // Get next unprocessed session
    const unprocessed = this.db.getUnprocessedSessions(MIN_TURN_COUNT);
    if (unprocessed.length === 0) {
      // Nothing to process — check again later in case new sessions complete
      this.currentSessionTitle = undefined;
      this.emitProgress();
      this.scheduleCheck();
      return;
    }

    const session = unprocessed[0];
    this.currentSessionTitle = session.title || session.id.slice(0, 12);
    this.emitProgress();

    console.log(
      `[CodexProcessor] Compiling session: ${this.currentSessionTitle} (${this.processedCount + 1}/${this.totalCount})`,
    );

    try {
      const compileData = buildCompileData(this.db, session);
      await this.compiler!.compileSession(compileData);
      this.db.markSessionCodexProcessed(session.id);
      this.processedCount++;

      console.log(
        `[CodexProcessor] Compiled session: ${this.currentSessionTitle}`,
      );
    } catch (err) {
      console.warn(
        `[CodexProcessor] Failed to compile session ${session.id}:`,
        err instanceof Error ? err.message : String(err),
      );
      // Mark as processed anyway to avoid getting stuck on a bad session
      this.db.markSessionCodexProcessed(session.id);
      this.processedCount++;
    }

    this.currentSessionTitle = undefined;
    this.emitProgress();

    // Check if still idle before continuing to next session
    if (!this.running || this.paused || !this.isIdle()) {
      this.scheduleCheck();
      return;
    }

    // Rate limit: wait before next compile
    this.loopTimer = setTimeout(() => this.checkAndProcess(), COMPILE_DELAY_MS);
  }

  /**
   * Backfill titles and plans for sessions that don't have them.
   * Uses rich context (first user message + top commands/files) for accurate titles.
   * Processes up to TITLE_BATCH_SIZE sessions per cycle.
   */
  private async backfillTitlesAndPlans(): Promise<void> {
    if (!this.llmClient) return;

    try {
      const sessions = this.db.getAllSessions(1000, 0);
      let processed = 0;

      for (const session of sessions) {
        if (processed >= TITLE_BATCH_SIZE) break;
        if (!this.running || this.paused || !this.isIdle()) break;

        const needsTitle = !session.title || session.title === 'cursor' || session.title === 'vscode-copilot';
        const needsPlan = !session.intent && (session.turn_count ?? 0) >= 5;

        if (!needsTitle && !needsPlan) continue;

        // Get turns for richer context
        const turns = this.db.getTurns(session.id);
        const { firstUserMessage, topCommands, topFiles } = this.extractSessionSummary(turns);

        if (!firstUserMessage && topCommands.length === 0) continue;

        // Generate title with rich context
        if (needsTitle) {
          const title = await this.generateSessionTitle(session, firstUserMessage, topCommands, topFiles);
          if (title) {
            this.db.updateSession(session.id, { title } as Partial<typeof session>);
            console.log(`[CodexProcessor] Title: "${title}" for ${session.id.slice(0, 8)}`);
          }
        }

        // Generate plan/intent
        if (needsPlan && firstUserMessage) {
          const intent = await this.generateSessionIntent(firstUserMessage, topCommands, topFiles);
          if (intent) {
            this.db.updateSession(session.id, { intent } as Partial<typeof session>);
          }
        }

        processed++;
      }

      if (processed > 0) {
        console.log(`[CodexProcessor] Backfilled titles/plans for ${processed} sessions`);
      }
    } catch (err) {
      console.warn('[CodexProcessor] Title/plan backfill error:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Backfill RAG indices for sessions that don't have them.
   * Processes up to INDEX_BATCH_SIZE sessions per cycle, prioritizing
   * sessions with more turns (more value from indexing).
   */
  private async backfillIndices(): Promise<void> {
    if (!this.llmClient) return;

    try {
      const sessions = this.db.getAllSessions(1000, 0)
        .filter(s => {
          if ((s.turn_count ?? 0) < 20 || (s.turn_count ?? 0) > INDEX_MAX_TURNS) return false;
          const existing = this.db.getSessionIndex(s.id);
          return !existing;
        })
        .sort((a, b) => (b.turn_count ?? 0) - (a.turn_count ?? 0));

      let processed = 0;

      for (const session of sessions) {
        if (processed >= INDEX_BATCH_SIZE) break;
        if (!this.running || this.paused || !this.isIdle()) break;

        console.log(`[CodexProcessor] Building index for ${session.id.slice(0, 8)} (${session.turn_count} turns)...`);

        try {
          const { SessionIndexBuilder: Builder } = await import('@singularity/rag');
          const builder = new Builder(session.id, this.llmClient!);

          const turns = this.db.getTurns(session.id);
          for (let i = 0; i < turns.length; i++) {
            if (!this.running || this.paused) break;

            const turn = this.parseTurnRow(turns[i]);
            const batchReady = builder.addTurn(turn, i + 1);

            if (batchReady) {
              await builder.processBatch();
            }
          }

          // Process remaining buffered turns
          if (builder.hasPendingTurns()) {
            await builder.processBatch();
          }

          const index = builder.getIndex();
          if (index.root.length > 0) {
            this.db.saveSessionIndex(session.id, JSON.stringify(index), index.lastProcessedTurn);

            // Save plan if extracted from index
            if (index.currentPlan) {
              const existingPlan = this.db.getActiveSessionPlan(session.id);
              if (!existingPlan) {
                this.db.saveSessionPlan({
                  session_id: session.id,
                  plan_text: index.currentPlan,
                  plan_version: 1,
                  extracted_at_turn: 1,
                  trigger: 'catchup',
                  is_active: 1,
                });
              }
            }

            console.log(`[CodexProcessor] Index built: ${index.root.length} phases for ${session.id.slice(0, 8)}`);
            processed++;
          }
        } catch (err) {
          console.warn(`[CodexProcessor] Index build failed for ${session.id.slice(0, 8)}:`, err instanceof Error ? err.message : String(err));
        }
      }

      if (processed > 0) {
        console.log(`[CodexProcessor] Built indices for ${processed} sessions`);
      }
    } catch (err) {
      console.warn('[CodexProcessor] Index backfill error:', err instanceof Error ? err.message : String(err));
    }
  }

  // ==========================================================================
  // Private — title and plan generation helpers
  // ==========================================================================

  /**
   * Generate a rich session title using first user message + command/file context.
   */
  private async generateSessionTitle(
    session: SessionRow,
    firstUserMessage: string,
    topCommands: Array<[string, number]>,
    topFiles: Array<[string, number]>,
  ): Promise<string | null> {
    if (!this.llmClient) return null;

    const projectName = session.project_path?.split('/').pop() || 'Unknown';

    const parts: string[] = [`Project: ${projectName}`, `Turns: ${session.turn_count}`];
    if (firstUserMessage) {
      parts.push(`\nFirst user message:\n"${firstUserMessage.slice(0, 500)}"`);
    }
    if (topCommands.length > 0) {
      parts.push(`\nTop commands: ${topCommands.map(([c, n]) => `${c} (${n}x)`).join(', ')}`);
    }
    if (topFiles.length > 0) {
      parts.push(`\nTop files: ${topFiles.map(([f, n]) => `${f} (${n}x)`).join(', ')}`);
    }

    try {
      const response = await this.llmClient.chat(
        [
          {
            role: 'system',
            content: `/no_think
Generate a concise 3-7 word title for this coding session.
Output ONLY the title. No quotes, no explanation, no markdown.
Rules:
- Focus on SPECIFIC files, features, or commands — not vague actions
- GOOD: "Fix Auth Token Refresh Bug", "Migrate Schema to PostgreSQL"
- BAD: "Optimizing Performance", "Working on Code", "Development Session"
- NEVER start with "Optimizing" without saying WHAT
- Include actual technology names from the commands and files
- Prioritize commands and files over user messages for determining what happened`,
          },
          { role: 'user', content: parts.join('\n') },
        ],
        {
          temperature: 0.6,
          max_tokens: 30,
          timeout_ms: 20_000,
          deadline_ms: 25_000,
          priority: -20,
          dedupe_key: `codex-title:${session.id}`,
        },
      );

      let title = response.content
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .replace(/<think>[\s\S]*/g, '')
        .replace(/^["']|["']$/g, '')
        .replace(/^title:\s*/i, '')
        .trim()
        .split('\n')[0]
        .trim();

      // Enforce 7 word max
      const words = title.split(/\s+/);
      if (words.length > 8) title = words.slice(0, 7).join(' ');

      return title.length > 2 && title.length < 100 ? title : null;
    } catch {
      return null;
    }
  }

  /**
   * Generate a session intent/plan from first user message and context.
   */
  private async generateSessionIntent(
    firstUserMessage: string,
    topCommands: Array<[string, number]>,
    topFiles: Array<[string, number]>,
  ): Promise<string | null> {
    if (!this.llmClient) return null;

    try {
      const response = await this.llmClient.chat(
        [
          {
            role: 'system',
            content: '/no_think\nSummarize the session goal in imperative voice (10-30 words). Start with a verb: "Set up", "Fix", "Implement". NEVER start with "The session/user/agent". Be specific about technologies and files. Output ONLY the summary.',
          },
          {
            role: 'user',
            content: `User message: "${firstUserMessage.slice(0, 500)}"\nCommands: ${topCommands.slice(0, 5).map(([c]) => c).join(', ')}\nFiles: ${topFiles.slice(0, 5).map(([f]) => f).join(', ')}`,
          },
        ],
        {
          temperature: 0.6,
          max_tokens: 60,
          timeout_ms: 25_000,
          deadline_ms: 30_000,
          priority: -20,
        },
      );

      let intent = response.content
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .replace(/<think>[\s\S]*/g, '')
        .trim()
        .split('\n')[0]
        .trim();

      return intent.length > 5 && intent.length < 200 ? intent : null;
    } catch {
      return null;
    }
  }

  /**
   * Extract summary data from turn rows for title/plan generation.
   */
  private extractSessionSummary(turns: Array<{ role: string; content_text?: string; tools_used?: string; files_changed?: string; commands_run?: string }>): {
    firstUserMessage: string;
    topCommands: Array<[string, number]>;
    topFiles: Array<[string, number]>;
  } {
    const commandCounts = new Map<string, number>();
    const fileCounts = new Map<string, number>();
    let firstUserMessage = '';

    for (const turn of turns) {
      if (turn.role === 'user' && turn.content_text?.trim() && !firstUserMessage) {
        firstUserMessage = turn.content_text;
      }

      if (turn.commands_run) {
        try {
          const cmds = JSON.parse(turn.commands_run) as Array<{ command?: string }>;
          for (const c of cmds) {
            if (c.command) {
              const normalized = c.command.trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 60);
              commandCounts.set(normalized, (commandCounts.get(normalized) || 0) + 1);
            }
          }
        } catch { /* skip */ }
      }

      if (turn.files_changed) {
        try {
          const files = JSON.parse(turn.files_changed) as Array<{ file_path?: string } | string>;
          for (const f of files) {
            const fp = typeof f === 'string' ? f : f?.file_path;
            if (fp && typeof fp === 'string') {
              const name = fp.split('/').pop() || fp;
              fileCounts.set(name, (fileCounts.get(name) || 0) + 1);
            }
          }
        } catch { /* skip */ }
      }
    }

    return {
      firstUserMessage,
      topCommands: [...commandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
      topFiles: [...fileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    };
  }

  /**
   * Parse a DB turn row into a Turn-compatible object for the RAG builder.
   */
  private parseTurnRow(row: { role: string; content_text?: string; tools_used?: string; files_changed?: string; commands_run?: string }): Turn {
    const safeJSON = <T>(str: string | undefined, fallback: T): T => {
      if (!str) return fallback;
      try { return JSON.parse(str); } catch { return fallback; }
    };

    return {
      role: row.role as 'user' | 'assistant',
      content: row.content_text || '',
      tools_used: safeJSON(row.tools_used, []),
      files_changed: safeJSON(row.files_changed, []),
      commands_run: safeJSON(row.commands_run, []),
    };
  }

  /**
   * Returns true when no active sessions have been detected for IDLE_THRESHOLD_MS.
   */
  private isIdle(): boolean {
    const status = this.monitorManager.getStatus();
    const hasActiveSessions = (status.activeSessionIds?.length ?? 0) > 0;

    if (hasActiveSessions) {
      this.lastActivityTime = Date.now();
      return false;
    }

    return Date.now() - this.lastActivityTime >= IDLE_THRESHOLD_MS;
  }

  private async initEngine(): Promise<void> {
    this.engine = new CodexEngine({ codexDir: DEFAULT_CODEX_DIR, watch: false });
    await this.engine.init();
    this.llmClient = new LLMClient(DEFAULT_PORT);
    this.compiler = new CodexCompiler(this.engine, this.llmClient);
    console.log(`[CodexProcessor] Engine initialized at ${DEFAULT_CODEX_DIR}`);
  }

  private emitProgress(): void {
    const progress = this.getProgress();

    // Send via supervisor event channel (reuses existing IPC)
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const event: SupervisorEventData = {
        type: 'codex-progress',
        message: progress.currentSession
          ? `Building knowledge base... ${progress.processed}/${progress.total} sessions`
          : `Knowledge base: ${progress.processed}/${progress.total} sessions processed`,
        data: progress,
      };
      this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, event);
    }
  }

  /**
   * Emit a catchup progress event showing how many sessions need processing.
   * Displayed on first launch when there are unprocessed sessions.
   */
  private emitCatchupProgress(untitled: number, unindexed: number, uncompiled: number): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    const parts: string[] = [];
    if (untitled > 0) parts.push(`${untitled} sessions need titles`);
    if (unindexed > 0) parts.push(`${unindexed} need indexing`);
    if (uncompiled > 0) parts.push(`${uncompiled} need codex compilation`);

    const event: SupervisorEventData = {
      type: 'catchup-status',
      message: `Catchup: ${parts.join(', ')}. Processing will begin when idle.`,
      data: { untitled, unindexed, uncompiled, total: untitled + unindexed + uncompiled },
    };
    this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, event);
  }
}

// ==========================================================================
// Helper — build SessionCompileData from DB
// ==========================================================================

/**
 * Build a SessionCompileData object from the DB for the codex compiler.
 *
 * Reads the session record, turns (summarized), plans, alerts, explainers,
 * and the RAG index tree to assemble a complete compilation input.
 */
export function buildCompileData(db: SingularityDB, session: SessionRow): SessionCompileData {
  const sessionId = session.id;

  // Duration: calculate from started_at to ended_at (or last_activity_at)
  const startedAt = new Date(session.started_at);
  const endedAt = session.ended_at
    ? new Date(session.ended_at)
    : session.last_activity_at
      ? new Date(session.last_activity_at)
      : startedAt;
  const durationMs = endedAt.getTime() - startedAt.getTime();
  const durationMin = Math.round(durationMs / 60_000);
  const duration = durationMin >= 60
    ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m`
    : `${durationMin}m`;

  // Turns: read all and extract top files + commands from structured data
  const turns = db.getTurns(sessionId);

  const fileCountMap = new Map<string, number>();
  const commandCountMap = new Map<string, number>();

  for (const turn of turns) {
    // Parse files_changed JSON
    if (turn.files_changed) {
      try {
        const files = JSON.parse(turn.files_changed) as Array<{ file_path?: string }>;
        for (const f of files) {
          const fp = f.file_path || '';
          if (fp) {
            fileCountMap.set(fp, (fileCountMap.get(fp) || 0) + 1);
          }
        }
      } catch { /* malformed JSON */ }
    }

    // Parse commands_run JSON
    if (turn.commands_run) {
      try {
        const cmds = JSON.parse(turn.commands_run) as Array<{ command?: string }>;
        for (const c of cmds) {
          const cmd = c.command || '';
          if (cmd) {
            // Normalize: take first 80 chars of command for grouping
            const normalized = cmd.slice(0, 80);
            commandCountMap.set(normalized, (commandCountMap.get(normalized) || 0) + 1);
          }
        }
      } catch { /* malformed JSON */ }
    }
  }

  const topFiles = Array.from(fileCountMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20) as Array<[string, number]>;

  const topCommands = Array.from(commandCountMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10) as Array<[string, number]>;

  // Plan history from session_plans
  const plans = db.getSessionPlans(sessionId);
  const planHistory = plans.map((p) => ({
    turn: p.extracted_at_turn || 0,
    plan: p.plan_text,
    changeType: p.trigger || (p.plan_version === 1 ? 'initial' : 'update'),
  }));

  // Derive completed/remaining steps from the active plan
  const activePlan = db.getActiveSessionPlan(sessionId);
  let completedSteps: string[] = [];
  let remainingSteps: string[] = [];

  if (activePlan?.plan_text) {
    const lines = activePlan.plan_text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- [x]') || trimmed.startsWith('- [X]')) {
        completedSteps.push(trimmed.replace(/^- \[.\]\s*/, ''));
      } else if (trimmed.startsWith('- [ ]') || trimmed.startsWith('- ')) {
        const text = trimmed.replace(/^- (\[.\]\s*)?/, '');
        if (text) remainingSteps.push(text);
      }
    }
  }

  // Alerts
  const alertRows = db.getAlerts(sessionId);
  const alerts = alertRows.map((a) => ({
    classification: a.classification,
    turn: a.turn_number,
    reason: a.reason,
  }));

  // Explainer titles
  const explainerRows = db.getExplainers(sessionId);
  const explainerTitles = explainerRows.map((e) => e.title);

  // Session index (RAG tree) serialized as text summary
  const indexRow = db.getSessionIndex(sessionId);
  let indexSummary = '(no index available)';
  if (indexRow?.index_json) {
    try {
      const indexData = JSON.parse(indexRow.index_json);
      indexSummary = serializeIndexTree(indexData);
    } catch {
      indexSummary = '(index parse error)';
    }
  }

  return {
    sessionId,
    title: session.title || `Session ${sessionId.slice(0, 8)}`,
    projectPath: session.project_path,
    turnCount: session.turn_count || turns.length,
    duration,
    indexSummary,
    planHistory,
    planCompletionPct: session.plan_completion_pct || 0,
    completedSteps,
    remainingSteps,
    topFiles,
    topCommands,
    alerts,
    explainerTitles,
  };
}

/**
 * Serialize a RAG index tree (Phase > Topic > Action) into a readable text summary.
 * The index JSON is a nested structure from the rag package's builder.
 */
function serializeIndexTree(indexData: unknown, depth = 0): string {
  if (!indexData || typeof indexData !== 'object') return '';

  const obj = indexData as Record<string, unknown>;
  const lines: string[] = [];
  const indent = '  '.repeat(depth);

  // Handle both array and object shapes
  if (Array.isArray(indexData)) {
    for (const item of indexData) {
      if (typeof item === 'object' && item !== null) {
        const node = item as Record<string, unknown>;
        const label = (node.label || node.title || node.name || '') as string;
        const summary = (node.summary || '') as string;
        if (label) {
          lines.push(`${indent}- ${label}${summary ? `: ${summary.slice(0, 100)}` : ''}`);
        }
        const children = (node.children || node.topics || node.actions) as unknown;
        if (children) {
          lines.push(serializeIndexTree(children, depth + 1));
        }
      }
    }
  } else {
    // Object with named keys (phases, topics, etc.)
    for (const [key, value] of Object.entries(obj)) {
      if (key === 'children' || key === 'topics' || key === 'actions' || key === 'phases') {
        lines.push(serializeIndexTree(value, depth));
      } else if (typeof value === 'object' && value !== null) {
        const node = value as Record<string, unknown>;
        const summary = (node.summary || '') as string;
        lines.push(`${indent}- ${key}${summary ? `: ${summary.slice(0, 100)}` : ''}`);
        lines.push(serializeIndexTree(value, depth + 1));
      }
    }
  }

  return lines.filter(Boolean).join('\n');
}
