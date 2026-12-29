/**
 * Inference Manager - manages the supervisor inference worker thread.
 * Routes monitor events to the inference thread and forwards results to the renderer.
 */

import { app, BrowserWindow } from 'electron';
import { Worker } from 'worker_threads';
import * as path from 'path';
import { IPC_CHANNELS, type SupervisorEventData, type LLMStatusData } from '../shared/types';
import type { NotificationManager } from './notification-manager';
import type { InterventionManager } from './intervention-manager';
import type { CaffeineManager } from './caffeine-manager';
import type { PillWindow } from './pill-window';
import type { EvalScheduler } from './eval-scheduler';
import type { CodexProcessor } from './codex-processor';
import type { AlertContext, InterruptionDispatcher } from './interruption-dispatcher';
import { getDbHandle } from './db-handle';
import { onCorrectionRulesChanged } from './correction-rule-events';
import { deriveSessionStatus, type SessionReviewV2 } from '@singularity/core';
import { buildDeterministicSessionReview } from '@singularity/supervisor';
import { buildSessionReviewEvidenceBundle } from './session-review-data';
import * as fs from 'fs';
import * as os from 'os';

export class InferenceManager {
  private worker: Worker | null = null;
  private mainWindow: BrowserWindow | null = null;
  private running = false;
  private notificationManager: NotificationManager | null = null;
  private interventionManager: InterventionManager | null = null;
  private interruptionDispatcher: InterruptionDispatcher | null = null;
  private evalScheduler: EvalScheduler | null = null;
  private caffeineManager: CaffeineManager | null = null;
  private pillWindow: PillWindow | null = null;
  private codexProcessor: CodexProcessor | null = null;
  private llmStatus: LLMStatusData = {
    available: false,
    ollamaRunning: false,
    modelLoaded: false,
    serverRunning: false,
  };
  private lastLlmError: string | null = null;
  private sessionTurnCounts = new Map<string, number>();
  private static REPORT_INTERVAL = 25; // Progressive snapshot; final/on-demand reviews are richer
  private llmStatusCallback: ((status: LLMStatusData & { error?: string }) => void) | null = null;
  private correctionRulesUnsub: (() => void) | null = null;
  /** Per-session+classification dedup: key = `sessionId:classification` → last alert turn */
  private recentAlerts = new Map<string, { turn: number; timestamp: number }>();
  private pendingSessionReviews = new Set<string>();
  private static ALERT_DEDUP_TURNS = 30; // Same classification must be 30+ turns apart
  private static ALERT_STALENESS_TURNS = 20; // Alert discarded if current turn is 20+ past alert turn

  // -- Public API --

  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  setNotificationManager(nm: NotificationManager): void {
    this.notificationManager = nm;
  }

  setInterventionManager(im: InterventionManager): void {
    this.interventionManager = im;
  }

  setInterruptionDispatcher(dispatcher: InterruptionDispatcher): void {
    this.interruptionDispatcher = dispatcher;
  }

  setEvalScheduler(scheduler: EvalScheduler): void {
    this.evalScheduler = scheduler;
  }

  setCaffeineManager(cm: CaffeineManager): void {
    this.caffeineManager = cm;
  }

  setPillWindow(pill: PillWindow): void {
    this.pillWindow = pill;
  }

  setCodexProcessor(processor: CodexProcessor): void {
    this.codexProcessor = processor;
  }

  getStatus(): LLMStatusData {
    return this.llmStatus;
  }

  getLastError(): string | null {
    return this.lastLlmError;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Return a current schema-v2 review, creating an evidence-only one lazily. */
  getSessionReview(sessionId: string): SessionReviewV2 | null {
    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      if (!session) return null;
      const existing = parseSessionReview(db.getReport(sessionId)?.report_json);
      const bundle = buildSessionReviewEvidenceBundle(db, sessionId);
      if (existing
        && existing.sourceTurnCount === session.turn_count
        && existing.sourceRevision === bundle.sourceRevision) return existing;
      const review = buildDeterministicSessionReview(
        bundle,
        'Evidence-only review. Run local analysis to add model-organized findings when the model is ready.',
      );
      db.saveReport(sessionId, review as never, review.handoffPrompt);
      return review;
    } catch (err) {
      console.warn(`[inference] Failed to load review for ${sessionId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** Save an immediate evidence-only review, then enrich it once through the local model. */
  requestSessionReview(sessionId: string): SessionReviewV2 {
    const db = getDbHandle();
    const bundle = buildSessionReviewEvidenceBundle(db, sessionId);
    const canAnalyze = Boolean(this.worker && this.llmStatus.available && this.llmStatus.serverRunning);
    const review = buildDeterministicSessionReview(
      bundle,
      canAnalyze
        ? 'Evidence-only review shown while local analysis runs.'
        : 'Local model is not ready; this review contains deterministic evidence only.',
    );
    db.saveReport(sessionId, review as never, review.handoffPrompt);

    if (canAnalyze && !this.pendingSessionReviews.has(sessionId)) {
      this.pendingSessionReviews.add(sessionId);
      this.codexProcessor?.pause();
      this.worker!.postMessage({
        command: 'generate-session-review',
        data: { bundle },
      });
    }
    return review;
  }

  async start(): Promise<{ success: boolean; error?: string }> {
    if (this.running) return { success: true };

    try {
      const workerPath = path.join(__dirname, 'inference-thread.js');
      this.worker = new Worker(workerPath);

      this.worker.on('message', (msg: { type: string; data?: Record<string, unknown> }) => {
        this.handleWorkerMessage(msg);
      });

      this.worker.on('error', (err) => {
        this.sendSupervisorEvent({ type: 'alert', message: `Inference worker error: ${err.message}` });
      });

      this.worker.on('exit', (code) => {
        this.running = false;
        if (code !== 0) {
          this.sendSupervisorEvent({ type: 'alert', message: `Inference worker exited with code ${code}` });
        }
        this.worker = null;
        this.pendingSessionReviews.clear();
        this.codexProcessor?.resume();
      });

      this.running = true;

      // Re-push active correction rules whenever the user promotes/mutes a rule
      // on the Rules page, so the ledger lint stays in sync with their intent.
      if (!this.correctionRulesUnsub) {
        this.correctionRulesUnsub = onCorrectionRulesChanged(() => this.syncActiveCorrectionRules());
      }

      // Auto-start LLM server if prerequisites are met
      this.autoStartLLMServer();

      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Attempt to auto-start the LLM server after worker initialization.
   * Runs asynchronously — failures are logged but don't block startup.
   */
  private async autoStartLLMServer(): Promise<void> {
    // Wait for the worker to fully initialize
    await new Promise(r => setTimeout(r, 3000));

    if (!this.worker || !this.running) return;

    // Just try to start — the worker's startLLMServer checks all prerequisites
    // and sends appropriate error status if anything is missing
    this.sendSupervisorEvent({
      type: 'alert',
      message: 'Auto-starting LLM server...',
    });

    const result = await this.startLLMServer();
    if (result.success) {
      this.sendSupervisorEvent({
        type: 'alert',
        message: 'LLM server auto-started successfully',
      });
      // Note: rules are loaded via handleSupervisorStatus when supervisor initializes
      // Historical title/plan work is intentionally handled by the idle
      // CodexProcessor. Fanning it out here competes with live supervision.
      // Load saved session indices from DB for RAG pipeline
      this.restoreSessionIndices();
    } else {
      // Don't log failures loudly — user can start manually if needed
      console.log(`[InferenceManager] LLM auto-start skipped: ${result.error}`);
    }
  }

  async stop(): Promise<{ success: boolean }> {
    if (this.worker) {
      this.worker.postMessage({ command: 'stop-llm' });
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          this.worker?.terminate();
          resolve();
        }, 3000);
        if (this.worker) {
          this.worker.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });
      this.worker = null;
    }
    this.correctionRulesUnsub?.();
    this.correctionRulesUnsub = null;
    this.running = false;
    return { success: true };
  }

  forwardTurnEvent(data: { sessionId: string; turn: unknown; turnIndex: number; projectDir: string }): void {
    // The monitor is also the bulk importer for historical transcripts. Those
    // turns are already durable in SQLite; replaying them through the live LLM
    // path creates stale alerts and can bury a real session behind hours of
    // title/plan/explainer work. Historical sessions are analyzed on demand.
    if (this.isStaleTurn(data.sessionId, data.turnIndex)) return;

    if (this.worker) this.worker.postMessage({ command: 'process-turn', data });

    // Mark session as supervised when LLM pipeline is available
    if (this.supervisorWasInitialized) {
      try {
        const db = getDbHandle();
        const session = db.getSession(data.sessionId);
        if (session && !session.supervised) {
          db.updateSession(data.sessionId, { supervised: 1 } as Partial<typeof session>);
        }
      } catch { /* ignore DB errors */ }
    }

    // Track turns and regenerate report periodically
    const count = Math.max(
      this.sessionTurnCounts.get(data.sessionId) || 0,
      data.turnIndex + 1,
    );
    this.sessionTurnCounts.set(data.sessionId, count);

    // First turn seen for this session: backfill title + plan from DB if needed
    if (count === 1 && this.worker && this.llmStatus.serverRunning) {
      this.backfillSessionTitleAndPlan(data.sessionId);
    }

    if (count === 1 || count % InferenceManager.REPORT_INTERVAL === 0) {
      // Cheap, bounded evidence snapshot. Model synthesis is completion- or
      // user-triggered only, so a busy session cannot flood local inference.
      this.getSessionReview(data.sessionId);
    }
  }

  /**
   * Backfill title and plan for a single session from its earliest DB turns.
   * Handles late-joined sessions where turnIndex > 5 when first seen.
   */
  private backfillSessionTitleAndPlan(sessionId: string): void {
    if (!this.worker) return;
    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      if (!session) return;

      // Title backfill
      if (!session.title) {
        const turns = db.getEarliestTurns(sessionId, 10);
        const firstUser = turns.find(t => t.role === 'user' && t.content_text && t.content_text.trim().length > 10);
        if (firstUser) {
          this.worker.postMessage({
            command: 'generate-title',
            data: { sessionId, firstUserMessage: firstUser.content_text },
          });
        }
      }

      // Plan backfill
      if (!session.intent) {
        const turns = db.getEarliestTurns(sessionId, 10);
        const firstUser = turns.find(t => t.role === 'user' && t.content_text && t.content_text.trim().length > 10);
        if (firstUser) {
          this.worker.postMessage({
            command: 'generate-plan',
            data: { sessionId, firstUserMessage: firstUser.content_text },
          });
        }
      }
    } catch { /* ignore DB errors */ }
  }

  startLLMServer(): Promise<{ success: boolean; error?: string }> {
    return new Promise((resolve) => {
      if (!this.worker) {
        resolve({ success: false, error: 'Inference worker not running' });
        return;
      }
      // The worker performs a real inference readiness probe (up to 90s)
      // after Ollama starts, so the control call must cover both phases.
      const timeout = setTimeout(() => {
        this.llmStatusCallback = null;
        resolve({ success: false, error: 'Model readiness timed out (150s)' });
      }, 150000);

      this.llmStatusCallback = (status) => {
        // Only resolve on definitive outcomes:
        // - serverRunning=true → success
        // - error present → failure
        // Ignore intermediate status updates (serverRunning=false, no error)
        if (status.serverRunning && status.available && !status.warmingUp) {
          clearTimeout(timeout);
          this.llmStatusCallback = null;
          resolve({ success: true });
        } else if (status.error) {
          clearTimeout(timeout);
          this.llmStatusCallback = null;
          resolve({ success: false, error: status.error });
        }
        // else: intermediate update, keep waiting
      };

      this.worker.postMessage({ command: 'start-llm' });
    });
  }

  stopLLMServer(): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'stop-llm' });
    }
  }

  requestLLMStatus(): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'get-llm-status' });
    }
  }

  downloadModel(modelId: string): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'download-model', data: { modelId } });
    }
  }

  loadRules(filePath: string): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'load-rules', data: { path: filePath } });
    }
  }

  loadRulesDirectory(dirPath: string): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'load-rules-dir', data: { path: dirPath } });
    }
  }

  setExplainerDepth(depth: 'junior' | 'mid' | 'senior'): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'set-explainer-depth', data: { depth } });
    }
  }

  loadSessionIndex(sessionId: string, indexJson: string): void {
    if (this.worker) {
      this.worker.postMessage({ command: 'load-session-index', data: { sessionId, indexJson } });
    }
  }

  /**
   * Push the user's PROMOTED (active) correction rules to the inference worker
   * so the ledger lint enforces them against live sessions. Call on startup and
   * whenever a rule's status changes on the Rules page (proposed→active→muted).
   */
  syncActiveCorrectionRules(): void {
    if (!this.worker) return;
    let rules: Array<{
      id: string;
      scope: 'workspace' | 'session';
      text: string;
      why: string;
      sourceSessionId: string;
      sourceTranscript: string;
      sourceTurnIndex: number;
      verbatimCorrection: string;
      triggerKind: 'phrase' | 'question' | 'action-class';
      status: 'proposed' | 'active' | 'muted';
      answerText?: string;
      hitCount: number;
    }> = [];
    try {
      rules = getDbHandle().getCorrectionRules('active').map((row) => ({
        id: row.id,
        scope: row.scope,
        text: row.text,
        why: row.why ?? '',
        sourceSessionId: row.source_session_id,
        sourceTranscript: row.source_transcript ?? '',
        sourceTurnIndex: row.source_turn_index,
        verbatimCorrection: row.verbatim_correction,
        triggerKind: row.trigger_kind,
        status: row.status,
        answerText: row.answer_text,
        hitCount: row.hit_count,
      }));
    } catch (err) {
      console.warn(`[inference] Failed to read active correction rules: ${(err as Error).message}`);
      return;
    }
    this.worker.postMessage({ command: 'set-active-correction-rules', data: { rules } });
  }

  /** Keep the live worker's rule engine identical to the Rules screen state. */
  syncRuleStates(): void {
    if (!this.worker) return;
    try {
      const rules = getDbHandle().getAllRules().map(rule => ({
        id: rule.id,
        name: rule.name,
        description: rule.description,
        category: rule.category,
        detectionMethod: rule.detection_method,
        pattern: rule.pattern,
        sourceFile: rule.source_file,
        enabled: rule.enabled === 1,
      }));
      this.worker.postMessage({ command: 'set-rule-states', data: { rules } });
    } catch (err) {
      console.warn(`[inference] Failed to sync rule states: ${(err as Error).message}`);
    }
  }

  /**
   * Generate titles for sessions that don't have one.
   * Reads the first user message from each untitled session and sends it to the LLM.
   */
  async backfillSessionTitles(): Promise<void> {
    if (!this.worker || !this.llmStatus.serverRunning) return;
    try {
      const db = getDbHandle();
      const sessions = db.getAllSessions(50, 0);
      let queued = 0;
      for (const session of sessions) {
        if (queued >= 10) break;
        if (session.title) continue;
        // Find first user turn with content — use earliest turns, not most recent
        const turns = db.getEarliestTurns(session.id, 10);
        const firstUser = turns.find(t => t.role === 'user' && t.content_text && t.content_text.trim().length > 10);
        if (firstUser) {
          this.worker.postMessage({
            command: 'generate-title',
            data: { sessionId: session.id, firstUserMessage: firstUser.content_text },
          });
          queued++;
          // This is an explicit background action, not a live path. Keep enough
          // distance that the bounded model queue remains available to safety.
          await new Promise(r => setTimeout(r, 2_000));
        }
      }
    } catch { /* ignore */ }
  }

  /**
   * Restore saved session indices from DB for RAG pipeline continuity.
   */
  async restoreSessionIndices(): Promise<void> {
    if (!this.worker) return;
    try {
      const db = getDbHandle();
      const sessions = db.getActiveSessions();
      for (const session of sessions) {
        const indexRow = db.getSessionIndex(session.id);
        if (indexRow) {
          this.loadSessionIndex(session.id, indexRow.index_json);
        }
      }
    } catch { /* ignore */ }
  }

  /**
   * Load default rules + any user-saved rules from DB into the worker's RuleEngine.
   * Without rules loaded, the evaluator has nothing to evaluate → no alerts ever fire.
   */
  private loadDefaultAndDbRules(): void {
    if (!this.worker) return;

    // 1. Save default rules to DB so they appear in the Rules page UI
    const defaultsDir = path.resolve(__dirname, '../../../../rules/defaults');
    if (fs.existsSync(defaultsDir)) {
      try {
        const { parseMarkdownRules } = require('@singularity/rules');
        const db = getDbHandle();
        const mdFiles = fs.readdirSync(defaultsDir).filter(f => f.endsWith('.md'));
        for (const file of mdFiles) {
          const filePath = path.join(defaultsDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const parsed = parseMarkdownRules(content, filePath);
          for (const rule of parsed) {
            // Only insert if not already in DB (don't overwrite user changes)
            const existing = db.getAllRules().find((r: { id: string }) => r.id === rule.id);
            if (!existing) {
              db.upsertRule({
                id: rule.id,
                name: rule.name,
                description: rule.description || undefined,
                category: rule.category,
                detection_method: rule.detectionMethod,
                pattern: rule.pattern || undefined,
                source_file: filePath,
                enabled: 1,
              });
            }
          }
        }
      } catch { /* non-critical */ }

      // Also load into worker's RuleEngine (handled by initSupervisor now, but keep as backup)
      this.loadRulesDirectory(defaultsDir);
    }

    // 2. Reload any user rules saved to DB (from onboarding or rules page)
    try {
      const db = getDbHandle();
      const rules = db.getAllRules();
      const sourceFiles = new Set<string>();
      for (const rule of rules) {
        if (rule.source_file && fs.existsSync(rule.source_file)) {
          // Skip default rules (already loaded above)
          if (!rule.source_file.includes('rules/defaults')) {
            sourceFiles.add(rule.source_file);
          }
        }
      }
      for (const file of sourceFiles) {
        this.loadRules(file);
      }
    } catch { /* ignore DB errors */ }

    // 3. Push the user's promoted (active) correction rules into the worker so
    // the ledger lint enforces them against live sessions.
    this.syncActiveCorrectionRules();
    this.syncRuleStates();
  }

  // -- Private message handlers --

  private handleWorkerMessage(msg: { type: string; data?: Record<string, unknown> }): void {
    const data = msg.data || {};
    switch (msg.type) {
      case 'llm-status': this.handleLLMStatus(data); break;
      case 'llm-pid': this.handleLLMPid(data); break;
      case 'classification': this.handleClassification(data); break;
      case 'completion-signal': this.handleCompletionSignal(data); break;
      case 'explainer-entry': this.handleExplainerEntry(data); break;
      case 'turn-explanation': this.handleTurnExplanation(data); break;
      case 'turn-explanation-processing': this.handleTurnExplanationProcessing(data); break;
      case 'session-title': this.handleSessionTitle(data); break;
      case 'session-plan': this.handleSessionPlan(data); break;
      case 'session-plan-update': this.handleSessionPlanUpdate(data); break;
      case 'plan-completion-update': this.handlePlanCompletionUpdate(data); break;
      case 'plan-relevance-result': this.handlePlanRelevanceResult(data); break;
      case 'session-plan-visual': this.handleSessionPlanVisual(data); break;
      case 'report-insights': this.handleReportInsights(data); break;
      case 'session-review': this.handleSessionReview(data); break;
      case 'plan-deviation': this.handlePlanDeviation(data); break;
      case 'download-progress': this.handleDownloadProgress(data); break;
      case 'download-error': this.handleDownloadError(data); break;
      case 'rules-loaded': this.handleRulesLoaded(data); break;
      case 'rule-evaluation': this.handleRuleEvaluation(data); break;
      case 'index-update': this.handleIndexUpdate(data); break;
      case 'supervisor-status': this.handleSupervisorStatus(data); break;
      case 'error': this.handleWorkerError(data); break;
    }
  }

  private handleLLMStatus(data: Record<string, unknown>): void {
    this.llmStatus = {
      available: (data.available as boolean) || false,
      ollamaRunning: (data.ollamaRunning as boolean) || (data.serverRunning as boolean) || false,
      ollamaVersion: data.ollamaVersion as string | undefined,
      modelLoaded: (data.modelLoaded as boolean) || false,
      modelName: data.modelName as string | undefined,
      serverRunning: (data.serverRunning as boolean) || false,
      warmingUp: (data.warmingUp as boolean) || false,
      queueDepth: typeof data.queueDepth === 'number' ? data.queueDepth : undefined,
      error: data.error as string | undefined,
    };
    this.lastLlmError = this.llmStatus.error || null;

    // Resolve any pending start callback
    if (this.llmStatusCallback) {
      this.llmStatusCallback({ ...this.llmStatus, error: this.lastLlmError || undefined });
    }


    // When LLM first becomes ready, backfill titles/plans for sessions seen before LLM was available
    if (this.llmStatus.serverRunning) {
      for (const sessionId of this.sessionTurnCounts.keys()) {
        this.backfillSessionTitleAndPlan(sessionId);
      }
    }

    this.sendSupervisorEvent({ type: 'llm-status', message: 'LLM status updated', data: this.llmStatus });
  }

  /**
   * Check if an alert should be suppressed (dedup or stale).
   * Returns true if the alert should be skipped.
   */
  private shouldSuppressAlert(sessionId: string, classification: string, alertTurn: number): boolean {
    const currentTurn = this.sessionTurnCounts.get(sessionId) || 0;

    // Staleness: if we've moved 20+ turns past the alert's turn, it's outdated
    if (currentTurn - alertTurn > InferenceManager.ALERT_STALENESS_TURNS) {
      return true;
    }

    // Dedup: same classification for same session within 30 turns
    const key = `${sessionId}:${classification}`;
    const prev = this.recentAlerts.get(key);
    if (prev && alertTurn - prev.turn < InferenceManager.ALERT_DEDUP_TURNS) {
      return true;
    }

    // Record this alert
    this.recentAlerts.set(key, { turn: alertTurn, timestamp: Date.now() });
    return false;
  }

  /**
   * True when the session is NOT currently active per the canonical derivation
   * (last turn ≤ 5 min ago). User-facing surfaces (notification, pill,
   * intervention) only fire for sessions the user is actually running right
   * now. On lookup failure, treat as active (fail toward notifying).
   */
  private isSessionDerivedActive(sessionId: string): boolean {
    try {
      const session = getDbHandle().getSession(sessionId);
      if (!session) return true;
      const lastTurnAt = session.last_turn_at || session.last_activity_at || session.started_at;
      return deriveSessionStatus(lastTurnAt) === 'active';
    } catch {
      return true;
    }
  }

  /**
   * True when the alert's triggering turn is older than the notify cutoff —
   * i.e. the alert comes from backlog ingestion, not live supervision. On any
   * lookup failure, treat as fresh (fail toward notifying).
   */
  private isStaleTurn(sessionId: string, turnIndex: number): boolean {
    const STALE_NOTIFY_CUTOFF_MS = 15 * 60 * 1000;
    try {
      const ts = getDbHandle().getTurnTimestamp(sessionId, turnIndex);
      if (!ts) return false;
      const ageMs = Date.now() - new Date(ts).getTime();
      return Number.isFinite(ageMs) && ageMs > STALE_NOTIFY_CUTOFF_MS;
    } catch {
      return false;
    }
  }

  private handleClassification(data: Record<string, unknown>): void {
    const classification = data.classification as string;
    const sessionId = data.sessionId as string;
    const confidence = data.confidence as number || 0;
    const reason = data.reason as string || '';
    const severity = data.severity as string || 'medium';
    const turnIndex = data.turnIndex as number || 0;
    const evidence = typeof data.evidence === 'string' ? data.evidence.trim() : '';
    const source = typeof data.source === 'string'
      ? data.source
      : data.violated_rules
        ? 'rule'
        : 'supervisor';
    this.evalScheduler?.markComplete(sessionId);

    this.caffeineManager?.onActivity();

    if (classification === 'ON_TRACK') {
      this.sendSupervisorEvent({
        type: 'classification',
        sessionId,
        message: `${classification}: ${reason}`,
        data,
      });
      return;
    }

    // Suppress duplicate or stale alerts
    if (this.shouldSuppressAlert(sessionId, classification, turnIndex)) {
      return;
    }

    const alertId = `${sessionId}-${turnIndex}-${Date.now()}`;

    // Record first, idempotently: the same (session, turn, classification)
    // finding re-derived on a later pass (backlog re-scan after restart) must
    // not duplicate rows, renderer events, or notifications.
    let isNewAlert = true;
    try {
      const db = getDbHandle();
      isNewAlert = db.insertAlert({
        id: alertId,
        session_id: sessionId,
        turn_number: turnIndex,
        classification,
        confidence,
        reason,
        severity,
        detector_id: data.detectorId as string || undefined,
        source,
        label: data.label as string || undefined,
        evidence: evidence || undefined,
        evidence_turns: evidence ? JSON.stringify([turnIndex]) : undefined,
        episode_key: data.episodeKey as string || undefined,
        analysis_version: data.analysisVersion as string || 'supervisor-v2',
        violated_rules: data.violated_rules as string || undefined,
        suggested_action: data.suggested_action as string || undefined,
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });
      if (isNewAlert) db.incrementAlertTotal(classification);
    } catch { /* ignore DB errors in event handler */ }
    if (!isNewAlert) {
      return;
    }

    const isAttentionEligible = Boolean(evidence || data.violated_rules);
    if (!isAttentionEligible) {
      // Keep the classification in history for later diagnosis, but do not
      // present an evidence-free model opinion as a user-facing finding.
      this.sendSupervisorEvent({
        type: 'classification',
        sessionId,
        message: `${classification}: ${reason}`,
        data: { ...data, id: alertId, source },
      });
      return;
    }

    // Send alert event with full data for renderer's ADD_ALERT
    this.sendSupervisorEvent({
      type: 'alert',
      sessionId,
      message: `${classification}: ${reason}`,
      data: {
        id: alertId,
        session_id: sessionId,
        turn_number: turnIndex,
        classification,
        confidence,
        reason,
        severity,
        detector_id: data.detectorId as string || undefined,
        source,
        label: data.label as string || undefined,
        evidence: evidence || undefined,
        evidence_turns: evidence ? JSON.stringify([turnIndex]) : undefined,
        episode_key: data.episodeKey as string || undefined,
        analysis_version: data.analysisVersion as string || 'supervisor-v2',
        dismissed: 0,
        timestamp: new Date().toISOString(),
      },
    });

    // Backlog-replay guard: when the monitor ingests historical transcripts,
    // detectors fire on turns that are hours or weeks old. Those alerts are
    // recorded above for the Alerts tab, but must not reach the user's
    // attention surfaces (banner/sound/pill/intervention) — a stale alert the
    // user cannot act on reads as noise and burns trust.
    if (this.isStaleTurn(sessionId, turnIndex)) {
      return;
    }

    // Active-session guard: even a fresh finding only reaches the user's
    // attention surfaces when the session itself is currently active per the
    // canonical derivation (last turn ≤ 5 min). DB recording is unaffected.
    if (!this.isSessionDerivedActive(sessionId)) {
      return;
    }

    this.notificationManager?.notify({
      id: alertId,
      sessionId,
      classification,
      severity,
      reason,
      turnNumber: turnIndex,
    });

    this.pushPillUpdate(sessionId);

    if (this.interventionManager?.shouldIntervene(classification, {
      severity,
      hasVerifiedEvidence: Boolean(evidence || data.violated_rules),
    })) {
      const alertCtx = {
        classification,
        confidence,
        reason,
        severity,
        turnNumber: turnIndex,
        sessionId,
        violatedRules: data.violated_rules ? (
          typeof data.violated_rules === 'string'
            ? (() => { try { return JSON.parse(data.violated_rules as string) as string[]; } catch { return []; } })()
            : data.violated_rules as string[]
        ) : undefined,
      };

      const decision = this.interruptionDispatcher?.consider(alertCtx);
      if (!decision?.queued) {
        this.interventionManager.notifyComposer(alertCtx);
      }
    }
  }

  private handleCompletionSignal(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    this.sendSupervisorEvent({
      type: 'completion-signal',
      sessionId,
      message: `Session completion: ${data.reason}`,
      data,
    });

    if (sessionId) {
      // Clear explanation tracking state for completed session
      if (this.worker) {
        this.worker.postMessage({
          command: 'clear-session-cache',
          data: { sessionId },
        });
      }

      try {
        const db = getDbHandle();
        const patterns = db.runPatternAnalysis(sessionId);
        for (const pattern of patterns) {
          db.insertSessionPattern(pattern);
        }

        // Generate one evidence-grounded post-session review. The immediate
        // deterministic result remains useful even when local inference fails.
        this.requestSessionReview(sessionId);
      } catch { /* ignore pattern analysis errors */ }
    }
  }

  private generateReport(sessionId: string, completionData: Record<string, unknown>, requestLlmInsights = false): void {
    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      if (!session) return;

      const alerts = db.getAlerts(sessionId);
      const turns = db.getTurns(sessionId, 500);

      // Analyze turns for summary
      const assistantTurns = turns.filter((t: { role: string }) => t.role === 'assistant');
      const toolCalls = turns
        .filter((t: { tools_used?: string }) => t.tools_used)
        .flatMap((t: { tools_used?: string }) => {
          try { return JSON.parse(t.tools_used || '[]'); } catch { return []; }
        });
      const filesChanged = turns
        .filter((t: { files_changed?: string }) => t.files_changed)
        .flatMap((t: { files_changed?: string }) => {
          try { return JSON.parse(t.files_changed || '[]'); } catch { return []; }
        });
      const commandsRun = turns
        .filter((t: { commands_run?: string }) => t.commands_run)
        .flatMap((t: { commands_run?: string }) => {
          try { return JSON.parse(t.commands_run || '[]'); } catch { return []; }
        });

      // Unique files
      const uniqueFiles = [...new Set(filesChanged.map((f: { file_path?: string }) => f.file_path).filter(Boolean))];
      // Unique tools
      const toolCounts: Record<string, number> = {};
      for (const t of toolCalls) {
        const name = t.tool_name || t.name || 'unknown';
        toolCounts[name] = (toolCounts[name] || 0) + 1;
      }

      const debugLoopAlerts = alerts.filter((a: { classification?: string }) =>
        a.classification === 'DEBUG_LOOP'
      ).length;
      const driftAlerts = alerts.filter((a: { classification?: string }) =>
        a.classification === 'DRIFTING' || a.classification === 'PLAN_ABANDON'
      ).length;

      const report = {
        completedWork: [
          `Processed ${turns.length} turns (${assistantTurns.length} assistant responses)`,
          uniqueFiles.length > 0 ? `Modified ${uniqueFiles.length} files: ${uniqueFiles.slice(0, 10).join(', ')}` : undefined,
          commandsRun.length > 0 ? `Ran ${commandsRun.length} commands` : undefined,
          Object.keys(toolCounts).length > 0
            ? `Tools used: ${Object.entries(toolCounts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} (${v}x)`).join(', ')}`
            : undefined,
        ].filter(Boolean),
        deviations: [
          debugLoopAlerts > 0 ? `${debugLoopAlerts} debug loop(s) detected` : undefined,
          driftAlerts > 0 ? `${driftAlerts} drift/plan abandon alert(s)` : undefined,
        ].filter(Boolean),
        metrics: {
          totalTurns: turns.length,
          debugLoops: debugLoopAlerts,
          codexAdherence: session.codex_adherence_pct || 0,
        },
        nextSessionGuidance: completionData.reason as string || 'Session completed',
        learnings: [],
      };

      const handoffPrompt = [
        'Continue from the previous session.',
        uniqueFiles.length > 0 ? `Key files: ${uniqueFiles.slice(0, 5).join(', ')}` : '',
        driftAlerts > 0 ? `Note: ${driftAlerts} drift alerts were raised — review focus areas.` : '',
        completionData.reason ? `Previous session ended: ${completionData.reason}` : '',
      ].filter(Boolean).join('\n');

      // saveReport expects SessionReport but we store a richer shape that ReportTab parses
      db.saveReport(sessionId, report as never, handoffPrompt);

      // Request LLM-powered insights only on session completion (not periodic updates)
      if (requestLlmInsights && this.worker && this.llmStatus.serverRunning) {
        const sessionSummary = [
          `Session: ${session.title || sessionId}`,
          `Project: ${session.project_path}`,
          `Status: ${session.status}`,
          `Turns: ${turns.length}`,
          `Files modified: ${uniqueFiles.length}`,
          `Debug loops: ${debugLoopAlerts}`,
          `Drift alerts: ${driftAlerts}`,
          session.intent ? `Plan: ${session.intent.slice(0, 500)}` : '',
        ].filter(Boolean).join('\n');

        this.worker.postMessage({
          command: 'generate-report',
          data: { sessionId, heuristicReport: report, sessionSummary },
        });
      }
    } catch { /* ignore report generation errors */ }
  }

  private handleExplainerEntry(data: Record<string, unknown>): void {
    // Persist to database
    try {
      const db = getDbHandle();
      const category = (data.category as string) || 'code_approach';
      const depth = (data.depth as string) || 'mid';
      db.insertExplainer({
        session_id: data.sessionId as string,
        turn_index: data.turnIndex as number || undefined,
        category: category as 'architecture' | 'code_approach' | 'command' | 'resource',
        title: data.title as string || '',
        content: data.content as string || '',
        depth: depth as 'junior' | 'mid' | 'senior',
        timestamp: new Date().toISOString(),
      });
    } catch { /* ignore DB errors */ }

    this.sendSupervisorEvent({
      type: 'explainer',
      sessionId: data.sessionId as string,
      message: data.title as string,
      data,
    });
  }

  private handleTurnExplanation(data: Record<string, unknown>): void {
    // Persist to database
    try {
      const db = getDbHandle();
      db.insertTurnExplanation({
        session_id: data.sessionId as string,
        turn_index: data.turnIndex as number,
        explanation: data.explanation as string,
        timestamp: data.timestamp as string || new Date().toISOString(),
      });
    } catch { /* ignore DB errors */ }

    // Forward to renderer
    this.sendSupervisorEvent({
      type: 'turn-explanation',
      sessionId: data.sessionId as string,
      message: data.explanation as string,
      data,
    });
  }

  private handleTurnExplanationProcessing(data: Record<string, unknown>): void {
    // Forward processing state to renderer so it can show a loading indicator
    this.sendSupervisorEvent({
      type: 'turn-explanation',
      sessionId: data.sessionId as string,
      message: 'processing',
      data: { ...data, processing: true },
    });
  }

  private handleSessionTitle(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const title = data.title as string;
    if (!sessionId || !title) return;
    let resolvedTitle = title;

    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      const canonicalTitle = db.getRunByPrimarySession(sessionId)?.title?.trim();
      if (canonicalTitle) {
        // A narrow completion summary must not replace the user's actual root
        // objective on canonical Codex runs.
        resolvedTitle = canonicalTitle;
        if (session && session.title !== canonicalTitle) {
          db.updateSession(sessionId, { title: canonicalTitle });
        }
      } else if (session && (!session.title || data.regenerated)) {
        // Non-canonical providers retain the existing generated-title flow.
        db.updateSession(sessionId, { title });
      }
    } catch { /* ignore */ }

    // Notify renderer to refresh session list
    this.sendSupervisorEvent({
      type: 'session-title',
      sessionId,
      message: `Title: ${resolvedTitle}`,
      data: { title: resolvedTitle },
    });

    // Push the new title to the pill
    this.pillWindow?.updateData({ sessionName: resolvedTitle });
  }

  private handleSessionPlan(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const plan = data.plan as string;
    if (!sessionId || !plan) return;

    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      if (session && !session.intent) {
        // Save plan as the session intent field
        db.updateSession(sessionId, { intent: plan });

        // Also save as the initial plan in session_plans table
        const version = db.getNextPlanVersion(sessionId);
        db.saveSessionPlan({
          session_id: sessionId,
          plan_text: plan,
          plan_version: version,
          extracted_at_turn: 0,
          trigger: 'initial',
          is_active: 1,
        });
      }
    } catch { /* ignore */ }

    // Notify renderer
    this.sendSupervisorEvent({
      type: 'session-plan',
      sessionId,
      message: 'Plan extracted',
      data: { plan },
    });

    this.mainWindow?.webContents.send(IPC_CHANNELS.MONITOR_EVENT, {
      type: 'status-change',
      message: 'Session plan captured',
    });
  }

  private handleSessionPlanUpdate(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const plan = data.plan as string;
    const turnIndex = data.turnIndex as number;
    const trigger = (data.changeType as string) || (data.trigger as string) || 'plan_update';
    if (!sessionId || !plan) return;

    try {
      const db = getDbHandle();
      // Capture the current active plan as the parent before deactivating
      const currentActive = db.getActiveSessionPlan(sessionId);
      const parentPlanId = currentActive?.id ?? undefined;

      const version = db.getNextPlanVersion(sessionId);
      db.saveSessionPlan({
        session_id: sessionId,
        plan_text: plan,
        plan_version: version,
        extracted_at_turn: turnIndex,
        trigger,
        parent_plan_id: parentPlanId,
        is_active: 1,
      });
      // Also update the sessions.intent field to the latest plan
      db.updateSession(sessionId, { intent: plan });
    } catch { /* ignore */ }

    // Notify renderer
    this.sendSupervisorEvent({
      type: 'session-plan',
      sessionId,
      message: 'Plan updated',
      data: { plan, version: data.version, trigger },
    });

    this.mainWindow?.webContents.send(IPC_CHANNELS.MONITOR_EVENT, {
      type: 'status-change',
      message: 'Session plan updated',
    });
  }

  private handlePlanCompletionUpdate(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const completionPct = data.completionPct as number;
    if (!sessionId || completionPct === undefined) return;

    try {
      const db = getDbHandle();
      db.updateSession(sessionId, { plan_completion_pct: completionPct });

      // When sub-plan completion >= 90% and it has a parent, check original plan relevance
      if (completionPct >= 90) {
        const activePlan = db.getActiveSessionPlan(sessionId);
        if (activePlan?.parent_plan_id) {
          const parentPlan = db.getSessionPlanById(activePlan.parent_plan_id);
          if (parentPlan && this.worker) {
            this.worker.postMessage({
              command: 'check-plan-relevance',
              data: {
                sessionId,
                originalPlanText: parentPlan.plan_text,
                subPlanText: activePlan.plan_text,
                subPlanCompletionPct: completionPct,
                parentPlanId: parentPlan.id,
              },
            });
          }
        }
      }
    } catch { /* ignore */ }

    // Notify renderer
    this.sendSupervisorEvent({
      type: 'plan-completion',
      sessionId,
      message: `Plan ${Math.round(completionPct)}% complete`,
      data: {
        completionPct,
        completedSteps: data.completedSteps,
        remainingSteps: data.remainingSteps,
      },
    });
  }

  private handlePlanRelevanceResult(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const relevance = data.relevance as string;
    const remainingTasks = data.remainingTasks as string[] || [];
    const reason = data.reason as string || '';
    const parentPlanId = data.parentPlanId as number;
    const originalPlanText = data.originalPlanText as string || '';
    if (!sessionId || !relevance) return;

    // Update the parent plan's relevance status in DB
    try {
      const db = getDbHandle();
      if (parentPlanId) {
        db.updatePlanRelevanceStatus(parentPlanId, relevance);
      }
    } catch { /* ignore */ }

    // Notify renderer of relevance result
    this.sendSupervisorEvent({
      type: 'plan-relevance',
      sessionId,
      message: `Parent plan: ${relevance}`,
      data: { relevance, remainingTasks, reason, parentPlanId },
    });

    // Generate PLAN_ABANDON alert when original plan is still relevant with remaining tasks
    if ((relevance === 'relevant' || relevance === 'partially_relevant') && remainingTasks.length > 0) {
      const taskList = remainingTasks.slice(0, 5).join(', ');
      const alertReason = `Original plan had remaining tasks: ${taskList}. Sub-plan completed. Return to: ${taskList}.`;

      this.handleClassification({
        classification: 'PLAN_ABANDON',
        sessionId,
        confidence: 0.85,
        reason: alertReason,
        severity: 'medium',
        turnIndex: 0,
        suggested_action: `Return to original plan. Remaining: ${taskList}`,
        source: 'plan',
        label: 'Original plan left unfinished',
        evidence: originalPlanText || taskList,
        analysisVersion: 'plan-relevance-v1',
      });
    }
  }

  private handleSessionPlanVisual(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const visualJson = data.visualJson as string;
    if (!sessionId || !visualJson) return;

    try {
      const db = getDbHandle();
      // Update the most recent active plan for this session with visual JSON
      const activePlan = db.getActiveSessionPlan(sessionId);
      if (activePlan?.id) {
        db.updatePlanVisualJson(activePlan.id, visualJson);
      }
    } catch { /* ignore */ }

    // Notify renderer
    this.sendSupervisorEvent({
      type: 'session-plan-visual',
      sessionId,
      message: 'Visual plan generated',
      data: { visualJson },
    });
  }

  private handleReportInsights(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const insights = data.insights as Record<string, unknown> | null;
    if (!sessionId || !insights) return;

    try {
      const db = getDbHandle();
      const existing = db.getReport(sessionId);
      if (existing) {
        const parsed = JSON.parse(existing.report_json);
        // Merge LLM insights into the existing report
        const merged = {
          ...parsed,
          whatWentWell: insights.whatWentWell || [],
          whatWentWrong: insights.whatWentWrong || [],
          recommendations: insights.recommendations || [],
          incompleteWork: insights.incompleteWork || parsed.incompleteWork || [],
          keyDecisions: insights.keyDecisions || parsed.keyDecisions || [],
        };
        db.saveReport(sessionId, merged as never, existing.handoff_prompt || undefined);
      }
    } catch { /* ignore */ }
  }

  private handleSessionReview(data: Record<string, unknown>): void {
    const review = data.review as SessionReviewV2 | undefined;
    const sessionId = review?.sessionId || data.sessionId as string;
    if (!sessionId) return;
    this.pendingSessionReviews.delete(sessionId);
    this.codexProcessor?.resume();
    if (!review || review.schemaVersion !== 2 || !Array.isArray(review.evidence) || !Array.isArray(review.findings)) {
      return;
    }

    try {
      getDbHandle().saveReport(sessionId, review as never, review.handoffPrompt);
    } catch (err) {
      console.warn(`[inference] Failed to persist session review ${sessionId}: ${(err as Error).message}`);
      return;
    }
    this.sendSupervisorEvent({
      type: 'session-review',
      sessionId,
      message: review.status === 'ready' ? 'Evidence review ready' : 'Evidence-only review ready',
      data: review,
    });
  }

  private handlePlanDeviation(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const reason = data.reason as string;
    const severity = (data.severity as string) || 'medium';

    // Send as a supervisor event so it appears in alerts
    this.sendSupervisorEvent({
      type: 'alert',
      sessionId,
      message: `Plan deviation: ${reason}`,
      data: {
        ...data,
        classification: 'PLAN_DEVIATION',
        confidence: 0.8,
      },
    });

    // Save as an alert in DB
    try {
      const db = getDbHandle();
      const alertId = `plan-dev-${sessionId}-${data.turnIndex}-${Date.now()}`;
      db.insertAlert({
        id: alertId,
        session_id: sessionId,
        turn_number: (data.turnIndex as number) || 0,
        classification: 'PLAN_DEVIATION',
        confidence: 0.8,
        reason,
        severity,
        dismissed: 0,
        timestamp: new Date().toISOString(),
      });
    } catch { /* ignore */ }

    // Notify
    this.notificationManager?.notify({
      id: `plan-dev-${Date.now()}`,
      sessionId,
      classification: 'PLAN_DEVIATION',
      severity,
      reason: `Plan deviation: ${reason}`,
      turnNumber: (data.turnIndex as number) || 0,
    });

    this.pushPillUpdate(sessionId);

    // Auto-intervene if intervention mode is on
    if (this.interventionManager?.shouldIntervene('PLAN_ABANDON', { severity })) {
      const alertCtx: AlertContext = {
        classification: 'PLAN_ABANDON',
        confidence: 0.8,
        reason: `Plan deviation: ${reason}`,
        severity,
        turnNumber: (data.turnIndex as number) || 0,
        sessionId,
      };
      const decision = this.interruptionDispatcher?.consider(alertCtx);
      if (!decision?.queued) {
        this.interventionManager.notifyComposer(alertCtx);
      }
    }
  }

  private handleRuleEvaluation(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const verdict = data.verdict as string;
    const ruleId = data.ruleId as string;
    const ruleName = data.ruleName as string;
    const confidence = data.confidence as number || 0;
    const reason = data.reason as string || '';
    const classification = data.classification as string;
    const turnIndex = data.turnIndex as number || 0;
    this.evalScheduler?.markComplete(sessionId);

    // Persist rule evaluation to database and capture the row ID
    let evaluationRowId: number | null = null;
    try {
      const db = getDbHandle();
      evaluationRowId = db.insertRuleEvaluation({
        session_id: sessionId,
        rule_id: ruleId,
        turn_range: `${turnIndex}-${turnIndex}`,
        verdict,
        classification: classification || undefined,
        confidence,
        reason,
        context_summary: (data.contextSummary as string) || undefined,
        timestamp: data.timestamp as string || new Date().toISOString(),
      });
    } catch { /* ignore DB errors */ }

    // Forward to renderer
    this.sendSupervisorEvent({
      type: 'rule-evaluation',
      sessionId,
      message: `[${verdict}] ${ruleName}: ${reason}`,
      data: { ...data, evaluationRowId },
    });

    // Only violations become alerts (with dedup/staleness check)
    if (verdict === 'violation') {
      const ruleClassification = classification || 'RULE_BREAK';
      if (this.shouldSuppressAlert(sessionId, `rule:${ruleName}:${ruleClassification}`, turnIndex)) {
        return;
      }
      const alertId = `rule-eval-${sessionId}-${turnIndex}-${Date.now()}`;

      this.sendSupervisorEvent({
        type: 'alert',
        sessionId,
        message: `${classification || 'RULE_BREAK'}: ${reason}`,
        data: {
          id: alertId,
          session_id: sessionId,
          turn_number: turnIndex,
          classification: classification || 'RULE_BREAK',
          confidence,
          reason: `${ruleName}: ${reason}`,
          severity: 'high',
          source: 'rule',
          label: ruleName,
          evidence: (data.contextSummary as string) || undefined,
          evidence_turns: data.contextSummary ? JSON.stringify([turnIndex]) : undefined,
          analysis_version: 'rule-evaluator-v2',
          violated_rules: JSON.stringify([ruleName]),
          dismissed: 0,
          timestamp: new Date().toISOString(),
          // RAG context for UI display
          contextSummary: data.contextSummary,
          // Store the actual DB row ID for feedback, not just the rule ID
          evaluationRowId,
        },
      });

      try {
        const db = getDbHandle();
        db.incrementAlertTotal(classification || 'RULE_BREAK');
        db.insertAlert({
          id: alertId,
          session_id: sessionId,
          turn_number: turnIndex,
          classification: classification || 'RULE_BREAK',
          confidence,
          reason: `${ruleName}: ${reason}`,
          severity: 'high',
          source: 'rule',
          label: ruleName,
          evidence: (data.contextSummary as string) || undefined,
          evidence_turns: data.contextSummary ? JSON.stringify([turnIndex]) : undefined,
          analysis_version: 'rule-evaluator-v2',
          violated_rules: JSON.stringify([ruleName]),
          dismissed: 0,
          timestamp: new Date().toISOString(),
        });
      } catch { /* ignore DB errors */ }

      this.notificationManager?.notify({
        id: alertId,
        sessionId,
        classification: classification || 'RULE_BREAK',
        severity: 'high',
        reason: `${ruleName}: ${reason}`,
        turnNumber: turnIndex,
      });

      this.pushPillUpdate(sessionId);

      if (this.interventionManager?.shouldIntervene(classification || 'RULE_BREAK', {
        severity: 'high',
        hasVerifiedEvidence: true,
      })) {
        const alertCtx: AlertContext = {
          classification: classification || 'RULE_BREAK',
          confidence,
          reason: `${ruleName}: ${reason}`,
          severity: 'high',
          turnNumber: turnIndex,
          sessionId,
          violatedRules: [ruleName],
        };
        const decision = this.interruptionDispatcher?.consider(alertCtx);
        if (!decision?.queued) {
          this.interventionManager.notifyComposer(alertCtx);
        }
      }
    }
  }

  private handleIndexUpdate(data: Record<string, unknown>): void {
    const sessionId = data.sessionId as string;
    const indexJson = data.indexJson as string;
    const lastProcessedTurn = data.lastProcessedTurn as number;

    // Persist session index to database
    try {
      const db = getDbHandle();
      db.saveSessionIndex(sessionId, indexJson, lastProcessedTurn);
    } catch { /* ignore DB errors */ }

    // Forward to renderer
    this.sendSupervisorEvent({
      type: 'index-update',
      sessionId,
      message: `Index updated through turn ${lastProcessedTurn}`,
      data,
    });
  }

  private handleDownloadProgress(data: Record<string, unknown>): void {
    this.sendSupervisorEvent({
      type: 'alert',
      message: `Download ${data.modelId}: ${data.progress}% - ${data.message}`,
      data,
    });
  }

  private handleDownloadError(data: Record<string, unknown>): void {
    this.sendSupervisorEvent({
      type: 'alert',
      message: `Download failed: ${data.error}`,
      data,
    });
  }

  private handleRulesLoaded(data: Record<string, unknown>): void {
    this.sendSupervisorEvent({
      type: 'alert',
      message: `Loaded ${data.count} rules from ${data.path}`,
    });
  }

  private supervisorWasInitialized = false;

  private handleSupervisorStatus(data: Record<string, unknown>): void {
    // Load rules when supervisor first becomes initialized (handles both auto and manual LLM start)
    if (data.initialized && !this.supervisorWasInitialized) {
      this.supervisorWasInitialized = true;
      this.loadDefaultAndDbRules();
    }
    if (!data.initialized) {
      this.supervisorWasInitialized = false;
    }

    this.sendSupervisorEvent({
      type: 'alert',
      message: `Supervisor ${data.initialized ? 'initialized' : 'not initialized'}, LLM ${data.llmAvailable ? 'available' : 'unavailable'}`,
      data,
    });
  }

  private handleWorkerError(data: Record<string, unknown>): void {
    this.sendSupervisorEvent({
      type: 'alert',
      message: `Inference error: ${data.message}`,
    });
  }

  private handleLLMPid(_data: Record<string, unknown>): void {
    // No-op — Ollama manages its own process lifecycle via electron-ollama.
    // Kept as handler since inference-thread may still emit 'llm-pid' events.
  }

  /** No-op — Ollama handles its own process cleanup. */
  static cleanupStaleLLMServer(): void {
    // electron-ollama detects an already-running Ollama and reuses it.
  }

  // -- Utility --

  private sendSupervisorEvent(data: SupervisorEventData): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(IPC_CHANNELS.SUPERVISOR_EVENT, data);
    }
  }

  /** Push enriched data to the floating pill window. */
  private pushPillUpdate(sessionId: string): void {
    if (!this.pillWindow) return;
    try {
      const db = getDbHandle();
      const session = db.getSession(sessionId);
      const alertCount = db.getUndismissedAlertCount(sessionId);

      // Use LLM-generated title if available, otherwise project dir basename
      let sessionName = session?.title || '';
      if (!sessionName && session?.project_path) {
        sessionName = session.project_path.split('/').pop() || sessionId.slice(0, 16);
      }
      if (!sessionName) sessionName = sessionId.slice(0, 16);

      // Get current phase from the latest session index
      let currentPhase = '';
      try {
        const indexRow = db.getSessionIndex(sessionId);
        if (indexRow?.index_json) {
          const idx = JSON.parse(indexRow.index_json);
          const lastPhase = idx.root?.[idx.root.length - 1];
          if (lastPhase?.title) currentPhase = lastPhase.title;
        }
      } catch { /* ignore parse errors */ }

      this.pillWindow.updateData({
        sessionName,
        alertCount,
        currentPhase,
      });
    } catch { /* ignore DB errors */ }
  }
}

function parseSessionReview(raw: string | undefined): SessionReviewV2 | null {
  if (!raw) return null;
  try {
    let parsed: unknown = JSON.parse(raw);
    // A small number of historical reports were accidentally JSON-encoded
    // twice. Accept that storage shape without propagating it further.
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as Partial<SessionReviewV2>;
    return candidate.schemaVersion === 2
      && typeof candidate.sessionId === 'string'
      && Array.isArray(candidate.evidence)
      && Array.isArray(candidate.findings)
      ? candidate as SessionReviewV2
      : null;
  } catch {
    return null;
  }
}
