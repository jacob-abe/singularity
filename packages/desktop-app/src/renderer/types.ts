export type { SessionSummary } from '../shared/types';

export interface Alert {
  id: string;
  session_id: string;
  turn_number: number;
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  violated_rules?: string;
  suggested_action?: string;
  detector_id?: string;
  source?: string;
  label?: string;
  evidence?: string;
  evidence_turns?: string;
  episode_key?: string;
  analysis_version?: string;
  dismissed: number;
  timestamp: string;
}

export interface Explainer {
  id?: number;
  session_id: string;
  turn_index?: number;
  category: string;
  title: string;
  content: string;
  depth: string;
  timestamp: string;
}

export interface ViolatedRule {
  rule: string;
  count: number;
}

export interface SessionStats {
  totalSessions: number;
  totalTurns: number;
  avgDuration: number;
  avgPlanCompletion: number;
  avgCodexAdherence: number;
}

export interface Pattern {
  id: number;
  pattern_type: string;
  description: string;
  frequency: number;
  sessions_observed: number;
  suggestion?: string;
  applied: number;
}

export interface Effectiveness {
  total: number;
  effective: number;
  rate: number;
}

export interface AlertTuning {
  classification: string;
  dismiss_count: number;
  total_count: number;
  sensitivity_offset: number;
  suppressed: number;
}

export interface Turn {
  id?: number;
  session_id: string;
  turn_index: number;
  role: 'user' | 'assistant';
  content_text?: string;
  tools_used?: string;
  files_changed?: string;
  classification?: string;
  timestamp: string;
}
