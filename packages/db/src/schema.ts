/**
 * SQLite schema definition and migration logic
 */

/**
 * Additive canonical lineage store. These tables intentionally sit beside the
 * legacy sessions/turns model until provider backfills and UI reads have been
 * validated. Every statement is idempotent so opening an existing database is
 * also the migration path.
 */
export const CANONICAL_LINEAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  root_thread_id TEXT,
  primary_session_id TEXT,
  workspace TEXT,
  title TEXT,
  goal TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TEXT,
  last_event_at TEXT,
  ended_at TEXT,
  thread_count INTEGER NOT NULL DEFAULT 0,
  agent_count INTEGER NOT NULL DEFAULT 0,
  event_count INTEGER NOT NULL DEFAULT 0,
  context_segment_count INTEGER NOT NULL DEFAULT 0,
  current_plan_json TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_thread_id TEXT NOT NULL,
  parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  relation TEXT NOT NULL DEFAULT 'root',
  source_ref TEXT,
  workspace TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  agent_external_id TEXT,
  agent_name TEXT,
  agent_role TEXT,
  agent_path TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TEXT,
  last_event_at TEXT,
  ended_at TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider, external_thread_id)
);

CREATE TABLE IF NOT EXISTS context_segments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  cause TEXT NOT NULL,
  summary TEXT,
  start_source_event_id TEXT,
  end_source_event_id TEXT,
  started_at TEXT,
  ended_at TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(thread_id, ordinal)
);

CREATE TABLE IF NOT EXISTS agent_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_agent_id TEXT NOT NULL,
  parent_execution_id TEXT REFERENCES agent_executions(id) ON DELETE SET NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  role TEXT,
  agent_path TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  spawn_source_event_id TEXT,
  spawned_at TEXT,
  completed_at TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(thread_id, external_agent_id)
);

CREATE TABLE IF NOT EXISTS thread_events (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent_execution_id TEXT REFERENCES agent_executions(id) ON DELETE SET NULL,
  context_segment_id TEXT REFERENCES context_segments(id) ON DELETE SET NULL,
  source_ref TEXT NOT NULL,
  source_offset INTEGER NOT NULL,
  source_event_id TEXT,
  event_type TEXT NOT NULL,
  role TEXT,
  content_text TEXT,
  structured_payload TEXT,
  timestamp TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(thread_id, source_ref, source_offset)
);

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_workspace ON runs(workspace);
CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_primary_session
  ON runs(primary_session_id)
  WHERE primary_session_id IS NOT NULL AND trim(primary_session_id) != '';
CREATE INDEX IF NOT EXISTS idx_threads_run ON threads(run_id, depth, started_at);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_threads_workspace ON threads(workspace);
CREATE INDEX IF NOT EXISTS idx_context_segments_thread ON context_segments(thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_agent_executions_run ON agent_executions(run_id, depth, spawned_at);
CREATE INDEX IF NOT EXISTS idx_agent_executions_thread ON agent_executions(thread_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_parent ON agent_executions(parent_execution_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread_offset ON thread_events(thread_id, source_offset);
CREATE INDEX IF NOT EXISTS idx_thread_events_agent ON thread_events(agent_execution_id);
CREATE INDEX IF NOT EXISTS idx_thread_events_segment ON thread_events(context_segment_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_events_source_id
  ON thread_events(thread_id, source_event_id)
  WHERE source_event_id IS NOT NULL AND trim(source_event_id) != '';
`;

export const SCHEMA_SQL = `
-- Session tracking
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL,
  title TEXT,
  intent TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  supervised INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER DEFAULT 0,
  plan_completion_pct REAL DEFAULT 0,
  codex_adherence_pct REAL DEFAULT 100,
  session_type TEXT NOT NULL DEFAULT 'chat',
  ide_source TEXT NOT NULL DEFAULT 'claude-code',
  tool_external_id TEXT,
  last_classification TEXT,
  active_alert_count INTEGER NOT NULL DEFAULT 0,
  live INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT,
  last_turn_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Individual turns within a session
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  content_text TEXT,
  tools_used TEXT,
  thinking_logs TEXT,
  files_changed TEXT,
  commands_run TEXT,
  classification TEXT,
  timestamp TEXT NOT NULL,
  UNIQUE(session_id, turn_index)
);

${CANONICAL_LINEAGE_SCHEMA_SQL}

-- Verbatim user asks worth preserving as standing context.
CREATE TABLE IF NOT EXISTS pinned_asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  verbatim_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, turn_index)
);

-- Durable correction-ledger rules harvested from user corrections.
-- These are proposed by default and require explicit activation before live enforcement.
CREATE TABLE IF NOT EXISTS correction_rules (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  text TEXT NOT NULL,
  why TEXT,
  source_session_id TEXT NOT NULL,
  source_transcript TEXT,
  source_turn_index INTEGER NOT NULL,
  verbatim_correction TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  answer_text TEXT,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- File cursor positions for extractor
CREATE TABLE IF NOT EXISTS cursors (
  session_file TEXT PRIMARY KEY,
  line_number INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- Alerts raised by supervisor
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_number INTEGER NOT NULL,
  classification TEXT NOT NULL,
  confidence REAL NOT NULL,
  reason TEXT NOT NULL,
  severity TEXT NOT NULL,
  detector_id TEXT,
  source TEXT NOT NULL DEFAULT 'legacy',
  label TEXT,
  evidence TEXT,
  evidence_turns TEXT,
  episode_key TEXT,
  analysis_version TEXT,
  violated_rules TEXT,
  suggested_action TEXT,
  dismissed INTEGER DEFAULT 0,
  timestamp TEXT NOT NULL
);

-- User-configured rules
CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL,
  detection_method TEXT NOT NULL,
  pattern TEXT,
  source_file TEXT,
  enabled INTEGER DEFAULT 1
);

-- App settings (key-value)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Session reports (post-session analysis)
CREATE TABLE IF NOT EXISTS session_reports (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id),
  report_json TEXT NOT NULL,
  handoff_prompt TEXT,
  learnings TEXT,
  created_at TEXT NOT NULL
);

-- Explainer entries (learning tab content)
CREATE TABLE IF NOT EXISTS explainers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  depth TEXT NOT NULL DEFAULT 'mid',
  user_rating INTEGER,
  timestamp TEXT NOT NULL
);

-- Sub-agent tracking (Task tool delegations)
CREATE TABLE IF NOT EXISTS sub_agents (
  agent_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  tools_used TEXT,
  turn_count INTEGER DEFAULT 0,
  jsonl_path TEXT,
  spawned_at TEXT NOT NULL,
  completed_at TEXT,
  parent_turn_index INTEGER
);

-- Task actions (TaskCreate/Update from parent session)
CREATE TABLE IF NOT EXISTS task_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  task_id TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  status TEXT,
  blocked_by TEXT,
  turn_index INTEGER NOT NULL,
  timestamp TEXT NOT NULL
);

-- Context checkpoints (snapshots at key moments)
CREATE TABLE IF NOT EXISTS context_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  checkpoint_type TEXT NOT NULL,
  turn_number INTEGER NOT NULL,
  current_phase TEXT,
  current_step INTEGER,
  completed_phases TEXT,
  recent_events TEXT,
  metrics_json TEXT,
  detector_states TEXT,
  summary TEXT NOT NULL,
  timestamp TEXT NOT NULL
);

-- Interventions (user corrections sent to Claude)
CREATE TABLE IF NOT EXISTS interventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  alert_id TEXT,
  prompt_text TEXT NOT NULL,
  timing TEXT NOT NULL DEFAULT 'immediate',
  delivery TEXT NOT NULL DEFAULT 'type_only',
  delivery_status TEXT NOT NULL DEFAULT 'queued',
  target_tool TEXT,
  target_window_ref TEXT,
  delivered_at TEXT,
  error TEXT,
  effective INTEGER DEFAULT 0,
  classification_before TEXT,
  classification_after TEXT,
  timestamp TEXT NOT NULL
);

-- Tool detection and connection state
CREATE TABLE IF NOT EXISTS tool_connections (
  source TEXT PRIMARY KEY,
  installed INTEGER NOT NULL DEFAULT 0,
  data_path_found INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  connected INTEGER NOT NULL DEFAULT 0,
  live_session_count INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Session patterns (cross-session learning)
CREATE TABLE IF NOT EXISTS session_patterns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern_type TEXT NOT NULL,
  description TEXT NOT NULL,
  frequency INTEGER NOT NULL DEFAULT 1,
  sessions_observed INTEGER NOT NULL DEFAULT 1,
  suggestion TEXT,
  applied INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Alert tuning (per-classification sensitivity)
CREATE TABLE IF NOT EXISTS alert_tuning (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  classification TEXT NOT NULL UNIQUE,
  dismiss_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 0,
  sensitivity_offset REAL NOT NULL DEFAULT 0,
  suppressed INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Notification preferences per classification type
CREATE TABLE IF NOT EXISTS notification_config (
  classification TEXT PRIMARY KEY,
  notify_enabled INTEGER NOT NULL DEFAULT 1,
  sound_enabled INTEGER NOT NULL DEFAULT 1,
  min_severity TEXT NOT NULL DEFAULT 'medium'
);

-- Per-turn LLM-generated explanations (the "why" for each turn)
CREATE TABLE IF NOT EXISTS turn_explanations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER NOT NULL,
  explanation TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  UNIQUE(session_id, turn_index)
);

-- Session plans (plan history / evolution tracking)
CREATE TABLE IF NOT EXISTS session_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  plan_text TEXT NOT NULL,
  plan_visual_json TEXT,
  plan_version INTEGER NOT NULL DEFAULT 1,
  extracted_at_turn INTEGER,
  trigger TEXT,
  parent_plan_id INTEGER REFERENCES session_plans(id),
  relevance_status TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Session RAG indices (hierarchical session tree)
CREATE TABLE IF NOT EXISTS session_indices (
  session_id TEXT PRIMARY KEY,
  index_json TEXT NOT NULL,
  last_processed_turn INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Rule evaluation results (LLM-first evaluation)
CREATE TABLE IF NOT EXISTS rule_evaluations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  turn_range TEXT NOT NULL,
  verdict TEXT NOT NULL,
  classification TEXT,
  confidence REAL NOT NULL,
  reason TEXT NOT NULL,
  context_summary TEXT,
  user_feedback TEXT,
  timestamp TEXT NOT NULL
);

-- License key storage (offline-first validation)
CREATE TABLE IF NOT EXISTS licenses (
  key TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'pro',
  status TEXT NOT NULL DEFAULT 'valid',
  activated_at TEXT NOT NULL,
  last_validated_at TEXT NOT NULL,
  machine_id TEXT NOT NULL
);

-- Command safety gate decisions (audit log)
CREATE TABLE IF NOT EXISTS command_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command TEXT NOT NULL,
  tier INTEGER NOT NULL,
  decision TEXT NOT NULL,
  confidence REAL,
  reason TEXT NOT NULL,
  project_path TEXT,
  session_id TEXT,
  timestamp TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Indexes for common queries
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_pinned_asks_session ON pinned_asks(session_id);
CREATE INDEX IF NOT EXISTS idx_pinned_asks_kind ON pinned_asks(kind);
CREATE INDEX IF NOT EXISTS idx_correction_rules_status ON correction_rules(status);
CREATE INDEX IF NOT EXISTS idx_correction_rules_trigger ON correction_rules(trigger_kind);
CREATE INDEX IF NOT EXISTS idx_correction_rules_source ON correction_rules(source_session_id, source_turn_index);
CREATE INDEX IF NOT EXISTS idx_alerts_session ON alerts(session_id);
CREATE INDEX IF NOT EXISTS idx_explainers_session ON explainers(session_id);
CREATE INDEX IF NOT EXISTS idx_sub_agents_session ON sub_agents(session_id);
CREATE INDEX IF NOT EXISTS idx_task_actions_session ON task_actions(session_id);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON context_checkpoints(session_id);
CREATE INDEX IF NOT EXISTS idx_checkpoints_type ON context_checkpoints(session_id, checkpoint_type);
CREATE INDEX IF NOT EXISTS idx_interventions_session ON interventions(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_ide_source ON sessions(ide_source);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity_at);
-- idx_interventions_delivery_status is created in runMigrations() AFTER the
-- delivery_status column is added, so a pre-existing DB (interventions table without
-- that column) does not crash on CREATE INDEX during SCHEMA_SQL.
CREATE INDEX IF NOT EXISTS idx_alert_tuning_classification ON alert_tuning(classification);
CREATE INDEX IF NOT EXISTS idx_turn_explanations_session ON turn_explanations(session_id);
CREATE INDEX IF NOT EXISTS idx_session_plans_session ON session_plans(session_id);
CREATE INDEX IF NOT EXISTS idx_rule_evaluations_session ON rule_evaluations(session_id);
CREATE INDEX IF NOT EXISTS idx_rule_evaluations_rule ON rule_evaluations(rule_id);
CREATE INDEX IF NOT EXISTS idx_command_decisions_session ON command_decisions(session_id);
CREATE INDEX IF NOT EXISTS idx_command_decisions_decision ON command_decisions(decision);
`;

/**
 * Apply schema to a database instance.
 * Uses better-sqlite3's exec method to run all DDL statements.
 */
export function applySchema(db: { run: (sql: string) => void; prepare: (sql: string) => unknown }): void {
  // better-sqlite3 uses exec for multi-statement SQL
  (db as unknown as { exec: (sql: string) => void }).exec(SCHEMA_SQL);
}
