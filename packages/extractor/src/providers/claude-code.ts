/**
 * ClaudeCodeSessionProvider - ISessionProvider implementation for Claude Code.
 * Wraps existing paths.ts utility functions into the provider interface.
 */

import type { ISessionProvider } from './session-provider';
import {
  isClaudeCodeInstalled,
  findProjectDirectories,
  findSessionFiles,
  findSubAgentFiles,
  getSessionDir,
  extractAgentId,
} from '../utils/paths';

export class ClaudeCodeSessionProvider implements ISessionProvider {
  readonly name = 'Claude Code';

  isInstalled(): boolean {
    return isClaudeCodeInstalled();
  }

  getProjectDirectories(): string[] {
    return findProjectDirectories();
  }

  getSessionFiles(projectDir: string): string[] {
    return findSessionFiles(projectDir);
  }

  getSubAgentFiles(sessionDir: string): string[] {
    return findSubAgentFiles(sessionDir);
  }

  getSessionDir(sessionFilePath: string): string {
    return getSessionDir(sessionFilePath);
  }

  extractAgentId(subAgentFilePath: string): string {
    return extractAgentId(subAgentFilePath);
  }
}
