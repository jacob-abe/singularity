import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { VSCodeCopilotMonitor } from '@singularity/extractor';
import { BasePollAdapter } from '../base-poll-adapter';
import { wirePollerCallbacks } from '../monitor-wrapper';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';

export class VSCodeCopilotAdapter extends BasePollAdapter {
  readonly id = 'vscode-copilot' as const;
  readonly displayName = 'VS Code Copilot';
  readonly capabilities = TOOL_CAPABILITIES['vscode-copilot'];

  constructor(_db: SingularityDB, callbacks: AdapterCallbacks) {
    super();
    this.poller = new VSCodeCopilotMonitor(_db);
    wirePollerCallbacks(this.poller, this.id, callbacks);
  }

  detect(): boolean {
    return VSCodeCopilotMonitor.isInstalled();
  }

  getStorageRoot(): string {
    return VSCodeCopilotMonitor.getDefaultSessionDirs()[0] || '';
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
