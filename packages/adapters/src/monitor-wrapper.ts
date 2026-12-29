import type { BasePoller, MonitorNewSessionEvent, MonitorTaskActionEvent, MonitorTurnEvent } from '@singularity/extractor';
import type { ToolSource } from '@singularity/core';
import type { AdapterCallbacks } from './types';

export function wirePollerCallbacks(
  poller: BasePoller,
  tool: ToolSource,
  callbacks: AdapterCallbacks,
): void {
  poller.on('turn', (eventData: MonitorTurnEvent) => {
    callbacks.onMessage({
      sessionId: eventData.sessionId,
      tool,
      projectDir: eventData.projectDir,
      turnIndex: eventData.turnIndex,
      turn: eventData.turn,
      timestamp: eventData.timestamp || eventData.event?.timestamp || new Date().toISOString(),
      raw: eventData.event,
    });
  });

  poller.on('new-session', (eventData: MonitorNewSessionEvent) => {
    callbacks.onEvent({
      type: 'new-session',
      session: {
        id: eventData.sessionId,
        tool,
        projectPath: eventData.projectDir,
        sessionType: eventData.sessionType ?? 'chat',
        storageRef: eventData.filePath,
        parentSessionId: eventData.parentSessionId,
        nativePath: eventData.nativePath,
        title: eventData.title,
        startedAt: eventData.startedAt,
        lastActivityAt: eventData.lastActivityAt,
        model: eventData.model,
        workspace: eventData.workspace as import('./types').SessionWorkspaceSignals | undefined,
      },
    });
  });

  poller.on('sub-agent-turn', (eventData: MonitorTurnEvent & { agentId: string }) => {
    callbacks.onMessage({
      sessionId: eventData.sessionId,
      tool,
      projectDir: eventData.projectDir,
      turnIndex: eventData.turnIndex,
      turn: eventData.turn,
      timestamp: eventData.timestamp || eventData.event?.timestamp || new Date().toISOString(),
      agentId: eventData.agentId,
      raw: eventData.event,
    });
  });

  poller.on('sub-agent-complete', (eventData: { sessionId: string; agentId: string }) => {
    callbacks.onEvent({ type: 'sub-agent-complete', sessionId: eventData.sessionId, agentId: eventData.agentId, tool });
  });

  poller.on('task-action', (eventData: MonitorTaskActionEvent) => {
    callbacks.onEvent({ type: 'task-action', tool, ...eventData });
  });

  poller.on('context-compaction', (eventData: { sessionId: string; turnIndex: number }) => {
    callbacks.onEvent({ type: 'context-compaction', tool, ...eventData });
  });

  poller.on('session-idle', (eventData: { sessionId: string }) => {
    callbacks.onEvent({ type: 'session-idle', sessionId: eventData.sessionId, tool });
  });

  poller.on('error', (err) => {
    callbacks.onEvent({
      type: 'error',
      tool,
      message: err instanceof Error ? err.message : String(err),
    });
  });
}
