/**
 * SingularityDB - SQLite persistence layer
 *
 * Central database for all app state. Uses better-sqlite3 for synchronous,
 * fast access with no async overhead.
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { CANONICAL_LINEAGE_SCHEMA_SQL, SCHEMA_SQL } from './schema';
import type {
  SessionRow, TurnRow, AlertRow, RuleRow, ReportRow,
  ExplainerRow, TurnExplanationRow, SubAgentRow, TaskActionRow, CheckpointRow,
  InterventionRow, SessionPatternRow, AlertTuningRow, NotificationConfigRow,
  SessionPlanRow, SessionIndexRow, RuleEvaluationRow, CommandDecisionRow,
  ToolConnectionRow, PinnedAskRow, CorrectionRuleRow, CorrectionRuleStatus,
  CommandEvidenceRow, FileEvidenceRow,
  RunRow, RunInput, RunSummaryRow, RunGraph,
  ThreadRow, ThreadInput, ThreadEventRow, ThreadEventInput, ThreadEventCountRow, ThreadEventUpsertResult,
  ContextSegmentRow, ContextSegmentInput,
  AgentExecutionRow, AgentExecutionInput,
} from './types';
import {
  DEFAULT_TOOL_SOURCE,
  SESSION_ACTIVE_WINDOW_MS,
  SESSION_IDLE_WINDOW_MS,
  TOOL_SOURCES,
  extractCorrectionRulesFromText,
  extractPinnedAskFromText,
  type InterruptionDeliveryStatus,
  type PinnedAskKind,
  type SessionReport,
  type ToolSource,
} from '@singularity/core';

const DEFAULT_DB_DIR = path.join(os.homedir(), '.singularity');
const DEFAULT_DB_PATH = path.join(DEFAULT_DB_DIR, 'singularity.db');

/** Cap on pinned asks retained per session (most-recent-by-turn kept). */
const MAX_PINNED_ASKS_PER_SESSION = 200;

/**
 * Historical findings remain queryable, but only versioned findings with
 * verified evidence may drive attention badges or review summaries.
 */
const EVIDENCE_BACKED_ALERT_SQL = `
  source != 'legacy'
  AND evidence IS NOT NULL
  AND trim(evidence) != ''
`;

export class SingularityDB {
  private db: Database.Database;

  constructor(dbPath?: string) {
    const resolvedPath = dbPath || DEFAULT_DB_PATH;
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(resolvedPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA_SQL);
    this.runMigrations();
  }

  private runMigrations(): void {
    // The canonical run/thread/agent model is an additive shadow store. Keep
    // this explicit idempotent migration in addition to SCHEMA_SQL so existing
    // databases gain the foundation without rewriting legacy sessions/turns.
    this.db.exec(CANONICAL_LINEAGE_SCHEMA_SQL);
    try {
      this.db.exec('ALTER TABLE runs ADD COLUMN current_plan_json TEXT');
    } catch {
      // Column already exists — ignore
    }

    // Add last_activity_at column if missing (existing databases)
    try {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_activity_at TEXT');
    } catch {
      // Column already exists — ignore
    }
    // Add last_turn_at column if missing (existing databases) — canonical
    // "latest real turn timestamp" used by the status derivation.
    try {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_turn_at TEXT');
    } catch {
      // Column already exists — ignore
    }
    // Add user_rating column to explainers if missing (existing databases)
    try {
      this.db.exec('ALTER TABLE explainers ADD COLUMN user_rating INTEGER');
    } catch {
      // Column already exists — ignore
    }
    // Add supervised column to sessions if missing
    try {
      this.db.exec('ALTER TABLE sessions ADD COLUMN supervised INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Column already exists — ignore
    }
    // Add plan_visual_json column to session_plans if missing
    try {
      this.db.exec('ALTER TABLE session_plans ADD COLUMN plan_visual_json TEXT');
    } catch {
      // Column already exists — ignore
    }
    // Add session_type column to sessions if missing
    try {
      this.db.prepare("ALTER TABLE sessions ADD COLUMN session_type TEXT NOT NULL DEFAULT 'chat'").run();
    } catch {
      // Column already exists — ignore
    }
    // Add ide_source column to sessions if missing (multi-IDE support)
    try {
      this.db.prepare("ALTER TABLE sessions ADD COLUMN ide_source TEXT NOT NULL DEFAULT 'claude-code'").run();
    } catch {
      // Column already exists — ignore
    }
    // Add codex_processed column to sessions if missing
    try {
      this.db.prepare("ALTER TABLE sessions ADD COLUMN codex_processed INTEGER NOT NULL DEFAULT 0").run();
    } catch {
      // Column already exists — ignore
    }
    // Add multi-tool overview columns if missing
    try {
      this.db.prepare('ALTER TABLE sessions ADD COLUMN tool_external_id TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE sessions ADD COLUMN last_classification TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE sessions ADD COLUMN active_alert_count INTEGER NOT NULL DEFAULT 0').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE sessions ADD COLUMN live INTEGER NOT NULL DEFAULT 0').run();
    } catch {
      // Column already exists — ignore
    }
    // Add intervention delivery lifecycle columns if missing
    try {
      this.db.prepare("ALTER TABLE interventions ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'queued'").run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE interventions ADD COLUMN target_tool TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE interventions ADD COLUMN target_window_ref TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE interventions ADD COLUMN delivered_at TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    try {
      this.db.prepare('ALTER TABLE interventions ADD COLUMN error TEXT').run();
    } catch {
      // Column already exists — ignore
    }
    // Create the delivery_status index here (NOT in SCHEMA_SQL) so it runs only after
    // the column is guaranteed to exist — otherwise a pre-existing DB crashes on boot.
    try {
      this.db.prepare('CREATE INDEX IF NOT EXISTS idx_interventions_delivery_status ON interventions(delivery_status)').run();
    } catch {
      // Index already exists — ignore
    }
    // Add source_missing column: 1 when the session's source transcript no
    // longer exists on disk (e.g. Claude Code's 30-day cleanup rotated it away).
    // The DB is the durable copy, so a source-missing session that still has
    // ingested turns stays visible as real history; only a source-missing row
    // with zero turns is a phantom and gets hidden.
    try {
      this.db.prepare('ALTER TABLE sessions ADD COLUMN source_missing INTEGER NOT NULL DEFAULT 0').run();
    } catch {
      // Column already exists — ignore
    }
    // Alert evidence/provenance. Defaults deliberately classify every
    // pre-migration row (and any old caller) as legacy without deleting it.
    const alertColumns = [
      'ALTER TABLE alerts ADD COLUMN detector_id TEXT',
      "ALTER TABLE alerts ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy'",
      'ALTER TABLE alerts ADD COLUMN label TEXT',
      'ALTER TABLE alerts ADD COLUMN evidence TEXT',
      'ALTER TABLE alerts ADD COLUMN evidence_turns TEXT',
      'ALTER TABLE alerts ADD COLUMN episode_key TEXT',
      'ALTER TABLE alerts ADD COLUMN analysis_version TEXT',
    ];
    for (const sql of alertColumns) {
      try {
        this.db.prepare(sql).run();
      } catch {
        // Column already exists — ignore
      }
    }
    this.db.prepare(
      "UPDATE alerts SET source = 'legacy' WHERE source IS NULL OR trim(source) = ''"
    ).run();
    try {
      this.db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_alerts_evidence_attention ON alerts(session_id, dismissed, source)'
      ).run();
      this.db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_alerts_episode ON alerts(session_id, episode_key)'
      ).run();
    } catch {
      // Optional indexes; correctness does not depend on them.
    }
    // One-time reclassification (aligns historical rows with the corrected
    // provenance rules — see monitor.detectSessionType):
    //   1. Any worktree/agents-dir transcript is a spawned sub-agent.
    //   2. The remaining "agent" rows were false positives from the old
    //      queue-operation heuristic (which fired on genuine interactive
    //      sessions too) — reclassify them as the chats they actually are.
    this.db.exec(`
      UPDATE sessions SET session_type = 'sub_agent'
      WHERE session_type != 'sub_agent' AND (
        project_path LIKE '%worktree%'
        OR project_path LIKE '%agents--%'
        OR project_path LIKE '%/agents/%'
        OR project_path LIKE '%/subagent%'
      )
    `);
    this.db.exec("UPDATE sessions SET session_type = 'chat' WHERE session_type = 'agent'");

    // Backfill turn_count from the real ingested turns. It had drifted badly
    // (sessions showed stale counts, and zero-count rows with real turns risked
    // being mistaken for phantoms), so recompute it from the source of truth.
    this.db.exec(`
      UPDATE sessions SET turn_count = (
        SELECT COUNT(*) FROM turns WHERE turns.session_id = sessions.id
      )
    `);

    // Backfill: mark sessions as supervised if they have any LLM processing data
    this.db.exec(`
      UPDATE sessions SET supervised = 1
      WHERE supervised = 0 AND (
        EXISTS (SELECT 1 FROM turn_explanations WHERE turn_explanations.session_id = sessions.id)
        OR EXISTS (SELECT 1 FROM session_indices WHERE session_indices.session_id = sessions.id)
        OR EXISTS (SELECT 1 FROM rule_evaluations WHERE rule_evaluations.session_id = sessions.id)
        OR EXISTS (SELECT 1 FROM alerts WHERE alerts.session_id = sessions.id)
      )
    `);
    this.db.exec(`
      UPDATE sessions SET active_alert_count = (
        SELECT COUNT(*) FROM alerts
        WHERE alerts.session_id = sessions.id
          AND alerts.dismissed = 0
          AND ${EVIDENCE_BACKED_ALERT_SQL}
      )
    `);
    this.db.prepare(`
      UPDATE interventions
      SET delivery_status = 'staged', delivered_at = timestamp
      WHERE delivery_status = 'queued'
        AND timestamp < datetime('now', '-1 second')
    `).run();
    for (const source of TOOL_SOURCES) {
      this.db.prepare(
        `INSERT OR IGNORE INTO tool_connections
         (source, installed, data_path_found, enabled, connected, live_session_count, updated_at)
         VALUES (?, 0, 0, ?, 0, 0, datetime('now'))`
      ).run(source, source === 'claude-code-desktop' ? 0 : 1);
    }
  }

  // ========================================================================
  // Cursors
  // ========================================================================

  getCursor(sessionFile: string): number | null {
    const row = this.db.prepare(
      'SELECT line_number FROM cursors WHERE session_file = ?'
    ).get(sessionFile) as { line_number: number } | undefined;
    return row ? row.line_number : null;
  }

  setCursor(sessionFile: string, lineNumber: number): void {
    this.db.prepare(
      `INSERT INTO cursors (session_file, line_number, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(session_file) DO UPDATE SET line_number = ?, updated_at = datetime('now')`
    ).run(sessionFile, lineNumber, lineNumber);
  }

  // ========================================================================
  // Sessions
  // ========================================================================

  createSession(
    id: string,
    projectPath: string,
    sessionType: 'chat' | 'agent' | 'sub_agent' = 'chat',
    ideSource: ToolSource = DEFAULT_TOOL_SOURCE,
    toolExternalId?: string,
  ): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO sessions (id, project_path, session_type, ide_source, tool_external_id, started_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`
    ).run(id, projectPath, sessionType, ideSource, toolExternalId || null);
  }

  private static readonly SESSION_COLUMNS = new Set([
    'project_path', 'title', 'intent', 'started_at', 'ended_at', 'status', 'supervised',
    'session_type', 'ide_source', 'turn_count', 'plan_completion_pct', 'codex_adherence_pct',
    'codex_processed', 'last_activity_at', 'last_turn_at', 'created_at', 'tool_external_id',
    'last_classification', 'active_alert_count', 'live',
  ]);

  updateSession(id: string, updates: Partial<SessionRow>): void {
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(updates)) {
      if (key !== 'id' && value !== undefined && SingularityDB.SESSION_COLUMNS.has(key)) {
        fields.push(`${key} = ?`);
        values.push(value);
      }
    }
    if (fields.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  getSession(id: string): SessionRow | null {
    return (this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow) || null;
  }

  getActiveSessions(): SessionRow[] {
    return this.db.prepare(
      "SELECT * FROM sessions WHERE status = 'active' AND session_type != 'sub_agent' ORDER BY started_at DESC"
    ).all() as SessionRow[];
  }

  getAllSessions(limit: number = 1000, offset: number = 0): SessionRow[] {
    return this.db.prepare(
      `SELECT * FROM sessions
       WHERE session_type != 'sub_agent' AND NOT (source_missing = 1 AND turn_count = 0)
       ORDER BY COALESCE(last_activity_at, started_at) DESC LIMIT ? OFFSET ?`
    ).all(limit, offset) as SessionRow[];
  }

  /**
   * Reconcile which sessions still have a source transcript on disk. Source of
   * truth is the JSONL conversation history — a session whose file is gone is
   * marked source_missing=1 and drops out of the list. Scoped by ide_source
   * because only claude-code session ids are file basenames; cursor/codex use
   * their own storage refs and must not be pruned by this basename check.
   */
  reconcileSourcePresence(ideSource: ToolSource, presentIds: string[]): { present: number; missing: number } {
    const present = new Set(presentIds);
    const rows = this.db.prepare('SELECT id FROM sessions WHERE ide_source = ?').all(ideSource) as { id: string }[];
    const setMissing = this.db.prepare('UPDATE sessions SET source_missing = ? WHERE id = ?');
    const tx = this.db.transaction((items: { id: string }[]) => {
      let missing = 0;
      for (const { id } of items) {
        const isMissing = present.has(id) ? 0 : 1;
        if (isMissing) missing++;
        setMissing.run(isMissing, id);
      }
      return missing;
    });
    const missing = tx(rows);
    return { present: rows.length - missing, missing };
  }

  listSessionsForOverview(opts: { tool?: ToolSource; limit?: number; offset?: number } = {}): SessionRow[] {
    const limit = opts.limit ?? 1000;
    const offset = opts.offset ?? 0;
    if (opts.tool) {
      return this.db.prepare(
        `SELECT * FROM sessions
         WHERE ide_source = ? AND session_type != 'sub_agent' AND NOT (source_missing = 1 AND turn_count = 0)
         ORDER BY live DESC, COALESCE(last_activity_at, started_at) DESC
         LIMIT ? OFFSET ?`
      ).all(opts.tool, limit, offset) as SessionRow[];
    }
    return this.db.prepare(
      `SELECT * FROM sessions
       WHERE session_type != 'sub_agent' AND NOT (source_missing = 1 AND turn_count = 0)
       ORDER BY live DESC, COALESCE(last_activity_at, started_at) DESC
       LIMIT ? OFFSET ?`
    ).all(limit, offset) as SessionRow[];
  }

  setSessionLive(sessionId: string, live: boolean): void {
    this.db.prepare('UPDATE sessions SET live = ? WHERE id = ?').run(live ? 1 : 0, sessionId);
  }

  setSessionLastClassification(sessionId: string, classification: string): void {
    this.db.prepare('UPDATE sessions SET last_classification = ? WHERE id = ?').run(classification, sessionId);
  }

  recountActiveAlerts(sessionId: string): void {
    this.db.prepare(
      `UPDATE sessions SET active_alert_count = (
        SELECT COUNT(*) FROM alerts
        WHERE alerts.session_id = ?
          AND alerts.dismissed = 0
          AND ${EVIDENCE_BACKED_ALERT_SQL}
      ) WHERE id = ?`
    ).run(sessionId, sessionId);
  }

  /**
   * Backfill started_at, last_activity_at and last_turn_at from turn timestamps.
   * Fixes sessions that were bulk-imported with datetime('now') as started_at
   * (ingestion wall-clock leaking into session dates).
   */
  fixSessionTimestamps(): void {
    // Set started_at to earliest turn timestamp
    this.db.exec(`
      UPDATE sessions SET started_at = (
        SELECT MIN(timestamp) FROM turns WHERE turns.session_id = sessions.id
      ) WHERE EXISTS (SELECT 1 FROM turns WHERE turns.session_id = sessions.id)
    `);
    // Set last_activity_at + last_turn_at to latest turn timestamp
    this.db.exec(`
      UPDATE sessions SET
        last_activity_at = (SELECT MAX(timestamp) FROM turns WHERE turns.session_id = sessions.id),
        last_turn_at = (SELECT MAX(timestamp) FROM turns WHERE turns.session_id = sessions.id)
      WHERE EXISTS (SELECT 1 FROM turns WHERE turns.session_id = sessions.id)
    `);
  }

  /**
   * Recompute sessions.status from the canonical last-turn timestamp using the
   * ONE derivation rule (core deriveSessionStatus): active ≤ 5 min, idle ≤ 60
   * min, else 'completed' (ended). Returns the number of sessions whose stored
   * status disagreed and was corrected. Idempotent; safe to run on a timer.
   *
   * 'abandoned' rows are left alone (explicit terminal state set elsewhere).
   */
  sweepSessionStatuses(nowMs: number = Date.now()): number {
    const nowIso = new Date(nowMs).toISOString();
    const activeSec = SESSION_ACTIVE_WINDOW_MS / 1000;
    const idleSec = SESSION_IDLE_WINDOW_MS / 1000;
    // `last_turn_at` is the latest root-conversation message. `last_activity_at`
    // may be newer when a child agent is still working, so liveness must use
    // the later timestamp instead of blindly preferring the root turn.
    const activityAt = `COALESCE(
      CASE
        WHEN julianday(last_activity_at) > julianday(last_turn_at) THEN last_activity_at
        ELSE last_turn_at
      END,
      last_activity_at,
      last_turn_at,
      started_at
    )`;
    const derivedCase = `CASE
        WHEN (julianday(?) - julianday(${activityAt})) * 86400.0 <= ${activeSec} THEN 'active'
        WHEN (julianday(?) - julianday(${activityAt})) * 86400.0 <= ${idleSec} THEN 'idle'
        ELSE 'completed'
      END`;
    const result = this.db.prepare(
      `UPDATE sessions SET
         status = ${derivedCase},
         live = CASE WHEN (julianday(?) - julianday(${activityAt})) * 86400.0 <= ${activeSec} THEN 1 ELSE 0 END
       WHERE status != 'abandoned' AND status != ${derivedCase}`
    ).run(nowIso, nowIso, nowIso, nowIso, nowIso);

    // A child cannot remain "running" after its user-visible root has ended.
    // Older extractors never emitted reliable completion events, leaving years
    // of phantom active agents. Preserve the rows as history but repair their
    // status from the canonical parent lifecycle.
    this.db.prepare(
      `UPDATE sub_agents
       SET status = 'completed',
           completed_at = COALESCE(completed_at, (
             SELECT COALESCE(s.ended_at, s.last_activity_at, s.last_turn_at)
             FROM sessions s WHERE s.id = sub_agents.session_id
           ))
       WHERE status = 'running'
         AND EXISTS (
           SELECT 1 FROM sessions s
           WHERE s.id = sub_agents.session_id
             AND s.status IN ('completed', 'abandoned')
         )`
    ).run();
    return result.changes;
  }

  /**
   * One-shot data-truth backfill run at startup (idempotent):
   *  1. Recompute session dates from real turn timestamps.
   *  2. Remove exact-duplicate session rows (same tool + same title/external id)
   *     that have no turns, keeping the row that has turns.
   *  3. Recompute every session's status via the canonical derivation.
   */
  backfillSessionTruth(nowMs: number = Date.now()): { statusesFixed: number; duplicatesRemoved: number } {
    this.fixSessionTimestamps();

    // Dedupe: a zero-turn session row duplicating (same ide_source AND same
    // non-empty title OR same tool_external_id) a session that HAS turns is an
    // ingestion artifact — drop it. FK failures (stray child rows) skip the row.
    const dupRows = this.db.prepare(
      `SELECT s.id FROM sessions s
       WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id)
         AND EXISTS (
           SELECT 1 FROM sessions k
           WHERE k.id != s.id AND k.ide_source = s.ide_source
             AND EXISTS (SELECT 1 FROM turns t2 WHERE t2.session_id = k.id)
             AND (
               (s.title IS NOT NULL AND s.title != '' AND k.title = s.title)
               OR (s.tool_external_id IS NOT NULL AND s.tool_external_id != '' AND k.tool_external_id = s.tool_external_id)
             )
         )`
    ).all() as Array<{ id: string }>;
    let duplicatesRemoved = 0;
    const deleteStmt = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    for (const row of dupRows) {
      try {
        deleteStmt.run(row.id);
        duplicatesRemoved++;
      } catch { /* referenced by child rows — keep it */ }
    }

    const statusesFixed = this.sweepSessionStatuses(nowMs);
    return { statusesFixed, duplicatesRemoved };
  }

  /**
   * Counts for user-facing surfaces (footer / sidebar chip):
   *  active — sessions whose derived status is 'active'
   *  today  — sessions with real activity today (local midnight boundary)
   */
  getSessionCounts(nowMs: number = Date.now()): { active: number; today: number; total: number } {
    const now = new Date(nowMs);
    const localMidnightIso = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const active = (this.db.prepare(
      `SELECT COUNT(*) as c FROM sessions
       WHERE status = 'active'
         AND session_type != 'sub_agent'
         AND NOT (source_missing = 1 AND turn_count = 0)`
    ).get() as { c: number }).c;
    // julianday() comparison (not string compare): stored timestamps mix
    // ISO-8601 ('...T...Z') and SQLite datetime('now') ('YYYY-MM-DD HH:MM:SS').
    const latestActivity = `COALESCE(
      CASE
        WHEN julianday(last_activity_at) > julianday(last_turn_at) THEN last_activity_at
        ELSE last_turn_at
      END,
      last_activity_at,
      last_turn_at,
      started_at
    )`;
    const visible = "session_type != 'sub_agent' AND NOT (source_missing = 1 AND turn_count = 0)";
    const today = (this.db.prepare(
      `SELECT COUNT(*) as c FROM sessions WHERE ${visible} AND julianday(${latestActivity}) >= julianday(?)`
    ).get(localMidnightIso) as { c: number }).c;
    const total = (this.db.prepare(`SELECT COUNT(*) as c FROM sessions WHERE ${visible}`).get() as { c: number }).c;
    return { active, today, total };
  }

  updateSessionActivity(sessionId: string, timestamp: string): void {
    this.db.prepare(
      'UPDATE sessions SET last_activity_at = ? WHERE id = ?'
    ).run(timestamp, sessionId);
  }

  /**
   * Get sessions eligible for codex processing:
   * - Not yet processed (codex_processed = 0)
   * - Completed (status = 'completed')
   * - Have enough turns (turn_count >= minTurns)
   * Ordered by started_at ASC (oldest first).
   */
  getUnprocessedSessions(minTurns: number = 10): SessionRow[] {
    return this.db.prepare(
      `SELECT * FROM sessions
       WHERE codex_processed = 0 AND status = 'completed' AND session_type != 'sub_agent' AND turn_count >= ?
       ORDER BY started_at ASC`
    ).all(minTurns) as SessionRow[];
  }

  /**
   * Count total sessions eligible for codex processing.
   */
  getUnprocessedSessionCount(minTurns: number = 10): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) as count FROM sessions
       WHERE codex_processed = 0 AND status = 'completed' AND session_type != 'sub_agent' AND turn_count >= ?`
    ).get(minTurns) as { count: number };
    return row.count;
  }

  /**
   * Count sessions that have been processed by the codex.
   */
  getProcessedSessionCount(minTurns: number = 10): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) as count FROM sessions
       WHERE codex_processed = 1 AND status = 'completed' AND session_type != 'sub_agent' AND turn_count >= ?`
    ).get(minTurns) as { count: number };
    return row.count;
  }

  /**
   * Mark a session as processed by the codex compiler.
   */
  markSessionCodexProcessed(sessionId: string): void {
    this.db.prepare(
      'UPDATE sessions SET codex_processed = 1 WHERE id = ?'
    ).run(sessionId);
  }

  // ========================================================================
  // Canonical run / thread / agent lineage (additive shadow store)
  // ========================================================================

  upsertRun(input: RunInput): RunRow {
    const existing = this.getRun(input.id);
    const status = input.status || existing?.status || 'active';
    const hasCurrentPlan = Object.prototype.hasOwnProperty.call(input, 'current_plan_json');
    this.db.prepare(
      `INSERT INTO runs
       (id, root_thread_id, primary_session_id, workspace, title, goal, status,
        started_at, last_event_at, ended_at, current_plan_json, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         root_thread_id = COALESCE(excluded.root_thread_id, runs.root_thread_id),
         primary_session_id = COALESCE(excluded.primary_session_id, runs.primary_session_id),
         workspace = COALESCE(excluded.workspace, runs.workspace),
         title = COALESCE(excluded.title, runs.title),
         goal = COALESCE(excluded.goal, runs.goal),
         status = excluded.status,
         started_at = COALESCE(excluded.started_at, runs.started_at),
         last_event_at = COALESCE(excluded.last_event_at, runs.last_event_at),
         ended_at = COALESCE(excluded.ended_at, runs.ended_at),
         current_plan_json = CASE WHEN ? THEN excluded.current_plan_json ELSE runs.current_plan_json END,
         metadata_json = COALESCE(excluded.metadata_json, runs.metadata_json),
         updated_at = datetime('now')`
    ).run(
      input.id,
      input.root_thread_id || null,
      input.primary_session_id || null,
      input.workspace || null,
      input.title || null,
      input.goal || null,
      status,
      input.started_at || null,
      input.last_event_at || null,
      input.ended_at || null,
      input.current_plan_json ?? null,
      input.metadata_json || null,
      hasCurrentPlan ? 1 : 0,
    );
    return this.getRun(input.id)!;
  }

  getRun(runId: string): RunRow | null {
    return (this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow) || null;
  }

  getRunByPrimarySession(primarySessionId: string): RunRow | null {
    return (this.db.prepare(
      'SELECT * FROM runs WHERE primary_session_id = ? LIMIT 1'
    ).get(primarySessionId) as RunRow) || null;
  }

  listRunSummaries(limit: number = 100, offset: number = 0): RunSummaryRow[] {
    return this.db.prepare(
      `SELECT r.*, t.provider AS root_provider,
              t.external_thread_id AS root_external_thread_id
       FROM runs r
       LEFT JOIN threads t ON t.id = r.root_thread_id
       ORDER BY COALESCE(r.last_event_at, r.started_at, r.created_at) DESC, r.id ASC
       LIMIT ? OFFSET ?`
    ).all(Math.max(0, limit), Math.max(0, offset)) as RunSummaryRow[];
  }

  getRunGraphByPrimarySession(primarySessionId: string): RunGraph | null {
    const run = this.getRunByPrimarySession(primarySessionId);
    if (!run) return null;
    const threads = this.getThreadsForRun(run.id);
    const contextSegments = this.db.prepare(
      `SELECT cs.* FROM context_segments cs
       INNER JOIN threads t ON t.id = cs.thread_id
       WHERE t.run_id = ?
       ORDER BY t.depth ASC, cs.thread_id ASC, cs.ordinal ASC`
    ).all(run.id) as ContextSegmentRow[];
    const agentExecutions = this.getAgentExecutionsForRun(run.id);
    const eventCounts = this.db.prepare(
      `SELECT te.thread_id, COUNT(*) AS event_count
       FROM thread_events te
       INNER JOIN threads t ON t.id = te.thread_id
       WHERE t.run_id = ?
       GROUP BY te.thread_id
       ORDER BY te.thread_id ASC`
    ).all(run.id) as ThreadEventCountRow[];
    return {
      run,
      threads,
      context_segments: contextSegments,
      agent_executions: agentExecutions,
      event_counts: eventCounts,
    };
  }

  refreshRunAggregates(runId: string): RunRow | null {
    this.db.prepare(
      `UPDATE runs SET
         thread_count = (SELECT COUNT(*) FROM threads WHERE run_id = ?),
         agent_count = (SELECT COUNT(*) FROM agent_executions WHERE run_id = ?),
         event_count = (
           SELECT COUNT(*) FROM thread_events te
           INNER JOIN threads t ON t.id = te.thread_id
           WHERE t.run_id = ?
         ),
         context_segment_count = (
           SELECT COUNT(*) FROM context_segments cs
           INNER JOIN threads t ON t.id = cs.thread_id
           WHERE t.run_id = ?
         ),
         started_at = COALESCE(started_at, (
           SELECT MIN(t.started_at) FROM threads t WHERE t.run_id = ?
         )),
         last_event_at = (
           SELECT MAX(COALESCE(te.timestamp, t.last_event_at))
           FROM threads t
           LEFT JOIN thread_events te ON te.thread_id = t.id
           WHERE t.run_id = ?
         ),
         updated_at = datetime('now')
       WHERE id = ?`
    ).run(runId, runId, runId, runId, runId, runId, runId);
    return this.getRun(runId);
  }

  deleteRun(runId: string): boolean {
    return this.db.prepare('DELETE FROM runs WHERE id = ?').run(runId).changes > 0;
  }

  upsertThread(input: ThreadInput): ThreadRow {
    const existing = this.getThreadByExternalId(input.provider, input.external_thread_id);
    const id = existing?.id || input.id;
    const relation = input.relation || existing?.relation || 'root';
    const depth = input.depth ?? existing?.depth ?? 0;
    const status = input.status || existing?.status || 'active';
    this.db.prepare(
      `INSERT INTO threads
       (id, run_id, provider, external_thread_id, parent_thread_id, relation,
        source_ref, workspace, depth, agent_external_id, agent_name, agent_role,
        agent_path, status, started_at, last_event_at, ended_at, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         run_id = excluded.run_id,
         parent_thread_id = COALESCE(excluded.parent_thread_id, threads.parent_thread_id),
         relation = excluded.relation,
         source_ref = COALESCE(excluded.source_ref, threads.source_ref),
         workspace = COALESCE(excluded.workspace, threads.workspace),
         depth = excluded.depth,
         agent_external_id = COALESCE(excluded.agent_external_id, threads.agent_external_id),
         agent_name = COALESCE(excluded.agent_name, threads.agent_name),
         agent_role = COALESCE(excluded.agent_role, threads.agent_role),
         agent_path = COALESCE(excluded.agent_path, threads.agent_path),
         status = excluded.status,
         started_at = COALESCE(excluded.started_at, threads.started_at),
         last_event_at = COALESCE(excluded.last_event_at, threads.last_event_at),
         ended_at = COALESCE(excluded.ended_at, threads.ended_at),
         metadata_json = COALESCE(excluded.metadata_json, threads.metadata_json),
         updated_at = datetime('now')`
    ).run(
      id,
      input.run_id,
      input.provider,
      input.external_thread_id,
      input.parent_thread_id || existing?.parent_thread_id || null,
      relation,
      input.source_ref || existing?.source_ref || null,
      input.workspace || existing?.workspace || null,
      depth,
      input.agent_external_id || existing?.agent_external_id || null,
      input.agent_name || existing?.agent_name || null,
      input.agent_role || existing?.agent_role || null,
      input.agent_path || existing?.agent_path || null,
      status,
      input.started_at || existing?.started_at || null,
      input.last_event_at || existing?.last_event_at || null,
      input.ended_at || existing?.ended_at || null,
      input.metadata_json || existing?.metadata_json || null,
    );
    if (relation === 'root') {
      this.db.prepare(
        `UPDATE runs SET root_thread_id = COALESCE(root_thread_id, ?), updated_at = datetime('now')
         WHERE id = ?`
      ).run(id, input.run_id);
    }
    this.refreshRunAggregates(input.run_id);
    return this.getThread(id)!;
  }

  getThread(threadId: string): ThreadRow | null {
    return (this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as ThreadRow) || null;
  }

  getThreadByExternalId(provider: ToolSource, externalThreadId: string): ThreadRow | null {
    return (this.db.prepare(
      'SELECT * FROM threads WHERE provider = ? AND external_thread_id = ? LIMIT 1'
    ).get(provider, externalThreadId) as ThreadRow) || null;
  }

  getThreadsForRun(runId: string): ThreadRow[] {
    return this.db.prepare(
      'SELECT * FROM threads WHERE run_id = ? ORDER BY depth ASC, started_at ASC, id ASC'
    ).all(runId) as ThreadRow[];
  }

  getChildThreads(parentThreadId: string): ThreadRow[] {
    return this.db.prepare(
      'SELECT * FROM threads WHERE parent_thread_id = ? ORDER BY depth ASC, started_at ASC, id ASC'
    ).all(parentThreadId) as ThreadRow[];
  }

  deleteThread(threadId: string): boolean {
    const thread = this.getThread(threadId);
    if (!thread) return false;
    const deleted = this.db.prepare('DELETE FROM threads WHERE id = ?').run(threadId).changes > 0;
    if (deleted) {
      this.db.prepare(
        `UPDATE runs SET root_thread_id = NULL, updated_at = datetime('now')
         WHERE id = ? AND root_thread_id = ?`
      ).run(thread.run_id, threadId);
      this.refreshRunAggregates(thread.run_id);
    }
    return deleted;
  }

  upsertContextSegment(input: ContextSegmentInput): ContextSegmentRow {
    const existing = this.db.prepare(
      'SELECT * FROM context_segments WHERE thread_id = ? AND ordinal = ? LIMIT 1'
    ).get(input.thread_id, input.ordinal) as ContextSegmentRow | undefined;
    const id = existing?.id || input.id;
    this.db.prepare(
      `INSERT INTO context_segments
       (id, thread_id, ordinal, cause, summary, start_source_event_id,
        end_source_event_id, started_at, ended_at, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         cause = excluded.cause,
         summary = COALESCE(excluded.summary, context_segments.summary),
         start_source_event_id = COALESCE(excluded.start_source_event_id, context_segments.start_source_event_id),
         end_source_event_id = COALESCE(excluded.end_source_event_id, context_segments.end_source_event_id),
         started_at = COALESCE(excluded.started_at, context_segments.started_at),
         ended_at = COALESCE(excluded.ended_at, context_segments.ended_at),
         metadata_json = COALESCE(excluded.metadata_json, context_segments.metadata_json),
         updated_at = datetime('now')`
    ).run(
      id,
      input.thread_id,
      input.ordinal,
      input.cause,
      input.summary || existing?.summary || null,
      input.start_source_event_id || existing?.start_source_event_id || null,
      input.end_source_event_id || existing?.end_source_event_id || null,
      input.started_at || existing?.started_at || null,
      input.ended_at || existing?.ended_at || null,
      input.metadata_json || existing?.metadata_json || null,
    );
    const thread = this.getThread(input.thread_id);
    if (thread) this.refreshRunAggregates(thread.run_id);
    return this.getContextSegment(id)!;
  }

  getContextSegment(segmentId: string): ContextSegmentRow | null {
    return (this.db.prepare(
      'SELECT * FROM context_segments WHERE id = ?'
    ).get(segmentId) as ContextSegmentRow) || null;
  }

  getContextSegments(threadId: string): ContextSegmentRow[] {
    return this.db.prepare(
      'SELECT * FROM context_segments WHERE thread_id = ? ORDER BY ordinal ASC'
    ).all(threadId) as ContextSegmentRow[];
  }

  deleteContextSegment(segmentId: string): boolean {
    const segment = this.getContextSegment(segmentId);
    if (!segment) return false;
    const thread = this.getThread(segment.thread_id);
    const deleted = this.db.prepare('DELETE FROM context_segments WHERE id = ?').run(segmentId).changes > 0;
    if (deleted && thread) this.refreshRunAggregates(thread.run_id);
    return deleted;
  }

  upsertAgentExecution(input: AgentExecutionInput): AgentExecutionRow {
    const existing = this.getAgentExecutionByExternalId(input.thread_id, input.external_agent_id);
    const id = existing?.id || input.id;
    this.db.prepare(
      `INSERT INTO agent_executions
       (id, run_id, thread_id, provider, external_agent_id, parent_execution_id,
        depth, name, role, agent_path, status, spawn_source_event_id, spawned_at,
        completed_at, metadata_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         run_id = excluded.run_id,
         thread_id = excluded.thread_id,
         provider = excluded.provider,
         parent_execution_id = COALESCE(excluded.parent_execution_id, agent_executions.parent_execution_id),
         depth = excluded.depth,
         name = COALESCE(excluded.name, agent_executions.name),
         role = COALESCE(excluded.role, agent_executions.role),
         agent_path = COALESCE(excluded.agent_path, agent_executions.agent_path),
         status = excluded.status,
         spawn_source_event_id = COALESCE(excluded.spawn_source_event_id, agent_executions.spawn_source_event_id),
         spawned_at = COALESCE(excluded.spawned_at, agent_executions.spawned_at),
         completed_at = COALESCE(excluded.completed_at, agent_executions.completed_at),
         metadata_json = COALESCE(excluded.metadata_json, agent_executions.metadata_json),
         updated_at = datetime('now')`
    ).run(
      id,
      input.run_id,
      input.thread_id,
      input.provider,
      input.external_agent_id,
      input.parent_execution_id || existing?.parent_execution_id || null,
      input.depth ?? existing?.depth ?? 0,
      input.name || existing?.name || null,
      input.role || existing?.role || null,
      input.agent_path || existing?.agent_path || null,
      input.status || existing?.status || 'running',
      input.spawn_source_event_id || existing?.spawn_source_event_id || null,
      input.spawned_at || existing?.spawned_at || null,
      input.completed_at || existing?.completed_at || null,
      input.metadata_json || existing?.metadata_json || null,
    );
    this.refreshRunAggregates(input.run_id);
    return this.getAgentExecution(id)!;
  }

  getAgentExecution(executionId: string): AgentExecutionRow | null {
    return (this.db.prepare(
      'SELECT * FROM agent_executions WHERE id = ?'
    ).get(executionId) as AgentExecutionRow) || null;
  }

  getAgentExecutionByExternalId(threadId: string, externalAgentId: string): AgentExecutionRow | null {
    return (this.db.prepare(
      `SELECT * FROM agent_executions
       WHERE thread_id = ? AND external_agent_id = ? LIMIT 1`
    ).get(threadId, externalAgentId) as AgentExecutionRow) || null;
  }

  getAgentExecutionsForRun(runId: string): AgentExecutionRow[] {
    return this.db.prepare(
      'SELECT * FROM agent_executions WHERE run_id = ? ORDER BY depth ASC, spawned_at ASC, id ASC'
    ).all(runId) as AgentExecutionRow[];
  }

  getAgentExecutionsForThread(threadId: string): AgentExecutionRow[] {
    return this.db.prepare(
      'SELECT * FROM agent_executions WHERE thread_id = ? ORDER BY depth ASC, spawned_at ASC, id ASC'
    ).all(threadId) as AgentExecutionRow[];
  }

  deleteAgentExecution(executionId: string): boolean {
    const execution = this.getAgentExecution(executionId);
    if (!execution) return false;
    const deleted = this.db.prepare(
      'DELETE FROM agent_executions WHERE id = ?'
    ).run(executionId).changes > 0;
    if (deleted) this.refreshRunAggregates(execution.run_id);
    return deleted;
  }

  upsertThreadEvent(input: ThreadEventInput): ThreadEventUpsertResult {
    const sourceEventId = input.source_event_id?.trim() || undefined;
    const existing = this.getThreadEventByProvenance(
      input.thread_id,
      input.source_ref,
      input.source_offset,
      sourceEventId,
    );

    if (existing) {
      this.db.prepare(
        `UPDATE thread_events SET
           agent_execution_id = COALESCE(?, agent_execution_id),
           context_segment_id = COALESCE(?, context_segment_id),
           source_ref = ?,
           source_offset = ?,
           source_event_id = COALESCE(?, source_event_id),
           event_type = ?,
           role = COALESCE(?, role),
           content_text = COALESCE(?, content_text),
           structured_payload = COALESCE(?, structured_payload),
           timestamp = ?,
           updated_at = datetime('now')
         WHERE id = ?`
      ).run(
        input.agent_execution_id || null,
        input.context_segment_id || null,
        input.source_ref,
        input.source_offset,
        sourceEventId || null,
        input.event_type,
        input.role || null,
        input.content_text ?? null,
        input.structured_payload ?? null,
        input.timestamp,
        existing.id,
      );
      return { event: this.getThreadEvent(existing.id)!, inserted: false };
    }

    this.db.prepare(
      `INSERT INTO thread_events
       (id, thread_id, agent_execution_id, context_segment_id, source_ref,
        source_offset, source_event_id, event_type, role, content_text,
        structured_payload, timestamp, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).run(
      input.id,
      input.thread_id,
      input.agent_execution_id || null,
      input.context_segment_id || null,
      input.source_ref,
      input.source_offset,
      sourceEventId || null,
      input.event_type,
      input.role || null,
      input.content_text ?? null,
      input.structured_payload ?? null,
      input.timestamp,
    );
    return { event: this.getThreadEvent(input.id)!, inserted: true };
  }

  getThreadEvent(eventId: string): ThreadEventRow | null {
    return (this.db.prepare(
      'SELECT * FROM thread_events WHERE id = ?'
    ).get(eventId) as ThreadEventRow) || null;
  }

  getThreadEventByProvenance(
    threadId: string,
    sourceRef: string,
    sourceOffset: number,
    sourceEventId?: string,
  ): ThreadEventRow | null {
    if (sourceEventId) {
      const byId = this.db.prepare(
        `SELECT * FROM thread_events
         WHERE thread_id = ? AND source_event_id = ? LIMIT 1`
      ).get(threadId, sourceEventId) as ThreadEventRow | undefined;
      if (byId) return byId;
    }
    return (this.db.prepare(
      `SELECT * FROM thread_events
       WHERE thread_id = ? AND source_ref = ? AND source_offset = ? LIMIT 1`
    ).get(threadId, sourceRef, sourceOffset) as ThreadEventRow) || null;
  }

  getThreadEvents(threadId: string, limit: number = 1000, offset: number = 0): ThreadEventRow[] {
    return this.db.prepare(
      `SELECT * FROM thread_events
       WHERE thread_id = ?
       ORDER BY timestamp ASC, source_ref ASC, source_offset ASC, id ASC
       LIMIT ? OFFSET ?`
    ).all(threadId, Math.max(0, limit), Math.max(0, offset)) as ThreadEventRow[];
  }

  getLatestThreadToolEvent(threadId: string, toolName: string): ThreadEventRow | null {
    return (this.db.prepare(
      `SELECT * FROM thread_events
       WHERE thread_id = ?
         AND event_type = 'tool_call'
         AND json_valid(structured_payload)
         AND json_extract(structured_payload, '$.name') = ?
       ORDER BY source_offset DESC, id DESC
       LIMIT 1`
    ).get(threadId, toolName) as ThreadEventRow) || null;
  }

  getThreadEventCount(threadId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) AS count FROM thread_events WHERE thread_id = ?'
    ).get(threadId) as { count: number };
    return row.count;
  }

  deleteThreadEvent(eventId: string): boolean {
    const event = this.getThreadEvent(eventId);
    if (!event) return false;
    const thread = this.getThread(event.thread_id);
    const deleted = this.db.prepare('DELETE FROM thread_events WHERE id = ?').run(eventId).changes > 0;
    if (deleted && thread) this.refreshRunAggregates(thread.run_id);
    return deleted;
  }

  deleteThreadEvents(threadId: string): number {
    const thread = this.getThread(threadId);
    const deleted = this.db.prepare(
      'DELETE FROM thread_events WHERE thread_id = ?'
    ).run(threadId).changes;
    if (thread) this.refreshRunAggregates(thread.run_id);
    return deleted;
  }

  replaceThreadEvents(threadId: string, events: ThreadEventInput[]): { inserted: number; updated: number } {
    if (events.some((event) => event.thread_id !== threadId)) {
      throw new Error(`All replacement events must belong to thread ${threadId}`);
    }
    const replace = this.db.transaction(() => {
      this.db.prepare('DELETE FROM thread_events WHERE thread_id = ?').run(threadId);
      let inserted = 0;
      let updated = 0;
      for (const event of events) {
        const result = this.upsertThreadEvent(event);
        if (result.inserted) inserted++;
        else updated++;
      }
      return { inserted, updated };
    });
    const result = replace();
    const thread = this.getThread(threadId);
    if (thread) this.refreshRunAggregates(thread.run_id);
    return result;
  }

  // ========================================================================
  // Turns
  // ========================================================================

  insertTurn(sessionId: string, turn: TurnRow): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO turns
       (session_id, turn_index, role, content_text, tools_used, thinking_logs, files_changed, commands_run, classification, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      sessionId, turn.turn_index, turn.role, turn.content_text || null,
      turn.tools_used || null, turn.thinking_logs || null,
      turn.files_changed || null, turn.commands_run || null,
      turn.classification || null, turn.timestamp
    );

    // Keep the session's canonical last-turn timestamp in sync. Monotonic max
    // (ISO-8601 strings compare lexicographically) so replaying historical
    // turns never moves it backwards.
    this.db.prepare(
      `UPDATE sessions SET last_turn_at = CASE
         WHEN last_turn_at IS NULL OR last_turn_at < ? THEN ? ELSE last_turn_at END
       WHERE id = ?`
    ).run(turn.timestamp, turn.timestamp, sessionId);

    // Keep turn_count accurate (drives the sidebar count and the phantom
    // filter). COUNT over the session_id-prefixed primary key is cheap.
    this.db.prepare(
      'UPDATE sessions SET turn_count = (SELECT COUNT(*) FROM turns WHERE session_id = ?) WHERE id = ?'
    ).run(sessionId, sessionId);

    if (turn.role === 'user' && turn.content_text) {
      const pinnedAsk = extractPinnedAskFromText(turn.content_text, turn.turn_index);
      if (pinnedAsk) {
        this.savePinnedAsk({
          session_id: sessionId,
          turn_index: turn.turn_index,
          kind: pinnedAsk.kind,
          verbatim_text: pinnedAsk.verbatimText,
          created_at: turn.timestamp,
        });
      }

      for (const correctionRule of extractCorrectionRulesFromText(turn.content_text, {
        sessionId,
        turnIndex: turn.turn_index,
      })) {
        this.upsertCorrectionRule({
          id: correctionRule.id,
          scope: correctionRule.scope,
          text: correctionRule.text,
          why: correctionRule.why,
          source_session_id: correctionRule.sourceSessionId,
          source_transcript: correctionRule.sourceTranscript,
          source_turn_index: correctionRule.sourceTurnIndex,
          verbatim_correction: correctionRule.verbatimCorrection,
          trigger_kind: correctionRule.triggerKind,
          status: correctionRule.status,
          answer_text: correctionRule.answerText,
          hit_count: 0,
          created_at: turn.timestamp,
          updated_at: turn.timestamp,
        });
      }
    }
  }

  /** Original timestamp of a single turn, for alert-staleness gating. */
  getTurnTimestamp(sessionId: string, turnIndex: number): string | null {
    const row = this.db.prepare(
      'SELECT timestamp FROM turns WHERE session_id = ? AND turn_index = ?'
    ).get(sessionId, turnIndex) as { timestamp?: string } | undefined;
    return row?.timestamp ?? null;
  }

  getTurns(sessionId: string, limit?: number): TurnRow[] {
    if (limit) {
      // Get the MOST RECENT turns (ordered DESC for limit), then reverse for chronological display
      const rows = this.db.prepare(
        'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_index DESC LIMIT ?'
      ).all(sessionId, limit) as TurnRow[];
      return rows.reverse();
    }
    return this.db.prepare(
      'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_index ASC'
    ).all(sessionId) as TurnRow[];
  }

  /** Remove all turns for a session (used by source-of-truth rebuilds). */
  deleteTurns(sessionId: string): void {
    this.db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId);
  }

  getRecentTurns(sessionId: string, count: number): TurnRow[] {
    return this.db.prepare(
      'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_index DESC LIMIT ?'
    ).all(sessionId, count) as TurnRow[];
  }

  /** Text-only recent conversation window for semantic indexing. */
  getRecentTextTurns(sessionId: string, count: number): Array<Pick<TurnRow, 'turn_index' | 'role' | 'content_text' | 'timestamp'>> {
    return this.db.prepare(
      `SELECT turn_index, role, content_text, timestamp
       FROM turns WHERE session_id = ? ORDER BY turn_index DESC LIMIT ?`
    ).all(sessionId, count) as Array<Pick<TurnRow, 'turn_index' | 'role' | 'content_text' | 'timestamp'>>;
  }

  getEarliestTurns(sessionId: string, count: number): TurnRow[] {
    return this.db.prepare(
      'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_index ASC LIMIT ?'
    ).all(sessionId, count) as TurnRow[];
  }

  /**
   * Select information-dense turns without loading a whole long transcript.
   * Review assembly combines these with explicit early and final windows.
   */
  getMaterialTurns(sessionId: string, count: number): TurnRow[] {
    if (count <= 0) return [];
    return this.db.prepare(
      `SELECT * FROM turns
       WHERE session_id = ?
         AND (
           commands_run IS NOT NULL OR files_changed IS NOT NULL OR tools_used IS NOT NULL
           OR classification IS NOT NULL
         )
       ORDER BY (
         CASE WHEN commands_run IS NOT NULL THEN 4 ELSE 0 END
         + CASE WHEN files_changed IS NOT NULL THEN 4 ELSE 0 END
         + CASE WHEN classification IS NOT NULL THEN 3 ELSE 0 END
         + CASE WHEN tools_used IS NOT NULL THEN 2 ELSE 0 END
       ) DESC,
       turn_index ASC
       LIMIT ?`
    ).all(sessionId, count) as TurnRow[];
  }

  /**
   * Read command facts through JSON projection. Command output is deliberately
   * never selected, preventing review/report code from leaking captured output
   * secrets or materializing large output blobs.
   */
  getSessionCommandEvidence(sessionId: string, limit: number = 200): CommandEvidenceRow[] {
    if (limit <= 0) return [];
    const rows = this.db.prepare(
      `SELECT
         t.turn_index,
         CAST(j.key AS INTEGER) AS command_index,
         json_extract(j.value, '$.command') AS command,
         json_extract(j.value, '$.exit_code') AS exit_code,
         CASE WHEN json_type(j.value, '$.output') = 'text'
                   OR json_type(j.value, '$.output_preview') = 'text'
              THEN 1 ELSE 0 END AS has_output
       FROM turns t,
            json_each(CASE WHEN json_valid(t.commands_run) THEN t.commands_run ELSE '[]' END) j
       WHERE t.session_id = ?
         AND t.commands_run IS NOT NULL
         AND json_valid(t.commands_run)
         AND json_type(j.value, '$.command') = 'text'
       ORDER BY t.turn_index DESC, CAST(j.key AS INTEGER) DESC
       LIMIT ?`
    ).all(sessionId, limit) as CommandEvidenceRow[];
    return rows.reverse();
  }

  /** Compact file facts for review assembly; diffs and file content stay out. */
  getSessionFileEvidence(sessionId: string, limit: number = 200): FileEvidenceRow[] {
    if (limit <= 0) return [];
    const rows = this.db.prepare(
      `SELECT
         t.turn_index,
         CAST(j.key AS INTEGER) AS file_index,
         json_extract(j.value, '$.file_path') AS file_path,
         json_extract(j.value, '$.action') AS action,
         json_extract(j.value, '$.lines_added') AS lines_added,
         json_extract(j.value, '$.lines_removed') AS lines_removed
       FROM turns t,
            json_each(CASE WHEN json_valid(t.files_changed) THEN t.files_changed ELSE '[]' END) j
       WHERE t.session_id = ?
         AND t.files_changed IS NOT NULL
         AND json_valid(t.files_changed)
         AND json_type(j.value, '$.file_path') = 'text'
       ORDER BY t.turn_index DESC, CAST(j.key AS INTEGER) DESC
       LIMIT ?`
    ).all(sessionId, limit) as FileEvidenceRow[];
    return rows.reverse();
  }

  // ========================================================================
  // Pinned asks
  // ========================================================================

  savePinnedAsk(ask: Omit<PinnedAskRow, 'id'>): void {
    this.db.prepare(
      `INSERT INTO pinned_asks (session_id, turn_index, kind, verbatim_text, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, turn_index) DO UPDATE SET
         kind = excluded.kind,
         verbatim_text = excluded.verbatim_text,
         created_at = excluded.created_at`
    ).run(ask.session_id, ask.turn_index, ask.kind, ask.verbatim_text, ask.created_at);
    this.prunePinnedAsks(ask.session_id);
  }

  /**
   * Cap pinned asks per session so a very long session cannot grow the store
   * unbounded. Keeps the most recent {@link MAX_PINNED_ASKS_PER_SESSION} by
   * turn index (recent asks are the ones the live detectors reference for
   * evidence windows); older asks are dropped.
   */
  private prunePinnedAsks(sessionId: string): void {
    this.db.prepare(
      `DELETE FROM pinned_asks
       WHERE session_id = ?
         AND id NOT IN (
           SELECT id FROM pinned_asks
           WHERE session_id = ?
           ORDER BY turn_index DESC
           LIMIT ?
         )`
    ).run(sessionId, sessionId, MAX_PINNED_ASKS_PER_SESSION);
  }

  getPinnedAsks(sessionId: string, kind?: PinnedAskKind): PinnedAskRow[] {
    if (kind) {
      return this.db.prepare(
        'SELECT * FROM pinned_asks WHERE session_id = ? AND kind = ? ORDER BY turn_index ASC'
      ).all(sessionId, kind) as PinnedAskRow[];
    }
    return this.db.prepare(
      'SELECT * FROM pinned_asks WHERE session_id = ? ORDER BY turn_index ASC'
    ).all(sessionId) as PinnedAskRow[];
  }

  // ========================================================================
  // Alerts
  // ========================================================================

  /**
   * Insert an alert idempotently. Returns false when an alert for the same
   * (session, turn, classification) already exists — callers use this to skip
   * re-notifying findings that were already recorded (e.g. backlog re-scans
   * after a restart re-deriving the same alerts).
  */
  insertAlert(alert: AlertRow): boolean {
    const source = alert.source?.trim() || 'legacy';
    const evidence = alert.evidence?.trim() || '';
    const evidenceBacked = source !== 'legacy' && evidence.length > 0;
    const episodeKey = alert.episode_key?.trim() || '';
    // A versioned analysis may re-confirm a tuple which only has a legacy row;
    // preserve both. Evidence-backed duplicates collapse by episode key when
    // available, otherwise by the historical tuple among verified rows only.
    const existing = episodeKey
      ? this.db.prepare(
        'SELECT 1 FROM alerts WHERE session_id = ? AND episode_key = ? LIMIT 1'
      ).get(alert.session_id, episodeKey)
      : evidenceBacked
        ? this.db.prepare(
          `SELECT 1 FROM alerts
           WHERE session_id = ? AND turn_number = ? AND classification = ?
             AND ${EVIDENCE_BACKED_ALERT_SQL}
           LIMIT 1`
        ).get(alert.session_id, alert.turn_number, alert.classification)
        : this.db.prepare(
          'SELECT 1 FROM alerts WHERE session_id = ? AND turn_number = ? AND classification = ? LIMIT 1'
        ).get(alert.session_id, alert.turn_number, alert.classification);
    if (existing) return false;
    this.db.prepare(
      `INSERT INTO alerts
       (id, session_id, turn_number, classification, confidence, reason, severity,
        detector_id, source, label, evidence, evidence_turns, episode_key, analysis_version,
        violated_rules, suggested_action, dismissed, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      alert.id, alert.session_id, alert.turn_number, alert.classification,
      alert.confidence, alert.reason, alert.severity,
      alert.detector_id || null, source, alert.label || null,
      evidence || null, alert.evidence_turns || null,
      episodeKey || null, alert.analysis_version || null,
      alert.violated_rules || null, alert.suggested_action || null,
      alert.dismissed || 0, alert.timestamp
    );
    this.recountActiveAlerts(alert.session_id);
    if (evidenceBacked) {
      this.setSessionLastClassification(alert.session_id, alert.classification);
    }
    return true;
  }

  getAlerts(sessionId: string): AlertRow[] {
    return this.db.prepare(
      'SELECT * FROM alerts WHERE session_id = ? ORDER BY timestamp DESC'
    ).all(sessionId) as AlertRow[];
  }

  /**
   * Findings safe to present as verified review evidence. Legacy rows remain
   * available through getAlerts(), but cannot silently regain attention status.
   */
  getEvidenceBackedAlerts(sessionId: string, includeDismissed: boolean = false): AlertRow[] {
    const dismissedClause = includeDismissed ? '' : 'AND dismissed = 0';
    return this.db.prepare(
      `SELECT * FROM alerts
       WHERE session_id = ?
         ${dismissedClause}
         AND ${EVIDENCE_BACKED_ALERT_SQL}
       ORDER BY turn_number ASC, timestamp ASC, id ASC`
    ).all(sessionId) as AlertRow[];
  }

  dismissAlert(alertId: string): void {
    const row = this.db.prepare('SELECT session_id FROM alerts WHERE id = ?').get(alertId) as { session_id: string } | undefined;
    this.db.prepare('UPDATE alerts SET dismissed = 1 WHERE id = ?').run(alertId);
    if (row) this.recountActiveAlerts(row.session_id);
  }

  getUndismissedAlertCount(sessionId: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) as count FROM alerts
       WHERE session_id = ?
         AND dismissed = 0
         AND ${EVIDENCE_BACKED_ALERT_SQL}`
    ).get(sessionId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  // ========================================================================
  // Rules
  // ========================================================================

  upsertRule(rule: RuleRow): void {
    this.db.prepare(
      `INSERT INTO rules (id, name, description, category, detection_method, pattern, source_file, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = ?, description = ?, category = ?, detection_method = ?,
         pattern = ?, source_file = ?, enabled = ?`
    ).run(
      rule.id, rule.name, rule.description || null, rule.category,
      rule.detection_method, rule.pattern || null, rule.source_file || null,
      rule.enabled,
      rule.name, rule.description || null, rule.category,
      rule.detection_method, rule.pattern || null, rule.source_file || null,
      rule.enabled
    );
  }

  getActiveRules(): RuleRow[] {
    return this.db.prepare(
      'SELECT * FROM rules WHERE enabled = 1'
    ).all() as RuleRow[];
  }

  getAllRules(): RuleRow[] {
    return this.db.prepare('SELECT * FROM rules').all() as RuleRow[];
  }

  toggleRule(ruleId: string, enabled: boolean): void {
    this.db.prepare('UPDATE rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, ruleId);
  }

  deleteRule(ruleId: string): void {
    this.db.prepare('DELETE FROM rules WHERE id = ?').run(ruleId);
  }

  deleteAllRules(): void {
    this.db.prepare('DELETE FROM rules').run();
  }

  // ========================================================================
  // Correction Ledger Rules
  // ========================================================================

  upsertCorrectionRule(rule: CorrectionRuleRow): void {
    this.db.prepare(
      `INSERT INTO correction_rules
       (id, scope, text, why, source_session_id, source_transcript, source_turn_index,
        verbatim_correction, trigger_kind, status, answer_text, hit_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         scope = excluded.scope,
         text = excluded.text,
         why = excluded.why,
         source_session_id = excluded.source_session_id,
         source_transcript = excluded.source_transcript,
         source_turn_index = excluded.source_turn_index,
         verbatim_correction = excluded.verbatim_correction,
         trigger_kind = excluded.trigger_kind,
         status = CASE
           WHEN correction_rules.status IN ('active', 'muted') THEN correction_rules.status
           ELSE excluded.status
         END,
         answer_text = excluded.answer_text,
         hit_count = correction_rules.hit_count,
         updated_at = excluded.updated_at`
    ).run(
      rule.id,
      rule.scope,
      rule.text,
      rule.why || null,
      rule.source_session_id,
      rule.source_transcript || null,
      rule.source_turn_index,
      rule.verbatim_correction,
      rule.trigger_kind,
      rule.status,
      rule.answer_text || null,
      rule.hit_count,
      rule.created_at,
      rule.updated_at,
    );
  }

  getCorrectionRules(status?: CorrectionRuleStatus): CorrectionRuleRow[] {
    if (status) {
      return this.db.prepare(
        'SELECT * FROM correction_rules WHERE status = ? ORDER BY updated_at DESC, created_at DESC'
      ).all(status) as CorrectionRuleRow[];
    }
    return this.db.prepare(
      'SELECT * FROM correction_rules ORDER BY status ASC, updated_at DESC, created_at DESC'
    ).all() as CorrectionRuleRow[];
  }

  setCorrectionRuleStatus(id: string, status: CorrectionRuleStatus): void {
    this.db.prepare(
      'UPDATE correction_rules SET status = ?, updated_at = datetime(\'now\') WHERE id = ?'
    ).run(status, id);
  }

  incrementCorrectionRuleHit(id: string): void {
    this.db.prepare(
      'UPDATE correction_rules SET hit_count = hit_count + 1, updated_at = datetime(\'now\') WHERE id = ?'
    ).run(id);
  }

  // ========================================================================
  // Notification Config
  // ========================================================================

  getNotificationConfigs(): NotificationConfigRow[] {
    return this.db.prepare('SELECT * FROM notification_config').all() as NotificationConfigRow[];
  }

  upsertNotificationConfig(config: NotificationConfigRow): void {
    this.db.prepare(
      `INSERT INTO notification_config (classification, notify_enabled, sound_enabled, min_severity)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(classification) DO UPDATE SET
         notify_enabled = ?, sound_enabled = ?, min_severity = ?`
    ).run(
      config.classification, config.notify_enabled, config.sound_enabled, config.min_severity,
      config.notify_enabled, config.sound_enabled, config.min_severity,
    );
  }

  getNotificationConfig(classification: string): NotificationConfigRow | null {
    return (this.db.prepare(
      'SELECT * FROM notification_config WHERE classification = ?'
    ).get(classification) as NotificationConfigRow) || null;
  }

  // ========================================================================
  // Settings
  // ========================================================================

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = ?`
    ).run(key, value, value);
  }

  getSettings(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const result: Record<string, string> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }

  // ========================================================================
  // Reports
  // ========================================================================

  saveReport(sessionId: string, report: SessionReport, handoffPrompt?: string): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO session_reports (session_id, report_json, handoff_prompt, learnings, created_at)
       VALUES (?, ?, ?, ?, datetime('now'))`
    ).run(
      sessionId,
      JSON.stringify(report),
      handoffPrompt || null,
      JSON.stringify(report.learnings || [])
    );
  }

  getReport(sessionId: string): ReportRow | null {
    return (this.db.prepare(
      'SELECT * FROM session_reports WHERE session_id = ?'
    ).get(sessionId) as ReportRow) || null;
  }

  // ========================================================================
  // Session Plans
  // ========================================================================

  getSessionPlans(sessionId: string): SessionPlanRow[] {
    return this.db.prepare(
      'SELECT * FROM session_plans WHERE session_id = ? ORDER BY plan_version ASC'
    ).all(sessionId) as SessionPlanRow[];
  }

  getActiveSessionPlan(sessionId: string): SessionPlanRow | null {
    return (this.db.prepare(
      'SELECT * FROM session_plans WHERE session_id = ? AND is_active = 1 ORDER BY plan_version DESC LIMIT 1'
    ).get(sessionId) as SessionPlanRow) || null;
  }

  saveSessionPlan(plan: Omit<SessionPlanRow, 'id' | 'created_at'>): number {
    // Deactivate previous plans for this session
    this.db.prepare(
      'UPDATE session_plans SET is_active = 0 WHERE session_id = ? AND is_active = 1'
    ).run(plan.session_id);

    const result = this.db.prepare(
      `INSERT INTO session_plans (session_id, plan_text, plan_visual_json, plan_version, extracted_at_turn, trigger, parent_plan_id, relevance_status, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      plan.session_id, plan.plan_text, plan.plan_visual_json || null,
      plan.plan_version, plan.extracted_at_turn || null, plan.trigger || null,
      plan.parent_plan_id || null, plan.relevance_status || null, plan.is_active
    );
    return result.lastInsertRowid as number;
  }

  getSessionPlanById(planId: number): SessionPlanRow | null {
    return (this.db.prepare(
      'SELECT * FROM session_plans WHERE id = ?'
    ).get(planId) as SessionPlanRow) || null;
  }

  updatePlanRelevanceStatus(planId: number, status: string): void {
    this.db.prepare(
      'UPDATE session_plans SET relevance_status = ? WHERE id = ?'
    ).run(status, planId);
  }

  updatePlanVisualJson(planId: number, visualJson: string): void {
    this.db.prepare(
      'UPDATE session_plans SET plan_visual_json = ? WHERE id = ?'
    ).run(visualJson, planId);
  }

  getNextPlanVersion(sessionId: string): number {
    const row = this.db.prepare(
      'SELECT MAX(plan_version) as max_ver FROM session_plans WHERE session_id = ?'
    ).get(sessionId) as { max_ver: number | null } | undefined;
    return (row?.max_ver || 0) + 1;
  }

  // ========================================================================
  // Explainers
  // ========================================================================

  insertExplainer(entry: ExplainerRow): void {
    this.db.prepare(
      `INSERT INTO explainers (session_id, turn_index, category, title, content, depth, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      entry.session_id, entry.turn_index || null, entry.category,
      entry.title, entry.content, entry.depth, entry.timestamp
    );
  }

  getExplainers(sessionId: string): ExplainerRow[] {
    return this.db.prepare(
      'SELECT * FROM explainers WHERE session_id = ? ORDER BY timestamp ASC'
    ).all(sessionId) as ExplainerRow[];
  }

  searchExplainers(query: string): ExplainerRow[] {
    const escaped = query.replace(/[%_]/g, c => `\\${c}`);
    return this.db.prepare(
      `SELECT * FROM explainers WHERE title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' ORDER BY timestamp DESC LIMIT 50`
    ).all(`%${escaped}%`, `%${escaped}%`) as ExplainerRow[];
  }

  rateExplainer(id: number, rating: number): void {
    this.db.prepare(
      'UPDATE explainers SET user_rating = ? WHERE id = ?'
    ).run(rating, id);
  }

  // ========================================================================
  // Turn Explanations
  // ========================================================================

  insertTurnExplanation(entry: TurnExplanationRow): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO turn_explanations (session_id, turn_index, explanation, timestamp)
       VALUES (?, ?, ?, ?)`
    ).run(entry.session_id, entry.turn_index, entry.explanation, entry.timestamp);
  }

  getTurnExplanations(sessionId: string): TurnExplanationRow[] {
    return this.db.prepare(
      'SELECT * FROM turn_explanations WHERE session_id = ? ORDER BY turn_index ASC'
    ).all(sessionId) as TurnExplanationRow[];
  }

  getTurnExplanation(sessionId: string, turnIndex: number): TurnExplanationRow | null {
    return (this.db.prepare(
      'SELECT * FROM turn_explanations WHERE session_id = ? AND turn_index = ?'
    ).get(sessionId, turnIndex) as TurnExplanationRow) || null;
  }

  // ========================================================================
  // Sub-agents
  // ========================================================================

  insertSubAgent(agent: SubAgentRow): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO sub_agents
       (agent_id, session_id, description, status, tools_used, turn_count, jsonl_path, spawned_at, completed_at, parent_turn_index)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      agent.agent_id, agent.session_id, agent.description, agent.status,
      agent.tools_used || null, agent.turn_count, agent.jsonl_path || null,
      agent.spawned_at, agent.completed_at || null, agent.parent_turn_index || null
    );
  }

  private static readonly SUB_AGENT_COLUMNS = new Set([
    'session_id', 'description', 'status', 'tools_used', 'turn_count',
    'jsonl_path', 'spawned_at', 'completed_at', 'parent_turn_index',
  ]);

  updateSubAgent(agentId: string, updates: Partial<SubAgentRow>): void {
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(updates)) {
      if (key !== 'agent_id' && value !== undefined && SingularityDB.SUB_AGENT_COLUMNS.has(key)) {
        fields.push(`${key} = ?`);
        values.push(value);
      }
    }
    if (fields.length === 0) return;
    values.push(agentId);
    this.db.prepare(`UPDATE sub_agents SET ${fields.join(', ')} WHERE agent_id = ?`).run(...values);
  }

  getSubAgents(sessionId: string): SubAgentRow[] {
    return this.db.prepare(
      'SELECT * FROM sub_agents WHERE session_id = ? ORDER BY spawned_at ASC'
    ).all(sessionId) as SubAgentRow[];
  }

  getSubAgent(agentId: string): SubAgentRow | null {
    return (this.db.prepare(
      'SELECT * FROM sub_agents WHERE agent_id = ?'
    ).get(agentId) as SubAgentRow) || null;
  }

  // ========================================================================
  // Task Actions
  // ========================================================================

  insertTaskAction(action: TaskActionRow): void {
    this.db.prepare(
      `INSERT INTO task_actions
       (session_id, task_id, action, subject, status, blocked_by, turn_index, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      action.session_id, action.task_id, action.action,
      action.subject || null, action.status || null,
      action.blocked_by || null, action.turn_index, action.timestamp
    );
  }

  getTaskActions(sessionId: string): TaskActionRow[] {
    return this.db.prepare(
      'SELECT * FROM task_actions WHERE session_id = ? ORDER BY timestamp ASC'
    ).all(sessionId) as TaskActionRow[];
  }

  getTaskGraph(sessionId: string): { tasks: TaskActionRow[]; subAgents: SubAgentRow[] } {
    return {
      tasks: this.getTaskActions(sessionId),
      subAgents: this.getSubAgents(sessionId),
    };
  }

  // ========================================================================
  // Context Checkpoints
  // ========================================================================

  insertCheckpoint(checkpoint: CheckpointRow): void {
    this.db.prepare(
      `INSERT INTO context_checkpoints
       (session_id, checkpoint_type, turn_number, current_phase, current_step,
        completed_phases, recent_events, metrics_json, detector_states, summary, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      checkpoint.session_id, checkpoint.checkpoint_type, checkpoint.turn_number,
      checkpoint.current_phase || null, checkpoint.current_step || null,
      checkpoint.completed_phases || null, checkpoint.recent_events || null,
      checkpoint.metrics_json || null, checkpoint.detector_states || null,
      checkpoint.summary, checkpoint.timestamp
    );
  }

  getLatestCheckpoint(sessionId: string): CheckpointRow | null {
    return (this.db.prepare(
      'SELECT * FROM context_checkpoints WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1'
    ).get(sessionId) as CheckpointRow) || null;
  }

  getCheckpoints(sessionId: string, limit?: number): CheckpointRow[] {
    if (limit) {
      return this.db.prepare(
        'SELECT * FROM context_checkpoints WHERE session_id = ? ORDER BY turn_number DESC LIMIT ?'
      ).all(sessionId, limit) as CheckpointRow[];
    }
    return this.db.prepare(
      'SELECT * FROM context_checkpoints WHERE session_id = ? ORDER BY turn_number ASC'
    ).all(sessionId) as CheckpointRow[];
  }

  getCheckpointsByType(sessionId: string, type: string): CheckpointRow[] {
    return this.db.prepare(
      'SELECT * FROM context_checkpoints WHERE session_id = ? AND checkpoint_type = ? ORDER BY turn_number ASC'
    ).all(sessionId, type) as CheckpointRow[];
  }

  // ========================================================================
  // Interventions
  // ========================================================================

  insertIntervention(intervention: InterventionRow): number {
    const result = this.db.prepare(
      `INSERT INTO interventions
       (session_id, alert_id, prompt_text, timing, delivery, delivery_status, target_tool, target_window_ref, delivered_at, error, effective, classification_before, classification_after, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      intervention.session_id, intervention.alert_id || null,
      intervention.prompt_text, intervention.timing, intervention.delivery,
      intervention.delivery_status || 'queued', intervention.target_tool || null,
      intervention.target_window_ref || null, intervention.delivered_at || null,
      intervention.error || null,
      intervention.effective || 0, intervention.classification_before || null,
      intervention.classification_after || null, intervention.timestamp
    );
    return result.lastInsertRowid as number;
  }

  getInterventions(sessionId: string): InterventionRow[] {
    return this.db.prepare(
      'SELECT * FROM interventions WHERE session_id = ? ORDER BY timestamp DESC'
    ).all(sessionId) as InterventionRow[];
  }

  getIntervention(id: number): InterventionRow | null {
    return (this.db.prepare(
      'SELECT * FROM interventions WHERE id = ?'
    ).get(id) as InterventionRow) || null;
  }

  updateInterventionEffectiveness(id: number, effective: boolean, classificationAfter: string): void {
    this.db.prepare(
      'UPDATE interventions SET effective = ?, classification_after = ? WHERE id = ?'
    ).run(effective ? 1 : 0, classificationAfter, id);
  }

  updateInterventionDelivery(
    id: number,
    status: InterruptionDeliveryStatus,
    fields: { targetTool?: ToolSource; targetWindowRef?: string; error?: string } = {},
  ): void {
    const deliveredAt = ['staged', 'submitted', 'advisory', 'failed', 'cancelled'].includes(status)
      ? new Date().toISOString()
      : null;
    this.db.prepare(
      `UPDATE interventions
       SET delivery_status = ?,
           target_tool = COALESCE(?, target_tool),
           target_window_ref = COALESCE(?, target_window_ref),
           error = ?,
           delivered_at = COALESCE(?, delivered_at)
       WHERE id = ?`
    ).run(status, fields.targetTool || null, fields.targetWindowRef || null, fields.error || null, deliveredAt, id);
  }

  getPendingInterventions(sessionId?: string): InterventionRow[] {
    if (sessionId) {
      return this.db.prepare(
        `SELECT * FROM interventions
         WHERE session_id = ? AND delivery_status IN ('queued', 'needs-approval')
         ORDER BY timestamp ASC`
      ).all(sessionId) as InterventionRow[];
    }
    return this.db.prepare(
      `SELECT * FROM interventions
       WHERE delivery_status IN ('queued', 'needs-approval')
       ORDER BY timestamp ASC`
    ).all() as InterventionRow[];
  }

  upsertToolConnection(row: Partial<ToolConnectionRow> & { source: ToolSource }): void {
    const current = this.getToolConnections().find(conn => conn.source === row.source);
    const installed = row.installed ?? current?.installed ?? 0;
    const dataPathFound = row.data_path_found ?? current?.data_path_found ?? 0;
    const enabled = row.enabled ?? current?.enabled ?? 1;
    const connected = row.connected ?? current?.connected ?? 0;
    const liveSessionCount = row.live_session_count ?? current?.live_session_count ?? 0;
    const lastSeenAt = row.last_seen_at ?? current?.last_seen_at ?? null;
    const lastError = row.last_error ?? current?.last_error ?? null;
    this.db.prepare(
      `INSERT INTO tool_connections
       (source, installed, data_path_found, enabled, connected, live_session_count, last_seen_at, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(source) DO UPDATE SET
         installed = ?, data_path_found = ?, enabled = ?, connected = ?,
         live_session_count = ?, last_seen_at = ?, last_error = ?, updated_at = datetime('now')`
    ).run(
      row.source, installed, dataPathFound, enabled, connected, liveSessionCount, lastSeenAt, lastError,
      installed, dataPathFound, enabled, connected, liveSessionCount, lastSeenAt, lastError,
    );
  }

  getToolConnections(): ToolConnectionRow[] {
    return this.db.prepare('SELECT * FROM tool_connections ORDER BY source ASC').all() as ToolConnectionRow[];
  }

  // ========================================================================
  // Session Patterns
  // ========================================================================

  insertSessionPattern(pattern: SessionPatternRow): number {
    const result = this.db.prepare(
      `INSERT INTO session_patterns
       (pattern_type, description, frequency, sessions_observed, suggestion, applied, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
    ).run(
      pattern.pattern_type, pattern.description, pattern.frequency,
      pattern.sessions_observed, pattern.suggestion || null, pattern.applied || 0
    );
    return result.lastInsertRowid as number;
  }

  getSessionPatterns(): SessionPatternRow[] {
    return this.db.prepare(
      'SELECT * FROM session_patterns ORDER BY frequency DESC'
    ).all() as SessionPatternRow[];
  }

  applyPattern(id: number): void {
    this.db.prepare(
      "UPDATE session_patterns SET applied = 1, updated_at = datetime('now') WHERE id = ?"
    ).run(id);
  }

  // ========================================================================
  // Alert Tuning
  // ========================================================================

  getAlertTuning(): AlertTuningRow[] {
    return this.db.prepare(
      'SELECT * FROM alert_tuning ORDER BY classification'
    ).all() as AlertTuningRow[];
  }

  getAlertTuningForClassification(classification: string): AlertTuningRow | null {
    return (this.db.prepare(
      'SELECT * FROM alert_tuning WHERE classification = ?'
    ).get(classification) as AlertTuningRow) || null;
  }

  incrementAlertDismiss(classification: string): void {
    this.db.prepare(
      `INSERT INTO alert_tuning (classification, dismiss_count, total_count, sensitivity_offset, suppressed, updated_at)
       VALUES (?, 1, 0, 0, 0, datetime('now'))
       ON CONFLICT(classification) DO UPDATE SET dismiss_count = dismiss_count + 1, updated_at = datetime('now')`
    ).run(classification);
  }

  incrementAlertTotal(classification: string): void {
    this.db.prepare(
      `INSERT INTO alert_tuning (classification, dismiss_count, total_count, sensitivity_offset, suppressed, updated_at)
       VALUES (?, 0, 1, 0, 0, datetime('now'))
       ON CONFLICT(classification) DO UPDATE SET total_count = total_count + 1, updated_at = datetime('now')`
    ).run(classification);
  }

  updateSensitivityOffset(classification: string, offset: number): void {
    this.db.prepare(
      `INSERT INTO alert_tuning (classification, dismiss_count, total_count, sensitivity_offset, suppressed, updated_at)
       VALUES (?, 0, 0, ?, 0, datetime('now'))
       ON CONFLICT(classification) DO UPDATE SET sensitivity_offset = ?, updated_at = datetime('now')`
    ).run(classification, offset, offset);
  }

  // ========================================================================
  // Session Indices (RAG)
  // ========================================================================

  getSessionIndex(sessionId: string): SessionIndexRow | null {
    return (this.db.prepare(
      'SELECT * FROM session_indices WHERE session_id = ?'
    ).get(sessionId) as SessionIndexRow) || null;
  }

  saveSessionIndex(sessionId: string, indexJson: string, lastProcessedTurn: number): void {
    this.db.prepare(
      `INSERT INTO session_indices (session_id, index_json, last_processed_turn, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(session_id) DO UPDATE SET
         index_json = ?, last_processed_turn = ?, updated_at = datetime('now')`
    ).run(sessionId, indexJson, lastProcessedTurn, indexJson, lastProcessedTurn);
  }

  // ========================================================================
  // Rule Evaluations
  // ========================================================================

  insertRuleEvaluation(evaluation: RuleEvaluationRow): number {
    const result = this.db.prepare(
      `INSERT INTO rule_evaluations
       (session_id, rule_id, turn_range, verdict, classification, confidence, reason, context_summary, user_feedback, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      evaluation.session_id, evaluation.rule_id, evaluation.turn_range,
      evaluation.verdict, evaluation.classification || null,
      evaluation.confidence, evaluation.reason,
      evaluation.context_summary || null, evaluation.user_feedback || null,
      evaluation.timestamp
    );
    return result.lastInsertRowid as number;
  }

  getRuleEvaluations(sessionId: string): RuleEvaluationRow[] {
    return this.db.prepare(
      'SELECT * FROM rule_evaluations WHERE session_id = ? ORDER BY timestamp DESC'
    ).all(sessionId) as RuleEvaluationRow[];
  }

  getRecentRuleEvaluations(sessionId: string, limit: number): RuleEvaluationRow[] {
    return this.db.prepare(
      'SELECT * FROM rule_evaluations WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?'
    ).all(sessionId, limit) as RuleEvaluationRow[];
  }

  updateRuleEvaluationFeedback(evaluationId: number, feedback: string): void {
    this.db.prepare(
      'UPDATE rule_evaluations SET user_feedback = ? WHERE id = ?'
    ).run(feedback, evaluationId);
  }

  getRuleEvaluationsByRule(ruleId: string): RuleEvaluationRow[] {
    return this.db.prepare(
      'SELECT * FROM rule_evaluations WHERE rule_id = ? ORDER BY timestamp DESC'
    ).all(ruleId) as RuleEvaluationRow[];
  }

  getRuleFalsePositiveRate(ruleId: string): { total: number; falsePositives: number; rate: number } {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        COALESCE(SUM(CASE WHEN user_feedback = 'false_positive' THEN 1 ELSE 0 END), 0) as falsePositives
      FROM rule_evaluations WHERE rule_id = ? AND verdict = 'violation'
    `).get(ruleId) as { total: number; falsePositives: number };
    return {
      total: row.total,
      falsePositives: row.falsePositives,
      rate: row.total > 0 ? Math.round((row.falsePositives / row.total) * 100) : 0,
    };
  }

  getDistinctEvaluatedRuleIds(): Array<{ rule_id: string; rule_name: string }> {
    return this.db.prepare(`
      SELECT DISTINCT rule_id, MAX(reason) as rule_name
      FROM rule_evaluations WHERE verdict = 'violation'
      GROUP BY rule_id
    `).all() as Array<{ rule_id: string; rule_name: string }>;
  }

  getRuleConfirmedCount(ruleId: string): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) as count FROM rule_evaluations
      WHERE rule_id = ? AND verdict = 'violation' AND user_feedback = 'correct'
    `).get(ruleId) as { count: number };
    return row.count;
  }

  // ========================================================================
  // Insights / Aggregates
  // ========================================================================

  getSessionStats(): {
    totalSessions: number;
    totalTurns: number;
    avgDuration: number;
    avgPlanCompletion: number;
    avgCodexAdherence: number;
  } {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) as totalSessions,
        COALESCE(SUM(turn_count), 0) as totalTurns,
        COALESCE(AVG(CASE WHEN ended_at IS NOT NULL
          THEN (julianday(ended_at) - julianday(started_at)) * 86400
          ELSE NULL END), 0) as avgDuration,
        COALESCE(AVG(plan_completion_pct), 0) as avgPlanCompletion,
        COALESCE(AVG(codex_adherence_pct), 0) as avgCodexAdherence
      FROM sessions
    `).get() as Record<string, number>;
    return {
      totalSessions: row.totalSessions,
      totalTurns: row.totalTurns,
      avgDuration: Math.round(row.avgDuration),
      avgPlanCompletion: Math.round(row.avgPlanCompletion * 10) / 10,
      avgCodexAdherence: Math.round(row.avgCodexAdherence * 10) / 10,
    };
  }

  getMostViolatedRules(limit: number = 10): Array<{ rule: string; count: number }> {
    // Parse violated_rules JSON arrays and count occurrences
    const alerts = this.db.prepare(
      "SELECT violated_rules FROM alerts WHERE violated_rules IS NOT NULL AND violated_rules != ''"
    ).all() as Array<{ violated_rules: string }>;

    const counts = new Map<string, number>();
    for (const alert of alerts) {
      try {
        const rules = JSON.parse(alert.violated_rules);
        if (Array.isArray(rules)) {
          for (const rule of rules) {
            counts.set(rule, (counts.get(rule) || 0) + 1);
          }
        }
      } catch { /* skip malformed */ }
    }

    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([rule, count]) => ({ rule, count }));
  }

  getInterventionEffectiveness(): { total: number; effective: number; rate: number } {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        COALESCE(SUM(CASE WHEN effective = 1 THEN 1 ELSE 0 END), 0) as effective
      FROM interventions
    `).get() as { total: number; effective: number };
    return {
      total: row.total,
      effective: row.effective,
      rate: row.total > 0 ? Math.round((row.effective / row.total) * 100) : 0,
    };
  }

  runPatternAnalysis(sessionId: string): SessionPatternRow[] {
    const session = this.getSession(sessionId);
    if (!session) return [];

    const alerts = this.getAlerts(sessionId);
    const patterns: SessionPatternRow[] = [];
    const now = new Date().toISOString();

    // Detect debug loop frequency
    const debugLoops = alerts.filter(a => a.classification === 'DEBUG_LOOP');
    if (debugLoops.length >= 2) {
      patterns.push({
        pattern_type: 'debug_loop_frequency',
        description: `${debugLoops.length} debug loops detected in session`,
        frequency: debugLoops.length,
        sessions_observed: 1,
        suggestion: 'Consider adding test-first approach or breakpoint strategy',
        applied: 0,
        created_at: now,
        updated_at: now,
      });
    }

    // Detect rule violation frequency
    const ruleViolations = alerts.filter(a => a.classification === 'RULE_BREAK');
    if (ruleViolations.length >= 2) {
      patterns.push({
        pattern_type: 'rule_violation_frequency',
        description: `${ruleViolations.length} rule violations in session`,
        frequency: ruleViolations.length,
        sessions_observed: 1,
        suggestion: 'Review and reinforce violated rules in startup context',
        applied: 0,
        created_at: now,
        updated_at: now,
      });
    }

    // Detect focus drop (high turn count relative to plan completion)
    if (session.turn_count > 20 && session.plan_completion_pct < 30) {
      patterns.push({
        pattern_type: 'focus_drop',
        description: `${session.turn_count} turns but only ${session.plan_completion_pct}% plan completion`,
        frequency: 1,
        sessions_observed: 1,
        suggestion: 'Re-anchor to plan more frequently',
        applied: 0,
        created_at: now,
        updated_at: now,
      });
    }

    return patterns;
  }

  // ========================================================================
  // License
  // ========================================================================

  getLicense(): { key: string; tier: string; status: string; activated_at: string; last_validated_at: string; machine_id: string } | null {
    const row = this.db.prepare('SELECT * FROM licenses LIMIT 1').get() as {
      key: string; tier: string; status: string; activated_at: string; last_validated_at: string; machine_id: string;
    } | undefined;
    return row || null;
  }

  saveLicense(license: { key: string; tier: string; status: string; activated_at: string; last_validated_at: string; machine_id: string }): void {
    // Remove any existing license first (single-license model)
    this.db.prepare('DELETE FROM licenses').run();
    this.db.prepare(
      `INSERT INTO licenses (key, tier, status, activated_at, last_validated_at, machine_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(license.key, license.tier, license.status, license.activated_at, license.last_validated_at, license.machine_id);
  }

  removeLicense(): void {
    this.db.prepare('DELETE FROM licenses').run();
  }

  // ========================================================================
  // Command Decisions (Safety Gate)
  // ========================================================================

  saveCommandDecision(decision: Omit<CommandDecisionRow, 'id'>): void {
    this.db.prepare(
      `INSERT INTO command_decisions (command, tier, decision, confidence, reason, project_path, session_id, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      decision.command, decision.tier, decision.decision, decision.confidence ?? null,
      decision.reason, decision.project_path ?? null, decision.session_id ?? null,
      decision.timestamp
    );
  }

  getCommandDecisions(sessionId: string): CommandDecisionRow[] {
    return this.db.prepare(
      'SELECT * FROM command_decisions WHERE session_id = ? ORDER BY timestamp DESC'
    ).all(sessionId) as CommandDecisionRow[];
  }

  getRecentCommandDecisions(limit: number = 50): CommandDecisionRow[] {
    return this.db.prepare(
      'SELECT * FROM command_decisions ORDER BY timestamp DESC LIMIT ?'
    ).all(limit) as CommandDecisionRow[];
  }

  // ========================================================================
  // Lifecycle
  // ========================================================================

  close(): void {
    this.db.close();
  }
}
