import type { ToolCapabilities, ToolSource, Turn } from '@singularity/core';

export type SessionStatus = 'active' | 'idle' | 'completed' | 'abandoned';
export type SessionType = 'chat' | 'agent' | 'sub_agent';

export type WorkspaceSignalSource =
  | 'opencode-session'
  | 'opencode-message'
  | 'opencode-project'
  | 'opencode-workspace'
  | 'git';

export interface SessionWorkspaceSignals {
  cwd: string;
  projectId?: string;
  vcs?: string;
  projectRoot?: string;
  nativeRoot?: string;
  repoRoot?: string;
  workspaceId?: string;
  workspacePath?: string;
  branch?: string;
  head?: string;
  gitBranch?: string;
  gitHead?: string;
  gitRemote?: string;
  provenance: Partial<Record<
    | 'cwd'
    | 'vcs'
    | 'projectRoot'
    | 'nativeRoot'
    | 'repoRoot'
    | 'workspacePath'
    | 'branch'
    | 'head'
    | 'gitBranch'
    | 'gitHead'
    | 'gitRemote',
    WorkspaceSignalSource
  >>;
}

export interface UnifiedSession {
  id: string;
  tool: ToolSource;
  projectPath: string;
  sessionType: SessionType;
  storageRef: string;
  title?: string;
  startedAt?: string;
  lastActivityAt?: string;
  model?: string;
  parentSessionId?: string;
  nativePath?: string;
  workspace?: SessionWorkspaceSignals;
}

export interface UnifiedMessage {
  sessionId: string;
  tool: ToolSource;
  projectDir: string;
  turnIndex: number;
  turn: Turn;
  timestamp: string;
  agentId?: string;
  raw?: unknown;
}

export type UnifiedEvent =
  | { type: 'new-session'; session: UnifiedSession }
  | { type: 'session-idle'; sessionId: string; tool: ToolSource }
  | { type: 'session-ended'; sessionId: string; tool: ToolSource; status: SessionStatus }
  | { type: 'context-compaction'; sessionId: string; tool: ToolSource; turnIndex: number }
  | { type: 'sub-agent-spawned'; sessionId: string; agentId: string; tool: ToolSource }
  | { type: 'sub-agent-complete'; sessionId: string; agentId: string; tool: ToolSource }
  | {
      type: 'task-action';
      sessionId: string;
      tool: ToolSource;
      action: 'create' | 'update';
      taskId: string;
      subject?: string;
      status?: string;
      blockedBy?: string[];
    }
  | { type: 'error'; tool: ToolSource; message: string };

export interface AdapterCallbacks {
  onMessage: (msg: UnifiedMessage) => void;
  onEvent: (evt: UnifiedEvent) => void;
}

export interface InterruptRequest {
  sessionId: string;
  promptText: string;
  delivery: 'type_only' | 'type_and_submit';
}

export interface InterruptResult {
  delivered: boolean;
  reason?: string;
}

export interface AgentToolAdapter {
  readonly id: ToolSource;
  readonly displayName: string;
  readonly capabilities: ToolCapabilities;

  detect(): boolean;
  getStorageRoot(): string;
  listSessions(): UnifiedSession[];
  extractHistory(sessionId?: string): Promise<UnifiedMessage[]>;
  countSessions(): number;
  start(): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
  isRunning(): boolean;
  interrupt(req: InterruptRequest): Promise<InterruptResult>;
}
