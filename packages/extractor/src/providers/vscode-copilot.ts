/**
 * VSCodeCopilotMonitor - Monitors VS Code + GitHub Copilot Chat sessions.
 *
 * Copilot Chat stores conversation data as JSON files in:
 *   macOS: ~/Library/Application Support/Code/User/globalStorage/github.copilot-chat/chatSessions/*.json
 *   (alternative: ~/.config/Code/User/globalStorage/github.copilot-chat/chatSessions/*.json)
 *
 * Each JSON file is a chat session with:
 *   - requests[] — user messages with `message`, `timestamp`, `parts[]` (file refs)
 *   - response[] — assistant response blocks with `kind` and `value` fields
 *
 * This provider watches the chatSessions directory for new/changed files and
 * normalizes messages to the standard Turn type.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import type { Turn, ThinkingLog, FileChange } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { BasePoller } from '../monitor';
import type {
  MonitorTurnEvent,
  MonitorNewSessionEvent,
} from '../monitor';

// ============================================================================
// Types for Copilot Chat's JSON format
// ============================================================================

interface CopilotFilePart {
  uri?: string;
  range?: { start: { line: number }; end: { line: number } };
}

interface CopilotRequest {
  message?: string;
  timestamp?: string | number;
  parts?: CopilotFilePart[];
  variableData?: Record<string, unknown>;
}

interface CopilotResponseBlock {
  kind?: string;       // 'thinking' for reasoning, undefined for regular text
  value?: string;
}

interface CopilotTurn {
  request?: CopilotRequest;
  response?: CopilotResponseBlock[];
  timestamp?: string | number;
}

interface CopilotSession {
  requester?: string;
  responder?: string;
  turns?: CopilotTurn[];
  requests?: CopilotRequest[];       // older format: separate arrays
  responses?: CopilotResponseBlock[][]; // older format: separate arrays
}

// ============================================================================
// VS Code Copilot Monitor
// ============================================================================

export class VSCodeCopilotMonitor extends BasePoller {
  private db: SingularityDB;
  private sessionDirs: string[];

  /** Track the number of processed turns per session file */
  private processedTurnCounts = new Map<string, number>();

  /** Known session files */
  private knownFiles = new Set<string>();

  /** Cursor key prefix for DB persistence */
  private static CURSOR_KEY_PREFIX = 'vscode-copilot:';

  constructor(
    db: SingularityDB,
    pollIntervalMs: number = 2000,
    sessionDirs?: string[],
  ) {
    super(pollIntervalMs);
    this.db = db;
    this.sessionDirs = sessionDirs || VSCodeCopilotMonitor.getDefaultSessionDirs();
  }

  /**
   * Get the default paths for Copilot Chat session directories.
   * Returns multiple possible locations since VS Code can be installed differently.
   */
  static getDefaultSessionDirs(): string[] {
    const dirs: string[] = [];

    if (process.platform === 'darwin') {
      dirs.push(
        path.join(
          os.homedir(),
          'Library',
          'Application Support',
          'Code',
          'User',
          'globalStorage',
          'github.copilot-chat',
          'chatSessions',
        ),
        path.join(
          os.homedir(),
          '.config',
          'Code',
          'User',
          'globalStorage',
          'github.copilot-chat',
          'chatSessions',
        ),
      );
    } else if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      dirs.push(
        path.join(
          appData,
          'Code',
          'User',
          'globalStorage',
          'github.copilot-chat',
          'chatSessions',
        ),
      );
    } else {
      // Linux
      dirs.push(
        path.join(
          os.homedir(),
          '.config',
          'Code',
          'User',
          'globalStorage',
          'github.copilot-chat',
          'chatSessions',
        ),
      );
    }

    return dirs;
  }

  /**
   * Check if VS Code with Copilot Chat is installed (any session directory exists).
   */
  static isInstalled(sessionDirs?: string[]): boolean {
    const dirs = sessionDirs || VSCodeCopilotMonitor.getDefaultSessionDirs();
    return dirs.some(dir => fs.existsSync(dir));
  }

  protected async poll(): Promise<void> {
    for (const sessionDir of this.sessionDirs) {
      if (!fs.existsSync(sessionDir)) continue;
      await this.scanSessionDir(sessionDir);
    }
  }

  /**
   * Scan a chatSessions directory for new or modified session files.
   */
  private async scanSessionDir(sessionDir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(sessionDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;

      const filePath = path.join(sessionDir, entry.name);
      await this.processSessionFile(filePath);
    }
  }

  /**
   * Process a single Copilot Chat session JSON file.
   */
  private async processSessionFile(filePath: string): Promise<void> {
    if (!this.running) return;

    const sessionFileName = path.basename(filePath, '.json');
    const sessionId = `copilot-${sessionFileName}`;

    // Read and parse the JSON file
    let sessionData: CopilotSession;
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      sessionData = JSON.parse(raw) as CopilotSession;
    } catch {
      // File is being written or is corrupt — skip this cycle
      return;
    }

    // Normalize turns from both old and new formats
    const turns = this.extractTurns(sessionData);
    if (turns.length === 0) return;

    // Determine how many turns we've already processed
    const cursorKey = `${VSCodeCopilotMonitor.CURSOR_KEY_PREFIX}${sessionFileName}`;
    let processedCount = this.processedTurnCounts.get(filePath);
    if (processedCount === undefined) {
      // Try to restore from DB
      const persisted = this.db.getCursor(cursorKey);
      processedCount = persisted ?? 0;
      this.processedTurnCounts.set(filePath, processedCount);
    }

    // Nothing new
    if (turns.length <= processedCount) return;

    // Register new session if needed
    if (!this.knownFiles.has(filePath)) {
      this.knownFiles.add(filePath);
      const existing = this.db.getSession(sessionId);
      if (!existing) {
        this.db.createSession(sessionId, 'vscode-copilot', 'chat', 'vscode-copilot');
        this.emit('new-session', {
          sessionId,
          projectDir: 'vscode-copilot',
          filePath,
        } satisfies MonitorNewSessionEvent);
      }
    }

    // Process new turns
    for (let i = processedCount; i < turns.length; i++) {
      const turn = turns[i];
      const turnIndex = i + 1;

      // Store turn in DB
      this.db.insertTurn(sessionId, {
        session_id: sessionId,
        turn_index: turnIndex,
        role: turn.role,
        content_text: turn.content,
        tools_used: turn.tools_used?.length ? JSON.stringify(turn.tools_used) : undefined,
        thinking_logs: turn.thinking_logs?.length ? JSON.stringify(turn.thinking_logs) : undefined,
        files_changed: turn.files_changed?.length ? JSON.stringify(turn.files_changed) : undefined,
        commands_run: turn.commands_run?.length ? JSON.stringify(turn.commands_run) : undefined,
        timestamp: new Date().toISOString(),
      });

      // Emit turn event
      this.emit('turn', {
        sessionId,
        projectDir: 'vscode-copilot',
        turn,
        turnIndex,
      } satisfies MonitorTurnEvent);

      // Update session in DB
      this.db.updateSession(sessionId, { turn_count: turnIndex, status: 'active' });
      this.db.updateSessionActivity(sessionId, new Date().toISOString());
    }

    // Persist cursor
    this.processedTurnCounts.set(filePath, turns.length);
    this.db.setCursor(cursorKey, turns.length);
  }

  /**
   * Extract normalized Turn objects from a Copilot Chat session.
   * Handles both the newer "turns" format and older "requests/responses" format.
   */
  private extractTurns(session: CopilotSession): Turn[] {
    const result: Turn[] = [];

    if (session.turns?.length) {
      // Newer format: turns[] with request + response per turn
      for (const copilotTurn of session.turns) {
        // User turn
        if (copilotTurn.request?.message) {
          const userTurn: Turn = {
            role: 'user',
            content: copilotTurn.request.message,
          };

          // Extract file references from parts
          if (copilotTurn.request.parts?.length) {
            userTurn.files_mentioned = copilotTurn.request.parts
              .filter(p => p.uri)
              .map(p => ({
                file_path: p.uri || '',
                start_line: p.range?.start?.line,
              }));
          }

          result.push(userTurn);
        }

        // Assistant turn
        if (copilotTurn.response?.length) {
          const { content, thinkingLogs } = this.parseResponseBlocks(copilotTurn.response);
          if (content) {
            const assistantTurn: Turn = {
              role: 'assistant',
              content,
            };

            if (thinkingLogs.length > 0) {
              assistantTurn.thinking_logs = thinkingLogs;
            }

            // Extract file references from the response content
            const fileChanges = this.extractFileRefsFromContent(content);
            if (fileChanges.length > 0) {
              assistantTurn.files_changed = fileChanges;
            }

            result.push(assistantTurn);
          }
        }
      }
    } else if (session.requests?.length) {
      // Older format: separate requests[] and responses[]
      for (let i = 0; i < session.requests.length; i++) {
        const request = session.requests[i];
        if (request.message) {
          const userTurn: Turn = {
            role: 'user',
            content: request.message,
          };
          if (request.parts?.length) {
            userTurn.files_mentioned = request.parts
              .filter(p => p.uri)
              .map(p => ({
                file_path: p.uri || '',
              }));
          }
          result.push(userTurn);
        }

        // Match response if available
        if (session.responses && session.responses[i]) {
          const { content, thinkingLogs } = this.parseResponseBlocks(session.responses[i]);
          if (content) {
            const assistantTurn: Turn = {
              role: 'assistant',
              content,
            };
            if (thinkingLogs.length > 0) {
              assistantTurn.thinking_logs = thinkingLogs;
            }
            result.push(assistantTurn);
          }
        }
      }
    }

    return result;
  }

  /**
   * Parse response blocks, separating thinking logs from regular content.
   */
  private parseResponseBlocks(blocks: CopilotResponseBlock[]): {
    content: string;
    thinkingLogs: ThinkingLog[];
  } {
    const contentParts: string[] = [];
    const thinkingLogs: ThinkingLog[] = [];

    for (const block of blocks) {
      if (!block.value) continue;

      if (block.kind === 'thinking') {
        thinkingLogs.push({ text: block.value });
      } else {
        contentParts.push(block.value);
      }
    }

    return {
      content: contentParts.join('\n'),
      thinkingLogs,
    };
  }

  /**
   * Extract file references from response content using common patterns.
   * Looks for file paths in code block headers and markdown references.
   */
  private extractFileRefsFromContent(content: string): FileChange[] {
    const files: FileChange[] = [];
    const seen = new Set<string>();

    // Match file paths in code block headers: ```language filepath
    const codeBlockPattern = /```\w+\s+([\w/.\\-]+\.\w+)/g;
    let match: RegExpExecArray | null;
    while ((match = codeBlockPattern.exec(content)) !== null) {
      const filePath = match[1];
      if (!seen.has(filePath)) {
        seen.add(filePath);
        files.push({ file_path: filePath });
      }
    }

    return files;
  }
}
