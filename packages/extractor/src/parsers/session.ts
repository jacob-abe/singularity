/**
 * Claude Code session parser
 * Parses JSONL files from ~/.claude/projects/
 * (stripped batch/export functions)
 */

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';

export interface SessionEvent {
  type: 'user' | 'assistant' | 'summary' | 'system' | string;
  uuid?: string;
  timestamp?: string;
  cwd?: string;
  summary?: string;
  // Sub-agent fields
  isSidechain?: boolean;
  agentId?: string;
  message?: {
    role?: string;
    model?: string;
    content?: ContentBlock[] | string;
  };
  // Task tool result field (Claude Code specific)
  toolUseResult?: {
    task?: {
      id?: string;
      subject?: string;
      description?: string;
      status?: string;
      task_type?: string;
    };
    [key: string]: unknown;
  };
}

export interface ContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'thinking' | string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: ContentBlock[] | string;
}

export interface SessionMeta {
  sessionId: string;
  summary?: string;
  created?: string;
  modified?: string;
  projectPath?: string;
}

export interface SessionsIndex {
  entries: SessionMeta[];
}

export interface Session {
  id: string;
  events: SessionEvent[];
  meta?: SessionMeta;
  projectDir: string;
}

export interface Project {
  name: string;
  path: string;
  sessions: Session[];
}

/**
 * Parse a JSONL file and return list of events
 */
export async function parseJsonlFile(filepath: string): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];

  const fileStream = fs.createReadStream(filepath, { encoding: 'utf-8' });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let lineNum = 0;
  for await (const line of rl) {
    lineNum++;
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      events.push(JSON.parse(trimmed) as SessionEvent);
    } catch {
      // Skip unparseable lines
    }
  }

  return events;
}

/**
 * Parse a JSONL file starting from a specific line number (streaming).
 * Handles arbitrarily large files by reading line-by-line.
 * Returns new events and the new line count.
 */
export async function parseJsonlFileFromLine(filepath: string, startLine: number): Promise<{ events: SessionEvent[]; newLineCount: number }> {
  const events: SessionEvent[] = [];

  if (!fs.existsSync(filepath)) {
    return { events, newLineCount: startLine };
  }

  const fileStream = fs.createReadStream(filepath, { encoding: 'utf-8' });
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let lineNum = 0;

  for await (const line of rl) {
    lineNum++;
    if (lineNum <= startLine) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      events.push(JSON.parse(trimmed) as SessionEvent);
    } catch {
      // Skip unparseable lines
    }
  }

  return { events, newLineCount: lineNum };
}

/**
 * Load sessions index for a project
 */
export function loadSessionsIndex(projectDir: string): Map<string, SessionMeta> {
  const indexFile = path.join(projectDir, 'sessions-index.json');
  const index = new Map<string, SessionMeta>();

  if (!fs.existsSync(indexFile)) {
    return index;
  }

  try {
    const data = JSON.parse(fs.readFileSync(indexFile, 'utf-8')) as SessionsIndex;
    for (const entry of data.entries || []) {
      index.set(entry.sessionId, entry);
    }
  } catch {
    // Ignore parse errors
  }

  return index;
}
