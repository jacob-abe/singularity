import React, { createContext, useContext, useReducer, useEffect, useCallback, useRef, type ReactNode } from 'react';
import type { MonitorStatus, LLMStatusData, MonitorEventData, SupervisorEventData, SessionCounts, SessionUpdateEvent } from '../../shared/types';
import type { SessionSummary, Alert, Explainer } from '../types';

// ========================================================================
// State types
// ========================================================================

interface SupervisorEvent {
  id: string;
  type: string;
  sessionId?: string;
  message?: string;
  data?: unknown;
  timestamp: number;
}

export interface RuleEvaluation {
  sessionId: string;
  ruleId: string;
  ruleName?: string;
  result: string;
  confidence?: number;
  timestamp: number;
}

export interface AppState {
  selectedSessionId: string | null;
  sessions: SessionSummary[];
  sessionCounts: SessionCounts | null;
  monitorStatus: MonitorStatus | null;
  llmStatus: LLMStatusData | null;
  activeAlerts: Alert[];
  recentExplainers: Explainer[];
  supervisorEvents: SupervisorEvent[];
  ruleEvaluations: RuleEvaluation[];
  currentPhase: string | null;
  showSettings: boolean;
  onboardingCompleted: boolean;
  interventionMode: boolean;
  pendingIntervention: Alert | null;
  showInterventionComposer: boolean;
  showInsights: boolean;
  showRules: boolean;
  showKnowledge: boolean;
}

// ========================================================================
// Actions
// ========================================================================

type Action =
  | { type: 'SET_SESSIONS'; sessions: SessionSummary[] }
  | { type: 'PATCH_SESSION'; sessionId: string; patch: Partial<SessionSummary> }
  | { type: 'SET_SESSION_COUNTS'; counts: SessionCounts }
  | { type: 'SELECT_SESSION'; sessionId: string | null }
  | { type: 'ADD_EVENT'; event: SupervisorEvent }
  | { type: 'ADD_ALERT'; alert: Alert }
  | { type: 'DISMISS_ALERT'; alertId: string }
  | { type: 'ADD_EXPLAINER'; explainer: Explainer }
  | { type: 'SET_MONITOR_STATUS'; status: MonitorStatus }
  | { type: 'SET_LLM_STATUS'; status: LLMStatusData }
  | { type: 'SET_SHOW_SETTINGS'; show: boolean }
  | { type: 'SET_ONBOARDING_COMPLETED'; completed: boolean }
  | { type: 'SET_INTERVENTION_MODE'; enabled: boolean }
  | { type: 'SET_PENDING_INTERVENTION'; alert: Alert | null }
  | { type: 'SET_SHOW_INTERVENTION_COMPOSER'; show: boolean }
  | { type: 'SET_SHOW_INSIGHTS'; show: boolean }
  | { type: 'SET_SHOW_RULES'; show: boolean }
  | { type: 'SET_SHOW_KNOWLEDGE'; show: boolean }
  | { type: 'SET_SESSION_COMPLETED'; sessionId: string }
  | { type: 'ADD_RULE_EVALUATION'; evaluation: RuleEvaluation }
  | { type: 'SET_CURRENT_PHASE'; phase: string | null };

const initialState: AppState = {
  selectedSessionId: null,
  sessions: [],
  sessionCounts: null,
  monitorStatus: null,
  llmStatus: null,
  activeAlerts: [],
  recentExplainers: [],
  supervisorEvents: [],
  ruleEvaluations: [],
  currentPhase: null,
  showSettings: false,
  onboardingCompleted: true, // will be checked on mount
  interventionMode: false,
  pendingIntervention: null,
  showInterventionComposer: false,
  showInsights: false,
  showRules: false,
  showKnowledge: false,
};

function appReducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'SET_SESSIONS': {
      return { ...state, sessions: action.sessions };
    }

    case 'PATCH_SESSION': {
      let found = false;
      const sessions = state.sessions.map((session) => {
        if (session.id !== action.sessionId) return session;
        found = true;
        return { ...session, ...action.patch };
      });
      return found ? { ...state, sessions } : state;
    }

    case 'SET_SESSION_COUNTS':
      return { ...state, sessionCounts: action.counts };

    case 'SELECT_SESSION':
      return { ...state, selectedSessionId: action.sessionId, showSettings: false, showInsights: false, showRules: false, showKnowledge: false };

    case 'ADD_EVENT':
      return {
        ...state,
        supervisorEvents: [...state.supervisorEvents.slice(-99), action.event],
      };

    case 'ADD_ALERT':
      return {
        ...state,
        activeAlerts: [action.alert, ...state.activeAlerts].slice(0, 200),
      };

    case 'DISMISS_ALERT':
      return {
        ...state,
        activeAlerts: state.activeAlerts.map((a) =>
          a.id === action.alertId ? { ...a, dismissed: 1 } : a
        ),
      };

    case 'ADD_EXPLAINER':
      return {
        ...state,
        recentExplainers: [...state.recentExplainers.slice(-99), action.explainer],
      };

    case 'SET_MONITOR_STATUS':
      return { ...state, monitorStatus: action.status };

    case 'SET_LLM_STATUS':
      return { ...state, llmStatus: action.status };

    case 'SET_SHOW_SETTINGS':
      return { ...state, showSettings: action.show, showInsights: false, showRules: false, showKnowledge: false, selectedSessionId: action.show ? null : state.selectedSessionId };

    case 'SET_ONBOARDING_COMPLETED':
      return { ...state, onboardingCompleted: action.completed };

    case 'SET_INTERVENTION_MODE':
      return { ...state, interventionMode: action.enabled };

    case 'SET_PENDING_INTERVENTION':
      return { ...state, pendingIntervention: action.alert, showInterventionComposer: !!action.alert };

    case 'SET_SHOW_INTERVENTION_COMPOSER':
      return { ...state, showInterventionComposer: action.show, pendingIntervention: action.show ? state.pendingIntervention : null };

    case 'SET_SHOW_INSIGHTS':
      return { ...state, showInsights: action.show, showSettings: false, showRules: false, showKnowledge: false, selectedSessionId: action.show ? null : state.selectedSessionId };

    case 'SET_SHOW_RULES':
      return { ...state, showRules: action.show, showSettings: false, showInsights: false, showKnowledge: false, selectedSessionId: action.show ? null : state.selectedSessionId };

    case 'SET_SHOW_KNOWLEDGE':
      return { ...state, showKnowledge: action.show, showSettings: false, showInsights: false, showRules: false, selectedSessionId: action.show ? null : state.selectedSessionId };

    case 'SET_SESSION_COMPLETED':
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, status: 'completed' as const } : s
        ),
      };

    case 'ADD_RULE_EVALUATION':
      return {
        ...state,
        ruleEvaluations: [...state.ruleEvaluations.slice(-19), action.evaluation],
      };

    case 'SET_CURRENT_PHASE':
      return { ...state, currentPhase: action.phase };

    default:
      return state;
  }
}

// ========================================================================
// Context
// ========================================================================

interface AppContextValue {
  state: AppState;
  dispatch: React.Dispatch<Action>;
  refreshSessions: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

// ========================================================================
// Provider
// ========================================================================

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(appReducer, initialState);

  const refreshSessions = useCallback(async () => {
    // The overview is intentionally bounded. Global counts come from the
    // dedicated aggregate endpoint and must never be inferred from this slice.
    const sessions = await window.singularity.sessions.listOverview({ limit: 250, offset: 0 });
    dispatch({ type: 'SET_SESSIONS', sessions: Array.isArray(sessions) ? sessions as SessionSummary[] : [] });
    try {
      const counts = await window.singularity.sessions.counts();
      if (counts) dispatch({ type: 'SET_SESSION_COUNTS', counts });
    } catch { /* counts are cosmetic — ignore */ }
  }, []);

  // Debounced version for high-frequency events (turn, session-idle)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedRefreshSessions = useCallback(() => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      refreshSessions();
      debounceTimer.current = null;
    }, 500);
  }, [refreshSessions]);

  // On mount: fetch initial data + check onboarding
  useEffect(() => {
    refreshSessions();
    window.singularity.monitor.getStatus().then((status) => {
      dispatch({ type: 'SET_MONITOR_STATUS', status });
    });
    window.singularity.llm.getStatus().then((status) => {
      dispatch({ type: 'SET_LLM_STATUS', status });
    });
    window.singularity.settings.get().then((settings) => {
      dispatch({ type: 'SET_ONBOARDING_COMPLETED', completed: settings.onboardingCompleted });
      dispatch({ type: 'SET_INTERVENTION_MODE', enabled: settings.interventionMode });
    });
  }, [refreshSessions]);

  // Subscribe to monitor events
  useEffect(() => {
    return window.singularity.monitor.onEvent((data: MonitorEventData) => {
      if (data.type === 'status-change') {
        window.singularity.monitor.getStatus().then((status) => {
          dispatch({ type: 'SET_MONITOR_STATUS', status });
        });
        // Status sweeps arrive as status-change — keep the session list honest
        debouncedRefreshSessions();
      }
      if (data.type === 'new-session') {
        refreshSessions();
      }
      if (data.type === 'turn'
        || data.type === 'sub-agent-turn'
        || data.type === 'sub-agent-complete'
        || data.type === 'context-compaction'
        || data.type === 'session-idle') {
        debouncedRefreshSessions();
      }
    });
  }, [refreshSessions, debouncedRefreshSessions]);

  // SessionRegistry publishes richer live patches than the persisted overview
  // row (runtime state and current-task summary in particular). Apply those
  // patches immediately instead of waiting for a coarse DB refresh.
  useEffect(() => {
    return window.singularity.sessions.onUpdate((event: SessionUpdateEvent) => {
      dispatch({ type: 'PATCH_SESSION', sessionId: event.sessionId, patch: event.patch });
    });
  }, []);

  // Subscribe to supervisor events
  useEffect(() => {
    return window.singularity.llm.onSupervisorEvent((data: SupervisorEventData) => {
      dispatch({
        type: 'ADD_EVENT',
        event: {
          id: crypto.randomUUID(),
          type: data.type,
          sessionId: data.sessionId,
          message: data.message,
          data: data.data,
          timestamp: Date.now(),
        },
      });

      if (data.type === 'llm-status' && data.data) {
        dispatch({ type: 'SET_LLM_STATUS', status: data.data as LLMStatusData });
      }
      if (data.type === 'alert' && data.data) {
        const alertData = data.data as Alert & { interventionTriggered?: boolean };
        // Status/download/rule lifecycle messages also share this event bus.
        // Only a structurally real finding may enter the attention collection.
        if (typeof alertData.id !== 'string'
            || typeof alertData.session_id !== 'string'
            || typeof alertData.classification !== 'string') {
          return;
        }
        dispatch({ type: 'ADD_ALERT', alert: alertData });
        // Open intervention composer if triggered
        if (alertData.interventionTriggered) {
          dispatch({ type: 'SET_PENDING_INTERVENTION', alert: alertData });
        }
      }
      if (data.type === 'explainer' && data.data) {
        dispatch({ type: 'ADD_EXPLAINER', explainer: data.data as Explainer });
      }
      if (data.type === 'session-title') {
        refreshSessions();
      }
      if (data.type === 'completion-signal' && data.sessionId) {
        dispatch({ type: 'SET_SESSION_COMPLETED', sessionId: data.sessionId });
        refreshSessions();
      }
      if (data.type === 'rule-evaluation' && data.data) {
        const evalData = data.data as { ruleId?: string; ruleName?: string; result?: string; confidence?: number };
        dispatch({
          type: 'ADD_RULE_EVALUATION',
          evaluation: {
            sessionId: data.sessionId || '',
            ruleId: evalData.ruleId || '',
            ruleName: evalData.ruleName,
            result: evalData.result || '',
            confidence: evalData.confidence,
            timestamp: Date.now(),
          },
        });
      }
      if (data.type === 'index-update' && data.data) {
        const indexData = data.data as { currentPhase?: string };
        if (indexData.currentPhase) {
          dispatch({ type: 'SET_CURRENT_PHASE', phase: indexData.currentPhase });
        }
      }
    });
  }, [refreshSessions]);

  return (
    <AppContext.Provider value={{ state, dispatch, refreshSessions }}>
      {children}
    </AppContext.Provider>
  );
}
