/**
 * Shared types for Project Singularity
 */

// ============================================================================
// Content Block Types (from assistant messages)
// ============================================================================

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string | ContentBlock[];
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ThinkingBlock;

// ============================================================================
// Structured Data Types (extracted from tool usage)
// ============================================================================

export interface ToolUse {
  tool_name?: string;
  tool_id?: string;
  id?: string;
  name?: string;
  input?: unknown;
  input_summary?: string;
  status?: string;
  block_id?: string;
  timestamp?: string;
}

export interface FileChange {
  file_path: string;
  action?: 'create' | 'modify' | 'delete';
  lines_changed?: string;
  diff_string?: string;
  lines_added?: number;
  lines_removed?: number;
  content_preview?: string;
  block_id?: string;
}

export interface CommandRun {
  command: string;
  description?: string;
  exit_code?: number;
  output?: string;
  output_preview?: string;
  block_id?: string;
}

export interface ThinkingLog {
  content?: string;
  text?: string;
  block_id?: string;
  timestamp?: string;
}

// ============================================================================
// User Context Types (from user messages)
// ============================================================================

export interface ContextBlock {
  type: 'file_reference' | 'code_selection' | 'image' | 'terminal_selection';
  content: string;
  metadata?: Record<string, unknown>;
}

export interface FileMention {
  path?: string;
  file_path?: string;
  line_range?: string;
  start_line?: number;
  language?: string;
  block_id?: string;
}

export interface CodeSelection {
  file_path: string;
  line_start: number;
  line_end: number;
  content: string;
  language?: string;
}

// ============================================================================
// Turn Type (conversation unit)
// ============================================================================

export interface Turn {
  role: 'user' | 'assistant';
  content: string;

  content_blocks?: ContentBlock[];
  tools_used?: ToolUse[];
  files_changed?: FileChange[];
  commands_run?: CommandRun[];
  thinking_logs?: ThinkingLog[];

  context_blocks?: ContextBlock[];
  files_mentioned?: FileMention[];
  code_selections?: CodeSelection[];
}

// ============================================================================
// Conversation Types
// ============================================================================

export interface ChatMessage {
  uuid: string;
  sender: 'human' | 'assistant';
  created_at: string;
  content: ContentBlock[];
  text: string;
  model?: string;
  attachments?: unknown[];
  files?: unknown[];
}

export interface Conversation {
  uuid: string;
  name: string;
  created_at: string;
  updated_at: string;
  summary?: string;
  chat_messages: ChatMessage[];
  project?: {
    name: string;
  };
}

// ============================================================================
// Singularity: Supervisor Types
// ============================================================================

export enum SupervisorClassification {
  ON_TRACK = 'ON_TRACK',
  DRIFTING = 'DRIFTING',
  DEBUG_LOOP = 'DEBUG_LOOP',
  PLAN_ABANDON = 'PLAN_ABANDON',
  RULE_BREAK = 'RULE_BREAK',
  BLOCKED = 'BLOCKED',
  PHASE_DONE = 'PHASE_DONE',
  SESSION_ENDING = 'SESSION_ENDING',
}

export type AlertSeverity = 'low' | 'medium' | 'high' | 'critical';
export type RuleDetectionMethod = 'pattern' | 'llm' | 'heuristic' | 'composite';

export interface SessionState {
  sessionId: string;
  projectPath: string;
  currentPlanPhase?: string;
  currentPlanStep?: number;
  turnCount: number;
  metrics: Record<string, unknown>;
}

export interface Alert {
  id: string;
  sessionId: string;
  turnNumber: number;
  classification: SupervisorClassification;
  confidence: number;
  reason: string;
  severity: AlertSeverity;
  violatedRules?: string[];
  suggestedAction?: string;
  dismissed: boolean;
  timestamp: string;
}

export interface Rule {
  id: string;
  name: string;
  description?: string;
  category: string;
  severity?: AlertSeverity;
  detectionMethod: RuleDetectionMethod;
  pattern?: string;
  sourceFile?: string;
  enabled: boolean;
}

export interface SessionReport {
  sessionId: string;
  completedPhases: string[];
  efficiency: number;
  learnings: string[];
  handoffPrompt?: string;
}

// ============================================================================
// Multi-Tool Supervision Types
// ============================================================================

export type ToolSource =
  | 'claude-code'
  | 'claude-code-desktop'
  | 'codex'
  | 'opencode'
  | 'cursor'
  | 'vscode-copilot';

export const TOOL_SOURCES: readonly ToolSource[] = [
  'claude-code',
  'claude-code-desktop',
  'codex',
  'opencode',
  'cursor',
  'vscode-copilot',
] as const;

export const DEFAULT_TOOL_SOURCE: ToolSource = 'claude-code';

export type FollowMethod = 'jsonl-tail' | 'sqlite-poll' | 'fs-watch';
export type DeliveryMethod = 'terminal-paste' | 'electron-composer-paste' | 'advisory-only';
export type WindowMatch = 'terminal-running-process' | 'electron-app-frontmost' | 'none';
export type TurnRichness = 'full' | 'partial' | 'low';

export interface ToolCapabilities {
  bulkExtract: boolean;
  followMethod: FollowMethod;
  steerable: boolean;
  delivery: DeliveryMethod;
  canAutoSubmit: boolean;
  windowMatch: WindowMatch;
  turnRichness: TurnRichness;
  subAgents: boolean;
  platforms: Array<'darwin' | 'win32' | 'linux'>;
}

export const TOOL_CAPABILITIES: Record<ToolSource, ToolCapabilities> = {
  'claude-code': {
    bulkExtract: true,
    followMethod: 'jsonl-tail',
    steerable: true,
    delivery: 'terminal-paste',
    canAutoSubmit: true,
    windowMatch: 'terminal-running-process',
    turnRichness: 'full',
    subAgents: true,
    platforms: ['darwin'],
  },
  'claude-code-desktop': {
    bulkExtract: true,
    followMethod: 'jsonl-tail',
    steerable: false,
    delivery: 'advisory-only',
    canAutoSubmit: false,
    windowMatch: 'none',
    turnRichness: 'full',
    subAgents: true,
    platforms: ['darwin'],
  },
  codex: {
    bulkExtract: true,
    followMethod: 'jsonl-tail',
    steerable: false,
    delivery: 'advisory-only',
    canAutoSubmit: false,
    windowMatch: 'terminal-running-process',
    turnRichness: 'partial',
    subAgents: false,
    platforms: ['darwin'],
  },
  opencode: {
    bulkExtract: true,
    followMethod: 'sqlite-poll',
    steerable: false,
    delivery: 'advisory-only',
    canAutoSubmit: false,
    windowMatch: 'terminal-running-process',
    turnRichness: 'partial',
    subAgents: true,
    platforms: ['darwin', 'win32', 'linux'],
  },
  cursor: {
    bulkExtract: true,
    followMethod: 'sqlite-poll',
    steerable: false,
    delivery: 'advisory-only',
    canAutoSubmit: false,
    windowMatch: 'none',
    turnRichness: 'partial',
    subAgents: false,
    platforms: ['darwin'],
  },
  'vscode-copilot': {
    bulkExtract: true,
    followMethod: 'fs-watch',
    steerable: false,
    delivery: 'advisory-only',
    canAutoSubmit: false,
    windowMatch: 'none',
    turnRichness: 'low',
    subAgents: false,
    platforms: ['darwin'],
  },
};

export type InterruptionType = 'inject-message' | 'ask-to-confirm' | 'pause' | 'stop';

export type InterruptionDeliveryStatus =
  | 'queued'
  | 'staged'
  | 'submitted'
  | 'advisory'
  | 'needs-approval'
  | 'failed'
  | 'cancelled';

export interface Interruption {
  id: string;
  sessionId: string;
  type: InterruptionType;
  text: string;
  createdAt: string;
  deliveryStatus: InterruptionDeliveryStatus;
  targetWindowRef?: string;
}

// ============================================================================
// Singularity: Sub-Agent & Task Graph Types
// ============================================================================

export interface TaskAction {
  taskId: string;
  subject?: string;
  description?: string;
  status?: 'pending' | 'in_progress' | 'completed';
  blockedBy?: string[];
  toolUseId?: string;
  timestamp: string;
}

export interface SubAgent {
  agentId: string;
  sessionId: string;
  description: string;
  status: 'running' | 'completed' | 'failed';
  toolsUsed?: string[];
  turnCount: number;
  spawnedAt: string;
  completedAt?: string;
}

export interface TaskGraph {
  tasks: TaskAction[];
  dependencies: Record<string, string[]>;
  subAgents: SubAgent[];
}

// ============================================================================
// Singularity: Context Checkpoint Types
// ============================================================================

export enum CheckpointType {
  PHASE_COMPLETE = 'phase_complete',
  COMPACTION_IMPENDING = 'compaction_impending',
  POST_RESET = 'post_reset',
  INTERVENTION = 'intervention',
  SESSION_END = 'session_end',
}

export interface ContextCheckpoint {
  sessionId: string;
  checkpointType: CheckpointType;
  turnNumber: number;
  timestamp: string;
  currentPhase?: string;
  currentStep?: number;
  completedPhases: string[];
  recentEvents: Array<{ turnNumber: number; type: string; activity: string }>;
  metrics: Record<string, unknown>;
  detectorStates: Record<string, unknown>;
  summary: string;
}

export interface SupervisorContext {
  currentTurn: Turn | null;
  checkpoint: ContextCheckpoint | null;
  relevantRules: Rule[];
  recentCheckpoints: ContextCheckpoint[];
  taskGraph: TaskGraph | null;
}

// ============================================================================
// Singularity: LLM Types
// ============================================================================

export interface ModelInfo {
  id: string;
  name: string;
  size: string;
  minRamGB: number;
  description: string;
}

export interface LLMConfig {
  modelId: string;
  modelName: string;
  port: number;
  temperature: number;
  maxTokens: number;
}

export interface LLMStatus {
  available: boolean;
  ollamaRunning: boolean;
  ollamaVersion?: string;
  modelLoaded: boolean;
  modelName?: string;
  serverRunning: boolean;
  serverPort?: number;
}

export interface LLMResponse {
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  model: string;
  finishReason: string;
}

// ============================================================================
// Singularity: Explainer Types
// ============================================================================

export type ExplainerCategory = 'architecture' | 'code_approach' | 'command' | 'resource' | 'connection' | 'testing' | 'debugging';
export type ExplainerDepth = 'junior' | 'mid' | 'senior';

export interface ExplainerEntry {
  sessionId: string;
  turnIndex: number;
  category: ExplainerCategory;
  title: string;
  content: string;
  depth: ExplainerDepth;
  trigger: string;
  timestamp: string;
}

export interface ExplainerTrigger {
  type: ExplainerCategory;
  turnIndex: number;
  context: {
    toolName?: string;
    filePath?: string;
    command?: string;
    description?: string;
  };
}

// ============================================================================
// Singularity: Session Completion Types
// ============================================================================

export interface SessionCompletionSignal {
  type: 'natural_language' | 'plan_complete' | 'context_decay' | 'diminishing_returns' | 'manual';
  confidence: number;
  reason: string;
  turnNumber: number;
}

export interface HandoffDocument {
  sessionId: string;
  completedWork: string[];
  incompleteWork: string[];
  deviations: string[];
  blockers: string[];
  keyDecisions: string[];
  efficiencyMetrics: {
    totalTurns: number;
    avgTurnsPerPhase: number;
    codexAdherenceScore: number;
  };
  nextSessionPrompt: string;
  compactGuidance: 'compact' | 'clear';
  timestamp: string;
}

// ============================================================================
// RAG Index Types (PageIndex-style hierarchical session tree)
// ============================================================================

export type EvaluationFrequency = 'every_turn' | 'every_n_turns' | 'on_detector_hint' | 'on_phase_change';

export interface IndexNode {
  id: string;
  level: 'phase' | 'topic' | 'action';
  title: string;
  summary: string;
  turnRange: [number, number];
  children: IndexNode[];
  metadata: {
    tools?: string[];
    files?: string[];
    commands?: string[];
    detectorHints?: string[];
  };
}

export interface SessionIndex {
  sessionId: string;
  root: IndexNode[];
  currentPlan?: string;
  lastProcessedTurn: number;
}

export interface RetrievedContext {
  relevantSummaries: string[];
  currentPlan?: string;
  recentActions: string[];
  turnRange: [number, number];
  /** Structured turn data computed from rolling history — concrete counts for LLM evaluation */
  structuredData?: StructuredTurnData;
}

/** Concrete counts and rates extracted from the rolling turn history window. */
export interface StructuredTurnData {
  totalTurns: number;
  assistantTurns: number;
  userTurns: number;
  /** Top commands by frequency: [normalizedCommand, count], sorted desc */
  topCommands: Array<[string, number]>;
  /** Commands mentioned in assistant prose, not executed by a tool */
  mentionedCommands?: Array<[string, number]>;
  /** Top files edited by frequency: [filePath, count], sorted desc */
  topFiles: Array<[string, number]>;
  /** Commands in the recent window (last 30 turns): [normalizedCommand, count] */
  recentCommands: Array<[string, number]>;
  /** Files edited in the recent window (last 30 turns): [filePath, count] */
  recentFiles: Array<[string, number]>;
  /** User correction signals */
  userCorrections: { count: number; excerpts: string[] };
  /** Fraction of assistant turns with meaningful activity (0-1) */
  progressRate: number;
  /** Number of unique files changed */
  uniqueFilesChanged: number;
  /** Last few user messages (truncated) for context */
  recentUserMessages: string[];
  /** Commands with non-zero exit codes: [normalizedCommand, failCount] */
  commandFailures: Array<[string, number]>;
  /** Total number of commands run in the full session */
  commandsRunCount: number;
  /** Progress rate for recent window only (last 30 turns), not diluted by earlier turns */
  recentProgressRate: number;
  /** Count of file edits in the recent window (last 30 turns). 0 = no tangible output recently */
  recentFileEditCount: number;
  /** Ratio of unique commands to total commands in recent window (0-1). Low = circular activity */
  commandDiversity: number;
  /** Count of test commands run in the full session (pnpm test, npm test, pytest, jest, vitest, etc.) */
  testCommandCount: number;
  /** Number of unique files touched in the recent window (last 30 turns). 0 with commands running = busy but stuck */
  recentUniqueFilesChanged: number;
  /** History-window ordinal of the last `git push`, if any (temporal ordering for test-before-push) */
  lastPushTurn?: number;
  /** History-window ordinal of the last test command, if any */
  lastTestTurn?: number;
  /** True when at least one test command ran BEFORE the last push (ordering, not just counts) */
  hasTestBeforeLastPush?: boolean;
}

// ============================================================================
// Rule Evaluation Types (LLM-first evaluation)
// ============================================================================

export type RuleVerdict = 'pass' | 'warning' | 'violation' | 'abstain';

export interface RulePrompt extends Rule {
  evaluationPrompt: string;
  evaluationFrequency: EvaluationFrequency;
  onViolation: {
    action: 'alert' | 'intervene' | 'log';
    interventionTemplate?: string;
  };
}

export interface RuleEvaluationResult {
  ruleId: string;
  ruleName: string;
  verdict: RuleVerdict;
  classification?: SupervisorClassification;
  confidence: number;
  reason: string;
  contextSummary?: string;
}

// ============================================================================
// Summary Engine Types
// ============================================================================

export interface SummaryEntry {
  sessionId: string;
  phase: string;
  content: string;
  category: 'command' | 'infrastructure' | 'architecture' | 'insight';
  turnRange: [number, number];
  timestamp: string;
}

// ============================================================================
// Evidence-grounded Session Review Types
// ============================================================================

/** Evidence kinds accepted by the post-session review pipeline. */
export type SessionReviewEvidenceKind =
  | 'user_ask'
  | 'plan'
  | 'plan_step'
  | 'phase_summary'
  | 'command'
  | 'verification'
  | 'file_change'
  | 'alert'
  | 'rule_evaluation'
  | 'assistant_claim'
  | 'completion_claim'
  | 'user_correction'
  | 'decision'
  | 'plan_deviation';

export type SessionReviewEvidenceOutcome = 'success' | 'failure' | 'neutral' | 'unknown';

/**
 * One immutable fact supplied to the review model. Findings cite these stable
 * IDs; callers render the stored text rather than a model-repeated quote.
 */
export interface SessionReviewEvidenceItem {
  id: string;
  kind: SessionReviewEvidenceKind;
  text: string;
  label?: string;
  turnNumber?: number;
  timestamp?: string;
  outcome?: SessionReviewEvidenceOutcome;
  planStepIds?: string[];
}

/** A stable plan step supplied by the caller, never invented by the review. */
export interface SessionReviewPlanInput {
  id: string;
  title: string;
}

/** Curated, local-only evidence passed to one post-session review call. */
export interface SessionReviewEvidenceBundle {
  schemaVersion: 2;
  sessionId: string;
  sourceTurnCount: number;
  /** Changes when canonical agent/event evidence changes, even without a root turn. */
  sourceRevision?: string;
  goal?: string;
  currentPlan?: string;
  planSteps?: SessionReviewPlanInput[];
  evidence: SessionReviewEvidenceItem[];
}

export type SessionReviewFindingCategory =
  | 'success'
  | 'problem'
  | 'missed'
  | 'deviation'
  | 'decision'
  | 'unfinished';

export type SessionReviewFindingSeverity = 'info' | 'warning' | 'critical';
export type SessionReviewOutcome = 'completed' | 'partial' | 'failed' | 'unknown';
export type SessionReviewPlanStatus = 'on_track' | 'deviated' | 'incomplete' | 'unknown';
export type SessionReviewPlanStepStatus = 'done' | 'partial' | 'missed' | 'deviated' | 'unknown';

export interface SessionReviewFinding {
  id: string;
  category: SessionReviewFindingCategory;
  title: string;
  detail: string;
  severity: SessionReviewFindingSeverity;
  confidence: number;
  evidenceIds: string[];
  planStepIds?: string[];
}

export interface SessionReviewPlanStep {
  id: string;
  title: string;
  status: SessionReviewPlanStepStatus;
  evidenceIds: string[];
}

/**
 * Versioned post-session review persisted in session_reports.report_json.
 * `degraded` means the model was unavailable or its output was unusable; all
 * content then comes from deterministic evidence inspection.
 */
export interface SessionReviewV2 {
  schemaVersion: 2;
  sessionId: string;
  status: 'ready' | 'degraded';
  sourceTurnCount: number;
  sourceRevision?: string;
  generatedAt: string;
  model?: string;
  overview: {
    goal: string;
    outcome: SessionReviewOutcome;
    confidence: number;
  };
  /** Curated immutable evidence referenced by findings and plan steps. */
  evidence: SessionReviewEvidenceItem[];
  findings: SessionReviewFinding[];
  plan: {
    status: SessionReviewPlanStatus;
    completionPct: number | null;
    steps: SessionReviewPlanStep[];
  };
  verification: {
    passed: string[];
    failed: string[];
    missing: string[];
  };
  nextActions: string[];
  handoffPrompt: string;
  limitations: string[];
}

// ============================================================================
// License / Product Tier Types
// ============================================================================

export type ProductTier = 'free' | 'pro';
export type LicenseStatus = 'valid' | 'expired' | 'revoked' | 'inactive';

export interface License {
  key: string;
  tier: ProductTier;
  status: LicenseStatus;
  activatedAt: string;
  lastValidatedAt: string;
  machineId: string;
}

export interface LicenseValidationResult {
  valid: boolean;
  tier: ProductTier;
  reason?: string;
}
