/**
 * IPC handlers for session DB queries and rules
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS, type SessionSummary } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { notifyCorrectionRulesChanged } from '../correction-rule-events';
import { dbQuery } from './db-query';
import { parseMarkdownRules } from '@singularity/rules';
import type { CorrectionRuleRow, CorrectionRuleStatus, RunGraph, RunSummaryRow, SessionRow } from '@singularity/db';
import type { InferenceManager } from '../inference-manager';

type CanonicalSessionCounts = Partial<Pick<
  SessionSummary,
  | 'run_id'
  | 'thread_count'
  | 'agent_count'
  | 'context_segment_count'
  | 'event_count'
  | 'active_agent_count'
>>;

function canonicalRunCounts(run: RunSummaryRow): CanonicalSessionCounts {
  return {
    run_id: run.id,
    thread_count: run.thread_count,
    agent_count: run.agent_count,
    context_segment_count: run.context_segment_count,
    event_count: run.event_count,
  };
}

function canonicalCountMap(): Map<string, CanonicalSessionCounts> {
  const runs = getDbHandle().listRunSummaries(100_000, 0);
  return new Map(
    runs
      .filter((run): run is RunSummaryRow & { primary_session_id: string } => Boolean(run.primary_session_id))
      .map((run) => [run.primary_session_id, canonicalRunCounts(run)]),
  );
}

function canonicalCounts(graph: RunGraph | null): CanonicalSessionCounts | undefined {
  if (!graph) return undefined;
  return {
    run_id: graph.run.id,
    thread_count: graph.run.thread_count,
    agent_count: graph.run.agent_count,
    context_segment_count: graph.run.context_segment_count,
    event_count: graph.run.event_count,
    active_agent_count: graph.agent_executions.filter((agent) => agent.status === 'running').length,
  };
}

function toSessionSummary(row: SessionRow, canonical?: CanonicalSessionCounts): SessionSummary {
  return {
    id: row.id,
    project_path: row.project_path,
    title: row.title,
    intent: row.intent,
    started_at: row.started_at,
    ended_at: row.ended_at,
    status: row.status,
    supervised: row.supervised,
    session_type: row.session_type,
    ide_source: row.ide_source,
    turn_count: row.turn_count,
    plan_completion_pct: row.plan_completion_pct,
    codex_adherence_pct: row.codex_adherence_pct,
    last_activity_at: row.last_activity_at,
    last_turn_at: row.last_turn_at,
    live: row.live === 1,
    active_alert_count: row.active_alert_count,
    last_classification: row.last_classification,
    tool_external_id: row.tool_external_id,
    ...canonical,
  };
}

export function registerDbHandlers(deps: { inferenceManager: InferenceManager }): void {
  // Sessions
  ipcMain.handle(IPC_CHANNELS.GET_SESSIONS, (_event, limit?: number, offset?: number) => {
    return dbQuery(() => {
      const counts = canonicalCountMap();
      return getDbHandle().getAllSessions(limit ?? 1000, offset ?? 0)
        .map((row) => toSessionSummary(row, counts.get(row.id)));
    });
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_COUNTS, () => {
    return dbQuery(() => getDbHandle().getSessionCounts());
  });

  ipcMain.handle(IPC_CHANNELS.LIST_SESSIONS_OVERVIEW, (_event, opts?: { tool?: SessionSummary['ide_source']; limit?: number; offset?: number }) => {
    return dbQuery(() => {
      const counts = canonicalCountMap();
      return getDbHandle().listSessionsForOverview(opts)
        .map((row) => toSessionSummary(row, counts.get(row.id)));
    });
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION, (_event, id: string) => {
    return dbQuery(() => {
      const db = getDbHandle();
      const session = db.getSession(id);
      if (!session) return null;
      return toSessionSummary(session, canonicalCounts(db.getRunGraphByPrimarySession(id)));
    });
  });

  ipcMain.handle(IPC_CHANNELS.SUBSCRIBE_SESSION, () => undefined);
  ipcMain.handle(IPC_CHANNELS.UNSUBSCRIBE_SESSION, () => undefined);

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_TURNS, (_event, id: string, limit?: number) => {
    return dbQuery(() => getDbHandle().getTurns(id, limit));
  });

  ipcMain.handle(IPC_CHANNELS.GET_RUN_GRAPH, (_event, primarySessionId: string) => {
    return dbQuery(() => getDbHandle().getRunGraphByPrimarySession(primarySessionId));
  });

  ipcMain.handle(
    IPC_CHANNELS.GET_THREAD_EVENTS,
    (_event, threadId: string, limit?: number, offset?: number) => {
      return dbQuery(() => getDbHandle().getThreadEvents(threadId, limit, offset));
    },
  );

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_ALERTS, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getAlerts(id));
  });

  ipcMain.handle(IPC_CHANNELS.DISMISS_ALERT, (_event, alertId: string) => {
    return dbQuery(() => getDbHandle().dismissAlert(alertId));
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_EXPLAINERS, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getExplainers(id));
  });

  ipcMain.handle(IPC_CHANNELS.SEARCH_EXPLAINERS, (_event, query: string) => {
    return dbQuery(() => getDbHandle().searchExplainers(query));
  });

  ipcMain.handle(IPC_CHANNELS.RATE_EXPLAINER, (_event, id: number, rating: number) => {
    return dbQuery(() => getDbHandle().rateExplainer(id, rating));
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_REPORT, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getReport(id));
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_REVIEW, (_event, id: string) => {
    return deps.inferenceManager.getSessionReview(id);
  });

  ipcMain.handle(IPC_CHANNELS.REQUEST_SESSION_REVIEW, (_event, id: string) => {
    return dbQuery(() => deps.inferenceManager.requestSessionReview(id));
  });

  ipcMain.handle(IPC_CHANNELS.GET_TASK_GRAPH, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getTaskGraph(id));
  });

  ipcMain.handle(IPC_CHANNELS.GET_TURN_EXPLANATIONS, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getTurnExplanations(id));
  });

  ipcMain.handle(IPC_CHANNELS.GET_SESSION_PLANS, (_event, id: string) => {
    return dbQuery(() => getDbHandle().getSessionPlans(id));
  });

  // Rules
  ipcMain.handle(IPC_CHANNELS.GET_RULES, () => {
    return dbQuery(() => getDbHandle().getAllRules());
  });

  ipcMain.handle(IPC_CHANNELS.TOGGLE_RULE, (_event, id: string, enabled: boolean) => {
    const result = dbQuery(() => getDbHandle().toggleRule(id, enabled));
    deps.inferenceManager.syncRuleStates();
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.SAVE_RULE, (_event, rule: {
    id: string; name: string; description?: string; category: string;
    detection_method: string; pattern?: string; source_file?: string; enabled: number;
  }) => {
    const result = dbQuery(() => getDbHandle().upsertRule(rule));
    deps.inferenceManager.syncRuleStates();
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.DELETE_RULE, (_event, id: string) => {
    const result = dbQuery(() => getDbHandle().deleteRule(id));
    deps.inferenceManager.syncRuleStates();
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.DELETE_ALL_RULES, () => {
    const result = dbQuery(() => getDbHandle().deleteAllRules());
    deps.inferenceManager.syncRuleStates();
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.PARSE_MARKDOWN_RULES, (_event, content: string) => {
    return parseMarkdownRules(content, 'editor');
  });

  ipcMain.handle(IPC_CHANNELS.GET_CORRECTION_RULES, (_event, status?: CorrectionRuleStatus) => {
    return dbQuery(() => getDbHandle().getCorrectionRules(isCorrectionRuleStatus(status) ? status : undefined));
  });

  ipcMain.handle(IPC_CHANNELS.SAVE_CORRECTION_RULE, (_event, rule: CorrectionRuleRow) => {
    const result = dbQuery(() => getDbHandle().upsertCorrectionRule(rule));
    notifyCorrectionRulesChanged();
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.SET_CORRECTION_RULE_STATUS, (_event, id: string, status: CorrectionRuleStatus) => {
    if (!isCorrectionRuleStatus(status)) {
      throw new Error(`Invalid correction rule status: ${String(status)}`);
    }
    const result = dbQuery(() => getDbHandle().setCorrectionRuleStatus(id, status));
    // A promotion/mute changes what the ledger lint enforces — re-sync the worker.
    notifyCorrectionRulesChanged();
    return result;
  });

  // Notification Config
  ipcMain.handle(IPC_CHANNELS.GET_NOTIFICATION_CONFIGS, () => {
    return dbQuery(() => getDbHandle().getNotificationConfigs());
  });

  ipcMain.handle(IPC_CHANNELS.SAVE_NOTIFICATION_CONFIG, (_event, config: {
    classification: string; notify_enabled: number; sound_enabled: number; min_severity: string;
  }) => {
    return dbQuery(() => getDbHandle().upsertNotificationConfig(config));
  });
}

function isCorrectionRuleStatus(value: unknown): value is CorrectionRuleStatus {
  return value === 'proposed' || value === 'active' || value === 'muted';
}
