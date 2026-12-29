import { TOOL_SOURCES, type ToolSource } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import type { AdapterCallbacks, AgentToolAdapter } from './types';
import { ClaudeCodeAdapter } from './claude-code/adapter';
import { ClaudeCodeDesktopAdapter } from './claude-code-desktop/adapter';
import { CodexAdapter } from './codex/adapter';
import { OpenCodeAdapter } from './opencode/adapter';
import { CursorAdapter } from './cursor/adapter';
import { VSCodeCopilotAdapter } from './vscode-copilot/adapter';

export class AdapterRegistry {
  private adapters = new Map<ToolSource, AgentToolAdapter>();

  constructor(private readonly callbacks?: AdapterCallbacks) {}

  register(adapter: AgentToolAdapter): void {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Duplicate adapter id: ${adapter.id}`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  get(id: ToolSource): AgentToolAdapter | undefined {
    return this.adapters.get(id);
  }

  all(): AgentToolAdapter[] {
    return [...this.adapters.values()];
  }

  detectInstalled(): AgentToolAdapter[] {
    return this.all().filter(adapter => adapter.detect());
  }

  async startAll(): Promise<ToolSource[]> {
    const started: ToolSource[] = [];
    for (const adapter of this.detectInstalled()) {
      try {
        await adapter.start();
        started.push(adapter.id);
      } catch (err) {
        // Failure isolation (§3.4 / T-A3): one adapter failing to start must NOT abort
        // the others or take down the whole monitor. Surface an error event and continue.
        const message = err instanceof Error ? err.message : String(err);
        this.callbacks?.onEvent({ type: 'error', tool: adapter.id, message });
      }
    }
    return started;
  }

  async stop(id: ToolSource): Promise<void> {
    await this.adapters.get(id)?.stop();
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.all().map(adapter => adapter.stop()));
  }

  async disposeAll(): Promise<void> {
    await Promise.all(this.all().map(adapter => adapter.dispose()));
    this.adapters.clear();
  }
}

export function createDefaultRegistry(db: SingularityDB, callbacks: AdapterCallbacks): AdapterRegistry {
  const registry = new AdapterRegistry(callbacks);
  registry.register(new ClaudeCodeAdapter(db, callbacks));
  registry.register(new ClaudeCodeDesktopAdapter(db, callbacks));
  registry.register(new CodexAdapter(db, callbacks));
  registry.register(new OpenCodeAdapter(db, callbacks));
  registry.register(new CursorAdapter(db, callbacks));
  registry.register(new VSCodeCopilotAdapter(db, callbacks));
  for (const source of TOOL_SOURCES) {
    if (!registry.get(source)) throw new Error(`Missing adapter for ${source}`);
  }
  return registry;
}
