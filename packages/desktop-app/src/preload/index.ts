/**
 * Preload script - bridges renderer to main process via contextBridge
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type InterventionDeliveryEvent, type MonitorEventData, type SessionUpdateEvent, type SupervisorEventData, type SingularityAPI, type CommandDecisionData, type SafetyGateStatus, type UpdateStatusData, type PaymentOrderResult, type PaymentVerifyResult } from '../shared/types';

const api: SingularityAPI = {
  settings: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SETTINGS),
    save: (settings) => ipcRenderer.invoke(IPC_CHANNELS.SAVE_SETTINGS, settings),
  },
  monitor: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GET_MONITOR_STATUS),
    start: () => ipcRenderer.invoke(IPC_CHANNELS.START_MONITOR),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.STOP_MONITOR),
    onEvent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: MonitorEventData) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.MONITOR_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.MONITOR_EVENT, handler);
    },
  },
  llm: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GET_LLM_STATUS),
    startServer: () => ipcRenderer.invoke(IPC_CHANNELS.START_LLM_SERVER),
    stopServer: () => ipcRenderer.invoke(IPC_CHANNELS.STOP_LLM_SERVER),
    downloadModel: (modelId) => ipcRenderer.invoke(IPC_CHANNELS.DOWNLOAD_MODEL, modelId),
    deleteModel: (modelId) => ipcRenderer.invoke(IPC_CHANNELS.DELETE_MODEL, modelId),
    getAvailableModels: () => ipcRenderer.invoke(IPC_CHANNELS.GET_AVAILABLE_MODELS),
    onSupervisorEvent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: SupervisorEventData) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.SUPERVISOR_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SUPERVISOR_EVENT, handler);
    },
  },
  sessions: {
    list: (limit?, offset?) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSIONS, limit, offset),
    counts: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_COUNTS),
    listOverview: (opts?) => ipcRenderer.invoke(IPC_CHANNELS.LIST_SESSIONS_OVERVIEW, opts),
    get: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION, id),
    getTurns: (id, limit?) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_TURNS, id, limit),
    getRunGraph: (primarySessionId) => ipcRenderer.invoke(IPC_CHANNELS.GET_RUN_GRAPH, primarySessionId),
    getThreadEvents: (threadId, limit?, offset?) => ipcRenderer.invoke(IPC_CHANNELS.GET_THREAD_EVENTS, threadId, limit, offset),
    getAlerts: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_ALERTS, id),
    dismissAlert: (alertId) => ipcRenderer.invoke(IPC_CHANNELS.DISMISS_ALERT, alertId),
    getExplainers: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_EXPLAINERS, id),
    searchExplainers: (query) => ipcRenderer.invoke(IPC_CHANNELS.SEARCH_EXPLAINERS, query),
    rateExplainer: (id, rating) => ipcRenderer.invoke(IPC_CHANNELS.RATE_EXPLAINER, id, rating),
    getReport: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_REPORT, id),
    getReview: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_REVIEW, id),
    requestReview: (id) => ipcRenderer.invoke(IPC_CHANNELS.REQUEST_SESSION_REVIEW, id),
    getTaskGraph: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_TASK_GRAPH, id),
    getTurnExplanations: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_TURN_EXPLANATIONS, id),
    generateTitles: () => ipcRenderer.invoke(IPC_CHANNELS.GENERATE_SESSION_TITLES),
    getPlans: (id) => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_PLANS, id),
    subscribe: (id) => ipcRenderer.invoke(IPC_CHANNELS.SUBSCRIBE_SESSION, id),
    unsubscribe: (id) => ipcRenderer.invoke(IPC_CHANNELS.UNSUBSCRIBE_SESSION, id),
    onUpdate: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: SessionUpdateEvent) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.SESSION_UPDATE_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.SESSION_UPDATE_EVENT, handler);
    },
  },
  tools: {
    detect: () => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_DETECT),
    toggle: (source, enabled) => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_TOGGLE, { source, enabled }),
    list: () => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_LIST),
  },
  rules: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.GET_RULES),
    toggle: (id, enabled) => ipcRenderer.invoke(IPC_CHANNELS.TOGGLE_RULE, id, enabled),
    save: (rule) => ipcRenderer.invoke(IPC_CHANNELS.SAVE_RULE, rule),
    delete: (id) => ipcRenderer.invoke(IPC_CHANNELS.DELETE_RULE, id),
    deleteAll: () => ipcRenderer.invoke(IPC_CHANNELS.DELETE_ALL_RULES),
    parseMarkdown: (content) => ipcRenderer.invoke(IPC_CHANNELS.PARSE_MARKDOWN_RULES, content),
    correctionRules: (status) => ipcRenderer.invoke(IPC_CHANNELS.GET_CORRECTION_RULES, status),
    saveCorrectionRule: (rule) => ipcRenderer.invoke(IPC_CHANNELS.SAVE_CORRECTION_RULE, rule),
    setCorrectionRuleStatus: (id, status) => ipcRenderer.invoke(IPC_CHANNELS.SET_CORRECTION_RULE_STATUS, id, status),
  },
  notifications: {
    getConfigs: () => ipcRenderer.invoke(IPC_CHANNELS.GET_NOTIFICATION_CONFIGS),
    saveConfig: (config) => ipcRenderer.invoke(IPC_CHANNELS.SAVE_NOTIFICATION_CONFIG, config),
  },
  window: {
    minimizeToTray: () => ipcRenderer.invoke(IPC_CHANNELS.MINIMIZE_TO_TRAY),
    show: () => ipcRenderer.invoke(IPC_CHANNELS.SHOW_WINDOW),
    quit: () => ipcRenderer.invoke(IPC_CHANNELS.QUIT_APP),
  },
  interventions: {
    get: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.GET_INTERVENTIONS, sessionId),
    execute: (data) => ipcRenderer.invoke(IPC_CHANNELS.EXECUTE_INTERVENTION, data),
    send: (data) => ipcRenderer.invoke(IPC_CHANNELS.SEND_INTERRUPTION, data),
    approve: (interventionId) => ipcRenderer.invoke(IPC_CHANNELS.INTERRUPTION_APPROVE, interventionId),
    dismiss: (interventionId) => ipcRenderer.invoke(IPC_CHANNELS.INTERRUPTION_DISMISS, interventionId),
    onDelivery: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: InterventionDeliveryEvent) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.INTERRUPTION_DELIVERY_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.INTERRUPTION_DELIVERY_EVENT, handler);
    },
    updateEffectiveness: (id, effective, classificationAfter) =>
      ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INTERVENTION_EFFECTIVENESS, id, effective, classificationAfter),
  },
  insights: {
    getSessionStats: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_STATS),
    getMostViolatedRules: () => ipcRenderer.invoke(IPC_CHANNELS.GET_MOST_VIOLATED_RULES),
    getInterventionEffectiveness: () => ipcRenderer.invoke(IPC_CHANNELS.GET_INTERVENTION_EFFECTIVENESS),
    getSessionPatterns: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SESSION_PATTERNS),
    applyPattern: (id) => ipcRenderer.invoke(IPC_CHANNELS.APPLY_PATTERN, id),
    getAlertTuning: () => ipcRenderer.invoke(IPC_CHANNELS.GET_ALERT_TUNING),
    updateSensitivityOffset: (classification, offset) =>
      ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SENSITIVITY_OFFSET, classification, offset),
    incrementAlertDismiss: (classification) =>
      ipcRenderer.invoke(IPC_CHANNELS.INCREMENT_ALERT_DISMISS, classification),
  },
  onboarding: {
    getHardwareInfo: () => ipcRenderer.invoke(IPC_CHANNELS.GET_HARDWARE_INFO),
    verifyConnection: () => ipcRenderer.invoke(IPC_CHANNELS.VERIFY_CONNECTION),
    detectTools: () => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_DETECT),
    setToolEnabled: (source, enabled) => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_TOGGLE, { source, enabled }),
    loadRulesFiles: (paths) => ipcRenderer.invoke(IPC_CHANNELS.LOAD_RULES_FILES, paths),
    pickFiles: () => ipcRenderer.invoke(IPC_CHANNELS.PICK_FILES),
  },
  pill: {
    toggle: () => ipcRenderer.invoke(IPC_CHANNELS.TOGGLE_PILL),
    onUpdate: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.PILL_UPDATE_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.PILL_UPDATE_EVENT, handler);
    },
    setExpanded: (expanded) => ipcRenderer.invoke(IPC_CHANNELS.SET_PILL_EXPANDED, expanded),
  },
  accessibility: {
    check: () => ipcRenderer.invoke(IPC_CHANNELS.CHECK_ACCESSIBILITY),
    request: () => ipcRenderer.invoke(IPC_CHANNELS.REQUEST_ACCESSIBILITY),
  },
  caffeine: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.CAFFEINE_STATUS),
  },
  ruleEvaluations: {
    submitFeedback: (evaluationId, feedback) =>
      ipcRenderer.invoke(IPC_CHANNELS.SUBMIT_RULE_FEEDBACK, evaluationId, feedback),
    getAdjustments: () => ipcRenderer.invoke(IPC_CHANNELS.GET_RULE_ADJUSTMENTS),
    getEvaluations: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.GET_RULE_EVALUATIONS, sessionId),
  },
  license: {
    activate: (key) => ipcRenderer.invoke(IPC_CHANNELS.ACTIVATE_LICENSE, key),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GET_LICENSE_STATUS),
    deactivate: () => ipcRenderer.invoke(IPC_CHANNELS.DEACTIVATE_LICENSE),
  },
  payment: {
    createOrder: () => ipcRenderer.invoke(IPC_CHANNELS.CREATE_ORDER) as Promise<PaymentOrderResult>,
    verifyPayment: (orderId, paymentId, signature) =>
      ipcRenderer.invoke(IPC_CHANNELS.VERIFY_PAYMENT, orderId, paymentId, signature) as Promise<PaymentVerifyResult>,
  },
  codex: {
    search: (query: string, limit?: number) => ipcRenderer.invoke(IPC_CHANNELS.CODEX_SEARCH, query, limit),
    readPage: (pageId: string) => ipcRenderer.invoke(IPC_CHANNELS.CODEX_READ_PAGE, pageId),
    listPages: (type?: string) => ipcRenderer.invoke(IPC_CHANNELS.CODEX_LIST_PAGES, type),
    getStats: () => ipcRenderer.invoke(IPC_CHANNELS.CODEX_STATS),
    getProcessingProgress: () => ipcRenderer.invoke(IPC_CHANNELS.CODEX_PROCESSING_PROGRESS),
    query: (question: string) => ipcRenderer.invoke(IPC_CHANNELS.CODEX_QUERY, question),
  },
  knowledge: {
    dashboard: () => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_DASHBOARD),
    rebuild: () => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_REBUILD),
    search: (request) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SEARCH, request),
    ask: (request) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_ASK, request),
    session: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SESSION, sessionId),
    confirmScope: (candidateId, action, projectCandidateId) =>
      ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_CONFIRM_SCOPE, { candidateId, action, projectCandidateId }),
    maintain: (nodeId, action, reason) =>
      ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_MAINTAIN, { nodeId, action, reason }),
    clientStatus: () => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_CLIENT_STATUS),
    installClient: (client) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_CLIENT_INSTALL, client),
    uninstallClient: (client) => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_CLIENT_UNINSTALL, client),
    onProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: Parameters<typeof callback>[0]) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.KNOWLEDGE_PROGRESS_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.KNOWLEDGE_PROGRESS_EVENT, handler);
    },
  },
  safety: {
    getDecisions: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.GET_COMMAND_DECISIONS, sessionId),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GET_SAFETY_STATUS),
    toggle: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.TOGGLE_SAFETY_GATE, enabled),
  },
  updates: {
    checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.CHECK_FOR_UPDATES),
    downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.DOWNLOAD_UPDATE),
    installUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.INSTALL_UPDATE),
    getAppVersion: () => ipcRenderer.invoke(IPC_CHANNELS.GET_APP_VERSION),
    onUpdateStatus: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: UpdateStatusData) => callback(data);
      ipcRenderer.on(IPC_CHANNELS.UPDATE_STATUS_EVENT, handler);
      return () => ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATUS_EVENT, handler);
    },
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld('singularity', api);
