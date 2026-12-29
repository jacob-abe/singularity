import React, { useState, useEffect } from 'react';
import { PlanVisualizer, type VisualPlanData } from './PlanVisualizer';

interface PlanTabProps {
  sessionId: string;
  plan?: string;
}

interface PlanAlert {
  id: string;
  turn_number: number;
  classification: string;
  reason: string;
  severity: string;
  timestamp: string;
}

interface TaskAction {
  id?: number;
  session_id: string;
  task_id: string;
  action: 'create' | 'update' | 'complete';
  subject?: string;
  status?: string;
  blocked_by?: string;
  turn_index: number;
  timestamp: string;
}

/** Merged view of a task — combines create + update actions into one card. */
interface MergedTask {
  taskId: string;
  subject: string;
  status: string;
  firstTurn: number;
  lastTurn: number;
  actionCount: number;
}

interface SessionPlan {
  id: number;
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

const TRIGGER_LABELS: Record<string, string> = {
  initial: 'Initial plan',
  plan_update: 'Plan updated',
  pivot: 'Approach changed',
  reset: 'New direction',
  refinement: 'Refined',
};

const RELEVANCE_LABELS: Record<string, { label: string; className: string }> = {
  relevant: { label: 'Still relevant', className: 'plan-tab__relevance--relevant' },
  obsolete: { label: 'Obsolete', className: 'plan-tab__relevance--obsolete' },
  partially_relevant: { label: 'Partially relevant', className: 'plan-tab__relevance--partial' },
};

/**
 * Merge raw task actions into a deduplicated list of tasks.
 * Groups by task_id, taking the subject from the first action that has one,
 * the status from the latest action, and tracking turn range.
 */
function mergeTaskActions(actions: TaskAction[]): MergedTask[] {
  const map = new Map<string, MergedTask>();
  for (const a of actions) {
    const existing = map.get(a.task_id);
    if (existing) {
      existing.actionCount++;
      if (a.subject && !existing.subject) existing.subject = a.subject;
      if (a.status) existing.status = a.status;
      if (a.turn_index < existing.firstTurn) existing.firstTurn = a.turn_index;
      if (a.turn_index > existing.lastTurn) existing.lastTurn = a.turn_index;
    } else {
      map.set(a.task_id, {
        taskId: a.task_id,
        subject: a.subject || a.task_id,
        status: a.status || 'pending',
        firstTurn: a.turn_index,
        lastTurn: a.turn_index,
        actionCount: 1,
      });
    }
  }
  return Array.from(map.values());
}

const TASK_STATUS_STYLES: Record<string, { label: string; className: string }> = {
  completed: { label: 'Done', className: 'plan-tab__task-status--completed' },
  in_progress: { label: 'In Progress', className: 'plan-tab__task-status--in-progress' },
  pending: { label: 'Pending', className: 'plan-tab__task-status--pending' },
  blocked: { label: 'Blocked', className: 'plan-tab__task-status--blocked' },
};

/**
 * Parse visual plan JSON safely, returning null on failure.
 */
function parseVisualPlan(json: string | undefined | null): VisualPlanData | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    if (parsed.steps && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
      return parsed as VisualPlanData;
    }
  } catch {
    // Invalid JSON — fall through
  }
  return null;
}

export function PlanTab({ sessionId, plan: initialPlan }: PlanTabProps) {
  const [alerts, setAlerts] = useState<PlanAlert[]>([]);
  const [plan, setPlan] = useState<string | null>(initialPlan || null);
  const [planHistory, setPlanHistory] = useState<SessionPlan[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [visualPlan, setVisualPlan] = useState<VisualPlanData | null>(null);
  const [selectedHistoryVisual, setSelectedHistoryVisual] = useState<number | null>(null);
  const [completionPct, setCompletionPct] = useState<number | null>(null);
  const [taskSteps, setTaskSteps] = useState<MergedTask[]>([]);

  /** Fetch task actions from the existing task graph endpoint and merge them. */
  const loadTaskSteps = (sid: string) => {
    window.singularity.sessions.getTaskGraph(sid).then((graph) => {
      const actions = (graph?.tasks || []) as TaskAction[];
      setTaskSteps(mergeTaskActions(actions));
    });
  };

  useEffect(() => {
    // Reset plan when session changes; use DB value if available
    setPlan(initialPlan || null);
    setVisualPlan(null);
    setSelectedHistoryVisual(null);
    setTaskSteps([]);

    // Load plan deviation alerts
    window.singularity.sessions.getAlerts(sessionId).then((data) => {
      const all = data as PlanAlert[];
      const planAlerts = all.filter(a =>
        a.classification === 'PLAN_DEVIATION' ||
        a.classification === 'PLAN_ABANDON'
      );
      setAlerts(planAlerts);
    });

    // Load plan history
    window.singularity.sessions.getPlans(sessionId).then((data) => {
      const plans = Array.isArray(data) ? data as SessionPlan[] : [];
      setPlanHistory(plans);
      // Set visual plan from the active plan's visual JSON
      const active = plans.find(p => p.is_active === 1) || plans[plans.length - 1];
      if (active) {
        setVisualPlan(parseVisualPlan(active.plan_visual_json));
      }
    });

    // Load task steps
    loadTaskSteps(sessionId);
  }, [sessionId, initialPlan]);

  // Listen for real-time events (new plan extraction + deviations + visual plan)
  useEffect(() => {
    const unsub = window.singularity.llm.onSupervisorEvent((event) => {
      if (event.sessionId !== sessionId) return;

      // Plan extracted/updated event
      if (event.type === 'session-plan') {
        const d = event.data as Record<string, unknown> | undefined;
        if (d?.plan) {
          setPlan(d.plan as string);
          // Refresh plan history
          window.singularity.sessions.getPlans(sessionId).then((data) => {
            setPlanHistory(Array.isArray(data) ? data as SessionPlan[] : []);
          });
        }
      }

      // Visual plan generated
      if (event.type === 'session-plan-visual') {
        const d = event.data as Record<string, unknown> | undefined;
        if (d?.visualJson) {
          const parsed = parseVisualPlan(d.visualJson as string);
          if (parsed) setVisualPlan(parsed);
          // Refresh history to get updated visual JSON
          window.singularity.sessions.getPlans(sessionId).then((data) => {
            setPlanHistory(Array.isArray(data) ? data as SessionPlan[] : []);
          });
        }
      }

      // Plan completion update
      if (event.type === 'plan-completion') {
        const d = event.data as Record<string, unknown> | undefined;
        if (d?.completionPct !== undefined) {
          setCompletionPct(d.completionPct as number);
        }
      }

      // Plan relevance result — refresh history to get updated relevance_status
      if (event.type === 'plan-relevance') {
        window.singularity.sessions.getPlans(sessionId).then((data) => {
          setPlanHistory(Array.isArray(data) ? data as SessionPlan[] : []);
        });
      }

      // Plan deviation alert
      if (event.type === 'alert') {
        const d = event.data as Record<string, unknown> | undefined;
        if (d && (d.classification === 'PLAN_DEVIATION' || d.classification === 'PLAN_ABANDON')) {
          setAlerts(prev => [...prev, {
            id: `rt-${Date.now()}`,
            turn_number: (d.turnIndex as number) || (d.turn_number as number) || 0,
            classification: d.classification as string,
            reason: (d.reason as string) || event.message || '',
            severity: (d.severity as string) || 'medium',
            timestamp: new Date().toISOString(),
          }]);
        }
      }
    });
    return unsub;
  }, [sessionId]);

  // Listen for real-time task-action events from the monitor to refresh task steps
  useEffect(() => {
    const unsub = window.singularity.monitor.onEvent((event) => {
      if (event.type === 'task-action' && event.sessionId === sessionId) {
        loadTaskSteps(sessionId);
      }
    });
    return unsub;
  }, [sessionId]);

  const hasHistory = planHistory.length > 1;

  // Get visual plan for selected history item
  const historyVisual = selectedHistoryVisual !== null
    ? parseVisualPlan(planHistory.find(p => p.id === selectedHistoryVisual)?.plan_visual_json)
    : null;

  return (
    <div className="plan-tab">
      {/* Active Plan Section */}
      <div className="plan-tab__section">
        <div className="plan-tab__section-title">
          Current Plan
          {hasHistory && (
            <span className="plan-tab__version-badge">v{planHistory[planHistory.length - 1]?.plan_version || 1}</span>
          )}
          {completionPct !== null && (
            <span className="plan-tab__completion-badge">{Math.round(completionPct)}%</span>
          )}
        </div>

        {/* Visual Plan Rendering */}
        {visualPlan ? (
          <PlanVisualizer data={visualPlan} />
        ) : plan ? (
          <div className="plan-tab__plan-content">
            {plan}
          </div>
        ) : (
          <div className="plan-tab__empty">
            No plan captured yet. The plan is extracted from the first ~10 messages of the session using the LLM.
          </div>
        )}
      </div>

      {/* Plan History Section */}
      {hasHistory && (
        <div className="plan-tab__section">
          <div className="plan-tab__section-title">
            <button
              className="plan-tab__history-toggle"
              onClick={() => setShowHistory(!showHistory)}
            >
              {showHistory ? '\u25BC' : '\u25B6'} Plan History ({planHistory.length} versions)
            </button>
          </div>

          {showHistory && (
            <div className="plan-tab__history">
              {planHistory.map((p) => {
                const isSubPlan = !!p.parent_plan_id;
                const relevanceInfo = p.relevance_status ? RELEVANCE_LABELS[p.relevance_status] : null;
                return (
                  <div
                    key={p.id}
                    className={`plan-tab__history-item ${p.is_active ? 'plan-tab__history-item--active' : ''} ${selectedHistoryVisual === p.id ? 'plan-tab__history-item--selected' : ''} ${isSubPlan ? 'plan-tab__history-item--child' : ''}`}
                  >
                    <div className="plan-tab__history-header">
                      {isSubPlan && <span className="plan-tab__history-indent" title="Sub-plan">&#8627;</span>}
                      <span className="plan-tab__history-version">v{p.plan_version}</span>
                      <span className="plan-tab__history-trigger">
                        {TRIGGER_LABELS[p.trigger || 'initial'] || p.trigger}
                      </span>
                      {p.extracted_at_turn !== undefined && p.extracted_at_turn > 0 && (
                        <span className="plan-tab__history-turn">Turn {p.extracted_at_turn}</span>
                      )}
                      {relevanceInfo && (
                        <span className={`plan-tab__relevance ${relevanceInfo.className}`}>
                          {relevanceInfo.label}
                        </span>
                      )}
                      {p.plan_visual_json && (
                        <button
                          className="plan-tab__history-visual-btn"
                          onClick={() => setSelectedHistoryVisual(
                            selectedHistoryVisual === p.id ? null : (p.id ?? null)
                          )}
                          title="Toggle visual plan"
                        >
                          {selectedHistoryVisual === p.id ? 'Hide' : 'View'} visual
                        </button>
                      )}
                      <span className="plan-tab__history-time">
                        {new Date(p.created_at).toLocaleTimeString()}
                      </span>
                      {p.is_active === 1 && (
                        <span className="plan-tab__history-active-badge">Active</span>
                      )}
                    </div>

                    {/* Show visual if selected, otherwise show text */}
                    {selectedHistoryVisual === p.id && historyVisual ? (
                      <PlanVisualizer data={historyVisual} />
                    ) : (
                      <div className="plan-tab__history-content">
                        {p.plan_text.length > 300 ? p.plan_text.slice(0, 300) + '...' : p.plan_text}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Task Steps Section */}
      {taskSteps.length > 0 && (
        <div className="plan-tab__section">
          <div className="plan-tab__section-title">
            Task Steps
            <span className="plan-tab__task-count">{taskSteps.length} task{taskSteps.length !== 1 ? 's' : ''}</span>
          </div>
          <div className="plan-tab__task-list">
            {taskSteps.map((task) => {
              const statusInfo = TASK_STATUS_STYLES[task.status] || TASK_STATUS_STYLES.pending;
              return (
                <div key={task.taskId} className="plan-tab__task-card">
                  <div className="plan-tab__task-header">
                    <span className={`plan-tab__task-status ${statusInfo.className}`}>
                      {statusInfo.label}
                    </span>
                    <span className="plan-tab__task-turn">
                      {task.firstTurn === task.lastTurn
                        ? `Turn ${task.firstTurn}`
                        : `Turns ${task.firstTurn}\u2013${task.lastTurn}`}
                    </span>
                  </div>
                  <div className="plan-tab__task-subject">{task.subject}</div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Plan Adherence Section */}
      <div className="plan-tab__section">
        <div className="plan-tab__section-title">
          Plan Adherence
          {alerts.length > 0 && (
            <span className="plan-tab__deviation-count">{alerts.length} deviation{alerts.length !== 1 ? 's' : ''}</span>
          )}
        </div>

        {alerts.length === 0 ? (
          <div className="plan-tab__adherent">
            <span className="plan-tab__check">&#10003;</span>
            Session is on track — no plan deviations detected.
          </div>
        ) : (
          <div className="plan-tab__deviations">
            {alerts.map((alert, i) => (
              <div key={alert.id || i} className={`plan-tab__deviation plan-tab__deviation--${alert.severity}`}>
                <div className="plan-tab__deviation-header">
                  <span className="plan-tab__deviation-badge">{alert.classification.replace(/_/g, ' ')}</span>
                  <span className="plan-tab__deviation-turn">Turn {alert.turn_number}</span>
                  <span className={`plan-tab__deviation-severity plan-tab__deviation-severity--${alert.severity}`}>
                    {alert.severity}
                  </span>
                </div>
                <div className="plan-tab__deviation-reason">{alert.reason}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
