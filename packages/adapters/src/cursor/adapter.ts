import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { CursorMonitor } from '@singularity/extractor';
import { BasePollAdapter } from '../base-poll-adapter';
import { wirePollerCallbacks } from '../monitor-wrapper';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';

export class CursorAdapter extends BasePollAdapter {
  readonly id = 'cursor' as const;
  readonly displayName = 'Cursor';
  readonly capabilities = TOOL_CAPABILITIES.cursor;

  constructor(_db: SingularityDB, callbacks: AdapterCallbacks) {
    super();
    this.poller = new CursorMonitor(_db);
    wirePollerCallbacks(this.poller, this.id, callbacks);
  }

  detect(): boolean {
    return CursorMonitor.isInstalled();
  }

  getStorageRoot(): string {
    return CursorMonitor.getDefaultDbPath();
  }

  listSessions(): UnifiedSession[] {
    return [];
  }

  async extractHistory(): Promise<UnifiedMessage[]> {
    return [];
  }

  countSessions(): number {
    return 0;
  }
}
