#!/usr/bin/env node
import { SingularityDB } from '@singularity/db';
import { KnowledgeService } from '../src/main/knowledge-service';

async function main(): Promise<void> {
  const [command = 'status', ...args] = process.argv.slice(2);
  const db = new SingularityDB();
  const service = new KnowledgeService(db);
  try {
    if (command === 'rebuild') {
      const started = Date.now();
      await service.rebuild();
      const dashboard = await service.dashboard();
      console.log(JSON.stringify({
        durationMs: Date.now() - started,
        totalSessions: dashboard.totalSessions,
        capturedSessions: dashboard.capturedSessions,
        unresolvedSessions: dashboard.unresolvedSessions,
        failedSessions: dashboard.failedSessions,
        projects: dashboard.projects.length,
        repos: dashboard.projects.reduce((sum, project) => sum + project.repos.length, 0),
        nodes: dashboard.totalNodes,
        activeNodes: dashboard.activeNodes,
        staleNodes: dashboard.staleNodes,
        contestedNodes: dashboard.contestedNodes,
        redactions: dashboard.redactionCount,
        vaultPath: dashboard.vaultPath,
      }, null, 2));
      return;
    }
    if (command === 'status') {
      console.log(JSON.stringify(await service.dashboard(), null, 2));
      return;
    }
    if (command === 'install') {
      const clients = args.length ? args : ['claude', 'codex', 'opencode', 'vscode'];
      console.log(JSON.stringify(clients.map((client) => service.install(client as 'claude' | 'codex' | 'opencode' | 'vscode')), null, 2));
      return;
    }
    if (command === 'uninstall') {
      if (!args[0]) throw new Error('Usage: knowledge.ts uninstall <claude|codex|opencode|vscode>');
      console.log(JSON.stringify(service.uninstall(args[0] as 'claude' | 'codex' | 'opencode' | 'vscode'), null, 2));
      return;
    }
    throw new Error('Usage: knowledge.ts <rebuild|status|install|uninstall>');
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
