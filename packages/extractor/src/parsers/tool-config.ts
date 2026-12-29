/**
 * Tool configuration registry for structured data extraction.
 * Maps tool names to extraction logic, allowing different agent tool sets
 * (Claude Code, Cursor, VS Code) to be supported by registering their tools.
 */

export interface ToolSummaryExtractor {
  /** Build a concise input summary string for display */
  getInputSummary(input: Record<string, unknown>): string | undefined;
  /** Does this tool invocation represent a file change? */
  isFileChange(input: Record<string, unknown>): string | false;
  /** Does this tool invocation represent a command execution? */
  isCommand(input: Record<string, unknown>): string | false;
}

/**
 * Default tool config for Claude Code tools.
 */
export const CLAUDE_CODE_TOOLS: Record<string, ToolSummaryExtractor> = {
  Read: {
    getInputSummary: (input) => (input.file_path as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
  Glob: {
    getInputSummary: (input) => (input.pattern as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
  Grep: {
    getInputSummary: (input) => (input.pattern as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
  Task: {
    getInputSummary: (input) => (input.description as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
  Edit: {
    getInputSummary: (input) => (input.file_path as string) || undefined,
    isFileChange: (input) => (input.file_path as string) || false,
    isCommand: () => false,
  },
  Write: {
    getInputSummary: (input) => (input.file_path as string) || undefined,
    isFileChange: (input) => (input.file_path as string) || false,
    isCommand: () => false,
  },
  Bash: {
    getInputSummary: (input) => (input.command as string)?.slice(0, 80) || undefined,
    isFileChange: () => false,
    isCommand: (input) => (input.command as string) || false,
  },
  TaskCreate: {
    getInputSummary: (input) => (input.subject as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
  TaskUpdate: {
    getInputSummary: (input) => (input.taskId as string) || undefined,
    isFileChange: () => false,
    isCommand: () => false,
  },
};
