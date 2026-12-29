/**
 * CursorSessionProvider - Monitors Cursor IDE sessions via its SQLite database.
 *
 * Cursor stores conversation data in a SQLite key-value store at:
 *   ~/Library/Application Support/Cursor/User/globalStorage/state.vscdb
 *
 * The `cursorDiskKV` table contains keys like `bubbleId:<composerId>:<bubbleId>`
 * with BLOB values (JSON or UTF-8 encoded text). Bubble ids are UUID strings —
 * NOT sequential integers. Conversation ordering comes from the composer's
 * `composerData:<composerId>` record (`fullConversationHeadersOnly`), with
 * bubble `createdAt` (ISO string) as the per-turn timestamp.
 *
 * This provider polls the database for new conversation entries and normalizes
 * them to the standard Turn type. Session dates always come from the turn's own
 * timestamps — never from ingestion wall-clock.
 */

import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { deriveStoredSessionStatus, type Turn } from '@singularity/core';
import type { SingularityDB } from '@singularity/db';
import { BasePoller } from '../monitor';
import type {
  MonitorTurnEvent,
  MonitorNewSessionEvent,
} from '../monitor';

// ============================================================================
// Types for Cursor's internal data format
// ============================================================================

interface CursorBubble {
  type?: number;            // 1 = user, 2 = assistant (observed pattern)
  bubbleId?: string;        // UUID string
  text?: string;
  richText?: string;
  messageText?: string;     // alternative field for message content
  role?: string;            // sometimes present: 'user' | 'assistant'
  content?: string;
  codeBlocks?: Array<{
    uri?: string;
    code?: string;
    language?: string;
  }>;
  toolCalls?: Array<{
    name?: string;
    arguments?: string;
    result?: string;
  }>;
  thinkingContent?: string;
  createdAt?: string | number;  // ISO string (observed) or epoch ms
  timestamp?: string | number;
}

interface CursorComposerData {
  composerId?: string;
  name?: string;
  createdAt?: number;        // epoch ms
  lastUpdatedAt?: number;    // epoch ms
  fullConversationHeadersOnly?: Array<{ bubbleId?: string; type?: number }>;
}

interface ComposerState {
  composerId: string;
  /** Number of bubbles already processed (bubble ids are UUIDs, so we cursor by count). */
  processedCount: number;
  lastActivity: number;
}

// ============================================================================
// Cursor Monitor
// ============================================================================

export class CursorMonitor extends BasePoller {
  private db: SingularityDB;
  private cursorDbPath: string;
  private cursorDb: ReturnType<typeof import('better-sqlite3')> | null = null;

  /** Track which composer sessions we've already registered */
  private knownSessions = new Set<string>();

  /** Track the processed bubble count per composer to avoid duplicates */
  private composerStates = new Map<string, ComposerState>();

  /** Cursor key for the cursor file position tracking (reuses the extractor cursor table) */
  private static CURSOR_KEY_PREFIX = 'cursor-ide:';

  /** Settings key guarding the one-time historical timestamp repair. */
  private static TIMESTAMP_REPAIR_KEY = 'cursorTimestampRepairV1';

  constructor(
    db: SingularityDB,
    pollIntervalMs: number = 2000,
    cursorDbPath?: string,
  ) {
    super(pollIntervalMs);
    this.db = db;
    this.cursorDbPath = cursorDbPath || CursorMonitor.getDefaultDbPath();
  }

  /**
   * Get the default path for Cursor's state.vscdb file.
   */
  static getDefaultDbPath(): string {
    if (process.platform === 'darwin') {
      return path.join(
        os.homedir(),
        'Library',
        'Application Support',
        'Cursor',
        'User',
        'globalStorage',
        'state.vscdb',
      );
    }
    if (process.platform === 'win32') {
      return path.join(
        process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
        'Cursor',
        'User',
        'globalStorage',
        'state.vscdb',
      );
    }
    // Linux fallback
    return path.join(
      os.homedir(),
      '.config',
      'Cursor',
      'User',
      'globalStorage',
      'state.vscdb',
    );
  }

  /**
   * Check if Cursor is installed (database file exists).
   */
  static isInstalled(dbPath?: string): boolean {
    const p = dbPath || CursorMonitor.getDefaultDbPath();
    return fs.existsSync(p);
  }

  /**
   * Open the Cursor database in read-only mode.
   * Uses better-sqlite3 which is already a project dependency.
   */
  private openCursorDb(): boolean {
    if (this.cursorDb) return true;

    if (!fs.existsSync(this.cursorDbPath)) {
      return false;
    }

    try {
      // Dynamic require to avoid issues if better-sqlite3 isn't available
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Database = require('better-sqlite3');
      this.cursorDb = new Database(this.cursorDbPath, {
        readonly: true,
        fileMustExist: true,
      });
      return true;
    } catch {
      this.cursorDb = null;
      return false;
    }
  }

  private closeCursorDb(): void {
    if (this.cursorDb) {
      try {
        (this.cursorDb as { close(): void }).close();
      } catch {
        // Ignore close errors
      }
      this.cursorDb = null;
    }
  }

  start(): void {
    super.start();
  }

  stop(): void {
    super.stop();
    this.closeCursorDb();
  }

  protected async poll(): Promise<void> {
    if (!this.openCursorDb()) return;

    try {
      this.repairHistoricalTimestampsOnce();
      this.pollBubbles();
    } catch (err) {
      // Close and reopen on next poll if the DB is locked or corrupted
      this.closeCursorDb();
      throw err;
    }
  }

  /**
   * Normalize a bubble timestamp field (ISO string or epoch ms) to ISO string.
   */
  private static toIso(value: string | number | undefined): string | null {
    if (value === undefined || value === null) return null;
    const date = typeof value === 'number' ? new Date(value) : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  /** Per-turn timestamp: the bubble's own timestamp; NEVER ingestion wall-clock. */
  private static bubbleTimestamp(bubble: CursorBubble, fallbackIso: string | null): string | null {
    return CursorMonitor.toIso(bubble.createdAt) || CursorMonitor.toIso(bubble.timestamp) || fallbackIso;
  }

  /** Read the composerData record for a composer, if present. */
  private getComposerData(composerId: string): CursorComposerData | null {
    if (!this.cursorDb) return null;
    try {
      const row = (this.cursorDb as {
        prepare(sql: string): { get(key: string): { value: Buffer } | undefined };
      }).prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${composerId}`);
      if (!row?.value) return null;
      const parsed = JSON.parse(row.value.toString('utf-8')) as CursorComposerData;
      return typeof parsed === 'object' && parsed !== null ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Query the cursorDiskKV table for bubble entries and process new ones.
   */
  private pollBubbles(): void {
    if (!this.cursorDb) return;

    const db = this.cursorDb as {
      prepare(sql: string): {
        all(): Array<{ key: string; value: Buffer }>;
      };
    };

    // Query all bubble keys. The key format is: bubbleId:<composerId>:<bubbleId>
    let rows: Array<{ key: string; value: Buffer }>;
    try {
      rows = db.prepare(
        "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'"
      ).all();
    } catch {
      // Table might not exist or schema changed
      return;
    }

    // Group bubbles by composerId, keyed by bubbleId (a UUID string)
    const composerBubbles = new Map<string, Map<string, CursorBubble>>();

    for (const row of rows) {
      const parts = row.key.split(':');
      if (parts.length < 3) continue;

      const composerId = parts[1];
      const bubbleId = parts[2];
      if (!composerId || !bubbleId) continue;

      const data = this.decodeBlobValue(row.value);
      if (!data) continue;

      if (!composerBubbles.has(composerId)) {
        composerBubbles.set(composerId, new Map());
      }
      composerBubbles.get(composerId)!.set(bubbleId, data);
    }

    // Process each composer's bubbles
    for (const [composerId, bubbleMap] of composerBubbles) {
      const composerData = this.getComposerData(composerId);
      const ordered = this.orderBubbles(bubbleMap, composerData);
      if (ordered.length === 0) continue;

      const sessionId = `cursor-${composerId}`;
      const composerCreatedIso = CursorMonitor.toIso(composerData?.createdAt);

      // Register new sessions
      if (!this.knownSessions.has(sessionId)) {
        this.knownSessions.add(sessionId);
        const existing = this.db.getSession(sessionId);
        if (!existing) {
          this.db.createSession(sessionId, 'cursor', 'chat', 'cursor', composerId);
          // Real session dates from the source, not ingestion time
          const firstTs = CursorMonitor.bubbleTimestamp(ordered[0], composerCreatedIso);
          const title = composerData?.name || this.extractTitleFromBubbles(ordered);
          const updates: Record<string, string> = {};
          if (firstTs) updates.started_at = firstTs;
          if (title) updates.title = title;
          if (Object.keys(updates).length) this.db.updateSession(sessionId, updates);
          this.emit('new-session', {
            sessionId,
            projectDir: 'cursor',
            filePath: this.cursorDbPath,
          } satisfies MonitorNewSessionEvent);
        }
      }

      // Process bubbles beyond the processed-count cursor
      const processed = this.getProcessedCount(composerId);
      if (ordered.length <= processed) continue;

      const existingSession = this.db.getSession(sessionId);
      let turnIndex = existingSession?.turn_count ? existingSession.turn_count + 1 : 1;
      let lastTurnTs: string | null = null;
      let processedNow = processed;

      for (let i = processed; i < ordered.length; i++) {
        const data = ordered[i];
        processedNow = i + 1;

        const turn = this.normalizeBubbleToTurn(data);
        if (!turn) continue;

        const turnTimestamp: string = CursorMonitor.bubbleTimestamp(data, composerCreatedIso)
          || lastTurnTs
          || new Date().toISOString();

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
          timestamp: turnTimestamp,
        });

        // Emit turn event (with the turn's real timestamp)
        this.emit('turn', {
          sessionId,
          projectDir: 'cursor',
          turn,
          turnIndex,
          timestamp: turnTimestamp,
        } satisfies MonitorTurnEvent);

        // Update session in DB — status derived from the turn's own timestamp,
        // so backfilled history never renders as active.
        this.db.updateSession(sessionId, {
          turn_count: turnIndex,
          status: deriveStoredSessionStatus(turnTimestamp),
        });
        this.db.updateSessionActivity(sessionId, turnTimestamp);

        lastTurnTs = turnTimestamp;
        turnIndex++;
      }

      // Persist state
      if (processedNow > processed) {
        this.composerStates.set(composerId, {
          composerId,
          processedCount: processedNow,
          lastActivity: Date.now(),
        });
        // Persist to DB cursor table using a synthetic key
        const cursorKey = `${CursorMonitor.CURSOR_KEY_PREFIX}${composerId}`;
        this.db.setCursor(cursorKey, processedNow);
      }
    }
  }

  /**
   * Order a composer's bubbles for processing. Prefers the composer's own
   * conversation header list (authoritative order); falls back to sorting by
   * bubble createdAt.
   */
  private orderBubbles(
    bubbleMap: Map<string, CursorBubble>,
    composerData: CursorComposerData | null,
  ): CursorBubble[] {
    const headers = composerData?.fullConversationHeadersOnly;
    if (Array.isArray(headers) && headers.length > 0) {
      const ordered: CursorBubble[] = [];
      const seen = new Set<string>();
      for (const header of headers) {
        const id = header?.bubbleId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const bubble = bubbleMap.get(id);
        if (bubble) ordered.push(bubble);
      }
      // Append any bubbles missing from the header list (rare), by createdAt
      const leftovers = [...bubbleMap.entries()]
        .filter(([id]) => !seen.has(id))
        .map(([, b]) => b)
        .sort((a, b) => (CursorMonitor.toIso(a.createdAt) || '').localeCompare(CursorMonitor.toIso(b.createdAt) || ''));
      return ordered.concat(leftovers);
    }
    return [...bubbleMap.values()].sort((a, b) =>
      (CursorMonitor.toIso(a.createdAt) || '').localeCompare(CursorMonitor.toIso(b.createdAt) || ''));
  }

  /**
   * One-time rebuild for sessions ingested before bubble timestamps/order were
   * used: earlier versions stamped ingestion wall-clock into cursor turns
   * (clustering every cursor session at one app-restart instant), sorted
   * bubbles by parseInt of a UUID (garbage order) and silently skipped bubbles
   * whose UUID didn't start with a digit. Re-ingests each known composer's
   * conversation from the source in authoritative order with real timestamps,
   * and resets the per-composer cursor to the new count semantics.
   * Guarded by a settings key; best-effort (retries next poll on failure).
   */
  private repairHistoricalTimestampsOnce(): void {
    try {
      if (this.db.getSetting(CursorMonitor.TIMESTAMP_REPAIR_KEY) === 'done') return;
    } catch {
      return;
    }
    if (!this.cursorDb) return;

    try {
      const rows = (this.cursorDb as {
        prepare(sql: string): { all(): Array<{ key: string; value: Buffer }> };
      }).prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'").all();

      const composerBubbles = new Map<string, Map<string, CursorBubble>>();
      for (const row of rows) {
        const parts = row.key.split(':');
        if (parts.length < 3) continue;
        const data = this.decodeBlobValue(row.value);
        if (!data) continue;
        if (!composerBubbles.has(parts[1])) composerBubbles.set(parts[1], new Map());
        composerBubbles.get(parts[1])!.set(parts[2], data);
      }

      for (const [composerId, bubbleMap] of composerBubbles) {
        const sessionId = `cursor-${composerId}`;
        const session = this.db.getSession(sessionId);
        if (!session) continue; // never ingested — normal polling handles it

        const composerData = this.getComposerData(composerId);
        const ordered = this.orderBubbles(bubbleMap, composerData);
        const composerCreatedIso = CursorMonitor.toIso(composerData?.createdAt);

        // Rebuild turns from source, in order, with real timestamps
        this.db.deleteTurns(sessionId);
        let turnIndex = 0;
        let firstTs: string | null = null;
        let lastTs: string | null = null;
        for (const bubble of ordered) {
          const turn = this.normalizeBubbleToTurn(bubble);
          if (!turn) continue;
          const ts: string | null = CursorMonitor.bubbleTimestamp(bubble, composerCreatedIso) || lastTs;
          if (!ts) continue;
          turnIndex++;
          this.db.insertTurn(sessionId, {
            session_id: sessionId,
            turn_index: turnIndex,
            role: turn.role,
            content_text: turn.content,
            tools_used: turn.tools_used?.length ? JSON.stringify(turn.tools_used) : undefined,
            thinking_logs: turn.thinking_logs?.length ? JSON.stringify(turn.thinking_logs) : undefined,
            files_changed: turn.files_changed?.length ? JSON.stringify(turn.files_changed) : undefined,
            commands_run: turn.commands_run?.length ? JSON.stringify(turn.commands_run) : undefined,
            timestamp: ts,
          });
          if (!firstTs) firstTs = ts;
          lastTs = ts;
        }

        if (firstTs && lastTs) {
          this.db.updateSession(sessionId, {
            started_at: firstTs,
            last_activity_at: lastTs,
            last_turn_at: lastTs,
            status: deriveStoredSessionStatus(lastTs),
            turn_count: turnIndex,
            title: session.title || composerData?.name || undefined,
          });
        }

        // New cursor semantics: number of bubbles processed
        this.db.setCursor(`${CursorMonitor.CURSOR_KEY_PREFIX}${composerId}`, ordered.length);
        this.composerStates.set(composerId, {
          composerId,
          processedCount: ordered.length,
          lastActivity: 0,
        });
      }

      this.db.setSetting(CursorMonitor.TIMESTAMP_REPAIR_KEY, 'done');
    } catch {
      // Repair is best-effort; retry next poll
    }
  }

  /**
   * Decode a BLOB value from the cursorDiskKV table.
   * Tries JSON.parse first, falls back to UTF-8 text extraction.
   */
  private decodeBlobValue(value: Buffer): CursorBubble | null {
    if (!value || value.length === 0) return null;

    // Try JSON parse first
    try {
      const text = value.toString('utf-8');
      const parsed = JSON.parse(text) as CursorBubble;
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed;
      }
    } catch {
      // Not valid JSON
    }

    // Fall back to UTF-8 text extraction
    try {
      const text = value.toString('utf-8').trim();
      if (text.length > 0) {
        return { text, type: 0 };
      }
    } catch {
      // Not valid UTF-8
    }

    return null;
  }

  /**
   * Normalize a Cursor bubble to the standard Turn type.
   */
  private normalizeBubbleToTurn(bubble: CursorBubble): Turn | null {
    const role = this.inferRole(bubble);
    if (!role) return null;

    const content = this.extractContent(bubble);
    if (!content) return null;

    const turn: Turn = {
      role,
      content,
    };

    // Extract thinking logs if present
    if (bubble.thinkingContent) {
      turn.thinking_logs = [{
        text: bubble.thinkingContent,
      }];
    }

    // Extract file changes from code blocks
    if (bubble.codeBlocks?.length) {
      turn.files_changed = bubble.codeBlocks
        .filter(b => b.uri)
        .map(b => ({
          file_path: b.uri || '',
        }));
    }

    // Extract tool usage from toolCalls
    if (bubble.toolCalls?.length) {
      turn.tools_used = bubble.toolCalls.map(tc => ({
        tool_name: tc.name || 'unknown',
        input_summary: tc.arguments ? tc.arguments.slice(0, 200) : undefined,
        status: tc.result ? 'completed' : 'pending',
      }));
    }

    return turn;
  }

  /**
   * Infer the role (user/assistant) from a bubble's metadata.
   */
  private inferRole(bubble: CursorBubble): 'user' | 'assistant' | null {
    // Explicit role field
    if (bubble.role === 'user' || bubble.role === 'human') return 'user';
    if (bubble.role === 'assistant') return 'assistant';

    // Type field: observed pattern is 1 = user, 2 = assistant
    if (bubble.type === 1) return 'user';
    if (bubble.type === 2) return 'assistant';

    // If there are tool calls or code blocks, likely assistant
    if (bubble.toolCalls?.length || bubble.codeBlocks?.length) return 'assistant';

    return null;
  }

  /**
   * Extract text content from a bubble.
   */
  private extractContent(bubble: CursorBubble): string | null {
    // Try all possible text fields
    const text = bubble.text
      || bubble.richText
      || bubble.messageText
      || bubble.content;

    if (text && text.trim().length > 0) {
      return text.trim();
    }

    // Fall back to code block content
    if (bubble.codeBlocks?.length) {
      return bubble.codeBlocks
        .map(b => b.code || '')
        .filter(Boolean)
        .join('\n');
    }

    return null;
  }

  /**
   * Extract a title from the first user message in a set of bubbles.
   * Returns a truncated version of the first user message, or null if none found.
   */
  private extractTitleFromBubbles(bubbles: CursorBubble[]): string | null {
    // Find the first user bubble (already in conversation order)
    for (const data of bubbles) {
      const role = this.inferRole(data);
      if (role !== 'user') continue;

      const content = this.extractContent(data);
      if (!content) continue;

      // Take the first line, strip markdown, and truncate
      const firstLine = content.split('\n')[0].replace(/^#+\s*/, '').trim();
      if (firstLine.length === 0) continue;

      // Truncate to a reasonable title length
      const maxLen = 80;
      if (firstLine.length <= maxLen) return firstLine;
      return firstLine.slice(0, maxLen - 3) + '...';
    }
    return null;
  }

  /**
   * Get the processed bubble count for a composer, checking DB if not in memory.
   */
  private getProcessedCount(composerId: string): number {
    const state = this.composerStates.get(composerId);
    if (state) return state.processedCount;

    // Try to restore from DB cursor table
    const cursorKey = `${CursorMonitor.CURSOR_KEY_PREFIX}${composerId}`;
    const persisted = this.db.getCursor(cursorKey);
    if (persisted !== null && persisted >= 0) {
      this.composerStates.set(composerId, {
        composerId,
        processedCount: persisted,
        lastActivity: 0,
      });
      return persisted;
    }

    return 0;
  }
}
