/**
 * Shared types between main and renderer processes
 */

import type { InterruptionDeliveryStatus, SessionReviewV2, SessionRuntimeState, ToolSource } from '@singularity/core';
import type { RunGraph as DbRunGraph, ThreadEventRow as DbThreadEventRow } from '@singularity/db';

/** Renderer-safe structural view of a canonical run and its thread/agent lineage. */
export type CanonicalRunGraph = DbRunGraph;

/** A single canonical event. Payloads remain paged through the sessions API. */
export type CanonicalThreadEvent = DbThreadEventRow;

export interface Settings {
  monitorEnabled: boolean;
  pollInterval: number;
  startMinimized: boolean;
  showInDock: boolean;
  explainerDepth: 'junior' | 'mid' | 'senior';
  explainerEnabled: boolean;
  notificationsEnabled: boolean;
  soundEnabled: boolean;
  notificationSeverityThreshold: 'low' | 'medium' | 'high' | 'critical';
  interventionMode: boolean;
  alertSensitivity: number; // -1.0 to 1.0
  onboardingCompleted: boolean;
  onboardingStep: number;
  pillVisible: boolean;
  caffeineAutoMode: boolean;
  theme: 'dark' | 'light';
  safetyGateEnabled: boolean;
  autoCheckUpdates: boolean;
  claudeCodeEnabled: boolean;
  claudeCodeDesktopEnabled: boolean;
  codexEnabled: boolean;
  cursorEnabled: boolean;
  vscodeCopilotEnabled: boolean;
}

export const defaultSettings: Settings = {
  monitorEnabled: false,
  pollInterval: 1000,
  startMinimized: false,
  showInDock: true,
  explainerDepth: 'mid',
  explainerEnabled: true,
  notificationsEnabled: true,
  soundEnabled: true,
  notificationSeverityThreshold: 'medium',
  interventionMode: false,
  alertSensitivity: 0,
  onboardingCompleted: false,
  onboardingStep: 0,
  pillVisible: false,
  caffeineAutoMode: true,
  theme: 'dark',
  safetyGateEnabled: true,
  autoCheckUpdates: true,
  claudeCodeEnabled: true,
  claudeCodeDesktopEnabled: false,
  codexEnabled: true,
  cursorEnabled: true,
  vscodeCopilotEnabled: true,
};

export interface SessionSummary {
  id: string;
  project_path: string;
  title?: string;
  intent?: string;
  started_at: string;
  ended_at?: string;
  status: 'active' | 'idle' | 'completed' | 'abandoned';
  supervised: number;
  session_type?: 'chat' | 'agent' | 'sub_agent';
  ide_source?: ToolSource;
  turn_count: number;
  plan_completion_pct: number;
  codex_adherence_pct: number;
  last_activity_at?: string;
  last_turn_at?: string;
  runtime_state?: SessionRuntimeState;
  live?: boolean;
  active_alert_count?: number;
  current_task_summary?: string;
  last_classification?: string;
  tool_external_id?: string;
  /** Canonical run identity and aggregates, present when lineage has been projected. */
  run_id?: string;
  thread_count?: number;
  agent_count?: number;
  context_segment_count?: number;
  event_count?: number;
  user_message_count?: number;
  assistant_message_count?: number;
  active_agent_count?: number;
}

export interface SessionCounts {
  active: number;
  today: number;
  total: number;
}

export interface ToolConnectionStatus {
  source: ToolSource;
  installed: boolean;
  dataPathFound: boolean;
  enabled: boolean;
  liveSessionCount: number;
  connected?: boolean;
  lastSeenAt?: string;
  lastError?: string;
}

export interface SessionUpdateEvent {
  sessionId: string;
  patch: Partial<SessionSummary>;
  reason: 'turn' | 'classification' | 'title' | 'plan' | 'alert' | 'status' | 'live' | 'intervention-delivery';
}

export interface InterventionDeliveryEvent {
  interventionId: number;
  sessionId: string;
  deliveryStatus: InterruptionDeliveryStatus;
  error?: string;
}

export interface MonitorStatus {
  running: boolean;
  lastMessage?: string;
  error?: string;
  sessionCount?: number;
  activeSessionIds?: string[];       // All currently active sessions
  activeSessionId?: string;          // Backward compat: first active session
  activeProcessCount?: number;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  size: string;
  description: string;
  minRamGB: number;
  downloaded: boolean;
}

export interface LLMStatusData {
  available: boolean;
  ollamaRunning: boolean;
  ollamaVersion?: string;
  modelLoaded: boolean;
  modelName?: string;
  serverRunning: boolean;
  /** The runtime is reachable but the model has not completed its readiness probe yet. */
  warmingUp?: boolean;
  /** Pending local inference requests, when reported by the worker. */
  queueDepth?: number;
  availableModels?: ModelCatalogEntry[];
  error?: string;
}

export interface SupervisorEventData {
  type: 'classification' | 'alert' | 'llm-status' | 'explainer' | 'turn-explanation' | 'completion-signal' | 'session-plan' | 'session-plan-visual' | 'session-title' | 'session-review' | 'rule-evaluation' | 'index-update' | 'plan-completion' | 'plan-relevance' | 'codex-progress' | 'catchup-status';
  sessionId?: string;
  message?: string;
  data?: unknown;
}

export interface CodexProcessingProgress {
  processed: number;
  total: number;
  currentSession?: string;
  running: boolean;
}

export interface CodexQueryResult {
  answer: string;
  sources: Array<{
    id: string;
    title: string;
    type: string;
  }>;
  error?: string;
}

export type KnowledgeLifecycle = 'active' | 'superseded' | 'contested' | 'stale' | 'archived';
export type KnowledgeStage = 'discovery' | 'planning' | 'coding' | 'testing' | 'verification' | 'git' | 'release';
export type KnowledgeClient = 'codex' | 'claude' | 'opencode' | 'vscode';

export interface KnowledgeRepoSummary {
  id: string;
  name: string;
  root: string;
  remote?: string;
  nodeCount: number;
  sessionCount: number;
  staleCount: number;
  kindCounts: Record<string, number>;
  lastConfirmedAt?: string;
}

export interface KnowledgeProjectSummary {
  id: string;
  name: string;
  root: string;
  aliases: string[];
  nodeCount: number;
  sessionCount: number;
  staleCount: number;
  contestedCount: number;
  kindCounts: Record<string, number>;
  lastConfirmedAt?: string;
  repos: KnowledgeRepoSummary[];
}

export interface KnowledgeDiscoveryCandidate {
  candidateId: string;
  scope: 'project' | 'repo';
  root?: string;
  remote?: string;
  aliases: string[];
  confidence: number;
  status: 'unresolved' | 'ambiguous' | 'confirmed' | 'merged' | 'rejected';
  sessionCount: number;
  reason: string;
}

export interface KnowledgeClientStatus {
  client: KnowledgeClient;
  label: string;
  detected: boolean;
  installed: boolean;
  healthy: boolean;
  configPath?: string;
  lastCheckedAt: string;
  detail: string;
  installMode: 'automatic' | 'guided';
  instructions?: string[];
}

export interface KnowledgeNodeSummary {
  id: string;
  kind: string;
  title: string;
  summary: string;
  lifecycle: KnowledgeLifecycle;
  projectId: string;
  repoId?: string;
  stages: KnowledgeStage[];
  evidenceCount: number;
  sessionIds: string[];
  updatedAt: string;
  lastConfirmedAt?: string;
}

export interface KnowledgeDashboardData {
  vaultPath: string;
  totalSessions: number;
  capturedSessions: number;
  failedSessions: number;
  unresolvedSessions: number;
  redactionCount: number;
  totalNodes: number;
  activeNodes: number;
  staleNodes: number;
  contestedNodes: number;
  archivedNodes: number;
  lastRebuiltAt?: string;
  running: boolean;
  currentSession?: string;
  projects: KnowledgeProjectSummary[];
  candidates: KnowledgeDiscoveryCandidate[];
  clients: KnowledgeClientStatus[];
  recentNodes: KnowledgeNodeSummary[];
}

export interface KnowledgeSessionData {
  sessionId: string;
  title: string;
  projectId?: string;
  repoId?: string;
  captureStatus: 'captured' | 'unresolved' | 'failed' | 'pending';
  capturedAt?: string;
  failure?: string;
  nodes: KnowledgeNodeSummary[];
}

export interface KnowledgeSearchRequest {
  query: string;
  projectId: string;
  repoId?: string;
  traversalScope?: 'repo' | 'project';
  stage?: KnowledgeStage;
  includeHistorical?: boolean;
  limit?: number;
}

export interface KnowledgeChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface KnowledgeAskRequest {
  question: string;
  projectId: string;
  repoId?: string;
  traversalScope?: 'repo' | 'project';
  history?: KnowledgeChatTurn[];
}

export interface KnowledgeAskResult {
  answer: string;
  sources: KnowledgeNodeSummary[];
  scopeLabel: string;
  model: string;
}

export interface KnowledgeInstallResult {
  success: boolean;
  status: KnowledgeClientStatus;
  requiresUserAction?: boolean;
  instructions?: string[];
  error?: string;
}

export const IPC_CHANNELS = {
  // Settings
  GET_SETTINGS: 'get-settings',
  SAVE_SETTINGS: 'save-settings',

  // Monitor
  GET_MONITOR_STATUS: 'get-monitor-status',
  START_MONITOR: 'start-monitor',
  STOP_MONITOR: 'stop-monitor',
  MONITOR_EVENT: 'monitor-event',

  // LLM / Inference
  GET_LLM_STATUS: 'get-llm-status',
  START_LLM_SERVER: 'start-llm-server',
  STOP_LLM_SERVER: 'stop-llm-server',
  DOWNLOAD_MODEL: 'download-model',
  DELETE_MODEL: 'delete-model',
  GET_AVAILABLE_MODELS: 'get-available-models',
  SUPERVISOR_EVENT: 'supervisor-event',

  // Codex
  CODEX_SEARCH: 'codex-search',
  CODEX_READ_PAGE: 'codex-read-page',
  CODEX_LIST_PAGES: 'codex-list-pages',
  CODEX_STATS: 'codex-stats',
  CODEX_PROCESSING_PROGRESS: 'codex-processing-progress',
  CODEX_QUERY: 'codex-query',

  // Project/repository-scoped knowledge graph
  KNOWLEDGE_DASHBOARD: 'knowledge:dashboard',
  KNOWLEDGE_REBUILD: 'knowledge:rebuild',
  KNOWLEDGE_SEARCH: 'knowledge:search',
  KNOWLEDGE_ASK: 'knowledge:ask',
  KNOWLEDGE_SESSION: 'knowledge:session',
  KNOWLEDGE_CONFIRM_SCOPE: 'knowledge:confirm-scope',
  KNOWLEDGE_MAINTAIN: 'knowledge:maintain',
  KNOWLEDGE_CLIENT_STATUS: 'knowledge:client-status',
  KNOWLEDGE_CLIENT_INSTALL: 'knowledge:client-install',
  KNOWLEDGE_CLIENT_UNINSTALL: 'knowledge:client-uninstall',
  KNOWLEDGE_PROGRESS_EVENT: 'knowledge:progress',

  // Window
  MINIMIZE_TO_TRAY: 'minimize-to-tray',
  SHOW_WINDOW: 'show-window',
  QUIT_APP: 'quit-app',

  // Sessions (DB queries)
  GET_SESSIONS: 'get-sessions',
  GET_SESSION_COUNTS: 'get-session-counts',
  GET_SESSION: 'get-session',
  GET_SESSION_TURNS: 'get-session-turns',
  GET_RUN_GRAPH: 'sessions:get-run-graph',
  GET_THREAD_EVENTS: 'sessions:get-thread-events',
  GET_SESSION_ALERTS: 'get-session-alerts',
  DISMISS_ALERT: 'dismiss-alert',
  GET_SESSION_EXPLAINERS: 'get-session-explainers',
  SEARCH_EXPLAINERS: 'search-explainers',
  RATE_EXPLAINER: 'rate-explainer',
  GET_SESSION_REPORT: 'get-session-report',
  GET_SESSION_REVIEW: 'get-session-review',
  REQUEST_SESSION_REVIEW: 'request-session-review',
  GET_TASK_GRAPH: 'get-task-graph',
  GET_TURN_EXPLANATIONS: 'get-turn-explanations',
  GENERATE_SESSION_TITLES: 'generate-session-titles',
  GET_SESSION_PLANS: 'get-session-plans',
  LIST_SESSIONS_OVERVIEW: 'sessions:list-overview',
  SESSION_UPDATE_EVENT: 'sessions:update',
  SUBSCRIBE_SESSION: 'sessions:subscribe',
  UNSUBSCRIBE_SESSION: 'sessions:unsubscribe',

  // Tools
  TOOLS_DETECT: 'tools:detect',
  TOOLS_TOGGLE: 'tools:toggle',
  TOOLS_LIST: 'tools:list',

  // Rules
  GET_RULES: 'get-rules',
  TOGGLE_RULE: 'toggle-rule',
  SAVE_RULE: 'save-rule',
  DELETE_RULE: 'delete-rule',
  DELETE_ALL_RULES: 'delete-all-rules',
  PARSE_MARKDOWN_RULES: 'parse-markdown-rules',
  GET_CORRECTION_RULES: 'get-correction-rules',
  SAVE_CORRECTION_RULE: 'save-correction-rule',
  SET_CORRECTION_RULE_STATUS: 'set-correction-rule-status',

  // Notification Config
  GET_NOTIFICATION_CONFIGS: 'get-notification-configs',
  SAVE_NOTIFICATION_CONFIG: 'save-notification-config',

  // Interventions
  GET_INTERVENTIONS: 'get-interventions',
  EXECUTE_INTERVENTION: 'execute-intervention',
  SEND_INTERRUPTION: 'interruption:send',
  INTERRUPTION_DELIVERY_EVENT: 'interruption:delivery',
  INTERRUPTION_APPROVE: 'interruption:approve',
  INTERRUPTION_DISMISS: 'interruption:dismiss',
  UPDATE_INTERVENTION_EFFECTIVENESS: 'update-intervention-effectiveness',

  // Insights
  GET_SESSION_STATS: 'get-session-stats',
  GET_MOST_VIOLATED_RULES: 'get-most-violated-rules',
  GET_INTERVENTION_EFFECTIVENESS: 'get-intervention-effectiveness',
  GET_SESSION_PATTERNS: 'get-session-patterns',
  APPLY_PATTERN: 'apply-pattern',
  GET_ALERT_TUNING: 'get-alert-tuning',
  UPDATE_SENSITIVITY_OFFSET: 'update-sensitivity-offset',
  INCREMENT_ALERT_DISMISS: 'increment-alert-dismiss',

  // Onboarding
  GET_HARDWARE_INFO: 'get-hardware-info',
  VERIFY_CONNECTION: 'verify-connection',
  LOAD_RULES_FILES: 'load-rules-files',
  PICK_FILES: 'pick-files',

  // Pill
  TOGGLE_PILL: 'toggle-pill',
  UPDATE_PILL: 'update-pill',
  PILL_UPDATE_EVENT: 'pill-update',
  SET_PILL_EXPANDED: 'set-pill-expanded',

  // Accessibility
  CHECK_ACCESSIBILITY: 'check-accessibility',
  REQUEST_ACCESSIBILITY: 'request-accessibility',

  // Caffeine
  CAFFEINE_STATUS: 'caffeine-status',

  // Rule Evaluations & Self-Evolution
  SUBMIT_RULE_FEEDBACK: 'submit-rule-feedback',
  GET_RULE_ADJUSTMENTS: 'get-rule-adjustments',
  GET_RULE_EVALUATIONS: 'get-rule-evaluations',

  // License
  ACTIVATE_LICENSE: 'activate-license',
  GET_LICENSE_STATUS: 'get-license-status',
  DEACTIVATE_LICENSE: 'deactivate-license',

  // Safety Gate
  GET_COMMAND_DECISIONS: 'get-command-decisions',
  GET_SAFETY_STATUS: 'get-safety-status',
  TOGGLE_SAFETY_GATE: 'toggle-safety-gate',

  // Payment
  CREATE_ORDER: 'create-order',
  VERIFY_PAYMENT: 'verify-payment',

  // Updates
  CHECK_FOR_UPDATES: 'check-for-updates',
  DOWNLOAD_UPDATE: 'download-update',
  INSTALL_UPDATE: 'install-update',
  GET_APP_VERSION: 'get-app-version',
  UPDATE_STATUS_EVENT: 'update-status',
} as const;

// Augment window type
declare global {
  interface Window {
    singularity: SingularityAPI;
  }
}

export interface SingularityAPI {
  settings: {
    get: () => Promise<Settings>;
    save: (settings: Partial<Settings>) => Promise<Settings>;
  };
  monitor: {
    getStatus: () => Promise<MonitorStatus>;
    start: () => Promise<{ success: boolean; error?: string }>;
    stop: () => Promise<{ success: boolean }>;
    onEvent: (callback: (data: MonitorEventData) => void) => () => void;
  };
  llm: {
    getStatus: () => Promise<LLMStatusData>;
    startServer: () => Promise<{ success: boolean; error?: string }>;
    stopServer: () => Promise<{ success: boolean }>;
    downloadModel: (modelId: string) => Promise<{ success: boolean; error?: string }>;
    deleteModel: (modelDir: string) => Promise<{ success: boolean; error?: string }>;
    getAvailableModels: () => Promise<ModelCatalogEntry[]>;
    onSupervisorEvent: (callback: (data: SupervisorEventData) => void) => () => void;
  };
  sessions: {
    list: (limit?: number, offset?: number) => Promise<SessionSummary[]>;
    counts: () => Promise<SessionCounts>;
    listOverview: (opts?: { tool?: ToolSource; limit?: number; offset?: number }) => Promise<SessionSummary[]>;
    get: (id: string) => Promise<SessionSummary | null>;
    getTurns: (id: string, limit?: number) => Promise<unknown[]>;
    getRunGraph: (primarySessionId: string) => Promise<CanonicalRunGraph | null>;
    getThreadEvents: (threadId: string, limit?: number, offset?: number) => Promise<CanonicalThreadEvent[]>;
    getAlerts: (id: string) => Promise<unknown[]>;
    dismissAlert: (alertId: string) => Promise<void>;
    getExplainers: (id: string) => Promise<unknown[]>;
    searchExplainers: (query: string) => Promise<unknown[]>;
    rateExplainer: (id: number, rating: number) => Promise<void>;
    getReport: (id: string) => Promise<unknown | null>;
    getReview: (id: string) => Promise<SessionReviewV2 | null>;
    requestReview: (id: string) => Promise<SessionReviewV2>;
    getTaskGraph: (id: string) => Promise<{ tasks: unknown[]; subAgents: unknown[] }>;
    getTurnExplanations: (id: string) => Promise<unknown[]>;
    generateTitles: () => Promise<void>;
    getPlans: (id: string) => Promise<unknown[]>;
    subscribe: (id: string) => Promise<void>;
    unsubscribe: (id: string) => Promise<void>;
    onUpdate: (callback: (data: SessionUpdateEvent) => void) => () => void;
  };
  tools: {
    detect: () => Promise<ToolConnectionStatus[]>;
    toggle: (source: ToolSource, enabled: boolean) => Promise<ToolConnectionStatus>;
    list: () => Promise<ToolConnectionStatus[]>;
  };
  rules: {
    list: () => Promise<unknown[]>;
    toggle: (id: string, enabled: boolean) => Promise<void>;
    save: (rule: unknown) => Promise<void>;
    delete: (id: string) => Promise<void>;
    deleteAll: () => Promise<void>;
    parseMarkdown: (content: string) => Promise<unknown[]>;
    correctionRules: (status?: 'proposed' | 'active' | 'muted') => Promise<unknown[]>;
    saveCorrectionRule: (rule: unknown) => Promise<void>;
    setCorrectionRuleStatus: (id: string, status: 'proposed' | 'active' | 'muted') => Promise<void>;
  };
  notifications: {
    getConfigs: () => Promise<unknown[]>;
    saveConfig: (config: unknown) => Promise<void>;
  };
  window: {
    minimizeToTray: () => Promise<void>;
    show: () => Promise<void>;
    quit: () => Promise<void>;
  };
  interventions: {
    get: (sessionId: string) => Promise<unknown[]>;
    execute: (data: {
      sessionId: string;
      alertId?: string;
      promptText: string;
      timing: 'immediate' | 'after_next_turn';
      delivery: 'type_only' | 'type_and_submit';
      classificationBefore?: string;
    }) => Promise<{ success: boolean; error?: string }>;
    send: (data: {
      sessionId: string;
      promptText: string;
      delivery?: 'type_only' | 'type_and_submit';
    }) => Promise<{ success: boolean; error?: string; interventionId?: number }>;
    approve: (interventionId: number) => Promise<{ success: boolean; error?: string }>;
    dismiss: (interventionId: number) => Promise<{ success: boolean; error?: string }>;
    onDelivery: (callback: (data: InterventionDeliveryEvent) => void) => () => void;
    updateEffectiveness: (id: number, effective: boolean, classificationAfter: string) => Promise<void>;
  };
  insights: {
    getSessionStats: () => Promise<unknown>;
    getMostViolatedRules: () => Promise<unknown[]>;
    getInterventionEffectiveness: () => Promise<unknown>;
    getSessionPatterns: () => Promise<unknown[]>;
    applyPattern: (id: number) => Promise<void>;
    getAlertTuning: () => Promise<unknown[]>;
    updateSensitivityOffset: (classification: string, offset: number) => Promise<void>;
    incrementAlertDismiss: (classification: string) => Promise<void>;
  };
  onboarding: {
    getHardwareInfo: () => Promise<HardwareInfo>;
    verifyConnection: () => Promise<ConnectionStatus>;
    detectTools: () => Promise<ToolConnectionStatus[]>;
    setToolEnabled: (source: ToolSource, enabled: boolean) => Promise<ToolConnectionStatus>;
    loadRulesFiles: (paths: string[]) => Promise<{ count: number }>;
    pickFiles: () => Promise<string[]>;
  };
  pill: {
    toggle: () => Promise<void>;
    onUpdate: (callback: (data: unknown) => void) => () => void;
    setExpanded: (expanded: boolean) => Promise<void>;
  };
  accessibility: {
    check: () => Promise<boolean>;
    request: () => Promise<boolean>;
  };
  caffeine: {
    getStatus: () => Promise<{ active: boolean }>;
  };
  ruleEvaluations: {
    submitFeedback: (evaluationId: string, feedback: 'correct' | 'false_positive') => Promise<void>;
    getAdjustments: () => Promise<unknown[]>;
    getEvaluations: (sessionId: string) => Promise<unknown[]>;
  };
  license: {
    activate: (key: string) => Promise<LicenseActivationResult>;
    getStatus: () => Promise<LicenseStatusData>;
    deactivate: () => Promise<void>;
  };
  payment: {
    createOrder: () => Promise<PaymentOrderResult>;
    verifyPayment: (orderId: string, paymentId: string, signature: string) => Promise<PaymentVerifyResult>;
  };
  codex: {
    search: (query: string, limit?: number) => Promise<unknown[]>;
    readPage: (pageId: string) => Promise<unknown>;
    listPages: (type?: string) => Promise<unknown[]>;
    getStats: () => Promise<unknown>;
    getProcessingProgress: () => Promise<CodexProcessingProgress>;
    query: (question: string) => Promise<CodexQueryResult>;
  };
  knowledge: {
    dashboard: () => Promise<KnowledgeDashboardData>;
    rebuild: () => Promise<{ started: boolean }>;
    search: (request: KnowledgeSearchRequest) => Promise<KnowledgeNodeSummary[]>;
    ask: (request: KnowledgeAskRequest) => Promise<KnowledgeAskResult>;
    session: (sessionId: string) => Promise<KnowledgeSessionData | null>;
    confirmScope: (candidateId: string, action: 'confirm' | 'reject', projectCandidateId?: string) => Promise<KnowledgeDashboardData>;
    maintain: (nodeId: string, action: 'reconfirm' | 'mark_stale' | 'archive' | 'restore', reason: string) => Promise<KnowledgeNodeSummary>;
    clientStatus: () => Promise<KnowledgeClientStatus[]>;
    installClient: (client: KnowledgeClient) => Promise<KnowledgeInstallResult>;
    uninstallClient: (client: KnowledgeClient) => Promise<KnowledgeInstallResult>;
    onProgress: (callback: (data: KnowledgeDashboardData) => void) => () => void;
  };
  safety: {
    getDecisions: (sessionId: string) => Promise<CommandDecisionData[]>;
    getStatus: () => Promise<SafetyGateStatus>;
    toggle: (enabled: boolean) => Promise<{ success: boolean }>;
  };
  updates: {
    checkForUpdates: () => Promise<void>;
    downloadUpdate: () => Promise<void>;
    installUpdate: () => Promise<void>;
    getAppVersion: () => Promise<string>;
    onUpdateStatus: (callback: (data: UpdateStatusData) => void) => () => void;
  };
  platform: NodeJS.Platform;
}

export interface UpdateStatusData {
  status: 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error';
  version?: string;
  releaseNotes?: string | null;
  percent?: number;
  error?: string;
}

export interface CommandDecisionData {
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

export interface SafetyGateStatus {
  serverRunning: boolean;
  hookInstalled: boolean;
  enabled: boolean;
}

export interface HardwareInfo {
  cpuModel: string;
  cpuCores: number;
  totalMemoryGB: number;
  arch: string;
  platform: string;
  recommendedModel: string;
}

export interface ConnectionStatus {
  claudeProjectsDir: boolean;
  jsonlAccess: boolean;
  activeSessionDetected: boolean;
}

export interface MonitorEventData {
  type: 'turn' | 'new-session' | 'sub-agent-turn' | 'sub-agent-complete' | 'task-action' | 'context-compaction' | 'session-idle' | 'status-change' | 'error';
  sessionId?: string;
  tool?: ToolSource;
  agentId?: string;
  message?: string;
  data?: unknown;
}

export interface PaymentOrderResult {
  orderId: string;
  amount: number;
  currency: string;
  keyId: string;
  error?: string;
}

export interface PaymentVerifyResult {
  success: boolean;
  licenseKey?: string;
  error?: string;
}

export interface LicenseActivationResult {
  success: boolean;
  tier: 'free' | 'pro';
  error?: string;
}

export interface LicenseStatusData {
  tier: 'free' | 'pro';
  licenseKey?: string;
  activatedAt?: string;
  status: 'valid' | 'expired' | 'revoked' | 'inactive' | 'none';
}
