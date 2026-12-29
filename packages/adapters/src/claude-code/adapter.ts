import { TOOL_CAPABILITIES } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { ClaudeCodeMonitor, findProjectDirectories, findSessionFiles, isClaudeCodeInstalled, getProjectsDir, parseJsonlFile, extractTextFromContent } from '@singularity/extractor';
import * as path from 'path';
import { BasePollAdapter } from '../base-poll-adapter';
import { wirePollerCallbacks } from '../monitor-wrapper';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';

export class ClaudeCodeAdapter extends BasePollAdapter {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code';
  readonly capabilities = TOOL_CAPABILITIES['claude-code'];

  constructor(db: SingularityDB, callbacks: AdapterCallbacks) {
    super();
    const monitor = new ClaudeCodeMonitor(db);
    monitor.markStaleSessions();
    this.poller = monitor;
    wirePollerCallbacks(monitor, this.id, callbacks);
  }

  detect(): boolean {
    return isClaudeCodeInstalled();
  }

  getStorageRoot(): string {
    return getProjectsDir();
  }

  listSessions(): UnifiedSession[] {
    return findProjectDirectories().flatMap(projectDir =>
      findSessionFiles(projectDir).map(file => ({
        id: path.basename(file, '.jsonl'),
        tool: this.id,
        projectPath: projectDir,
        sessionType: 'chat',
        storageRef: file,
      })),
    );
  }

  /** Lightweight historical transcript (role + text per turn) for Overview seeding. */
  async extractHistory(sessionId?: string): Promise<UnifiedMessage[]> {
    const out: UnifiedMessage[] = [];
    for (const projectDir of findProjectDirectories()) {
      for (const file of findSessionFiles(projectDir)) {
        const id = path.basename(file, '.jsonl');
        if (sessionId && id !== sessionId) continue;
        let events;
        try {
          events = await parseJsonlFile(file);
        } catch {
          continue;
        }
        let turnIndex = 0;
        for (const ev of events) {
          if (ev.type !== 'user' && ev.type !== 'assistant') continue;
          const content = extractTextFromContent(ev.message?.content ?? '');
          if (!content) continue;
          turnIndex++;
          out.push({
            sessionId: id,
            tool: this.id,
            projectDir,
            turnIndex,
            turn: { role: ev.type === 'user' ? 'user' : 'assistant', content },
            timestamp: ev.timestamp || new Date().toISOString(),
          });
        }
      }
    }
    return out;
  }

  countSessions(): number {
    return this.listSessions().length;
  }
}
