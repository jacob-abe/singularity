// Paths
export {
  getClaudeDir,
  getProjectsDir,
  isClaudeCodeInstalled,
  findProjectDirectories,
  findSessionFiles,
  findSubAgentFiles,
  extractAgentId,
  getSessionDir,
} from './utils/paths';

// Parsers
export {
  parseJsonlFile,
  parseJsonlFileFromLine,
  loadSessionsIndex,
} from './parsers/session';
export type {
  SessionEvent,
  ContentBlock,
  SessionMeta,
  Session,
  Project,
} from './parsers/session';

export {
  extractStructuredData,
  extractStructuredDataFromEvent,
  extractTextFromContent,
} from './parsers/structured';
export type {
  ToolUsed,
  FileChanged,
  CommandRun as ExtractorCommandRun,
  ThinkingLog as ExtractorThinkingLog,
  TaskCreated,
  TaskUpdated,
  SubAgentRef,
  ExtractedStructuredData,
} from './parsers/structured';

// Monitor
export { BasePoller, ClaudeCodeMonitor } from './monitor';
export type {
  MonitorTurnEvent,
  MonitorSubAgentTurnEvent,
  MonitorTaskActionEvent,
  MonitorNewSessionEvent,
} from './monitor';

// Providers
export type { ISessionProvider } from './providers/session-provider';
export { ClaudeCodeSessionProvider } from './providers/claude-code';
export { CursorMonitor } from './providers/cursor';
export {
  OpenCodeMonitor,
  OpenCodeSessionProvider,
  redactOpenCodeText,
} from './providers/opencode';
export type {
  OpenCodeCapturedMessage,
  OpenCodeCapturedSession,
  OpenCodeWorkspaceSignals,
  OpenCodeWorkspaceSignalSource,
} from './providers/opencode';
export { VSCodeCopilotMonitor } from './providers/vscode-copilot';

// Tool config
export { CLAUDE_CODE_TOOLS } from './parsers/tool-config';
export type { ToolSummaryExtractor } from './parsers/tool-config';

// Checkpoint
export { CheckpointManager } from './checkpoint';
