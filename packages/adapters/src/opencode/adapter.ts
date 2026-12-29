import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { OpenCodeMonitor, OpenCodeSessionProvider } from '@singularity/extractor';
import { BasePollAdapter } from '../base-poll-adapter';
import { wirePollerCallbacks } from '../monitor-wrapper';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';

/** Read-only adapter for OpenCode's native SQLite session store. */
export class OpenCodeAdapter extends BasePollAdapter {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = TOOL_CAPABILITIES.opencode;
  private readonly provider: OpenCodeSessionProvider;

  constructor(db: SingularityDB, callbacks: AdapterCallbacks, dbPath?: string) {
    super();
    this.provider = new OpenCodeSessionProvider(dbPath);
    this.poller = new OpenCodeMonitor(db, 1_500, dbPath);
    wirePollerCallbacks(this.poller, this.id, callbacks);
  }

  detect(): boolean {
    return OpenCodeSessionProvider.isInstalled(this.provider.getDbPath());
  }

  getStorageRoot(): string {
    return this.provider.getDbPath();
  }

  listSessions(): UnifiedSession[] {
    return this.provider.listSessions().map(session => ({
      id: session.id,
      tool: this.id,
      projectPath: session.workspace.cwd,
      sessionType: session.sessionType,
      storageRef: session.storageRef,
      title: session.title,
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      model: session.model,
      parentSessionId: session.parentSessionId,
      nativePath: session.nativePath,
      workspace: session.workspace,
    }));
  }

  async extractHistory(sessionId?: string): Promise<UnifiedMessage[]> {
    return this.provider.extractHistory(sessionId).map(message => ({
      sessionId: message.sessionId,
      tool: this.id,
      projectDir: message.projectDir,
      turnIndex: message.turnIndex,
      turn: message.turn,
      timestamp: message.timestamp,
    }));
  }

  countSessions(): number {
    return this.listSessions().length;
  }
}
