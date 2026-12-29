import { BrowserWindow } from 'electron';
import {
  DEFAULT_TOOL_SOURCE,
  SessionRegistry,
  TOOL_SOURCES,
  deriveStoredSessionStatus,
  type SessionRegistryEvent,
  type ToolSource,
} from '@singularity/core';
import { IPC_CHANNELS } from '../shared/types';
import { getDbHandle } from './db-handle';
import { EvalScheduler } from './eval-scheduler';
import { InterruptionDispatcher } from './interruption-dispatcher';

export interface AdapterEventData {
  sessionId?: string;
  projectDir?: string;
  turn?: unknown;
  turnIndex?: number;
  /** The turn's own timestamp (ISO) — used for status derivation, never wall-clock */
  turnTimestamp?: string;
  toolExternalId?: string;
  currentTaskSummary?: string;
}

export class SessionOrchestrator {
  private mainWindow: BrowserWindow | null = null;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly scheduler: EvalScheduler,
    private readonly dispatcher: InterruptionDispatcher,
    private readonly dbProvider: typeof getDbHandle = getDbHandle,
  ) {
    this.registry.subscribe((event) => this.handleRegistryEvent(event));
  }

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  onAdapterEvent(type: string, rawTool: unknown, data: AdapterEventData): void {
    const sessionId = data.sessionId;
    if (!sessionId) return;

    const tool = this.normalizeTool(rawTool);
    const projectDir = data.projectDir || this.registry.get(sessionId)?.projectDir || '';

    if (type === 'new-session') {
      this.ensureSession(sessionId, tool, projectDir, data.toolExternalId);
      return;
    }

    if (type === 'turn') {
      const session = this.ensureSession(sessionId, tool, projectDir, data.toolExternalId);
      const canonicalTurnCount = this.canonicalTurnCount(sessionId, data.turnIndex);
      const updated = canonicalTurnCount == null
        ? this.registry.markTurn(session.sessionId, data.currentTaskSummary)
        : this.registry.update(session.sessionId, {
            runtimeState: session.runtimeState === 'completed' ? 'completed' : 'active',
            live: true,
            // Canonical callbacks carry the rebuilt transcript index. Using an
            // in-memory +1 counter here collapsed a 99-turn run to 1 whenever
            // the app restarted before the next incremental message.
            turnCount: canonicalTurnCount,
            lastActivityAt: new Date().toISOString(),
            currentTaskSummary: data.currentTaskSummary ?? session.currentTaskSummary,
          });
      // ONE status derivation: a turn only makes a session active if the turn
      // itself is fresh. Backfilled/historical turns (ingestion catching up on
      // old transcripts) must not flip sessions to active/live.
      const turnTs = data.turnTimestamp || this.lastTurnAtFromDb(sessionId);
      const derived = deriveStoredSessionStatus(turnTs);
      this.syncSession(updated.sessionId, {
        status: derived,
        live: derived === 'active' ? 1 : 0,
        turn_count: updated.turnCount,
        last_activity_at: turnTs || updated.lastActivityAt,
      });

      this.scheduler.scheduleTurn({
        sessionId,
        turn: data.turn,
        turnIndex: data.turnIndex ?? updated.turnCount,
        projectDir,
      });
      return;
    }

    if (type === 'session-idle') {
      const session = this.registry.get(sessionId);
      if (!session) return;
      try {
        this.registry.transition(sessionId, 'idle');
      } catch { /* ignore invalid stale transitions */ }
      // Same derivation as everywhere else — an old session goes straight to
      // ended ('completed'), a recent one to idle.
      const derived = deriveStoredSessionStatus(this.lastTurnAtFromDb(sessionId));
      this.syncSession(sessionId, { status: derived === 'active' ? 'idle' : derived, live: 0 });
      return;
    }

    if (type === 'session-complete') {
      const session = this.registry.get(sessionId);
      if (!session) return;
      try {
        this.registry.transition(sessionId, 'completed');
      } catch { /* ignore invalid stale transitions */ }
      this.syncSession(sessionId, { status: 'completed', live: 0, ended_at: new Date().toISOString() });
      // G14: drop any queued/awaiting-approval interruptions for the finished session.
      this.dispatcher.cancelPendingForSession(sessionId);
    }
  }

  getRegistry(): SessionRegistry {
    return this.registry;
  }

  getScheduler(): EvalScheduler {
    return this.scheduler;
  }

  getDispatcher(): InterruptionDispatcher {
    return this.dispatcher;
  }

  private ensureSession(
    sessionId: string,
    tool: ToolSource,
    projectDir: string,
    toolExternalId?: string,
  ) {
    const existing = this.registry.get(sessionId);
    if (existing) return existing;

    const session = this.registry.register({
      sessionId,
      tool,
      projectDir,
      toolExternalId,
      runtimeState: 'detected',
      live: true,
    });

    try {
      this.dbProvider().createSession(sessionId, projectDir, 'chat', tool, toolExternalId);
      this.dbProvider().setSessionLive(sessionId, true);
    } catch { /* DB may be unavailable during startup */ }

    return session;
  }

  private handleRegistryEvent(event: SessionRegistryEvent): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    this.mainWindow.webContents.send(IPC_CHANNELS.SESSION_UPDATE_EVENT, {
      sessionId: event.session.sessionId,
      patch: {
        ide_source: event.session.tool,
        runtime_state: event.session.runtimeState,
        live: event.session.live,
        turn_count: event.session.turnCount,
        plan_completion_pct: event.session.planCompletionPct,
        active_alert_count: event.session.activeAlertCount,
        current_task_summary: event.session.currentTaskSummary,
        last_activity_at: event.session.lastActivityAt,
        tool_external_id: event.session.toolExternalId,
      },
      reason: event.type === 'state-transition' ? 'status' : 'turn',
    });
  }

  private lastTurnAtFromDb(sessionId: string): string | undefined {
    try {
      const row = this.dbProvider().getSession(sessionId);
      return row?.last_turn_at || row?.last_activity_at || undefined;
    } catch {
      return undefined;
    }
  }

  private canonicalTurnCount(sessionId: string, adapterTurnIndex?: number): number | undefined {
    try {
      const db = this.dbProvider();
      if (!db.getRunByPrimarySession(sessionId)) return undefined;
      if (Number.isInteger(adapterTurnIndex) && Number(adapterTurnIndex) > 0) {
        return Number(adapterTurnIndex);
      }
      return db.getTurns(sessionId).length;
    } catch {
      return undefined;
    }
  }

  private syncSession(sessionId: string, updates: Record<string, unknown>): void {
    try {
      this.dbProvider().updateSession(sessionId, updates);
    } catch { /* ignore DB errors in event path */ }
  }

  private normalizeTool(rawTool: unknown): ToolSource {
    if (typeof rawTool === 'string' && (TOOL_SOURCES as readonly string[]).includes(rawTool)) {
      return rawTool as ToolSource;
    }
    return DEFAULT_TOOL_SOURCE;
  }
}
