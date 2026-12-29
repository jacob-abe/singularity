/**
 * Worker thread entry point for session monitors.
 * Runs all enabled monitors (Claude Code, Codex, OpenCode, Cursor, VS Code Copilot) in a
 * separate thread to keep the UI responsive.
 * Communicates with main thread via parentPort messages.
 */

import { parentPort, workerData } from 'worker_threads';
import { SingularityDB } from '@singularity/db';
import { createDefaultRegistry, type AdapterRegistry, type UnifiedEvent, type UnifiedMessage } from '@singularity/adapters';

if (!parentPort) {
  throw new Error('This file must be run as a worker thread');
}

const port = parentPort;
const dbPath: string | undefined = workerData?.dbPath;

let db: SingularityDB | null = null;
let registry: AdapterRegistry | null = null;

function sendEvent(type: string, data?: unknown): void {
  port.postMessage({ type, data });
}

function forwardMessage(message: UnifiedMessage): void {
  sendEvent(message.agentId ? 'sub-agent-turn' : 'turn', {
    sessionId: message.sessionId,
    projectDir: message.projectDir,
    turn: message.turn,
    turnIndex: message.turnIndex,
    timestamp: message.timestamp,
    event: message.raw,
    agentId: message.agentId,
    tool: message.tool,
  });
}

function forwardEvent(event: UnifiedEvent): void {
  switch (event.type) {
    case 'new-session':
      sendEvent('new-session', {
        sessionId: event.session.id,
        projectDir: event.session.projectPath,
        filePath: event.session.storageRef,
        tool: event.session.tool,
        sessionType: event.session.sessionType,
        parentSessionId: event.session.parentSessionId,
        nativePath: event.session.nativePath,
        title: event.session.title,
        startedAt: event.session.startedAt,
        lastActivityAt: event.session.lastActivityAt,
        model: event.session.model,
        workspace: event.session.workspace,
      });
      break;
    case 'session-idle':
      sendEvent('session-idle', { sessionId: event.sessionId, tool: event.tool });
      break;
    case 'context-compaction':
      sendEvent('context-compaction', { sessionId: event.sessionId, turnIndex: event.turnIndex, tool: event.tool });
      break;
    case 'sub-agent-complete':
      sendEvent('sub-agent-complete', { sessionId: event.sessionId, agentId: event.agentId, tool: event.tool });
      break;
    case 'task-action':
      sendEvent('task-action', event);
      break;
    case 'error':
      sendEvent('error', { message: `[${event.tool}] ${event.message}` });
      break;
    case 'session-ended':
    case 'sub-agent-spawned':
      sendEvent(event.type, event);
      break;
  }
}

async function startMonitors(): Promise<void> {
  if (registry?.all().some(adapter => adapter.isRunning())) {
    sendEvent('status', { running: true, message: 'Already running' });
    return;
  }

  try {
    db = new SingularityDB(dbPath);
    db.fixSessionTimestamps();
    registry = createDefaultRegistry(db, {
      onMessage: forwardMessage,
      onEvent: forwardEvent,
    });
    const started = await registry.startAll();

    sendEvent('status', {
      running: true,
      message: `Monitor started (${started.length} provider${started.length !== 1 ? 's' : ''})`,
      tools: started,
    });
  } catch (err) {
    sendEvent('error', { message: err instanceof Error ? err.message : String(err) });
  }
}

async function stopMonitors(): Promise<void> {
  if (registry) {
    await registry.disposeAll();
    registry = null;
  }

  if (db) {
    db.close();
    db = null;
  }
  sendEvent('status', { running: false, message: 'Monitor stopped' });
}

// Listen for commands from main thread
port.on('message', (msg: { command: string }) => {
  switch (msg.command) {
    case 'start':
      void startMonitors();
      break;
    case 'stop':
      void stopMonitors();
      break;
    case 'status':
      sendEvent('status', { running: registry?.all().some(adapter => adapter.isRunning()) ?? false });
      break;
  }
});

// Clean up on thread termination
process.on('exit', () => {
  void stopMonitors();
});
