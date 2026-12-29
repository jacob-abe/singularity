/**
 * Path utilities for Claude Code storage locations
 * Includes sub-agent file discovery
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

/**
 * Get the Claude Code base directory (~/.claude)
 */
export function getClaudeDir(): string {
  return path.join(os.homedir(), '.claude');
}

/**
 * Get the Claude Code projects directory (~/.claude/projects)
 */
export function getProjectsDir(): string {
  return path.join(getClaudeDir(), 'projects');
}

/**
 * Check if Claude Code is installed/has data
 */
export function isClaudeCodeInstalled(): boolean {
  const projectsDir = getProjectsDir();
  return fs.existsSync(projectsDir);
}

/**
 * Find all project directories
 */
export function findProjectDirectories(): string[] {
  const projectsDir = getProjectsDir();
  if (!fs.existsSync(projectsDir)) {
    return [];
  }

  const directories: string[] = [];
  const entries = fs.readdirSync(projectsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      directories.push(path.join(projectsDir, entry.name));
    }
  }

  return directories;
}

/**
 * Find all JSONL session files in a project directory
 */
export function findSessionFiles(projectDir: string): string[] {
  if (!fs.existsSync(projectDir)) {
    return [];
  }

  const files: string[] = [];
  const entries = fs.readdirSync(projectDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      if (entry.name !== 'sessions-index.jsonl') {
        files.push(path.join(projectDir, entry.name));
      }
    }
  }

  return files;
}

/**
 * Find sub-agent JSONL files for a session directory.
 * Sub-agents are stored in {sessionDir}/subagents/agent-{agentId}.jsonl
 */
export function findSubAgentFiles(sessionDir: string): string[] {
  const subagentsDir = path.join(sessionDir, 'subagents');
  if (!fs.existsSync(subagentsDir)) {
    return [];
  }

  const files: string[] = [];
  const entries = fs.readdirSync(subagentsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith('agent-') && entry.name.endsWith('.jsonl')) {
      files.push(path.join(subagentsDir, entry.name));
    }
  }

  return files;
}

/**
 * Extract agent ID from a sub-agent file path.
 * e.g. /path/to/subagents/agent-abc123.jsonl -> abc123
 */
export function extractAgentId(subAgentFilePath: string): string {
  const basename = path.basename(subAgentFilePath, '.jsonl');
  return basename.replace('agent-', '');
}

/**
 * Get the session directory for a given session file.
 * Session files are like {projectDir}/{sessionId}.jsonl
 * Session dirs (for subagents) are {projectDir}/{sessionId}/
 */
export function getSessionDir(sessionFilePath: string): string {
  const dir = path.dirname(sessionFilePath);
  const sessionId = path.basename(sessionFilePath, '.jsonl');
  return path.join(dir, sessionId);
}
