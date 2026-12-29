import type { BasePoller } from '@singularity/extractor';
import type { AgentToolAdapter, InterruptRequest, InterruptResult, UnifiedMessage, UnifiedSession } from './types';

export abstract class BasePollAdapter implements AgentToolAdapter {
  protected poller?: BasePoller;

  abstract readonly id: AgentToolAdapter['id'];
  abstract readonly displayName: string;
  abstract readonly capabilities: AgentToolAdapter['capabilities'];
  abstract detect(): boolean;
  abstract getStorageRoot(): string;
  abstract listSessions(): UnifiedSession[];
  abstract extractHistory(sessionId?: string): Promise<UnifiedMessage[]>;
  abstract countSessions(): number;

  async start(): Promise<void> {
    this.poller?.start();
  }

  async stop(): Promise<void> {
    this.poller?.stop();
  }

  async dispose(): Promise<void> {
    this.poller?.stop();
    this.poller?.removeAllListeners();
  }

  isRunning(): boolean {
    return this.poller?.isRunning() ?? false;
  }

  async interrupt(_req: InterruptRequest): Promise<InterruptResult> {
    return { delivered: false, reason: this.capabilities.steerable ? 'no-bound-window' : 'read-only' };
  }
}
