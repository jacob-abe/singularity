import { TOOL_CAPABILITIES, type ToolSource } from '../types';
import { LEGAL_TRANSITIONS, type SessionRuntimeState, type UnifiedSession } from './unified-session';

export type SessionRegistryEvent =
  | { type: 'session-added'; session: UnifiedSession }
  | { type: 'session-updated'; session: UnifiedSession; patch: Partial<UnifiedSession> }
  | { type: 'state-transition'; session: UnifiedSession; from: SessionRuntimeState; to: SessionRuntimeState };

export type SessionRegistryListener = (event: SessionRegistryEvent) => void;

export interface RegisterSessionInput {
  sessionId: string;
  tool: ToolSource;
  projectDir: string;
  toolExternalId?: string;
  runtimeState?: SessionRuntimeState;
  live?: boolean;
  turnCount?: number;
  planCompletionPct?: number;
  activeAlertCount?: number;
  currentTaskSummary?: string;
}

export class SessionRegistry {
  private readonly sessions = new Map<string, UnifiedSession>();
  private readonly listeners = new Set<SessionRegistryListener>();

  subscribe(listener: SessionRegistryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  register(input: RegisterSessionInput): UnifiedSession {
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      return this.update(input.sessionId, {
        tool: input.tool,
        projectDir: input.projectDir,
        toolExternalId: input.toolExternalId ?? existing.toolExternalId,
        live: input.live ?? existing.live,
        runtimeState: input.runtimeState ?? existing.runtimeState,
        turnCount: input.turnCount ?? existing.turnCount,
        planCompletionPct: input.planCompletionPct ?? existing.planCompletionPct,
        activeAlertCount: input.activeAlertCount ?? existing.activeAlertCount,
        currentTaskSummary: input.currentTaskSummary ?? existing.currentTaskSummary,
        lastActivityAt: new Date().toISOString(),
      });
    }

    const session: UnifiedSession = {
      sessionId: input.sessionId,
      tool: input.tool,
      projectDir: input.projectDir,
      runtimeState: input.runtimeState ?? 'detected',
      capabilities: TOOL_CAPABILITIES[input.tool],
      live: input.live ?? true,
      turnCount: input.turnCount ?? 0,
      lastActivityAt: new Date().toISOString(),
      planCompletionPct: input.planCompletionPct ?? 0,
      activeAlertCount: input.activeAlertCount ?? 0,
      currentTaskSummary: input.currentTaskSummary,
      toolExternalId: input.toolExternalId,
    };

    this.sessions.set(session.sessionId, session);
    this.emit({ type: 'session-added', session });
    return session;
  }

  get(sessionId: string): UnifiedSession | undefined {
    return this.sessions.get(sessionId);
  }

  list(): UnifiedSession[] {
    return Array.from(this.sessions.values());
  }

  update(sessionId: string, patch: Partial<UnifiedSession>): UnifiedSession {
    const current = this.sessions.get(sessionId);
    if (!current) {
      throw new Error(`Session not registered: ${sessionId}`);
    }

    const tool = patch.tool ?? current.tool;
    const next: UnifiedSession = {
      ...current,
      ...patch,
      tool,
      capabilities: TOOL_CAPABILITIES[tool],
    };
    this.sessions.set(sessionId, next);
    this.emit({ type: 'session-updated', session: next, patch });
    return next;
  }

  transition(sessionId: string, to: SessionRuntimeState): UnifiedSession {
    const current = this.sessions.get(sessionId);
    if (!current) {
      throw new Error(`Session not registered: ${sessionId}`);
    }

    if (current.runtimeState === to) {
      return current;
    }

    if (!LEGAL_TRANSITIONS[current.runtimeState].includes(to)) {
      throw new Error(`Illegal session transition: ${current.runtimeState} -> ${to}`);
    }

    const next = this.update(sessionId, { runtimeState: to });
    this.emit({ type: 'state-transition', session: next, from: current.runtimeState, to });
    return next;
  }

  markTurn(sessionId: string, currentTaskSummary?: string): UnifiedSession {
    const current = this.sessions.get(sessionId);
    if (!current) {
      throw new Error(`Session not registered: ${sessionId}`);
    }

    const runtimeState = current.runtimeState === 'completed' ? current.runtimeState : 'active';
    return this.update(sessionId, {
      runtimeState,
      live: true,
      turnCount: current.turnCount + 1,
      lastActivityAt: new Date().toISOString(),
      currentTaskSummary: currentTaskSummary ?? current.currentTaskSummary,
    });
  }

  remove(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  private emit(event: SessionRegistryEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
