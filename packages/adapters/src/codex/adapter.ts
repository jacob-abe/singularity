/**
 * Adapter for OpenAI Codex rollout JSONL files.
 *
 * Physical rollout files are projected into a canonical run/thread/agent graph
 * and, during the shadow-store transition, into the legacy sessions/turns
 * tables. A conversation remains one root session across context compactions
 * and spawned/nested agent files.
 */
import { BasePoller } from '@singularity/extractor';
import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { BasePollAdapter } from '../base-poll-adapter';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';
import {
  extractCodexHistory,
  listCodexUnifiedSessions,
  syncActiveCodexSessions,
} from './canonical-sync';
import { getSessionsDir, isCodexInstalled } from './paths';

class CodexPoller extends BasePoller {
  constructor(
    private readonly db: SingularityDB,
    private readonly callbacks: AdapterCallbacks,
  ) {
    super(1000);
  }

  protected async poll(): Promise<void> {
    syncActiveCodexSessions(this.db, this.callbacks);
  }
}

export class CodexAdapter extends BasePollAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';
  readonly capabilities = TOOL_CAPABILITIES.codex;

  constructor(db: SingularityDB, callbacks: AdapterCallbacks) {
    super();
    this.poller = new CodexPoller(db, callbacks);
  }

  detect(): boolean {
    return isCodexInstalled();
  }

  getStorageRoot(): string {
    return getSessionsDir();
  }

  listSessions(): UnifiedSession[] {
    return listCodexUnifiedSessions();
  }

  async extractHistory(sessionId?: string): Promise<UnifiedMessage[]> {
    return extractCodexHistory(undefined, sessionId);
  }

  countSessions(): number {
    return this.listSessions().length;
  }
}
