/**
 * Monitor Manager - manages ClaudeCodeMonitor in a Worker Thread
 * Keeps all monitoring/DB work off the main Electron thread so the UI stays responsive.
 */

import { BrowserWindow } from 'electron';
import { Worker } from 'worker_threads';
import * as path from 'path';
import { IPC_CHANNELS, type MonitorStatus, type MonitorEventData } from '../shared/types';
import type { InferenceManager } from './inference-manager';
import type { CaffeineManager } from './caffeine-manager';
import type { PillWindow } from './pill-window';
import type { CodexProcessor } from './codex-processor';
import type { SessionOrchestrator } from './session-orchestrator';
import { ProcessDetector } from './utils/process-detector';
import { getDbHandle } from './db-handle';

export class MonitorManager {
  private worker: Worker | null = null;
  private mainWindow: BrowserWindow | null = null;
  private inferenceManager: InferenceManager | null = null;
  private caffeineManager: CaffeineManager | null = null;
  private pillWindow: PillWindow | null = null;
  private codexProcessor: CodexProcessor | null = null;
  private sessionOrchestrator: SessionOrchestrator | null = null;
  private running = false;
  private startupBarrier: Promise<void> | null = null;
  private sessionCount = 0;
  private activeProcessCount = 0;
  private processCheckTimer: ReturnType<typeof setInterval> | null = null;

  // Track all currently active sessions: sessionId -> lastActivityTimestamp
  private activeSessions = new Map<string, number>();
  private static ACTIVE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes

  // Track active sub-agents per session
  private activeAgents = new Map<string, Set<string>>();

  // -- Public API --

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  setInferenceManager(manager: InferenceManager): void {
    this.inferenceManager = manager;
  }

  setCaffeineManager(manager: CaffeineManager): void {
    this.caffeineManager = manager;
  }

  setPillWindow(pill: PillWindow): void {
    this.pillWindow = pill;
  }

  setCodexProcessor(processor: CodexProcessor): void {
    this.codexProcessor = processor;
  }

  setSessionOrchestrator(orchestrator: SessionOrchestrator): void {
    this.sessionOrchestrator = orchestrator;
  }

  /**
   * Hold monitor startup until one-time database maintenance has settled.
   * This gates both auto-start and a user clicking Start during app boot.
   */
  setStartupBarrier(barrier: Promise<unknown>): void {
    const normalized = barrier.then(() => undefined, () => undefined);
    this.startupBarrier = normalized;
    void normalized.then(() => {
      if (this.startupBarrier === normalized) this.startupBarrier = null;
    });
  }

  /** Nudge renderer queries after out-of-band history maintenance. */
  notifyStatusChange(message: string): void {
    this.sendEvent({ type: 'status-change', message });
  }

  getStatus(): MonitorStatus {
    const ids = Array.from(this.activeSessions.keys());
    return {
      running: this.running,
      sessionCount: this.sessionCount,
      activeSessionIds: ids,
      activeSessionId: ids[0] || undefined, // backward compat
      activeProcessCount: this.activeProcessCount,
    };
  }

  /** Mark a session as active (called on every new turn). */
  markSessionActive(sessionId: string): void {
    this.activeSessions.set(sessionId, Date.now());
  }

  async start(): Promise<{ success: boolean; error?: string }> {
    const barrier = this.startupBarrier;
    if (barrier) await barrier;

    // `worker` covers the short interval between posting `start` and receiving
    // the worker's running status, preventing concurrent start callers.
    if (this.running || this.worker) {
      return { success: true };
    }

    try {
      const workerPath = path.join(__dirname, 'monitor-thread.js');
      this.worker = new Worker(workerPath);

      this.worker.on('message', (msg: { type: string; data?: Record<string, unknown> }) => {
        const data = msg.data as Record<string, unknown>;
        switch (msg.type) {
          case 'status': this.handleStatusMessage(data); break;
          case 'new-session': this.handleNewSession(data); break;
          case 'turn': this.handleTurn(data); break;
          case 'sub-agent-turn': this.handleSubAgentTurn(data); break;
          case 'sub-agent-complete': this.handleSubAgentComplete(data); break;
          case 'task-action': this.handleTaskAction(data); break;
          case 'session-idle': this.handleSessionIdle(data); break;
          case 'context-compaction': this.handleContextCompaction(data); break;
          case 'error': this.handleMonitorError(data); break;
        }
      });

      this.worker.on('error', (err) => {
        this.running = false;
        this.stopProcessCheck();
        this.sendEvent({ type: 'error', message: `Worker error: ${err.message}` });
      });

      this.worker.on('exit', (code) => {
        this.running = false;
        this.stopProcessCheck();
        if (code !== 0) {
          this.sendEvent({ type: 'error', message: `Worker exited with code ${code}` });
        }
        this.worker = null;
      });

      // Tell the worker to start monitoring.
      // Don't set running = true here; wait for the worker's status confirmation.
      this.worker.postMessage({ command: 'start' });

      // Start process detection polling (every 5 seconds)
      this.startProcessCheck();

      return { success: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { success: false, error };
    }
  }

  async stop(): Promise<{ success: boolean }> {
    this.stopProcessCheck();

    if (this.worker) {
      this.worker.postMessage({ command: 'stop' });
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          this.worker?.terminate();
          resolve();
        }, 2000);

        if (this.worker) {
          this.worker.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });
      this.worker = null;
    }
    this.running = false;
    this.activeSessions.clear();
    this.activeProcessCount = 0;
    this.sendEvent({ type: 'status-change', message: 'Monitor stopped' });
    return { success: true };
  }

  // -- Process detection --

  private startProcessCheck(): void {
    this.stopProcessCheck();
    this.processCheckTimer = setInterval(() => {
      this.checkClaudeProcesses();
    }, 5000);
    // Run immediately
    this.checkClaudeProcesses();
  }

  private stopProcessCheck(): void {
    if (this.processCheckTimer) {
      clearInterval(this.processCheckTimer);
      this.processCheckTimer = null;
    }
  }

  private checkClaudeProcesses(): void {
    const processes = ProcessDetector.findClaudeProcesses();
    const prevCount = this.activeSessions.size;
    this.activeProcessCount = processes.length;

    // Prune sessions that haven't had activity within the threshold
    const now = Date.now();
    for (const [sid, ts] of this.activeSessions) {
      if (now - ts > MonitorManager.ACTIVE_THRESHOLD_MS) {
        this.activeSessions.delete(sid);
      }
    }

    // If no Claude processes are running, clear all active sessions
    if (processes.length === 0) {
      this.activeSessions.clear();
    }

    // Notify renderer if the set of active sessions changed
    if (prevCount !== this.activeSessions.size) {
      this.sendEvent({ type: 'status-change', message: 'Process detection update' });

      // Resume codex processor when all sessions become inactive
      if (this.activeSessions.size === 0 && prevCount > 0 && this.codexProcessor) {
        this.codexProcessor.resume();
      }
    }
  }

  // -- Private message handlers --

  private handleStatusMessage(data: Record<string, unknown>): void {
    this.running = (data?.running as boolean) || false;
    this.sendEvent({
      type: 'status-change',
      message: data?.message as string || (this.running ? 'Monitor started' : 'Monitor stopped'),
    });
  }

  private handleNewSession(data: Record<string, unknown>): void {
    this.sessionCount++;
    const sessionId = (data as Record<string, string>)?.sessionId || '';
    const tool = data.tool;
    this.sessionOrchestrator?.onAdapterEvent('new-session', tool, {
      sessionId,
      projectDir: data.projectDir as string | undefined,
      toolExternalId: data.filePath as string | undefined,
    });
    this.sendEvent({
      type: 'new-session',
      sessionId,
      tool: data.tool as MonitorEventData['tool'],
      message: `New session: ${sessionId.slice(0, 8)}...`,
    });
  }

  private handleTurn(data: Record<string, unknown>): void {
    const sessionId = data?.sessionId as string;

    // Track this session as active (supports N simultaneous sessions)
    if (sessionId) {
      this.markSessionActive(sessionId);
    }

    this.sendEvent({
      type: 'turn',
      sessionId,
      tool: data.tool as MonitorEventData['tool'],
      message: `Turn ${data?.turnIndex}: ${(data?.turn as Record<string, unknown>)?.role}`,
    });

    this.caffeineManager?.onActivity();

    // Notify codex processor of activity (pauses background processing)
    if (this.codexProcessor) {
      this.codexProcessor.onSessionActivity();
      this.codexProcessor.pause();
    }

    // Push enriched data to pill
    {
      let sessionName = (sessionId || '').slice(0, 16);
      try {
        const db = getDbHandle();
        const session = db.getSession(sessionId);
        if (session?.title) {
          sessionName = session.title;
        } else if (session?.project_path) {
          sessionName = session.project_path.split('/').pop() || sessionName;
        }
      } catch { /* DB not ready yet */ }

      // Derive activity status from turn content + raw event
      const turn = data?.turn as Record<string, unknown> | undefined;
      const event = data?.event as Record<string, unknown> | undefined;
      const activityStatus = this.deriveActivityStatus(turn, event);

      // Only update status when we have a definitive signal
      const pillUpdate: Record<string, unknown> = { sessionName };
      if (activityStatus !== null) {
        pillUpdate.activityStatus = activityStatus;
      }

      // Populate currentWork from the turn's action
      const currentWork = this.deriveCurrentWork(turn);
      if (currentWork !== null) {
        pillUpdate.currentWork = currentWork;
      }

      this.pillWindow?.updateData(pillUpdate);
    }

    if (this.sessionOrchestrator) {
      this.sessionOrchestrator.onAdapterEvent('turn', data.tool, {
        sessionId,
        projectDir: data?.projectDir as string,
        turn: data?.turn as unknown,
        turnIndex: data?.turnIndex as number,
        turnTimestamp: (data?.timestamp as string | undefined)
          || ((data?.event as Record<string, unknown> | undefined)?.timestamp as string | undefined),
        currentTaskSummary: this.deriveCurrentWork(data?.turn as Record<string, unknown> | undefined) ?? undefined,
      });
    } else if (this.inferenceManager) {
      this.inferenceManager.forwardTurnEvent({
        sessionId,
        turn: data?.turn as unknown,
        turnIndex: data?.turnIndex as number,
        projectDir: data?.projectDir as string,
      });
    }
  }

  /**
   * Derive the current activity status from a turn for the pill display.
   */
  /**
   * Derive the current activity status from a turn + raw JSONL event.
   * Returns null if the turn shouldn't change the current status.
   *
   * Signals from the JSONL:
   * - assistant + stop_reason='end_turn' → Claude finished, waiting for user
   * - assistant + stop_reason='tool_use' → Claude called a tool, classify by tool
   * - assistant + text only (no stop or streaming) → Claude thinking mid-stream
   * - user + tool_result blocks only → auto response, don't change status
   * - user + text blocks → real user input, Claude about to think
   */
  private deriveActivityStatus(
    turn: Record<string, unknown> | undefined,
    event?: Record<string, unknown>,
  ): string | null {
    if (!turn) return 'idle';

    const role = turn.role as string;
    const message = event?.message as Record<string, unknown> | undefined;
    const stopReason = message?.stop_reason as string | undefined;

    // --- User turns ---
    if (role === 'user') {
      // Check raw event content to distinguish real input from tool results
      const rawContent = message?.content;
      if (Array.isArray(rawContent)) {
        const hasText = rawContent.some(
          (b: Record<string, unknown>) => b?.type === 'text'
        );
        if (hasText) {
          // Real user message — Claude will start processing
          return 'thinking';
        }
      } else if (typeof rawContent === 'string') {
        // String content = real user input
        return 'thinking';
      }
      // tool_result only — don't change status, Claude will continue
      return null;
    }

    // --- Assistant turns ---

    // end_turn = Claude is done, waiting for user
    if (stopReason === 'end_turn') {
      return 'waiting';
    }

    // Classify by tools used
    const toolsUsed = turn.tools_used as Array<{ tool_name: string }> | undefined;
    const commandsRun = turn.commands_run as Array<{ command: string }> | undefined;

    if (toolsUsed?.length) {
      const toolNames = toolsUsed.map(t => t.tool_name?.toLowerCase() || '');

      // Testing: test frameworks, verification tools, HTTP clients, browser automation
      if (commandsRun?.some(c => {
        const cmd = c.command || '';
        return /\b(test|jest|vitest|pytest|mocha|spec|cypress|playwright)\b/i.test(cmd)
          || /\b(curl|wget|httpie|http)\b/i.test(cmd)
          || /\b(agent-browser|puppeteer|selenium)\b/i.test(cmd)
          || /\b(lint|eslint|tsc|typecheck|type-check|biome|prettier --check)\b/i.test(cmd)
          || /\b(verify|validate|check|assert)\b/i.test(cmd);
      })) {
        return 'testing';
      }

      // Coding: editing or writing files
      if (toolNames.some(t => t === 'edit' || t === 'write' || t === 'notebookedit')) {
        return 'coding';
      }

      // Verification: web fetch/search tools
      if (toolNames.some(t => t === 'webfetch' || t === 'websearch')) {
        return 'testing';
      }

      // Running: executing shell commands
      if (toolNames.some(t => t === 'bash')) {
        return 'running';
      }

      // Exploring: reading/searching code
      if (toolNames.some(t => t === 'read' || t === 'grep' || t === 'glob' || t === 'agent' || t === 'toolsearch')) {
        return 'exploring';
      }
    }

    // Short text-only assistant messages between tools (e.g. "Now update the caller:")
    // are transitional — don't flicker the status away from the current activity.
    const content = (turn.content as string) || '';
    if (content.length < 200 && !stopReason) {
      return null;
    }

    // Longer text-only assistant message → genuinely thinking/planning
    return 'thinking';
  }

  /**
   * Derive a short "currentWork" label from a turn's tools/commands/files.
   * Returns null if nothing meaningful to show.
   */
  private deriveCurrentWork(turn: Record<string, unknown> | undefined): string | null {
    if (!turn || turn.role !== 'assistant') return null;

    const commands = turn.commands_run as Array<{ command?: string }> | undefined;
    const tools = turn.tools_used as Array<{ tool_name?: string; input_summary?: string }> | undefined;
    const files = turn.files_changed as Array<{ file_path?: string }> | undefined;

    // Prefer showing the command
    if (commands?.length) {
      const cmd = commands[0].command || '';
      return `$ ${cmd.length > 60 ? cmd.slice(0, 57) + '...' : cmd}`;
    }

    // Show file being edited
    if (files?.length && tools?.some(t => t.tool_name === 'Edit' || t.tool_name === 'Write')) {
      const p = files[0].file_path || '';
      const parts = p.split('/');
      const short = parts.length > 2 ? parts.slice(-2).join('/') : p;
      return `Editing ${short}`;
    }

    // Show tool action
    if (tools?.length) {
      const tool = tools[0];
      const name = tool.tool_name || '';
      if (name === 'Read') {
        const summary = tool.input_summary || '';
        const parts = summary.split('/');
        return `Reading ${parts.length > 2 ? parts.slice(-2).join('/') : summary || 'file'}`;
      }
      if (name === 'Grep') return `Searching: ${tool.input_summary?.slice(0, 40) || 'code'}`;
      if (name === 'Glob') return `Finding: ${tool.input_summary?.slice(0, 40) || 'files'}`;
      if (name === 'Agent') return `Sub-agent: ${tool.input_summary?.slice(0, 40) || 'task'}`;
      if (name === 'WebFetch' || name === 'WebSearch') return `Web: ${tool.input_summary?.slice(0, 40) || 'lookup'}`;
    }

    return null;
  }

  private handleSubAgentTurn(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    const sessionId = d?.sessionId;
    const agentId = d?.agentId;

    // Track this agent as active
    if (sessionId && agentId) {
      this.markSessionActive(sessionId);
      if (!this.activeAgents.has(sessionId)) {
        this.activeAgents.set(sessionId, new Set());
      }
      this.activeAgents.get(sessionId)!.add(agentId);
      this.pushAgentCount(sessionId);
    }

    this.caffeineManager?.onActivity();
    if (this.codexProcessor) {
      this.codexProcessor.onSessionActivity();
      this.codexProcessor.pause();
    }

    this.sendEvent({
      type: 'sub-agent-turn',
      sessionId,
      tool: data.tool as MonitorEventData['tool'],
      agentId,
      message: `Sub-agent ${(agentId || '').slice(0, 8)}: turn`,
    });
  }

  private handleSubAgentComplete(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    const sessionId = d?.sessionId;
    const agentId = d?.agentId;

    // Remove this agent from active set
    if (sessionId && agentId) {
      this.activeAgents.get(sessionId)?.delete(agentId);
      if (this.activeAgents.get(sessionId)?.size === 0) {
        this.activeAgents.delete(sessionId);
      }
      this.pushAgentCount(sessionId);
    }

    this.sendEvent({
      type: 'sub-agent-complete',
      sessionId,
      tool: data.tool as MonitorEventData['tool'],
      agentId,
      message: `Sub-agent ${(agentId || '').slice(0, 8)} completed`,
    });
  }

  private pushAgentCount(sessionId: string): void {
    const count = this.activeAgents.get(sessionId)?.size || 0;
    this.pillWindow?.updateData({ activeAgentCount: count });
  }

  private handleTaskAction(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    this.sendEvent({
      type: 'task-action',
      sessionId: d?.sessionId,
      message: `Task ${d?.action}: ${d?.taskId}`,
    });
  }

  private handleSessionIdle(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    this.sessionOrchestrator?.onAdapterEvent('session-idle', data.tool, {
      sessionId: d?.sessionId,
    });
    this.sendEvent({
      type: 'session-idle',
      sessionId: d?.sessionId,
      tool: data.tool as MonitorEventData['tool'],
      message: `Session ${(d?.sessionId || '').slice(0, 8)} is now idle`,
    });
    if (d?.sessionId) {
      this.activeAgents.delete(d.sessionId);
    }
    this.pillWindow?.updateData({ activityStatus: 'idle', activeAgentCount: 0 });

    // Resume codex processor if no active sessions remain
    if (this.activeSessions.size === 0 && this.codexProcessor) {
      this.codexProcessor.resume();
    }
  }

  private handleContextCompaction(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    this.sendEvent({
      type: 'context-compaction',
      sessionId: d?.sessionId,
      tool: data.tool as MonitorEventData['tool'],
      message: 'Context compaction detected',
    });

    // Compaction event is logged but no longer triggers detector state changes
  }

  private handleMonitorError(data: Record<string, unknown>): void {
    const d = data as Record<string, string>;
    this.sendEvent({
      type: 'error',
      message: `Monitor error: ${d?.message || 'unknown'}`,
    });
  }

  // -- Utility --

  private sendEvent(data: MonitorEventData): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC_CHANNELS.MONITOR_EVENT, data);
    }
  }
}
