import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { BasePollAdapter } from '../base-poll-adapter';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';
import { getDesktopSessionsDir, listDesktopSessions } from './meta';
import * as fs from 'fs';

export class ClaudeCodeDesktopAdapter extends BasePollAdapter {
  readonly id = 'claude-code-desktop' as const;
  readonly displayName = 'Claude Code Desktop';
  readonly capabilities = TOOL_CAPABILITIES['claude-code-desktop'];

  constructor(_db: SingularityDB, _callbacks: AdapterCallbacks) {
    super();
  }

  detect(): boolean {
    return fs.existsSync(getDesktopSessionsDir());
  }

  getStorageRoot(): string {
    return getDesktopSessionsDir();
  }

  listSessions(): UnifiedSession[] {
    return listDesktopSessions().map(ref => ({
      id: ref.meta.cliSessionId || ref.meta.id || ref.metaFile,
      tool: this.id,
      projectPath: ref.meta.cwd || 'claude-code-desktop',
      sessionType: 'chat',
      storageRef: ref.transcriptFile || ref.metaFile,
      title: ref.meta.title,
      model: ref.meta.model,
    }));
  }

  async extractHistory(): Promise<UnifiedMessage[]> {
    return [];
  }

  countSessions(): number {
    return this.listSessions().length;
  }
}
