import type { ToolCapabilities, ToolSource } from '../types';

export type SessionRuntimeState =
  | 'detected'
  | 'active'
  | 'awaiting-input'
  | 'idle'
  | 'interrupted'
  | 'completed';

export const SESSION_RUNTIME_STATES: readonly SessionRuntimeState[] = [
  'detected',
  'active',
  'awaiting-input',
  'idle',
  'interrupted',
  'completed',
] as const;

export const LEGAL_TRANSITIONS: Record<SessionRuntimeState, SessionRuntimeState[]> = {
  detected: ['active', 'idle', 'completed'],
  active: ['awaiting-input', 'idle', 'interrupted', 'completed'],
  'awaiting-input': ['active', 'interrupted', 'idle', 'completed'],
  idle: ['active', 'completed'],
  interrupted: ['active', 'awaiting-input', 'idle', 'completed'],
  completed: [],
};

export interface UnifiedSession {
  sessionId: string;
  tool: ToolSource;
  projectDir: string;
  runtimeState: SessionRuntimeState;
  capabilities: ToolCapabilities;
  live: boolean;
  turnCount: number;
  lastActivityAt: string;
  planCompletionPct: number;
  activeAlertCount: number;
  currentTaskSummary?: string;
  toolExternalId?: string;
}
