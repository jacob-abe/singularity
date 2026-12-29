/**
 * ISessionProvider - abstraction for different AI coding agent session formats.
 * Implementations provide file discovery and path resolution for a specific agent
 * (Claude Code, Cursor, etc.), allowing the monitor to work with any agent.
 */
export interface ISessionProvider {
  /** Human-readable provider name (e.g. "Claude Code") */
  readonly name: string;

  /** Check if this agent is installed / has session data on disk */
  isInstalled(): boolean;

  /** Return all project directories containing session files */
  getProjectDirectories(): string[];

  /** Return all JSONL session files within a project directory */
  getSessionFiles(projectDir: string): string[];

  /** Return sub-agent JSONL files within a session directory */
  getSubAgentFiles(sessionDir: string): string[];

  /** Get the session directory for a given session file path */
  getSessionDir(sessionFilePath: string): string;

  /** Extract the agent ID from a sub-agent file path */
  extractAgentId(subAgentFilePath: string): string;
}
