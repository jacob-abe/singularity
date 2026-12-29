import { useState, useEffect, useCallback, useMemo } from 'react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DateRange = '7d' | '30d' | 'all';

export interface SessionStats {
  totalSessions: number;
  totalTurns: number;
  avgDuration: number;
  avgPlanCompletion: number;
  avgCodexAdherence: number;
}

export interface ViolatedRule {
  rule: string;
  count: number;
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

export interface RuleFeedbackStats {
  ruleId: string;
  ruleName: string;
  totalViolations: number;
  falsePositives: number;
  confirmed: number;
  pending: number;
  falsePositiveRate: number;
}

export interface SensitivityAdjustment {
  ruleId: string;
  ruleName: string;
  currentSeverity: string;
  suggestion: string;
  reason: string;
  confidence: number;
}

/** Direction of a trend compared to the previous period */
export type TrendDirection = 'up' | 'down' | 'flat';

export interface TrendData {
  sessionsPerPeriod: { value: number; prev: number; direction: TrendDirection };
  avgPlanCompletion: { value: number; prev: number; direction: TrendDirection };
  alertFrequency: { value: number; prev: number; direction: TrendDirection };
}

/** A generated insight card based on aggregate data */
export interface InsightCard {
  id: string;
  title: string;
  description: string;
  severity: 'info' | 'warning' | 'success';
  action?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function daysAgoISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString();
}

function computeDirection(current: number, previous: number): TrendDirection {
  if (current === previous || (current === 0 && previous === 0)) return 'flat';
  // Use a 5% threshold to avoid noise
  const delta = previous === 0 ? 1 : Math.abs(current - previous) / previous;
  if (delta < 0.05) return 'flat';
  return current > previous ? 'up' : 'down';
}

interface SessionRow {
  id: string;
  started_at: string;
  ended_at?: string | null;
  last_activity_at?: string | null;
  turn_count: number;
  plan_completion_pct: number;
  codex_adherence_pct: number;
  status: string;
}

interface AlertRow {
  session_id: string;
  timestamp: string;
  violated_rules?: string;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface UseInsightsDataResult {
  loading: boolean;
  stats: SessionStats | null;
  violatedRules: ViolatedRule[];
  patterns: Pattern[];
  effectiveness: Effectiveness | null;
  tuning: AlertTuning[];
  trends: TrendData | null;
  insightCards: InsightCard[];
  ruleAdjustments: SensitivityAdjustment[];
  dateRange: DateRange;
  setDateRange: (range: DateRange) => void;
  handleApplyPattern: (id: number) => Promise<void>;
  handleApplyAdjustment: (ruleId: string, suggestion: string) => Promise<void>;
  handleDismissAdjustment: (ruleId: string) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  searchResults: unknown[];
  handleSearch: () => Promise<void>;
}

export function useInsightsData(): UseInsightsDataResult {
  const [loading, setLoading] = useState(true);
  const [dateRange, setDateRange] = useState<DateRange>('30d');

  // Raw data from DB (unfiltered)
  const [allSessions, setAllSessions] = useState<SessionRow[]>([]);
  const [allAlerts, setAllAlerts] = useState<AlertRow[]>([]);

  // Data that doesn't need date filtering
  const [patterns, setPatterns] = useState<Pattern[]>([]);
  const [effectiveness, setEffectiveness] = useState<Effectiveness | null>(null);
  const [tuning, setTuning] = useState<AlertTuning[]>([]);
  const [ruleAdjustments, setRuleAdjustments] = useState<SensitivityAdjustment[]>([]);
  const [dismissedAdjustments, setDismissedAdjustments] = useState<Set<string>>(new Set());

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<unknown[]>([]);

  // -----------------------------------------------------------------------
  // Fetch all raw data on mount
  // -----------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);

      try {
        const [sessionsRaw, statsRaw, rulesRaw, patternsRaw, effectRaw, tuningRaw, adjustmentsRaw] =
          await Promise.all([
            window.singularity.sessions.list(1000, 0),
            window.singularity.insights.getSessionStats(),
            window.singularity.insights.getMostViolatedRules(),
            window.singularity.insights.getSessionPatterns(),
            window.singularity.insights.getInterventionEffectiveness(),
            window.singularity.insights.getAlertTuning(),
            window.singularity.ruleEvaluations.getAdjustments(),
          ]);

        if (cancelled) return;

        // Store raw sessions for client-side date filtering
        setAllSessions(Array.isArray(sessionsRaw) ? sessionsRaw as SessionRow[] : []);

        // Build a flat list of alerts from all sessions for date filtering
        // We get violated rules from the IPC (which parses all alerts already),
        // but we also need alert timestamps — fetch from the rules response
        // Since getMostViolatedRules doesn't return timestamps, we'll use sessions
        // to reconstruct alert counts per period by fetching alerts per session
        // However, that would be N+1 queries. Instead, store the rules result
        // and filter sessions client-side.

        // For alert frequency trends we'll count alerts per session in the period
        // by querying session alerts lazily. For now, use the aggregated rules.
        setAllAlerts([]); // Will be populated below if needed

        setPatterns(Array.isArray(patternsRaw) ? patternsRaw as Pattern[] : []);

        if (effectRaw && !('error' in (effectRaw as Record<string, unknown>))) {
          setEffectiveness(effectRaw as Effectiveness);
        }

        setTuning(Array.isArray(tuningRaw) ? tuningRaw as AlertTuning[] : []);
        setRuleAdjustments(Array.isArray(adjustmentsRaw) ? adjustmentsRaw as SensitivityAdjustment[] : []);

        // Fetch alerts for all sessions (for per-period counting)
        // We need alert timestamps to compute trends. Batch fetch them.
        if (Array.isArray(sessionsRaw)) {
          const sessions = sessionsRaw as SessionRow[];
          const alertBatches = await Promise.all(
            sessions.slice(0, 200).map((s) =>
              window.singularity.sessions.getAlerts(s.id).then(
                (alerts) => (Array.isArray(alerts) ? (alerts as AlertRow[]) : []),
                () => [] as AlertRow[],
              )
            ),
          );
          if (!cancelled) {
            setAllAlerts(alertBatches.flat());
          }
        }
      } catch {
        // Silently handle — the UI will show empty state
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
  }, []);

  // -----------------------------------------------------------------------
  // Client-side date filtering
  // -----------------------------------------------------------------------

  const sinceDate = useMemo(() => {
    if (dateRange === '7d') return daysAgoISO(7);
    if (dateRange === '30d') return daysAgoISO(30);
    return null; // 'all' — no filter
  }, [dateRange]);

  const periodDays = useMemo(() => {
    if (dateRange === '7d') return 7;
    if (dateRange === '30d') return 30;
    return null;
  }, [dateRange]);

  /** Sessions in the current date range */
  const filteredSessions = useMemo(() => {
    if (!sinceDate) return allSessions;
    return allSessions.filter((s) => s.started_at >= sinceDate);
  }, [allSessions, sinceDate]);

  /** Sessions in the previous period (for trend comparison) */
  const prevPeriodSessions = useMemo(() => {
    if (!periodDays || !sinceDate) return [];
    const prevStart = daysAgoISO(periodDays * 2);
    return allSessions.filter((s) => s.started_at >= prevStart && s.started_at < sinceDate);
  }, [allSessions, periodDays, sinceDate]);

  /** Alerts in the current date range */
  const filteredAlerts = useMemo(() => {
    if (!sinceDate) return allAlerts;
    return allAlerts.filter((a) => a.timestamp >= sinceDate);
  }, [allAlerts, sinceDate]);

  /** Alerts in the previous period */
  const prevPeriodAlerts = useMemo(() => {
    if (!periodDays || !sinceDate) return [];
    const prevStart = daysAgoISO(periodDays * 2);
    return allAlerts.filter((a) => a.timestamp >= prevStart && a.timestamp < sinceDate);
  }, [allAlerts, periodDays, sinceDate]);

  // -----------------------------------------------------------------------
  // Computed stats (from filtered sessions)
  // -----------------------------------------------------------------------

  const stats: SessionStats | null = useMemo(() => {
    if (filteredSessions.length === 0) return null;

    const totalSessions = filteredSessions.length;
    const totalTurns = filteredSessions.reduce((sum, s) => sum + (s.turn_count || 0), 0);

    let durationSum = 0;
    let durationCount = 0;
    const now = Date.now();
    for (const s of filteredSessions) {
      const endTime = s.ended_at ? new Date(s.ended_at).getTime()
        : s.last_activity_at ? new Date(s.last_activity_at).getTime()
        : (s.status === 'active' ? now : 0);
      if (endTime > 0) {
        const dur = (endTime - new Date(s.started_at).getTime()) / 1000;
        if (dur > 0) {
          durationSum += dur;
          durationCount++;
        }
      }
    }
    const avgDuration = durationCount > 0 ? Math.round(durationSum / durationCount) : 0;

    const planSum = filteredSessions.reduce((sum, s) => sum + (s.plan_completion_pct || 0), 0);
    const avgPlanCompletion = Math.round((planSum / totalSessions) * 10) / 10;

    const codexSum = filteredSessions.reduce((sum, s) => sum + (s.codex_adherence_pct || 0), 0);
    const avgCodexAdherence = Math.round((codexSum / totalSessions) * 10) / 10;

    return { totalSessions, totalTurns, avgDuration, avgPlanCompletion, avgCodexAdherence };
  }, [filteredSessions]);

  // -----------------------------------------------------------------------
  // Violated rules (from filtered alerts)
  // -----------------------------------------------------------------------

  const violatedRules: ViolatedRule[] = useMemo(() => {
    const counts = new Map<string, number>();
    for (const alert of filteredAlerts) {
      if (!alert.violated_rules) continue;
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
      .slice(0, 10)
      .map(([rule, count]) => ({ rule, count }));
  }, [filteredAlerts]);

  // -----------------------------------------------------------------------
  // Trends
  // -----------------------------------------------------------------------

  const trends: TrendData | null = useMemo(() => {
    if (!periodDays) {
      // "All time" — no trend comparison available
      return null;
    }

    const currentSessions = filteredSessions.length;
    const prevSessions = prevPeriodSessions.length;

    const currentPlan = stats?.avgPlanCompletion ?? 0;
    const prevPlanSum = prevPeriodSessions.reduce((sum, s) => sum + (s.plan_completion_pct || 0), 0);
    const prevPlan = prevPeriodSessions.length > 0
      ? Math.round((prevPlanSum / prevPeriodSessions.length) * 10) / 10
      : 0;

    const currentAlerts = filteredAlerts.length;
    const prevAlerts = prevPeriodAlerts.length;

    return {
      sessionsPerPeriod: {
        value: currentSessions,
        prev: prevSessions,
        direction: computeDirection(currentSessions, prevSessions),
      },
      avgPlanCompletion: {
        value: currentPlan,
        prev: prevPlan,
        direction: computeDirection(currentPlan, prevPlan),
      },
      alertFrequency: {
        value: currentAlerts,
        prev: prevAlerts,
        direction: computeDirection(currentAlerts, prevAlerts),
      },
    };
  }, [filteredSessions, prevPeriodSessions, filteredAlerts, prevPeriodAlerts, periodDays, stats]);

  // -----------------------------------------------------------------------
  // Insight cards (generated from aggregate data)
  // -----------------------------------------------------------------------

  const insightCards: InsightCard[] = useMemo(() => {
    const cards: InsightCard[] = [];

    // Top violated rule
    if (violatedRules.length > 0) {
      const top = violatedRules[0];
      cards.push({
        id: 'top-violated',
        title: `"${top.rule}" triggered ${top.count} times`,
        description:
          'This is your most frequently violated rule. Consider reviewing its thresholds or adding guidance to your CLAUDE.md to reduce triggers.',
        severity: top.count >= 10 ? 'warning' : 'info',
        action: 'Review rule configuration',
      });
    }

    // Low plan completion
    if (stats && stats.avgPlanCompletion < 50 && stats.totalSessions >= 3) {
      cards.push({
        id: 'low-plan-completion',
        title: `Plan completion averaging ${stats.avgPlanCompletion}%`,
        description:
          'Sessions with explicit written plans tend to complete at higher rates. Consider starting sessions by defining a clear plan or checklist.',
        severity: 'warning',
        action: 'Add planning prompts to your workflow',
      });
    }

    // High plan completion (positive)
    if (stats && stats.avgPlanCompletion >= 80 && stats.totalSessions >= 3) {
      cards.push({
        id: 'high-plan-completion',
        title: `Strong plan completion at ${stats.avgPlanCompletion}%`,
        description: 'Your sessions are completing their planned objectives consistently. Keep it up.',
        severity: 'success',
      });
    }

    // High FP rate across rules
    const highFpRules = ruleAdjustments.filter(
      (a) => a.suggestion === 'lower_severity' || a.suggestion === 'disable',
    );
    if (highFpRules.length > 0) {
      cards.push({
        id: 'high-fp-rate',
        title: `${highFpRules.length} rule${highFpRules.length > 1 ? 's' : ''} with high false positive rate`,
        description:
          'Some rules are producing frequent false positives. Consider lowering their severity or adjusting thresholds in the Rule Health section below.',
        severity: 'warning',
        action: 'Review Rule Health dashboard',
      });
    }

    // Effective interventions
    if (effectiveness && effectiveness.rate >= 70 && effectiveness.total >= 5) {
      cards.push({
        id: 'effective-interventions',
        title: `${effectiveness.rate}% intervention success rate`,
        description:
          'Your interventions are working well. The corrections you send are effectively changing agent behavior.',
        severity: 'success',
      });
    }

    // Alert frequency trend
    if (trends && trends.alertFrequency.direction === 'up' && trends.alertFrequency.value > 5) {
      cards.push({
        id: 'rising-alerts',
        title: 'Alert frequency is increasing',
        description:
          `${trends.alertFrequency.value} alerts this period vs ${trends.alertFrequency.prev} previously. Your sessions may be hitting more edge cases, or rules may need tuning.`,
        severity: 'warning',
        action: 'Check alert tuning settings',
      });
    }

    return cards;
  }, [violatedRules, stats, ruleAdjustments, effectiveness, trends]);

  // -----------------------------------------------------------------------
  // Visible rule adjustments (excluding dismissed ones)
  // -----------------------------------------------------------------------

  const visibleAdjustments = useMemo(
    () => ruleAdjustments.filter((a) => !dismissedAdjustments.has(a.ruleId)),
    [ruleAdjustments, dismissedAdjustments],
  );

  // -----------------------------------------------------------------------
  // Actions
  // -----------------------------------------------------------------------

  const handleApplyPattern = useCallback(async (id: number) => {
    await window.singularity.insights.applyPattern(id);
    setPatterns((prev) => prev.map((p) => (p.id === id ? { ...p, applied: 1 } : p)));
  }, []);

  const handleApplyAdjustment = useCallback(async (ruleId: string, suggestion: string) => {
    // Map suggestion to a sensitivity offset
    let offset = 0;
    if (suggestion === 'lower_severity') offset = -0.2;
    else if (suggestion === 'disable') offset = -1.0;
    else if (suggestion === 'raise_severity') offset = 0.2;

    // Find the classification associated with this rule — use the rule ID as classification
    await window.singularity.insights.updateSensitivityOffset(ruleId, offset);
    setDismissedAdjustments((prev) => new Set([...prev, ruleId]));
  }, []);

  const handleDismissAdjustment = useCallback((ruleId: string) => {
    setDismissedAdjustments((prev) => new Set([...prev, ruleId]));
  }, []);

  const handleSearch = useCallback(async () => {
    if (!searchQuery.trim()) return;
    const results = await window.singularity.sessions.searchExplainers(searchQuery);
    setSearchResults(Array.isArray(results) ? results : []);
  }, [searchQuery]);

  return {
    loading,
    stats,
    violatedRules,
    patterns,
    effectiveness,
    tuning,
    trends,
    insightCards,
    ruleAdjustments: visibleAdjustments,
    dateRange,
    setDateRange,
    handleApplyPattern,
    handleApplyAdjustment,
    handleDismissAdjustment,
    searchQuery,
    setSearchQuery,
    searchResults,
    handleSearch,
  };
}
