import { useState, useEffect, useCallback } from 'react';
import { useApp } from '../context/AppContext';

interface Alert {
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

interface RuleEvaluation {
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

/** Maps alert ID -> { feedback, evaluationRowId } */
export interface FeedbackInfo {
  feedback: 'correct' | 'false_positive' | null;
  evaluationRowId: number | null;
  contextSummary?: string;
}

interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

interface UseSessionAlertsResult {
  alerts: Alert[];
  activeAlerts: Alert[];
  legacyAlerts: Alert[];
  dismissedAlerts: Alert[];
  loading: boolean;
  handleDismiss: (alertId: string) => Promise<void>;
  submitFeedback: (alertId: string, feedback: 'correct' | 'false_positive') => void;
  feedbackMap: Map<string, FeedbackInfo>;
  severityCounts: SeverityCounts;
}

/**
 * Match alerts to their rule evaluations by session + turn + classification.
 * The alert turn_number corresponds to the evaluation turn_range (stored as "N-N").
 */
function buildFeedbackMap(alerts: Alert[], evaluations: RuleEvaluation[]): Map<string, FeedbackInfo> {
  const map = new Map<string, FeedbackInfo>();

  for (const alert of alerts) {
    // Find matching evaluation: same session, overlapping turn range, same classification
    const match = evaluations.find((ev) => {
      if (ev.verdict !== 'violation') return false;
      if (ev.classification !== alert.classification) return false;
      // turn_range is stored as "N-N" — check if alert turn is in range
      const [start, end] = ev.turn_range.split('-').map(Number);
      return alert.turn_number >= start && alert.turn_number <= end;
    });

    map.set(alert.id, {
      feedback: (match?.user_feedback as 'correct' | 'false_positive') || null,
      evaluationRowId: match?.id ?? null,
      contextSummary: match?.context_summary ?? undefined,
    });
  }

  return map;
}

export function useSessionAlerts(sessionId: string): UseSessionAlertsResult {
  const { dispatch } = useApp();
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [feedbackMap, setFeedbackMap] = useState<Map<string, FeedbackInfo>>(new Map());
  const [loading, setLoading] = useState(true);

  const loadAlerts = useCallback(async () => {
    const [alertData, evalData] = await Promise.all([
      window.singularity.sessions.getAlerts(sessionId),
      window.singularity.ruleEvaluations?.getEvaluations(sessionId).catch(() => []),
    ]);

    const parsedAlerts = Array.isArray(alertData) ? alertData as Alert[] : [];
    const parsedEvals = Array.isArray(evalData) ? evalData as RuleEvaluation[] : [];

    setAlerts(parsedAlerts);
    setFeedbackMap(buildFeedbackMap(parsedAlerts, parsedEvals));
    setLoading(false);
  }, [sessionId]);

  useEffect(() => {
    setLoading(true);
    loadAlerts();
  }, [loadAlerts]);

  // Real-time: refresh when new supervisor events arrive
  useEffect(() => {
    const cleanup = window.singularity.llm.onSupervisorEvent((data) => {
      if (data.type === 'alert' && data.sessionId === sessionId) {
        loadAlerts();
      }
    });
    return cleanup;
  }, [sessionId, loadAlerts]);

  const handleDismiss = useCallback(async (alertId: string) => {
    await window.singularity.sessions.dismissAlert(alertId);
    dispatch({ type: 'DISMISS_ALERT', alertId });
    // Track dismissal for alert tuning
    const alert = alerts.find((a) => a.id === alertId);
    if (alert) {
      window.singularity.insights.incrementAlertDismiss(alert.classification);
    }
    setAlerts((prev) => prev.map((a) => a.id === alertId ? { ...a, dismissed: 1 } : a));
  }, [dispatch, alerts]);

  const submitFeedback = useCallback((alertId: string, feedback: 'correct' | 'false_positive') => {
    const info = feedbackMap.get(alertId);
    if (!info) return;

    // Look up alert for fallback evaluation ID
    const alert = alerts.find(a => a.id === alertId);
    const evalId = info.evaluationRowId
      ?? (alert as Record<string, unknown> | undefined)?.evaluationRowId as number | undefined;

    if (!evalId || !window.singularity?.ruleEvaluations?.submitFeedback) return;

    // Submit to backend
    window.singularity.ruleEvaluations.submitFeedback(String(evalId), feedback);

    // Optimistic update — immediately reflect in UI
    setFeedbackMap((prev) => {
      const next = new Map(prev);
      const existing = next.get(alertId);
      next.set(alertId, {
        feedback,
        evaluationRowId: existing?.evaluationRowId ?? null,
        contextSummary: existing?.contextSummary,
      });
      return next;
    });
  }, [feedbackMap, alerts]);

  const activeAlerts = alerts.filter((a) => !a.dismissed && a.source !== 'legacy' && Boolean(a.evidence?.trim()));
  const legacyAlerts = alerts.filter((a) => !a.dismissed && (a.source === 'legacy' || !a.evidence?.trim()));
  const dismissedAlerts = alerts.filter((a) => a.dismissed);

  const severityCounts: SeverityCounts = {
    critical: activeAlerts.filter((a) => a.severity === 'critical').length,
    high: activeAlerts.filter((a) => a.severity === 'high').length,
    medium: activeAlerts.filter((a) => a.severity === 'medium').length,
    low: activeAlerts.filter((a) => a.severity === 'low').length,
  };

  return { alerts, activeAlerts, legacyAlerts, dismissedAlerts, loading, handleDismiss, submitFeedback, feedbackMap, severityCounts };
}
