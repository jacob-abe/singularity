/**
 * ClaudeCodeMonitor - Polls Claude Code JSONL files for new events
 *
 * Polling monitor pattern:
 * - Simple BasePoller with setTimeout polling loop
 * - Cursor persistence via @singularity/db
 * - Full Turn objects emitted
 * - Sub-agent file discovery and tracking
 * - Task graph tracking
 */

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import type { SingularityDB } from '@singularity/db';
import {
  deriveStoredSessionStatus,
  type ContentBlock as TurnContentBlock,
  type Turn,
} from '@singularity/core';
import {
  findProjectDirectories,
  findSessionFiles,
  findSubAgentFiles,
  extractAgentId,
  getSessionDir,
} from './utils/paths';
import {
  parseJsonlFileFromLine,
  type ContentBlock as SessionContentBlock,
  type SessionEvent,
} from './parsers/session';
import {
  extractStructuredDataFromEvent,
  extractTextFromContent,
} from './parsers/structured';
import type { ISessionProvider } from './providers/session-provider';
import { ClaudeCodeSessionProvider } from './providers/claude-code';

/**
 * A transcript path belongs to a spawned sub-agent (worktree or agents dir)
 * that the user did not drive directly. These are excluded from ingestion and
 * from the session list. Matches Claude Code's dashed project-dir encoding
 * (e.g. `-Users-...-agents--claude-worktrees-...`) and raw filesystem paths.
 */
export function isSubAgentPath(p: string): boolean {
  return /(-worktrees-|[/\\]worktrees[/\\]|agents--|[/\\]agents[/\\]|[/\\]subagent)/.test(p);
}

function toTurnContentBlocks(content: SessionContentBlock[]): TurnContentBlock[] {
  return content.flatMap((block): TurnContentBlock[] => {
    if (block.type === 'text') {
      return [{ type: 'text', text: block.text ?? '' }];
    }
    if (block.type === 'thinking') {
      return [{ type: 'thinking', thinking: block.thinking ?? '' }];
    }
    if (block.type === 'tool_use') {
      const input = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
        ? block.input as Record<string, unknown>
        : {};
      return [{ type: 'tool_use', id: block.id ?? '', name: block.name ?? '', input }];
    }
    if (block.type === 'tool_result') {
      const resultText = typeof block.content === 'string'
        ? block.content
        : (block.content ?? [])
            .filter(item => item.type === 'text')
            .map(item => item.text ?? '')
            .join('\n');
      return [{ type: 'tool_result', tool_use_id: block.tool_use_id ?? '', content: resultText }];
    }
    return [];
  });
}

// ============================================================================
// Base Poller
// ============================================================================

export abstract class BasePoller extends EventEmitter {
  protected running = false;
  protected pollInterval: number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(pollIntervalMs: number = 1000) {
    super();
    this.pollInterval = pollIntervalMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.emit('started');
    this.schedulePoll();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.emit('stopped');
  }

  isRunning(): boolean {
    return this.running;
  }

  private schedulePoll(): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      if (!this.running) return; // Check again in case stopped during wait
      try {
        await this.poll();
      } catch (err) {
        if (!this.running) return; // Suppress errors after stop
        this.emit('error', err);
      }
      this.schedulePoll();
    }, this.pollInterval);
  }

  protected abstract poll(): Promise<void>;
}

// ============================================================================
// Monitor event types
// ============================================================================

export interface MonitorTurnEvent {
  sessionId: string;
  projectDir: string;
  turn: Turn;
  turnIndex: number;
  /** The turn's own timestamp (ISO) — never ingestion wall-clock */
  timestamp?: string;
  /** Raw session event — present for Claude Code (JSONL), absent for other providers */
  event?: SessionEvent;
}

export interface MonitorSubAgentTurnEvent {
  sessionId: string;
  agentId: string;
  turn: Turn;
  turnIndex: number;
  event: SessionEvent;
}

export interface MonitorTaskActionEvent {
  sessionId: string;
  action: 'create' | 'update';
  taskId: string;
  subject?: string;
  status?: string;
  blockedBy?: string[];
}

export interface MonitorNewSessionEvent {
  sessionId: string;
  projectDir: string;
  filePath: string;
  sessionType?: 'chat' | 'agent' | 'sub_agent';
  parentSessionId?: string;
  nativePath?: string;
  title?: string;
  startedAt?: string;
  lastActivityAt?: string;
  model?: string;
  workspace?: unknown;
}

// ============================================================================
// Claude Code Monitor
// ============================================================================

export class ClaudeCodeMonitor extends BasePoller {
  private db: SingularityDB;
  private provider: ISessionProvider;
  private knownSessionFiles = new Set<string>();
  private knownSubAgentFiles = new Set<string>();
  private sessionIdleTimers = new Map<string, number>();
  /** Sessions whose project_path has been upgraded to the real cwd. */
  private cwdKnownSessions = new Set<string>();
  /** Source-presence reconciliation runs once per monitor lifetime. */
  private reconciledSources = false;

  /** Idle threshold in ms - session considered idle after this */
  private idleThresholdMs = 60000;

  constructor(db: SingularityDB, provider?: ISessionProvider, pollIntervalMs: number = 1000) {
    super(pollIntervalMs);
    this.db = db;
    this.provider = provider || new ClaudeCodeSessionProvider();
  }

  /**
   * Detect whether a session is an interactive chat or an automated agent session.
   */
  private detectSessionType(sessionFile: string): 'chat' | 'agent' | 'sub_agent' {
    // Sub-agent transcripts live under a worktree/agents project directory. The
    // user never drives these directly (they are spawned by another agent), so
    // they are classified sub_agent and excluded from the session list.
    if (isSubAgentPath(sessionFile)) {
      return 'sub_agent';
    }
    // Every other transcript is a session the user drove interactively.
    //
    // The previous "queue-operation header => agent" heuristic was WRONG:
    // queue-operation is a routine Claude Code event that appears in the header
    // of genuine interactive sessions too (verified — this very app's session
    // starts with it). It mislabeled real chats as "agent", scattering the
    // user's sessions across two buckets. We no longer guess automation from
    // the transcript body; only the sub-agent path check above excludes work
    // the user did not personally drive.
    return 'chat';
  }

  protected async poll(): Promise<void> {
    const projectDirs = this.provider.getProjectDirectories();

    // One-time reconciliation: mark claude-code sessions whose transcript no
    // longer exists on disk as source_missing, so orphaned rows drop out of
    // the list. The disk is the source of truth.
    if (!this.reconciledSources) {
      this.reconciledSources = true;
      try {
        const present: string[] = [];
        for (const dir of projectDirs) {
          if (isSubAgentPath(dir)) continue;
          for (const f of this.provider.getSessionFiles(dir)) {
            present.push(path.basename(f, '.jsonl'));
          }
        }
        this.db.reconcileSourcePresence('claude-code', present);
      } catch { /* non-fatal — reconciliation retries next launch */ }
    }

    for (const projectDir of projectDirs) {
      // Skip spawned sub-agent worktree/agents directories entirely — their
      // transcripts are conversations the user never drove.
      if (isSubAgentPath(projectDir)) continue;
      const sessionFiles = this.provider.getSessionFiles(projectDir);

      for (const sessionFile of sessionFiles) {
        // Detect new sessions
        if (!this.knownSessionFiles.has(sessionFile)) {
          this.knownSessionFiles.add(sessionFile);
          const sessionId = path.basename(sessionFile, '.jsonl');
          // Check if this session already exists in DB (e.g., from a previous app run)
          const existingSession = this.db.getSession(sessionId);
          if (!existingSession) {
            const sessionType = this.detectSessionType(sessionFile);
            this.db.createSession(sessionId, projectDir, sessionType);
            this.emit('new-session', {
              sessionId,
              projectDir,
              filePath: sessionFile,
            } satisfies MonitorNewSessionEvent);
          }
        }

        // Read new lines from parent session
        await this.processSessionFile(sessionFile, projectDir);

        // Scan for sub-agent files
        const sessionDir = this.provider.getSessionDir(sessionFile);
        const subAgentFiles = this.provider.getSubAgentFiles(sessionDir);
        for (const subAgentFile of subAgentFiles) {
          if (!this.knownSubAgentFiles.has(subAgentFile)) {
            this.knownSubAgentFiles.add(subAgentFile);
            const agentId = this.provider.extractAgentId(subAgentFile);
            const sessionId = path.basename(sessionFile, '.jsonl');

            // Register sub-agent in DB
            this.db.insertSubAgent({
              agent_id: agentId,
              session_id: sessionId,
              description: `Sub-agent ${agentId}`,
              status: 'running',
              turn_count: 0,
              spawned_at: new Date().toISOString(),
            });

          }

          await this.processSubAgentFile(subAgentFile, sessionFile);
        }
      }
    }

    // Check for idle sessions
    this.checkIdleSessions();
  }

  private async processSessionFile(sessionFile: string, projectDir: string): Promise<void> {
    if (!this.running) return;
    const cursor = this.db.getCursor(sessionFile) || 0;
    const { events, newLineCount } = await parseJsonlFileFromLine(sessionFile, cursor);

    if (events.length === 0 || !this.running) return;

    const sessionId = path.basename(sessionFile, '.jsonl');
    let turnIndex = cursor;

    for (const event of events) {
      turnIndex++;

      // Upgrade project_path from the dashed transcript-dir name to the real
      // working directory (JSONL events carry cwd). Runs once per session.
      if (event.cwd && !this.cwdKnownSessions.has(sessionId)) {
        this.cwdKnownSessions.add(sessionId);
        try {
          const session = this.db.getSession(sessionId);
          if (session && /[/\\]\.claude[/\\]projects[/\\]/.test(session.project_path)) {
            this.db.updateSession(sessionId, { project_path: event.cwd });
          }
        } catch { /* non-fatal */ }
      }

      // Detect context compaction
      if (event.type === 'user') {
        const content = event.message?.content;
        const text = typeof content === 'string' ? content : extractTextFromContent(content || []);
        if (text.includes('/compact') || text.includes('/clear')) {
          this.emit('context-compaction', { sessionId, turnIndex });
        }
      }

      if (event.type === 'summary') {
        this.emit('context-compaction', { sessionId, turnIndex });
      }

      // Build Turn from event
      if (event.type === 'user' || event.type === 'assistant') {
        // Skip sub-agent (sidechain) turns: these are nested Task/agent
        // conversations the user never sees. Ingesting them inflates turn
        // counts and floods the conversation view with work the user did not
        // drive. turnIndex still advances so the line cursor stays correct.
        if (event.isSidechain) {
          continue;
        }
        const content = event.message?.content;
        const extracted = extractStructuredDataFromEvent(event);
        const text = typeof content === 'string' ? content : extractTextFromContent(content || []);

        const turn: Turn = {
          role: event.type as 'user' | 'assistant',
          content: text,
          content_blocks: Array.isArray(content) ? toTurnContentBlocks(content) : undefined,
          tools_used: extracted.toolsUsed.map(t => ({
            tool_name: t.tool_name,
            input_summary: t.input_summary,
            input: t.params,
            status: t.status,
            block_id: t.block_id,
          })),
          files_changed: extracted.filesChanged.map(f => ({
            file_path: f.file_path,
            block_id: f.block_id,
          })),
          commands_run: extracted.commandsRun.map(c => ({
            command: c.command,
            exit_code: c.exit_code,
            block_id: c.block_id,
          })),
          thinking_logs: extracted.thinkingLogs.map(t => ({
            text: t.text,
            block_id: t.block_id,
          })),
        };

        // Store turn in DB
        this.db.insertTurn(sessionId, {
          session_id: sessionId,
          turn_index: turnIndex,
          role: turn.role,
          content_text: turn.content,
          tools_used: turn.tools_used?.length ? JSON.stringify(turn.tools_used) : undefined,
          thinking_logs: turn.thinking_logs?.length ? JSON.stringify(turn.thinking_logs) : undefined,
          files_changed: turn.files_changed?.length ? JSON.stringify(turn.files_changed) : undefined,
          commands_run: turn.commands_run?.length ? JSON.stringify(turn.commands_run) : undefined,
          timestamp: event.timestamp || new Date().toISOString(),
        });

        // Emit turn event
        this.emit('turn', {
          sessionId,
          projectDir,
          turn,
          turnIndex,
          timestamp: event.timestamp,
          event,
        } satisfies MonitorTurnEvent);

        // Update idle timer
        this.sessionIdleTimers.set(sessionId, Date.now());

        // Emit task actions
        for (const task of extracted.tasksCreated) {
          this.db.insertTaskAction({
            session_id: sessionId,
            task_id: task.task_id,
            action: 'create',
            subject: task.subject,
            turn_index: turnIndex,
            timestamp: event.timestamp || new Date().toISOString(),
          });
          this.emit('task-action', {
            sessionId,
            action: 'create',
            taskId: task.task_id,
            subject: task.subject,
          } satisfies MonitorTaskActionEvent);
        }

        for (const task of extracted.tasksUpdated) {
          this.db.insertTaskAction({
            session_id: sessionId,
            task_id: task.task_id,
            action: 'update',
            status: task.status,
            blocked_by: task.blocked_by ? JSON.stringify(task.blocked_by) : undefined,
            turn_index: turnIndex,
            timestamp: event.timestamp || new Date().toISOString(),
          });
          this.emit('task-action', {
            sessionId,
            action: 'update',
            taskId: task.task_id,
            status: task.status,
            blockedBy: task.blocked_by,
          } satisfies MonitorTaskActionEvent);
        }

        // Update session turn count + last activity. Status is DERIVED from the
        // turn's own timestamp — a backfilled historical turn must never mark a
        // session active (that was the "everything shows active" bug).
        const turnTimestamp = event.timestamp || new Date().toISOString();
        this.db.updateSession(sessionId, {
          turn_count: turnIndex,
          status: deriveStoredSessionStatus(turnTimestamp),
        });
        this.db.updateSessionActivity(sessionId, turnTimestamp);

        // Fix started_at for the first turn of a new session
        if (turnIndex === 1) {
          this.db.updateSession(sessionId, { started_at: turnTimestamp });
        }
      }
    }

    // Update cursor
    this.db.setCursor(sessionFile, newLineCount);
  }

  private async processSubAgentFile(subAgentFile: string, parentSessionFile: string): Promise<void> {
    if (!this.running) return;
    const cursor = this.db.getCursor(subAgentFile) || 0;
    const { events, newLineCount } = await parseJsonlFileFromLine(subAgentFile, cursor);

    if (events.length === 0) return;

    const agentId = this.provider.extractAgentId(subAgentFile);
    const sessionId = path.basename(parentSessionFile, '.jsonl');
    let turnIndex = cursor;

    for (const event of events) {
      turnIndex++;

      if (event.type === 'user' || event.type === 'assistant') {
        const content = event.message?.content;
        const text = typeof content === 'string' ? content : extractTextFromContent(content || []);

        const turn: Turn = {
          role: event.type as 'user' | 'assistant',
          content: text,
        };

        this.emit('sub-agent-turn', {
          sessionId,
          agentId,
          turn,
          turnIndex,
          event,
        } satisfies MonitorSubAgentTurnEvent);
      }
    }

    // Update sub-agent turn count
    this.db.updateSubAgent(agentId, { turn_count: turnIndex });

    // Check if sub-agent completed (look for completion indicators)
    const lastEvent = events[events.length - 1];
    if (lastEvent && this.isSubAgentComplete(lastEvent)) {
      this.db.updateSubAgent(agentId, {
        status: 'completed',
        completed_at: new Date().toISOString(),
      });
      this.emit('sub-agent-complete', { sessionId, agentId });
    }

    this.db.setCursor(subAgentFile, newLineCount);
  }

  private isSubAgentComplete(event: SessionEvent): boolean {
    // Sub-agent is complete when the last message is an assistant message
    // with no pending tool calls (heuristic)
    if (event.type !== 'assistant') return false;
    const content = event.message?.content;
    if (typeof content === 'string') return true;
    if (!Array.isArray(content)) return false;
    // If the last block is text (not tool_use), likely complete
    const lastBlock = content[content.length - 1];
    return lastBlock?.type === 'text';
  }

  private checkIdleSessions(): void {
    const now = Date.now();
    for (const [sessionId, lastActivity] of this.sessionIdleTimers) {
      if (now - lastActivity > this.idleThresholdMs) {
        this.db.updateSession(sessionId, { status: 'idle' });
        this.emit('session-idle', { sessionId });
        this.sessionIdleTimers.delete(sessionId);
      }
    }
  }

  /**
   * Mark any DB sessions as idle if their JSONL file hasn't been modified recently.
   * Called once on startup to clean up stale "active" sessions from previous runs.
   */
  markStaleSessions(): void {
    const activeSessions = this.db.getActiveSessions();
    const now = Date.now();
    const staleThresholdMs = 5 * 60 * 1000; // 5 minutes

    for (const session of activeSessions) {
      // Check if the session's JSONL file has recent modifications
      const projectDirs = this.provider.getProjectDirectories();
      let isStale = true;

      for (const projectDir of projectDirs) {
        const sessionFiles = this.provider.getSessionFiles(projectDir);
        for (const sessionFile of sessionFiles) {
          const fileSessionId = path.basename(sessionFile, '.jsonl');
          if (fileSessionId === session.id) {
            try {
              const stat = fs.statSync(sessionFile);
              if (now - stat.mtimeMs < staleThresholdMs) {
                isStale = false;
              }
            } catch { /* file gone */ }
          }
        }
      }

      if (isStale) {
        this.db.updateSession(session.id, { status: 'idle' });
      }
    }
  }
}
