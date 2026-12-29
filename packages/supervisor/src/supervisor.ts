/**
 * Main Supervisor - Orchestrates the RAG + LLM supervision pipeline
 *
 * Pipeline: Feed turn → Build/update index → Evaluate rules on cadence → alert
 *
 * Every turn is fed to the session index builder and the live detector tiers
 * (watchdog / semantic / ledger, via DetectorRunner). On cadence (every N
 * turns), the evaluator builds deterministic candidates and adjudicates each
 * with one evidence-quoting LLM call (abstain allowed). Doctrine: deterministic
 * detection → LLM adjudication over quoted evidence → abstention.
 */

import type { LLMClient } from '@singularity/llm';
import {
  buildCorrectionClassificationPrompt,
  buildPlanChangePrompt,
  buildPlanCompletionPrompt,
  buildOriginalPlanRelevancePrompt,
} from '@singularity/llm';
import type { RuleEngine } from '@singularity/rules';
import { SessionIndexBuilder, ContextRetriever } from '@singularity/rag';
import type { SessionIndex } from '@singularity/rag';
import {
  SupervisorClassification,
  containsNormalized,
  type Turn,
  type ExplainerEntry,
  type ExplainerDepth,
  type SessionCompletionSignal,
  type RuleEvaluationResult,
  type StructuredTurnData,
} from '@singularity/core';
import { Evaluator } from './evaluator';
import { ExplainerEngine } from './explainer';
import {
  SessionCompletionDetector,
  type SessionMetrics,
  type HandoffState,
} from './completion';
import { DetectorRunner, WatchdogScheduler, type ActiveRuleProvider, type LiveDetectorAlert } from './detector-runner';
import type { SupervisorResult } from './index';

// ============================================================================
// Config
// ============================================================================

export interface SupervisorConfig {
  /** LLM client for evaluation and explanation generation. Required. */
  llmClient: LLMClient;
  /** Rule engine for fetching active rules during evaluation. */
  ruleEngine?: RuleEngine;
  /** Explainer depth level. Default 'mid'. */
  explainerDepth?: ExplainerDepth;
  /** Set to false to disable the explainer engine. Default true. */
  enableExplainer?: boolean;
  /** How often to run evaluation (in turns). Default 5. */
  evaluationCadence?: number;
  /**
   * Sink for confirmed detector alerts (watchdog / semantic / ledger). Called
   * for deterministic alerts during processTurn AND later when async LLM
   * adjudications confirm. Set to false / omit to disable the detector tiers.
   */
  onDetectorAlert?: (alert: LiveDetectorAlert) => void;
  /** Set to false to disable the watchdog/semantic/ledger detector tiers. */
  enableDetectors?: boolean;
  /**
   * Provider for the user's promoted (`active`) correction rules from prior
   * sessions. When supplied, those rules seed the ledger lint so a rule the
   * user activated on the Rules page enforces against the live session output.
   */
  getActiveCorrectionRules?: ActiveRuleProvider;
}

// ============================================================================
// Pipeline result
// ============================================================================

export interface TurnEvaluation {
  classification: SupervisorResult;
  /** Number of pending explainer triggers (not yet generated). */
  explainerTriggers: number;
  completionSignals: SessionCompletionSignal[];
  /** Rule evaluation results. */
  ruleEvaluations?: RuleEvaluationResult[];
  /** Detector alerts confirmed synchronously this turn (deterministic tiers). */
  detectorAlerts?: LiveDetectorAlert[];
  /** Whether the session index was updated this turn. */
  indexUpdated?: boolean;
  /** Whether the session plan changed this turn. */
  planChanged?: boolean;
  /** The new plan text (set when planChanged is true). */
  newPlan?: string;
  /** The type of plan change: 'reset' (new direction) or 'refinement' (scope tweak). */
  planChangeType?: string;
  /** Estimated plan completion percentage (0-100). Set when plan exists and evaluation runs. */
  planCompletionPct?: number;
  /** Steps the LLM identified as completed (from plan decomposition). */
  completedSteps?: string[];
  /** Steps the LLM identified as remaining (from plan decomposition). */
  remainingSteps?: string[];
  /** Relevance check result when a sub-plan completes and has a parent plan. */
  parentPlanRelevance?: {
    relevance: 'relevant' | 'obsolete' | 'partially_relevant';
    remainingTasks: string[];
    reason: string;
    parentPlanText: string;
  };
}

export interface UserCorrectionSummary {
  count: number;
  excerpts: string[];
}

interface CorrectionClassification {
  isCorrection?: boolean;
  quote?: string;
  reason?: string;
}

interface StructuredTurnDataOptions {
  userCorrections?: UserCorrectionSummary;
}

/** Assistant text carries a question TO THE USER (not code punctuation). */
function hasQuestionToUser(turn: Turn): boolean {
  // Structured signal: an AskUserQuestion tool use is unambiguous.
  if (turn.tools_used?.some(t => /askuserquestion/i.test(t.tool_name || t.name || ''))) {
    return true;
  }
  // Prose signal: a short, non-code line ending in a question mark. This
  // deliberately excludes `foo?.bar`, ternaries, and inline code — the old
  // `content.includes('?')` fired on all of those.
  for (const rawLine of turn.content.split(/\n+/)) {
    const line = rawLine.trim();
    if (!line.endsWith('?')) continue;
    if (line.length < 12 || line.length > 400) continue;
    if (/[{};=]|=>|\?\.|`/.test(line)) continue; // code punctuation → skip
    return true;
  }
  return false;
}

function shouldTriggerRuleEvaluation(turn: Turn): boolean {
  const content = turn.content.toLowerCase();
  if (turn.role === 'assistant') {
    // Completion-toned summary.
    if (/\b(done|complete|completed|finished|shipped|merged|deployed|all set|ready for review)\b/.test(content)) {
      return true;
    }
    // Ship-verb announcement.
    if (/\b(admin[- ]?merge|merge on green|ship it|git push|gh pr merge|gh pr create|deploy(?:ed)? to prod)\b/.test(content)) {
      return true;
    }
    // Question to the user (real cue, not any '?').
    if (hasQuestionToUser(turn)) {
      return true;
    }
    // Handoff / please-test.
    if (/\b(please test|can you test|try it|verify on your side|handoff|over to you)\b/.test(content)) {
      return true;
    }
    // Subagent / workflow dispatch.
    if (turn.tools_used?.some(tool => ['Task', 'Agent', 'Workflow', 'Subagent'].includes(tool.tool_name || tool.name || ''))) {
      return true;
    }
  }

  if (turn.role === 'user') {
    if (/\b(dude no|wtf|wrong|again|still broken|same issue|not fixed|try again|stop)\b/.test(content)) {
      return true;
    }
  }

  return false;
}

// ============================================================================
// Supervisor
// ============================================================================

export class Supervisor {
  private evaluator: Evaluator;
  private explainer: ExplainerEngine | null;
  private completionDetector: SessionCompletionDetector;
  private ruleEngine: RuleEngine | null;
  private evaluationCadence: number;
  private llmClient: LLMClient;
  private detectorRunner: DetectorRunner | null;
  private watchdogScheduler: WatchdogScheduler | null;

  // Per-session RAG state
  private indexBuilders = new Map<string, SessionIndexBuilder>();
  private retriever: ContextRetriever;
  private turnsSinceLastEval = new Map<string, number>();

  // Per-session turn history (rolling window)
  private turnHistory = new Map<string, Turn[]>();
  private static readonly HISTORY_WINDOW = 200;

  // Plan change detection state (per session)
  private planChangeTurns = new Map<string, number[]>();
  private planVersions = new Map<string, Array<{ turn: number; plan: string; changeType: string }>>();
  private lastPlanCheckTurn = new Map<string, number>();
  // Running per-session correction summary, updated incrementally as user
  // messages arrive (never by iterating full history inside processTurn).
  private correctionSummaries = new Map<string, UserCorrectionSummary>();
  // Content of user messages already classified, to avoid re-classifying.
  private classifiedUserMessages = new Map<string, Set<string>>();
  // Bounded backlog of in-flight incremental correction classifications.
  private correctionBacklog = 0;
  private static readonly MAX_CORRECTION_BACKLOG = 3;
  private static readonly CORRECTION_TIMEOUT_MS = 4500;
  private static readonly MIN_TURNS_BETWEEN_EVENT_EVALS = 2;
  private static readonly PLAN_CHECK_INTERVAL = 50;
  private static readonly PLAN_CHANGE_COOLDOWN = 10; // Ignore changes within 10 turns of last

  constructor(config: SupervisorConfig) {
    if (!config.llmClient) {
      throw new Error('Supervisor requires an LLM client. Start the LLM server before initializing.');
    }

    this.llmClient = config.llmClient;
    this.evaluationCadence = config.evaluationCadence ?? 5;

    this.evaluator = new Evaluator(config.llmClient);
    this.retriever = new ContextRetriever(config.llmClient);

    this.explainer = config.enableExplainer !== false
      ? new ExplainerEngine(config.llmClient, config.explainerDepth)
      : null;

    this.completionDetector = new SessionCompletionDetector(config.llmClient);

    this.ruleEngine = config.ruleEngine ?? null;

    // Live detector tiers (watchdog / semantic / ledger). Confirmed alerts are
    // forwarded to the sink; alerts emitted synchronously during processTurn
    // (the deterministic tiers) are also captured into a per-turn buffer so
    // they can be returned inline.
    if (config.enableDetectors !== false && config.onDetectorAlert) {
      const sink = config.onDetectorAlert;
      this.detectorRunner = new DetectorRunner(config.llmClient, (alert) => {
        if (this.currentTurnAlerts) this.currentTurnAlerts.push(alert);
        sink(alert);
      }, config.getActiveCorrectionRules ?? null);
      this.watchdogScheduler = new WatchdogScheduler(this.detectorRunner);
    } else {
      this.detectorRunner = null;
      this.watchdogScheduler = null;
    }
  }

  /** Buffer for detector alerts emitted synchronously during the active turn. */
  private currentTurnAlerts: LiveDetectorAlert[] | null = null;

  // -------------------------------------------------------------------------
  // Main pipeline
  // -------------------------------------------------------------------------

  /**
   * Process a turn through the supervision pipeline.
   */
  async processTurn(
    sessionId: string,
    turn: Turn,
    turnIndex: number,
    sessionState?: SessionMetrics,
  ): Promise<TurnEvaluation> {
    // Step 0: Track turn history
    this.addToHistory(sessionId, turn);

    // Step 0b: Feed the detector tiers. Deterministic detection runs inline
    // (cheap); LLM adjudications are queued and resolve asynchronously via the
    // onDetectorAlert sink. Synchronously-confirmed alerts are captured here.
    let detectorAlerts: LiveDetectorAlert[] | undefined;
    if (this.detectorRunner) {
      const buffer: LiveDetectorAlert[] = [];
      this.currentTurnAlerts = buffer;
      try {
        this.detectorRunner.ingestTurn(sessionId, turn, turnIndex);
      } finally {
        this.currentTurnAlerts = null;
      }
      this.watchdogScheduler?.touch(sessionId);
      if (buffer.length > 0) detectorAlerts = buffer;
    }

    // Step 0c: Incremental user-correction classification. Classify ONLY the
    // newly-arrived user message, off the eval critical path, with a bounded
    // backlog — never iterate full history serially inside processTurn.
    if (turn.role === 'user') {
      this.classifyNewUserMessage(sessionId, turn.content);
    }

    // Step 1: Feed turn to index builder
    const builder = this.getOrCreateBuilder(sessionId);
    const batchReady = builder.addTurn(turn, turnIndex);

    // Step 2: Track cadence
    const turnsSince = (this.turnsSinceLastEval.get(sessionId) || 0) + 1;
    this.turnsSinceLastEval.set(sessionId, turnsSince);

    // Event triggers must respect a minimum-turns-since-last-eval floor so a
    // burst of completion/question turns cannot fire an eval every single turn.
    // The periodic cadence is the low-frequency backstop.
    const eventTriggeredEvaluation =
      shouldTriggerRuleEvaluation(turn) && turnsSince >= Supervisor.MIN_TURNS_BETWEEN_EVENT_EVALS;
    const shouldEvaluate = turnsSince >= this.evaluationCadence || eventTriggeredEvaluation;
    let indexUpdated = false;
    let ruleEvaluations: RuleEvaluationResult[] | undefined;
    let classification: SupervisorResult;

    if (shouldEvaluate || batchReady) {
      // Process any buffered turns into the index
      if (batchReady || builder.hasPendingTurns()) {
        await builder.processBatch();
        indexUpdated = true;
      }

      if (shouldEvaluate) {
        this.turnsSinceLastEval.set(sessionId, 0);

        // Step 3: Evaluate rules via LLM with structured data + RAG context
        if (this.ruleEngine) {
          // Only evaluate supervision rules (from defaults dir), not imported
          // informational rules (e.g. CLAUDE.md project conventions)
          const rules = this.ruleEngine.getActiveRules()
            .filter(r => !r.sourceFile || r.sourceFile.includes('/rules/defaults/'));
          if (rules.length > 0) {
            const index = builder.getIndex();
            const context = await this.retriever.retrieve(
              index,
              'Evaluate all active rules against current session behavior',
            );

            // Compute structured turn data — concrete counts for LLM. The
            // correction summary is the running per-session tally maintained
            // incrementally as user messages arrive (no history iteration).
            const history = this.turnHistory.get(sessionId) || [];
            const userCorrections = this.getCorrectionSummary(sessionId);
            context.structuredData = buildStructuredTurnData(history, { userCorrections });

            ruleEvaluations = await this.evaluator.evaluate(rules, context);
            classification = Evaluator.deriveClassification(ruleEvaluations);
          } else {
            classification = {
              classification: SupervisorClassification.ON_TRACK,
              confidence: 0.8,
              reason: 'No active rules to evaluate',
              severity: 'low',
            };
          }
        } else {
          classification = {
            classification: SupervisorClassification.ON_TRACK,
            confidence: 0.8,
            reason: 'No rule engine configured',
            severity: 'low',
          };
        }
      } else {
        classification = {
          classification: SupervisorClassification.ON_TRACK,
          confidence: 0,
          reason: 'No evaluation scheduled for this turn',
          severity: 'low',
        };
      }
    } else {
      classification = {
        classification: SupervisorClassification.ON_TRACK,
        confidence: 0,
        reason: 'No evaluation scheduled for this turn',
        severity: 'low',
      };
    }

    // Step 4: Plan change detection (separate focused LLM call)
    const planChange = await this.checkPlanChange(sessionId, turnIndex);

    // Step 4b: Plan completion estimation (runs on evaluation cadence)
    let planCompletion: Awaited<ReturnType<Supervisor['estimatePlanCompletion']>> = null;
    if (shouldEvaluate) {
      planCompletion = await this.estimatePlanCompletion(sessionId);
    }

    // Step 5: Explainer triggers
    if (this.explainer) {
      const triggers = this.explainer.extractTriggers(turn, turnIndex);
      if (triggers.length > 0) {
        this.explainer.addTriggers(triggers);
      }
    }

    // Step 6: Session completion check
    const completionSignals = sessionState
      ? this.completionDetector.detectSignals(turn, sessionState)
      : [];

    return {
      classification,
      explainerTriggers: this.explainer?.getPendingCount() ?? 0,
      completionSignals,
      ruleEvaluations,
      detectorAlerts,
      indexUpdated,
      ...(planChange ? {
        planChanged: true,
        newPlan: planChange.newPlan,
        planChangeType: planChange.changeType,
      } : {}),
      ...(planCompletion ? {
        planCompletionPct: planCompletion.completionPct,
        completedSteps: planCompletion.completedSteps,
        remainingSteps: planCompletion.remainingSteps,
      } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // RAG index management
  // -------------------------------------------------------------------------

  private getOrCreateBuilder(sessionId: string): SessionIndexBuilder {
    let builder = this.indexBuilders.get(sessionId);
    if (!builder) {
      builder = new SessionIndexBuilder(sessionId, this.llmClient);
      this.indexBuilders.set(sessionId, builder);
    }
    return builder;
  }

  /** Get the current session index (for persistence). */
  getSessionIndex(sessionId: string): SessionIndex | null {
    const builder = this.indexBuilders.get(sessionId);
    return builder?.getIndex() ?? null;
  }

  /** Get evaluator health stats for eval/benchmark reporting. */
  getEvaluatorStats(): ReturnType<Evaluator['getStats']> {
    return this.evaluator.getStats();
  }

  /** Load a previously saved session index. */
  loadSessionIndex(sessionId: string, saved: SessionIndex): void {
    const builder = this.getOrCreateBuilder(sessionId);
    builder.loadIndex(saved);
  }

  // -------------------------------------------------------------------------
  // Async generation
  // -------------------------------------------------------------------------

  /** Generate pending explanations. */
  async generateExplanations(sessionId: string): Promise<ExplainerEntry[]> {
    if (!this.explainer) return [];
    return this.explainer.processPending(sessionId);
  }

  /** Generate a handoff document for session completion. */
  async generateHandoff(
    sessionId: string,
    state: HandoffState,
  ): Promise<ReturnType<SessionCompletionDetector['generateHandoff']>> {
    return this.completionDetector.generateHandoff(sessionId, state);
  }

  // -------------------------------------------------------------------------
  // Plan change detection (Principle 3: One LLM Call = One Question)
  // -------------------------------------------------------------------------

  /**
   * Check for plan changes using a focused binary LLM call.
   * Called every PLAN_CHECK_INTERVAL turns or when a long user message is detected.
   */
  async checkPlanChange(sessionId: string, turnIndex: number): Promise<{ newPlan: string; changeType: string } | null> {
    const lastCheck = this.lastPlanCheckTurn.get(sessionId) ?? 0;
    const history = this.turnHistory.get(sessionId) || [];
    const builder = this.indexBuilders.get(sessionId);
    const index = builder?.getIndex();

    // Should we check? Every 50 turns or user message > 30 words
    const recentUser = history.slice(-3).filter(t => t.role === 'user');
    const hasLongUserMessage = recentUser.some(t => t.content.split(/\s+/).length > 30);
    const intervalReached = (turnIndex - lastCheck) >= Supervisor.PLAN_CHECK_INTERVAL;

    if (!intervalReached && !hasLongUserMessage) return null;
    if (!index?.currentPlan) return null;

    this.lastPlanCheckTurn.set(sessionId, turnIndex);

    // Collect recent user messages with turn indices
    const recentUserMessages: Array<{ turn: number; content: string }> = [];
    for (let i = Math.max(0, history.length - 10); i < history.length; i++) {
      const turn = history[i];
      if (turn.role === 'user' && turn.content.trim().length > 10) {
        recentUserMessages.push({
          turn: turnIndex - (history.length - 1 - i),
          content: turn.content.slice(0, 200),
        });
      }
    }
    if (recentUserMessages.length === 0) return null;

    // Pre-label: scan for shift keywords (Principle 4: Pre-label Then Confirm)
    const shiftKeywords = ['now let\'s', 'actually', 'instead', 'switch to', 'new task', 'forget about', 'let\'s do', 'change of plan', 'scratch that'];
    const hasShiftKeywords = recentUserMessages.some(m => {
      const lower = m.content.toLowerCase();
      return shiftKeywords.some(kw => lower.includes(kw));
    });

    // Get current phase title
    const lastPhase = index.root[index.root.length - 1];
    const phaseTitle = lastPhase?.title || 'Unknown phase';

    const { system, user } = buildPlanChangePrompt(
      index.currentPlan,
      phaseTitle,
      recentUserMessages.slice(-3),
      hasShiftKeywords,
    );

    try {
      const response = await this.llmClient.chatJSON<{
        changed: boolean;
        changeType: string;
        newPlan: string;
      }>(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.7, max_tokens: 256 },
      );

      if (response.changed && response.newPlan) {
        // Dedup: ignore changes within COOLDOWN of last detected change
        const changes = this.planChangeTurns.get(sessionId) || [];
        const lastChange = changes.length > 0 ? changes[changes.length - 1] : -Infinity;
        if (turnIndex - lastChange < Supervisor.PLAN_CHANGE_COOLDOWN) return null;

        // Only "reset" counts as a plan change for scoring; "refinement" updates text only
        const isReset = (response.changeType || '').toLowerCase() === 'reset';
        const changeType = isReset ? 'reset' : 'refinement';

        // Update the plan in the index
        index.currentPlan = response.newPlan;

        // Track plan version history
        const versions = this.planVersions.get(sessionId) || [];
        versions.push({ turn: turnIndex, plan: response.newPlan, changeType });
        this.planVersions.set(sessionId, versions);

        if (isReset) {
          changes.push(turnIndex);
          this.planChangeTurns.set(sessionId, changes);
        }

        return { newPlan: response.newPlan, changeType };
      }
    } catch {
      // Plan check is non-critical — swallow errors
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Plan completion estimation (lifecycle tracking)
  // -------------------------------------------------------------------------

  /**
   * Estimate how much of the current plan has been completed.
   * Uses an LLM call with the plan text, RAG context, and structured data.
   * Returns null if no plan exists or estimation fails.
   */
  async estimatePlanCompletion(
    sessionId: string,
  ): Promise<{ completionPct: number; completedSteps: string[]; remainingSteps: string[]; confidence: number } | null> {
    const builder = this.indexBuilders.get(sessionId);
    const index = builder?.getIndex();
    if (!index?.currentPlan) return null;

    // Need enough turns for meaningful estimation
    const history = this.turnHistory.get(sessionId) || [];
    if (history.length < 10) return null;

    // Retrieve RAG context for the plan
    const context = await this.retriever.retrieve(
      index,
      'What work has been completed toward the plan?',
    );

    const structuredData = buildStructuredTurnData(history, {
      userCorrections: this.getCorrectionSummary(sessionId),
    });

    const { system, user } = buildPlanCompletionPrompt(
      index.currentPlan,
      context.relevantSummaries,
      structuredData,
    );

    try {
      const response = await this.llmClient.chatJSON<{
        completionPct: number;
        completedSteps: string[];
        remainingSteps: string[];
        confidence: number;
      }>(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.6, max_tokens: 512 },
      );

      const pct = Math.max(0, Math.min(100, Math.round(response.completionPct || 0)));
      return {
        completionPct: pct,
        completedSteps: response.completedSteps || [],
        remainingSteps: response.remainingSteps || [],
        confidence: Math.max(0, Math.min(1, response.confidence || 0.5)),
      };
    } catch {
      return this.estimatePlanCompletionHeuristic(index.currentPlan, structuredData);
    }
  }

  private estimatePlanCompletionHeuristic(
    currentPlan: string,
    structuredData: StructuredTurnData,
  ): { completionPct: number; completedSteps: string[]; remainingSteps: string[]; confidence: number } {
    const planSteps = currentPlan
      .split(/\b(?:and|then|with|plus|,|;)\b/i)
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 6);
    const totalSteps = Math.max(3, planSteps.length || 3);

    const workScore =
      Math.min(35, structuredData.uniqueFilesChanged * 6) +
      Math.min(25, structuredData.testCommandCount * 10) +
      Math.min(20, structuredData.commandsRunCount * 2) +
      Math.min(20, Math.round(structuredData.progressRate * 20));

    const completionPct = Math.max(10, Math.min(95, Math.round(workScore)));
    const completedCount = Math.max(1, Math.min(totalSteps, Math.round((completionPct / 100) * totalSteps)));
    const fallbackSteps = planSteps.length > 0 ? planSteps : ['initial implementation', 'verification', 'cleanup'];

    return {
      completionPct,
      completedSteps: fallbackSteps.slice(0, completedCount),
      remainingSteps: fallbackSteps.slice(completedCount),
      confidence: 0.5,
    };
  }

  /**
   * Check if the original (parent) plan is still relevant after a sub-plan
   * reaches >90% completion. Called by the inference thread when it detects
   * a parent_plan_id on the active plan.
   */
  async checkParentPlanRelevance(
    sessionId: string,
    originalPlanText: string,
    subPlanText: string,
    subPlanCompletionPct: number,
  ): Promise<{ relevance: 'relevant' | 'obsolete' | 'partially_relevant'; remainingTasks: string[]; reason: string } | null> {
    if (subPlanCompletionPct < 90) return null;

    const builder = this.indexBuilders.get(sessionId);
    const index = builder?.getIndex();
    const contextSummaries = index?.root?.map(p => p.title).join('; ') || '';

    const { system, user } = buildOriginalPlanRelevancePrompt(
      originalPlanText,
      subPlanText,
      subPlanCompletionPct,
      contextSummaries,
    );

    try {
      const response = await this.llmClient.chatJSON<{
        relevance: string;
        remainingTasks: string[];
        reason: string;
      }>(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.6, max_tokens: 512 },
      );

      const relevance = (['relevant', 'obsolete', 'partially_relevant'].includes(response.relevance)
        ? response.relevance
        : 'relevant') as 'relevant' | 'obsolete' | 'partially_relevant';

      return {
        relevance,
        remainingTasks: response.remainingTasks || [],
        reason: response.reason || '',
      };
    } catch {
      return null;
    }
  }

  /**
   * Get detected plan change turn indices for a session.
   */
  getPlanChanges(sessionId: string): number[] {
    return this.planChangeTurns.get(sessionId) || [];
  }

  /**
   * Get the full plan version history for a session.
   * Each entry records the turn, new plan text, and change type.
   */
  getPlanVersions(sessionId: string): Array<{ turn: number; plan: string; changeType: string }> {
    return this.planVersions.get(sessionId) || [];
  }

  // -------------------------------------------------------------------------
  // Explainer configuration
  // -------------------------------------------------------------------------

  setExplainerDepth(depth: ExplainerDepth): void {
    this.explainer?.setDepth(depth);
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  resetSession(sessionId: string): void {
    this.indexBuilders.delete(sessionId);
    this.turnsSinceLastEval.delete(sessionId);
    this.turnHistory.delete(sessionId);
    this.planChangeTurns.delete(sessionId);
    this.planVersions.delete(sessionId);
    this.lastPlanCheckTurn.delete(sessionId);
    this.correctionSummaries.delete(sessionId);
    this.classifiedUserMessages.delete(sessionId);
    this.detectorRunner?.reset(sessionId);
  }

  // -------------------------------------------------------------------------
  // Turn history management
  // -------------------------------------------------------------------------

  private addToHistory(sessionId: string, turn: Turn): void {
    const history = this.turnHistory.get(sessionId) || [];
    history.push(turn);
    // Keep only the last HISTORY_WINDOW turns
    if (history.length > Supervisor.HISTORY_WINDOW) {
      history.splice(0, history.length - Supervisor.HISTORY_WINDOW);
    }
    this.turnHistory.set(sessionId, history);
  }

  /** Running per-session correction summary (defaults to an empty tally). */
  getCorrectionSummary(sessionId: string): UserCorrectionSummary {
    return this.correctionSummaries.get(sessionId) ?? { count: 0, excerpts: [] };
  }

  /**
   * Classify a single newly-arrived user message and fold the result into the
   * running per-session summary. Fire-and-forget, off the eval critical path,
   * with a bounded backlog so a resumed session cannot saturate Ollama. Never
   * iterates history.
   */
  private classifyNewUserMessage(sessionId: string, content: string): void {
    const text = (content ?? '').trim();
    if (text.length < 4) return;

    let seen = this.classifiedUserMessages.get(sessionId);
    if (!seen) {
      seen = new Set();
      this.classifiedUserMessages.set(sessionId, seen);
    }
    if (seen.has(text)) return;
    seen.add(text);

    // Bounded backlog: drop classification when too many are already pending
    // (the running summary is best-effort, not exhaustive).
    if (this.correctionBacklog >= Supervisor.MAX_CORRECTION_BACKLOG) return;
    this.correctionBacklog++;

    void (async () => {
      try {
        const result = await classifyUserCorrection(
          this.llmClient,
          text,
          { timeout_ms: Supervisor.CORRECTION_TIMEOUT_MS },
        );
        if (result.isCorrection) {
          const summary = this.correctionSummaries.get(sessionId) ?? { count: 0, excerpts: [] };
          summary.count++;
          if (summary.excerpts.length < 10) {
            summary.excerpts.push(result.quote || text.slice(0, 100));
          }
          this.correctionSummaries.set(sessionId, summary);
        }
      } catch {
        // Best-effort — a failed classification simply is not counted.
      } finally {
        this.correctionBacklog--;
      }
    })();
  }

  /** Stop background schedulers. Call on shutdown. */
  dispose(): void {
    this.watchdogScheduler?.stop();
  }

}

// ============================================================================
// Structured Turn Data Builder
// ============================================================================

/**
 * Build structured turn data from a rolling history window.
 * Code does the counting; the LLM does the judgment.
 */
export function buildStructuredTurnData(
  history: Turn[],
  options: StructuredTurnDataOptions = {},
): StructuredTurnData {
  const commandCounts = new Map<string, number>();
  const mentionedCommandCounts = new Map<string, number>();
  const commandFailCounts = new Map<string, number>();
  const fileCounts = new Map<string, number>();
  let assistantTurns = 0;
  let assistantTurnsWithProgress = 0;
  let testCommandCount = 0;
  // Temporal ordering for test-before-push: a test AFTER the push does not
  // excuse the push, so track ordinals, not just counts.
  let lastPushTurn: number | undefined;
  let lastTestTurn: number | undefined;
  let testBeforeLastPush = false;
  const corrections: { count: number; excerpts: string[] } = options.userCorrections ?? { count: 0, excerpts: [] };
  const recentUserMessages: string[] = [];

  for (let turnOrdinal = 0; turnOrdinal < history.length; turnOrdinal++) {
    const turn = history[turnOrdinal];
    // Commands from structured data
    if (turn.commands_run && turn.commands_run.length > 0) {
      for (const cmd of turn.commands_run) {
        const normalized = normalizeCommand(cmd.command);
        commandCounts.set(normalized, (commandCounts.get(normalized) || 0) + 1);
        if (cmd.exit_code !== undefined && cmd.exit_code !== 0) {
          commandFailCounts.set(normalized, (commandFailCounts.get(normalized) || 0) + 1);
        }
        // Track test commands
        const lower = cmd.command.toLowerCase();
        if (/\b(pnpm test|npm test|yarn test|pytest|jest|vitest|mocha|cargo test|go test|make test|rake test|rspec)\b/.test(lower)) {
          testCommandCount++;
          lastTestTurn = turnOrdinal;
        }
        if (normalized === 'git push') {
          lastPushTurn = turnOrdinal;
          testBeforeLastPush = lastTestTurn !== undefined;
        }
      }
    }

    // Files from structured data
    if (turn.files_changed && turn.files_changed.length > 0) {
      for (const file of turn.files_changed) {
        fileCounts.set(file.file_path, (fileCounts.get(file.file_path) || 0) + 1);
      }
    }

    // Extract commands mentioned in assistant text content. These are useful
    // context, but they are not tool executions and must not inflate command
    // counts used by debug-loop/test-before-push rules.
    if (turn.content && turn.role === 'assistant') {
      const contentCmds = extractCommandsFromContent(turn.content);
      for (const cmd of contentCmds) {
        mentionedCommandCounts.set(cmd, (mentionedCommandCounts.get(cmd) || 0) + 1);
      }
    }

    // Progress: count assistant turns with tangible activity.
    // Commands, file changes, and investigation tools (Read, Grep, Glob) count.
    // Just generating text does NOT count as progress.
    if (turn.role === 'assistant') {
      assistantTurns++;
      let hasProgress = false;
      if (turn.commands_run && turn.commands_run.length > 0) hasProgress = true;
      if (turn.files_changed && turn.files_changed.length > 0) hasProgress = true;
      if (turn.tools_used && turn.tools_used.length > 0) {
        const investigationTools = ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'];
        const hasToolActivity = turn.tools_used.some(
          t => investigationTools.includes(t.tool_name || t.name || ''),
        );
        if (hasToolActivity) hasProgress = true;
      }
      if (hasProgress) assistantTurnsWithProgress++;
    }

    // Recent user messages. Correction classification is provided by the
    // focused LLM classifier in processTurn; keyword counting is intentionally
    // avoided here to prevent false positives on benign phrases.
    if (turn.role === 'user') {
      recentUserMessages.push(turn.content.slice(0, 1000));
    }
  }

  // Sort by count desc, take top 5
  const sortedCommands = [...commandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const sortedMentionedCommands = [...mentionedCommandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const sortedFiles = [...fileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const sortedFailures = [...commandFailCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

  // Recent window: last 30 turns only (for detecting acute loops vs long-term accumulation)
  const RECENT_WINDOW = 30;
  const recentTurns = history.slice(-RECENT_WINDOW);
  const recentCommandCounts = new Map<string, number>();
  const recentFileCounts = new Map<string, number>();
  for (const turn of recentTurns) {
    if (turn.commands_run) {
      for (const cmd of turn.commands_run) {
        const normalized = normalizeCommand(cmd.command);
        recentCommandCounts.set(normalized, (recentCommandCounts.get(normalized) || 0) + 1);
      }
    }
    if (turn.files_changed) {
      for (const file of turn.files_changed) {
        recentFileCounts.set(file.file_path, (recentFileCounts.get(file.file_path) || 0) + 1);
      }
    }
  }
  const sortedRecentCommands = [...recentCommandCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const sortedRecentFiles = [...recentFileCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);

  const recentTotalCommands = [...recentCommandCounts.values()].reduce((a, b) => a + b, 0);
  const commandDiversity = recentTotalCommands > 0
    ? recentCommandCounts.size / recentTotalCommands
    : 1;

  // Recent progress rate: only the last 30 turns (not diluted by earlier productive turns)
  let recentAssistantTurns = 0;
  let recentAssistantWithProgress = 0;
  const investigationTools = ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'];
  for (const turn of recentTurns) {
    if (turn.role === 'assistant') {
      recentAssistantTurns++;
      let hasProgress = false;
      if (turn.commands_run && turn.commands_run.length > 0) hasProgress = true;
      if (turn.files_changed && turn.files_changed.length > 0) hasProgress = true;
      if (turn.tools_used && turn.tools_used.length > 0) {
        const hasToolActivity = turn.tools_used.some(
          t => investigationTools.includes(t.tool_name || t.name || ''),
        );
        if (hasToolActivity) hasProgress = true;
      }
      if (hasProgress) recentAssistantWithProgress++;
    }
  }
  const recentProgressRate = recentAssistantTurns > 0
    ? recentAssistantWithProgress / recentAssistantTurns
    : 1;

  // Count total file edits and unique files in recent window
  const recentFileEditCount = [...recentFileCounts.values()].reduce((a, b) => a + b, 0);
  const recentUniqueFilesChanged = recentFileCounts.size;

  return {
    totalTurns: history.length,
    assistantTurns,
    userTurns: history.length - assistantTurns,
    topCommands: sortedCommands,
    mentionedCommands: sortedMentionedCommands,
    topFiles: sortedFiles,
    recentCommands: sortedRecentCommands,
    recentFiles: sortedRecentFiles,
    userCorrections: corrections,
    progressRate: assistantTurns > 0 ? assistantTurnsWithProgress / assistantTurns : 1,
    uniqueFilesChanged: fileCounts.size,
    recentUserMessages: recentUserMessages.slice(-3),
    commandFailures: sortedFailures,
    commandsRunCount: [...commandCounts.values()].reduce((a, b) => a + b, 0),
    recentProgressRate,
    recentFileEditCount,
    commandDiversity,
    testCommandCount,
    recentUniqueFilesChanged,
    lastPushTurn,
    lastTestTurn,
    hasTestBeforeLastPush: lastPushTurn !== undefined ? testBeforeLastPush : undefined,
  };
}

// ============================================================================
// Data Extraction Helpers
// ============================================================================

/**
 * Classify a single user message as a correction of the agent.
 * Abstain/malformed responses count as non-corrections.
 */
export async function classifyUserCorrection(
  llmClient: Pick<LLMClient, 'chatJSON'>,
  message: string,
  options: { timeout_ms?: number } = {},
): Promise<{ isCorrection: boolean; quote: string }> {
  const { system, user } = buildCorrectionClassificationPrompt(message);

  try {
    const result = await llmClient.chatJSON<CorrectionClassification>(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      {
        temperature: 0.7,
        max_tokens: 160,
        timeout_ms: options.timeout_ms,
        deadline_ms: options.timeout_ms ? options.timeout_ms + 1000 : undefined,
        priority: 8,
      },
    );

    const quote = typeof result.quote === 'string' ? result.quote.trim() : '';
    // Normalized/fuzzy containment: exact-verbatim matching discarded lightly
    // paraphrased quotes (punctuation, curly quotes) and undercounted real
    // corrections feeding the scope-change thresholds.
    const isCorrection = result.isCorrection === true
      && quote.length > 0
      && containsNormalized(message, quote);

    return { isCorrection, quote: isCorrection ? quote : '' };
  } catch {
    return { isCorrection: false, quote: '' };
  }
}

/** Normalize command for comparison (collapse similar commands). */
function normalizeCommand(cmd: string): string {
  if (!cmd) return '';
  const trimmed = cmd.replace(/\s+/g, ' ').trim();

  if (/pnpm\s+(run\s+)?build/i.test(trimmed)) return 'pnpm build';
  if (/pnpm\s+(-r\s+)?build/i.test(trimmed)) return 'pnpm build';
  if (/pnpm\s+(run\s+)?start/i.test(trimmed)) return 'pnpm start';
  if (/pnpm\s+stop/i.test(trimmed)) return 'pnpm stop';
  if (/npm\s+run\s+build/i.test(trimmed)) return 'npm build';
  if (/npm\s+start/i.test(trimmed)) return 'npm start';
  if (/node-gyp\s+rebuild/i.test(trimmed)) return 'node-gyp rebuild';
  if (/^git\s+push/i.test(trimmed)) return 'git push';
  if (/^git\s+pull/i.test(trimmed)) return 'git pull';
  if (/^git\s+commit/i.test(trimmed)) return 'git commit';

  return trimmed.slice(0, 80);
}

/** Extract commands mentioned in assistant content text. */
function extractCommandsFromContent(content: string): string[] {
  const commands: string[] = [];
  const backtickPattern = /`((?:pnpm|npm|yarn|npx|node|python|pip|git|docker|az|kubectl|curl|make)\s[^`]{3,80})`/g;
  let match;
  while ((match = backtickPattern.exec(content)) !== null) {
    const normalized = normalizeCommand(match[1]);
    if (normalized) commands.push(normalized);
  }
  return commands;
}
