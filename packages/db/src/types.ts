/**
 * Database row types - mirrors SQLite schema
 */

import type { InterruptionDeliveryStatus, ToolSource } from '@singularity/core';
import type { PinnedAskKind } from '@singularity/core';

export interface SessionRow {
  id: string;
  project_path: string;
  title?: string;
  intent?: string;
  started_at: string;
  ended_at?: string;
  status: 'active' | 'idle' | 'completed' | 'abandoned';
  supervised: number;
  session_type: 'chat' | 'agent' | 'sub_agent';
  ide_source: ToolSource;
  tool_external_id?: string;
  last_classification?: string;
  active_alert_count: number;
  live: number;
  turn_count: number;
  plan_completion_pct: number;
  codex_adherence_pct: number;
  codex_processed: number;
  last_activity_at?: string;
  last_turn_at?: string;
  created_at: string;
}

export interface TurnRow {
  id?: number;
  session_id: string;
  turn_index: number;
  role: 'user' | 'assistant';
  content_text?: string;
  tools_used?: string;    // JSON array
  thinking_logs?: string; // JSON array
  files_changed?: string; // JSON array
  commands_run?: string;  // JSON array
  classification?: string;
  timestamp: string;
}

// ============================================================================
// Canonical run / thread / agent lineage shadow model
// ============================================================================

export type RunStatus = 'active' | 'completed' | 'failed' | 'abandoned';
export type ThreadStatus = 'active' | 'idle' | 'completed' | 'failed' | 'abandoned';
export type ThreadRelation = 'root' | 'subagent' | 'fork' | 'resume' | 'handoff' | 'unknown';
export type ContextSegmentCause = 'initial' | 'compaction' | 'clear' | 'resume' | 'fork' | 'unknown';
export type AgentExecutionStatus = 'running' | 'idle' | 'completed' | 'failed' | 'cancelled';
export type ThreadEventRole = 'user' | 'assistant' | 'system' | 'tool';

export interface RunRow {
  id: string;
  root_thread_id?: string;
  primary_session_id?: string;
  workspace?: string;
  title?: string;
  goal?: string;
  status: RunStatus;
  started_at?: string;
  last_event_at?: string;
  ended_at?: string;
  thread_count: number;
  agent_count: number;
  event_count: number;
  context_segment_count: number;
  current_plan_json?: string;
  metadata_json?: string;
  created_at: string;
  updated_at: string;
}

export interface RunInput {
  id: string;
  root_thread_id?: string;
  primary_session_id?: string;
  workspace?: string;
  title?: string;
  goal?: string;
  status?: RunStatus;
  started_at?: string;
  last_event_at?: string;
  ended_at?: string;
  current_plan_json?: string | null;
  metadata_json?: string;
}

export interface ThreadRow {
  id: string;
  run_id: string;
  provider: ToolSource;
  external_thread_id: string;
  parent_thread_id?: string;
  relation: ThreadRelation;
  source_ref?: string;
  workspace?: string;
  depth: number;
  agent_external_id?: string;
  agent_name?: string;
  agent_role?: string;
  agent_path?: string;
  status: ThreadStatus;
  started_at?: string;
  last_event_at?: string;
  ended_at?: string;
  metadata_json?: string;
  created_at: string;
  updated_at: string;
}

export interface ThreadInput {
  id: string;
  run_id: string;
  provider: ToolSource;
  external_thread_id: string;
  parent_thread_id?: string;
  relation?: ThreadRelation;
  source_ref?: string;
  workspace?: string;
  depth?: number;
  agent_external_id?: string;
  agent_name?: string;
  agent_role?: string;
  agent_path?: string;
  status?: ThreadStatus;
  started_at?: string;
  last_event_at?: string;
  ended_at?: string;
  metadata_json?: string;
}

export interface ContextSegmentRow {
  id: string;
  thread_id: string;
  ordinal: number;
  cause: ContextSegmentCause;
  summary?: string;
  start_source_event_id?: string;
  end_source_event_id?: string;
  started_at?: string;
  ended_at?: string;
  metadata_json?: string;
  created_at: string;
  updated_at: string;
}

export interface ContextSegmentInput {
  id: string;
  thread_id: string;
  ordinal: number;
  cause: ContextSegmentCause;
  summary?: string;
  start_source_event_id?: string;
  end_source_event_id?: string;
  started_at?: string;
  ended_at?: string;
  metadata_json?: string;
}

export interface AgentExecutionRow {
  id: string;
  run_id: string;
  thread_id: string;
  provider: ToolSource;
  external_agent_id: string;
  parent_execution_id?: string;
  depth: number;
  name?: string;
  role?: string;
  agent_path?: string;
  status: AgentExecutionStatus;
  spawn_source_event_id?: string;
  spawned_at?: string;
  completed_at?: string;
  metadata_json?: string;
  created_at: string;
  updated_at: string;
}

export interface AgentExecutionInput {
  id: string;
  run_id: string;
  thread_id: string;
  provider: ToolSource;
  external_agent_id: string;
  parent_execution_id?: string;
  depth?: number;
  name?: string;
  role?: string;
  agent_path?: string;
  status?: AgentExecutionStatus;
  spawn_source_event_id?: string;
  spawned_at?: string;
  completed_at?: string;
  metadata_json?: string;
}

export interface ThreadEventRow {
  id: string;
  thread_id: string;
  agent_execution_id?: string;
  context_segment_id?: string;
  source_ref: string;
  source_offset: number;
  source_event_id?: string;
  event_type: string;
  role?: ThreadEventRole;
  content_text?: string;
  structured_payload?: string;
  timestamp: string;
  created_at: string;
  updated_at: string;
}

export interface ThreadEventInput {
  id: string;
  thread_id: string;
  agent_execution_id?: string;
  context_segment_id?: string;
  source_ref: string;
  source_offset: number;
  source_event_id?: string;
  event_type: string;
  role?: ThreadEventRole;
  content_text?: string;
  structured_payload?: string;
  timestamp: string;
}

export interface ThreadEventCountRow {
  thread_id: string;
  event_count: number;
}

export interface ThreadEventUpsertResult {
  event: ThreadEventRow;
  inserted: boolean;
}

export interface RunSummaryRow extends RunRow {
  root_provider?: ToolSource;
  root_external_thread_id?: string;
}

/** Structural lineage graph. Event payloads stay paged through getThreadEvents. */
export interface RunGraph {
  run: RunRow;
  threads: ThreadRow[];
  context_segments: ContextSegmentRow[];
  agent_executions: AgentExecutionRow[];
  event_counts: ThreadEventCountRow[];
}

export interface PinnedAskRow {
  id?: number;
  session_id: string;
  turn_index: number;
  kind: PinnedAskKind;
  verbatim_text: string;
  created_at: string;
}

export interface CursorRow {
  session_file: string;
  line_number: number;
  updated_at: string;
}

export interface AlertRow {
  id: string;
  session_id: string;
  turn_number: number;
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  /** Stable detector code (for example W2/S6/R4), when known. */
  detector_id?: string;
  /** Finding provenance. Rows created before provenance existed are `legacy`. */
  source?: string;
  /** Human-facing finding label, separate from the machine classification. */
  label?: string;
  /** Verified evidence excerpt. Required for an alert to drive attention. */
  evidence?: string;
  /** JSON array of source turn indexes referenced by the evidence. */
  evidence_turns?: string;
  /** Stable detector episode/fingerprint key for grouping repeat findings. */
  episode_key?: string;
  /** Analysis/prompt pipeline version which produced the finding. */
  analysis_version?: string;
  violated_rules?: string; // JSON array
  suggested_action?: string;
  dismissed: number;
  timestamp: string;
}

/** Output-safe command facts projected without materializing command output. */
export interface CommandEvidenceRow {
  turn_index: number;
  command_index: number;
  command: string;
  exit_code?: number;
  has_output: number;
}

/** Compact file-change facts projected without materializing diffs/content. */
export interface FileEvidenceRow {
  turn_index: number;
  file_index: number;
  file_path: string;
  action?: string;
  lines_added?: number;
  lines_removed?: number;
}

export interface RuleRow {
  id: string;
  name: string;
  description?: string;
  category: string;
  detection_method: string;
  pattern?: string;
  source_file?: string;
  enabled: number;
}

export type CorrectionRuleStatus = 'proposed' | 'active' | 'muted';
export type CorrectionRuleScope = 'workspace' | 'session';
export type CorrectionRuleTriggerKind = 'phrase' | 'question' | 'action-class';

export interface CorrectionRuleRow {
  id: string;
  scope: CorrectionRuleScope;
  text: string;
  why?: string;
  source_session_id: string;
  source_transcript?: string;
  source_turn_index: number;
  verbatim_correction: string;
  trigger_kind: CorrectionRuleTriggerKind;
  status: CorrectionRuleStatus;
  answer_text?: string;
  hit_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReportRow {
  session_id: string;
  report_json: string;
  handoff_prompt?: string;
  learnings?: string;
  created_at: string;
}

export interface ExplainerRow {
  id?: number;
  session_id: string;
  turn_index?: number;
  category: 'architecture' | 'code_approach' | 'command' | 'resource';
  title: string;
  content: string;
  depth: 'junior' | 'mid' | 'senior';
  user_rating?: number; // 1 = useful, -1 = not useful, null = no feedback
  timestamp: string;
}

export interface TurnExplanationRow {
  id?: number;
  session_id: string;
  turn_index: number;
  explanation: string;
  timestamp: string;
}

export interface SubAgentRow {
  agent_id: string;
  session_id: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  tools_used?: string;  // JSON array
  turn_count: number;
  jsonl_path?: string;
  spawned_at: string;
  completed_at?: string;
  parent_turn_index?: number;
}

export interface TaskActionRow {
  id?: number;
  session_id: string;
  task_id: string;
  action: 'create' | 'update' | 'complete';
  subject?: string;
  status?: string;
  blocked_by?: string; // JSON array
  turn_index: number;
  timestamp: string;
}

export interface CheckpointRow {
  id?: number;
  session_id: string;
  checkpoint_type: string;
  turn_number: number;
  current_phase?: string;
  current_step?: number;
  completed_phases?: string; // JSON array
  recent_events?: string;    // JSON array
  metrics_json?: string;     // JSON
  detector_states?: string;  // JSON
  summary: string;
  timestamp: string;
}

export interface InterventionRow {
  id?: number;
  session_id: string;
  alert_id?: string;
  prompt_text: string;
  timing: 'immediate' | 'after_next_turn';
  delivery: 'type_only' | 'type_and_submit';
  delivery_status?: InterruptionDeliveryStatus;
  target_tool?: ToolSource;
  target_window_ref?: string;
  delivered_at?: string;
  error?: string;
  effective?: number; // 0 or 1
  classification_before?: string;
  classification_after?: string;
  timestamp: string;
}

export interface ToolConnectionRow {
  source: ToolSource;
  installed: number;
  data_path_found: number;
  enabled: number;
  connected: number;
  live_session_count: number;
  last_seen_at?: string;
  last_error?: string;
  updated_at: string;
}

export interface SessionPatternRow {
  id?: number;
  pattern_type: string;
  description: string;
  frequency: number;
  sessions_observed: number;
  suggestion?: string;
  applied: number; // 0 or 1
  created_at: string;
  updated_at: string;
}

export interface AlertTuningRow {
  id?: number;
  classification: string;
  dismiss_count: number;
  total_count: number;
  sensitivity_offset: number;
  suppressed: number; // 0 or 1
  updated_at: string;
}

export interface NotificationConfigRow {
  classification: string;
  notify_enabled: number; // 0 or 1
  sound_enabled: number;  // 0 or 1
  min_severity: string;
}

export interface SessionPlanRow {
  id?: number;
  session_id: string;
  plan_text: string;
  plan_visual_json?: string;
  plan_version: number;
  extracted_at_turn?: number;
  trigger?: string;
  parent_plan_id?: number;
  relevance_status?: string;
  is_active: number;
  created_at: string;
}

export interface SessionIndexRow {
  session_id: string;
  index_json: string;
  last_processed_turn: number;
  updated_at: string;
}

export interface CommandDecisionRow {
  id?: number;
  command: string;
  tier: number;
  decision: string;
  confidence?: number;
  reason: string;
  project_path?: string;
  session_id?: string;
  timestamp: string;
}

export interface RuleEvaluationRow {
  id?: number;
  session_id: string;
  rule_id: string;
  turn_range: string;
  verdict: string;
  classification?: string;
  confidence: number;
  reason: string;
  context_summary?: string;
  user_feedback?: string;
  timestamp: string;
}
