/**
 * Worker thread entry point for the inference engine.
 * Runs the supervisor (RAG + LLM rule evaluation + explainer)
 * in a separate thread to keep the UI responsive.
 *
 * Receives monitor events from main thread, processes them through
 * the supervisor pipeline, and sends back classification/alert/explainer results.
 *
 * Pipeline: Feed turn → Build index → RAG context → Evaluate rules → alert
 */

import { parentPort } from 'worker_threads';
import { LLMClient, OllamaServer, getLLMStatus, getDefaultConfig, getDownloadedModels, downloadModel, buildTitleRegenerationPrompt, buildVisualPlanPrompt } from '@singularity/llm';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { RuleEngine } from '@singularity/rules';
import { SessionReviewGenerator, Supervisor, type CorrectionLedgerRule, type LiveDetectorAlert } from '@singularity/supervisor';
import { DETECTOR_CLASSIFICATION_LABELS, type Rule, type RuleDetectionMethod, type SessionReviewEvidenceBundle, type Turn } from '@singularity/core';

if (!parentPort) {
  throw new Error('This file must be run as a worker thread');
}

const port = parentPort;

// State
let server: OllamaServer | null = null;
let client: LLMClient | null = null;
let supervisor: Supervisor | null = null;
let ruleEngine: RuleEngine | null = null;
let llmRestartAttempts = 0;
const MAX_LLM_RESTARTS = 3;

// The main thread owns the DB; it pushes the user's PROMOTED (active) correction
// rules here via `set-active-correction-rules`. The ledger lint reads this cache
// synchronously so a rule activated on the Rules page enforces against the live
// session output (proposed→active→consumed).
let activeCorrectionRules: CorrectionLedgerRule[] = [];

// Turn queue — holds turns arriving before LLM is ready
const pendingTurns: Array<{
  sessionId: string;
  turn: Turn;
  turnIndex: number;
  projectDir: string;
}> = [];
/** Preserve turn order within a session without letting one long session block another. */
const sessionTurnChains = new Map<string, Promise<void>>();

// Per-session metrics tracked here for the supervisor
const sessionMetrics = new Map<string, {
  turnCount: number;
  planCompletionPct: number;
  compactionCount: number;
}>();

function sendEvent(type: string, data?: unknown): void {
  port.postMessage({ type, data });
}

/**
 * Forward a confirmed detector alert as a classification event. Uses the
 * detector's user-facing classification code + human-readable label — never a
 * raw W/S/R detector jargon id. Carries the one-sentence reason, quoted evidence, and
 * a turn reference so the alert is self-explanatory in the UI.
 */
function emitDetectorAlert(alert: LiveDetectorAlert): void {
  const label = DETECTOR_CLASSIFICATION_LABELS[alert.classification] ?? alert.classification;
  sendEvent('classification', {
    sessionId: alert.sessionId,
    turnIndex: alert.turnIndex,
    classification: alert.classification,
    label,
    detectorId: alert.detectorId,
    confidence: alert.confidence,
    reason: alert.reason,
    evidence: alert.evidence,
    severity: alert.severity,
    source: 'detector',
    episodeKey: alert.episodeKey,
    analysisVersion: 'supervisor-v2',
  });
}

/**
 * Wrap a promise with a timeout. Rejects with a descriptive error if the
 * promise does not settle within `ms` milliseconds.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`LLM timeout after ${ms}ms: ${label}`)), ms);
    promise.then(
      val => { clearTimeout(timer); resolve(val); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

function getOrCreateMetrics(sessionId: string) {
  if (!sessionMetrics.has(sessionId)) {
    sessionMetrics.set(sessionId, {
      turnCount: 0,
      planCompletionPct: 0,
      compactionCount: 0,
    });
  }
  return sessionMetrics.get(sessionId)!;
}

/**
 * Initialize the supervisor. Requires LLM client to be available.
 */
async function initSupervisor(config?: { explainerDepth?: 'junior' | 'mid' | 'senior'; explainerEnabled?: boolean }): Promise<void> {
  if (!client) {
    supervisor = null;
    sendEvent('supervisor-status', {
      initialized: false,
      llmRequired: true,
      llmAvailable: false,
      queuedTurns: pendingTurns.length,
    });
    return;
  }

  ruleEngine = new RuleEngine();

  // Load default rules BEFORE creating supervisor — rules must be available
  // before any turns are evaluated.
  const defaultRulesDir = path.resolve(__dirname, '../../../../rules/defaults');
  try {
    if (fs.existsSync(defaultRulesDir)) {
      const loaded = await ruleEngine.loadFromDirectory(defaultRulesDir);
      sendEvent('rules-loaded', { path: defaultRulesDir, count: loaded.length });
    }
  } catch (err) {
    console.warn(`[inference] Failed to load default rules: ${(err as Error).message}`);
  }

  supervisor = new Supervisor({
    llmClient: client,
    ruleEngine,
    explainerDepth: config?.explainerDepth || 'mid',
    enableExplainer: config?.explainerEnabled !== false,
    evaluationCadence: 5,
    // Watchdog / semantic / ledger detector tiers. Confirmed alerts (including
    // ones adjudicated asynchronously by the LLM after the turn returns) flow
    // out as classification events with human-readable labels.
    onDetectorAlert: emitDetectorAlert,
    // The ledger lint consumes the user's promoted (active) rules pushed from
    // the main thread's DB.
    getActiveCorrectionRules: () => activeCorrectionRules,
  });

  sendEvent('supervisor-status', {
    initialized: true,
    llmRequired: true,
    llmAvailable: true,
    queuedTurns: pendingTurns.length,
  });

  // Drain any fresh turns that arrived while the model was warming.
  drainPendingTurns();
}

/**
 * Process any turns that were queued while waiting for LLM.
 */
async function drainPendingTurns(): Promise<void> {
  if (!supervisor || pendingTurns.length === 0) return;

  const turns = pendingTurns.splice(0, pendingTurns.length);
  for (const turnData of turns) {
    enqueueTurn(turnData);
  }
  sendEvent('supervisor-status', {
    initialized: true,
    llmRequired: true,
    llmAvailable: true,
    queuedTurns: 0,
  });
}

function enqueueTurn(data: {
  sessionId: string;
  turn: Turn;
  turnIndex: number;
  projectDir: string;
}): void {
  if (!supervisor) {
    pendingTurns.push(data);
    sendEvent('supervisor-status', {
      initialized: false,
      llmRequired: true,
      llmAvailable: false,
      queuedTurns: pendingTurns.length,
    });
    return;
  }

  const previous = sessionTurnChains.get(data.sessionId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => processTurn(data))
    .finally(() => {
      if (sessionTurnChains.get(data.sessionId) === next) {
        sessionTurnChains.delete(data.sessionId);
      }
    });
  sessionTurnChains.set(data.sessionId, next);
}

/**
 * Start the Ollama LLM server and ensure the target model is available.
 */
async function startLLMServer(): Promise<void> {
  try {
    const config = getDefaultConfig();
    const modelId = config.modelId; // e.g., 'qwen3:8b'

    // Determine basePath for electron-ollama binary storage
    const basePath = path.join(os.homedir(), '.singularity');

    sendEvent('llm-status', {
      available: false,
      serverRunning: false,
      modelName: modelId,
      error: undefined,
    });

    server = new OllamaServer({
      basePath,
      modelId,
    });

    server.on('download-progress', (pct: number, msg: string) => {
      sendEvent('download-progress', { modelId: 'ollama', progress: pct, message: `Downloading Ollama: ${msg}` });
    });

    server.on('pull-progress', (pct: number, msg: string) => {
      sendEvent('download-progress', { modelId, progress: pct, message: msg });
    });

    server.on('error', (err) => {
      sendEvent('llm-status', { available: false, serverRunning: false, error: String(err) });
    });

    // Start the server (downloads Ollama binary + pulls model if needed)
    await server.start();

    // Server is ready — create client and initialize supervisor
    client = new LLMClient(config.port);
    llmRestartAttempts = 0;

    // HTTP health only proves Ollama is listening. A real four-token inference
    // proves the configured model can load and answer before the UI claims the
    // session is supervised. This also pays the cold-load cost once, up front.
    sendEvent('llm-status', {
      available: false,
      serverRunning: true,
      modelName: modelId,
      warmingUp: true,
    });
    const warmup = await client.chat(
      [
        { role: 'system', content: 'Reply with exactly READY. /no_think' },
        { role: 'user', content: 'Ready?' },
      ],
      {
        temperature: 0.7,
        max_tokens: 4,
        timeout_ms: 90_000,
        deadline_ms: 90_000,
        priority: 100,
        dedupe_key: 'model-warmup',
        keep_alive: '15m',
      },
    );
    if (!/ready/i.test(warmup.content)) {
      throw new Error('Local model warm-up returned no usable response');
    }

    await initSupervisor();

    sendEvent('llm-status', {
      available: true,
      serverRunning: true,
      modelName: modelId,
    });
  } catch (err) {
    client = null;
    supervisor = null;
    sendEvent('llm-status', { available: false, serverRunning: false, error: String(err) });
  }
}

async function stopLLMServer(): Promise<void> {
  if (server) {
    await server.stop();
    server = null;
  }
  client = null;
  supervisor = null;
  sendEvent('supervisor-status', {
    initialized: false,
    llmRequired: true,
    llmAvailable: false,
    queuedTurns: pendingTurns.length,
  });
  sendEvent('llm-status', { available: false, serverRunning: false });
}

async function handleDownloadModel(modelId: string): Promise<void> {
  try {
    sendEvent('download-progress', { modelId, progress: 0, message: 'Pulling model...' });

    await downloadModel(modelId, undefined, (pct, msg) => {
      sendEvent('download-progress', { modelId, progress: pct, message: msg });
    });

    sendEvent('download-progress', { modelId, progress: 100, message: 'Download complete' });
  } catch (err) {
    sendEvent('download-error', { modelId, error: String(err) });
  }
}

// Track sessions that already have titles generated
const titledSessions = new Set<string>();
// Buffer first user message per session for late title generation
const firstUserMessage = new Map<string, string>();

/**
 * Generate a session title from early user content.
 * Works for both fresh sessions (turnIndex 0-5) and resumed sessions
 * where we missed the early window — uses the first user message we see.
 */
async function generateSessionTitle(
  sessionId: string,
  turn: Turn,
  turnIndex: number,
): Promise<void> {
  if (!client) return;
  if (titledSessions.has(sessionId)) return;

  // Buffer the first user message we see for this session
  if (turn.role === 'user' && !firstUserMessage.has(sessionId)) {
    const text = turn.content?.trim();
    if (text && text.length >= 10) {
      firstUserMessage.set(sessionId, text);
    }
  }

  // For early turns, only process user messages
  if (turnIndex <= 5 && turn.role !== 'user') return;

  const text = firstUserMessage.get(sessionId);
  if (!text) return;

  titledSessions.add(sessionId);
  firstUserMessage.delete(sessionId);

  try {
    const response = await client.chat(
      [
        {
          role: 'system',
          content: 'Generate a short title (3-6 words) for a coding session based on the user\'s initial request. No quotes, no punctuation at the end. Just the title. /no_think',
        },
        {
          role: 'user',
          content: text.slice(0, 500),
        },
      ],
      {
        temperature: 0.3,
        max_tokens: 30,
        timeout_ms: 15_000,
        deadline_ms: 20_000,
        priority: 0,
        dedupe_key: `title:${sessionId}`,
      },
    );
    const title = response.content.trim().replace(/^["']|["']$/g, '').replace(/\.+$/, '');
    if (title && title.length > 2 && title.length < 80) {
      sendEvent('session-title', { sessionId, title });
    }
  } catch (err) {
    console.warn(`[inference] Title generation failed for ${sessionId}: ${(err as Error).message}`);
  }
}

// Track sessions that already had title regenerated at completion
const regenedTitleSessions = new Set<string>();

/**
 * Regenerate session title at completion using the full index context.
 * Produces a more accurate title than the early turn-5 title.
 * Only runs once per session to avoid wasting LLM calls.
 */
async function regenerateSessionTitle(sessionId: string): Promise<void> {
  if (!client || !supervisor) return;
  if (regenedTitleSessions.has(sessionId)) return;
  regenedTitleSessions.add(sessionId);

  const index = supervisor.getSessionIndex(sessionId);
  if (!index || !index.root || index.root.length === 0) return;

  const phaseTitles = index.root.map(phase => ({
    title: phase.title,
    turnRange: phase.turnRange as [number, number],
  }));

  const topCommands: Array<{ cmd: string; count: number }> = [];
  const cmdCounts = new Map<string, number>();
  for (const phase of index.root) {
    for (const cmd of phase.metadata?.commands || []) {
      cmdCounts.set(cmd, (cmdCounts.get(cmd) || 0) + 1);
    }
  }
  for (const [cmd, count] of [...cmdCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    topCommands.push({ cmd, count });
  }

  const { system, user } = buildTitleRegenerationPrompt(phaseTitles, {
    totalTurns: index.lastProcessedTurn,
    currentPlan: index.currentPlan,
    topCommands,
  });

  try {
    const response = await client.chat(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      {
        temperature: 0.3,
        max_tokens: 30,
        timeout_ms: 15_000,
        deadline_ms: 20_000,
        priority: 0,
        dedupe_key: `title:${sessionId}`,
      },
    );
    const title = response.content.trim().replace(/^["']|["']$/g, '').replace(/\.+$/, '');
    if (title && title.length > 2 && title.length < 80) {
      sendEvent('session-title', { sessionId, title, regenerated: true });
    }
  } catch (err) {
    console.warn(`[inference] Title regeneration failed for ${sessionId}: ${(err as Error).message}`);
  }
}

// Track sessions that already have plans generated
const plannedSessions = new Set<string>();
// Buffer first user message per session for late plan generation
const firstUserMessageForPlan = new Map<string, string>();

/**
 * Generate a session plan from early user content.
 * Works for both fresh sessions and resumed sessions where we missed
 * the early window — uses the first user message we see.
 */
async function generateSessionPlan(
  sessionId: string,
  turn: Turn,
  turnIndex: number,
): Promise<void> {
  if (!client) return;
  if (plannedSessions.has(sessionId)) return;

  // Buffer the first user message we see for this session
  if (turn.role === 'user' && !firstUserMessageForPlan.has(sessionId)) {
    const text = turn.content?.trim();
    if (text && text.length >= 10) {
      firstUserMessageForPlan.set(sessionId, text);
    }
  }

  // For early turns, only process user messages
  if (turnIndex <= 5 && turn.role !== 'user') return;

  const text = firstUserMessageForPlan.get(sessionId);
  if (!text) return;

  plannedSessions.add(sessionId);
  firstUserMessageForPlan.delete(sessionId);

  const maxRetries = 3;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await client.chat(
        [
          {
            role: 'system',
            content: 'Extract a concise plan (1-3 sentences) from the user\'s initial request to a coding assistant. Describe what the user wants to accomplish. No quotes. Just the plan. /no_think',
          },
          {
            role: 'user',
            content: text.slice(0, 1000),
          },
        ],
        {
          temperature: 0.3,
          max_tokens: 150,
          timeout_ms: 30_000,
          deadline_ms: 40_000,
          priority: 1,
          dedupe_key: `plan:${sessionId}`,
        },
      );
      const plan = response.content.trim();
      if (plan && plan.length > 5) {
        sendEvent('session-plan', { sessionId, plan });

        // Generate visual plan JSON in the background (non-blocking)
        generateVisualPlanJson(sessionId, plan, text).catch((vizErr) => {
          console.warn(`[inference] Visual plan failed for ${sessionId}: ${(vizErr as Error).message}`);
        });
      }
      return; // Success — exit retry loop
    } catch (err) {
      const delay = Math.min(1000 * Math.pow(2, attempt), 8000);
      console.warn(`[inference] Plan attempt ${attempt + 1}/${maxRetries} failed for ${sessionId}: ${(err as Error).message}`);
      if (attempt < maxRetries - 1) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  console.warn(`[inference] Plan generation exhausted all ${maxRetries} retries for ${sessionId}`);
}

/**
 * Generate structured visual plan JSON from plan text + context.
 * Runs as a follow-up LLM call after initial plan extraction.
 */
async function generateVisualPlanJson(
  sessionId: string,
  planText: string,
  conversationContext: string,
): Promise<void> {
  if (!client) return;

  const maxRetries = 2;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const { system, user } = buildVisualPlanPrompt(planText, conversationContext);
      const response = await client.chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        {
          temperature: 0.6,
          max_tokens: 1000,
          response_format: { type: 'json_object' },
          timeout_ms: 45_000,
          deadline_ms: 55_000,
          priority: -1,
          dedupe_key: `visual-plan:${sessionId}`,
        },
      );

      let content = response.content.trim();
      // Strip <think> tags if present (Qwen3 quirk)
      content = content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

      // Validate it's parseable JSON with expected structure
      const parsed = JSON.parse(content);
      if (parsed.steps && Array.isArray(parsed.steps) && parsed.steps.length > 0) {
        sendEvent('session-plan-visual', { sessionId, visualJson: content });
      }
      return; // Success
    } catch (err) {
      const delay = Math.min(1000 * Math.pow(2, attempt), 4000);
      console.warn(`[inference] Visual plan attempt ${attempt + 1}/${maxRetries} failed for ${sessionId}: ${(err as Error).message}`);
      if (attempt < maxRetries - 1) {
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  console.warn(`[inference] Visual plan generation exhausted all ${maxRetries} retries for ${sessionId}`);
}

/**
 * Build a concise summary of what a turn did (for LLM context).
 */
function summarizeTurn(turn: Turn): string {
  const parts: string[] = [];
  if (turn.tools_used?.length) {
    const toolNames = turn.tools_used.map(t => t.tool_name).filter(Boolean);
    parts.push(`Tools: ${toolNames.join(', ')}`);
  }
  if (turn.files_changed?.length) {
    // Cap at 3 files to stay under ~800 tokens for Qwen3-8B
    const files = turn.files_changed.slice(0, 3);
    const fileDetails = files.map(fc => {
      let detail = fc.file_path;
      if (fc.lines_added || fc.lines_removed) {
        detail += ` (+${fc.lines_added || 0}/-${fc.lines_removed || 0})`;
      }
      if (fc.diff_string) {
        const truncated = fc.diff_string.length > 200
          ? fc.diff_string.slice(0, 200) + '...'
          : fc.diff_string;
        detail += `\nDiff:\n${truncated}`;
      }
      return detail;
    });
    parts.push(`File changes:\n${fileDetails.join('\n---\n')}`);
    if (turn.files_changed.length > 3) {
      parts.push(`(${turn.files_changed.length - 3} more files omitted)`);
    }
  }
  if (turn.commands_run?.length) {
    const cmds = turn.commands_run.map(c => c.command).filter(Boolean);
    parts.push(`Commands: ${cmds.join('; ')}`);
  }
  if (turn.content) {
    const text = turn.content.trim();
    if (text) parts.push(`Output: ${text.slice(0, 300)}`);
  }
  return parts.join('\n\n');
}

// Track explained turns per session — allows cleanup when sessions end
const explainedTurnsPerSession = new Map<string, Set<number>>();
// Track when each session was last seen for stale cleanup
const sessionLastSeen = new Map<string, number>();
let messageCount = 0;

function isExplained(sessionId: string, turnIndex: number): boolean {
  return explainedTurnsPerSession.get(sessionId)?.has(turnIndex) || false;
}

function markExplained(sessionId: string, turnIndex: number): void {
  if (!explainedTurnsPerSession.has(sessionId)) {
    explainedTurnsPerSession.set(sessionId, new Set());
  }
  explainedTurnsPerSession.get(sessionId)!.add(turnIndex);
}

function clearSessionExplanationTracking(sessionId: string): void {
  explainedTurnsPerSession.delete(sessionId);
  sessionLastSeen.delete(sessionId);
}

/**
 * Build a fallback explanation from turn metadata when LLM is unavailable or fails.
 */
function sendFallbackExplanation(sessionId: string, turn: Turn, turnIndex: number): void {
  const parts: string[] = [];

  if (turn.commands_run && turn.commands_run.length > 0) {
    const cmds = turn.commands_run.map(c => c.command).filter(Boolean).slice(0, 3);
    if (cmds.length > 0) parts.push(`Ran: ${cmds.join(', ')}`);
  }
  if (turn.tools_used && turn.tools_used.length > 0) {
    const tools = turn.tools_used.map(t => t.tool_name).filter(Boolean).slice(0, 3);
    if (tools.length > 0) parts.push(`Used: ${tools.join(', ')}`);
  }
  if (turn.files_changed && turn.files_changed.length > 0) {
    const files = turn.files_changed.slice(0, 3).map(f => f.file_path.split('/').pop());
    if (files.length > 0) parts.push(`Edited: ${files.join(', ')}`);
  }

  const explanation = parts.length > 0
    ? parts.join('. ')
    : 'AI assistant action (explanation unavailable)';

  sendEvent('turn-explanation', {
    sessionId,
    turnIndex,
    explanation,
    timestamp: new Date().toISOString(),
    fallback: true,
  });
}

/**
 * Generate a per-turn explanation using the LLM.
 */
async function generateTurnExplanation(
  sessionId: string,
  turn: Turn,
  turnIndex: number,
): Promise<void> {
  if (!client) return;
  if (turn.role !== 'assistant') return;
  if (isExplained(sessionId, turnIndex)) return;
  // DO NOT mark explained here — only after successful LLM response

  const hasCommands = turn.commands_run && turn.commands_run.length > 0;
  const hasTools = turn.tools_used && turn.tools_used.length > 0;
  const hasFileChanges = Boolean(turn.files_changed?.length);
  const hasFailedCommand = Boolean(turn.commands_run?.some((command) =>
    command.exit_code !== undefined && command.exit_code !== 0));
  const hasContent = turn.content && turn.content.trim();
  if (!hasTools && !hasContent) return;

  // The scarce local-model budget belongs to supervision. Explain only turns
  // with durable evidence or occasional milestones; the timeline already shows
  // routine tool activity directly.
  if (!hasFileChanges && !hasFailedCommand && turnIndex % 10 !== 0) return;

  // Always explain turns with CLI commands. For text-only turns,
  // skip if under 100 words — short text is self-explanatory.
  if (!hasCommands && !hasTools) {
    const wordCount = (turn.content || '').trim().split(/\s+/).length;
    if (wordCount < 100) return;
  }

  sendEvent('turn-explanation-processing', { sessionId, turnIndex });

  try {
    const summary = summarizeTurn(turn);
    const response = await client.chat(
      [
        {
          role: 'system',
          content: 'You explain what an AI coding assistant changed in code files and why. Read the diff carefully — describe the SPECIFIC change (what was added/removed/modified) and its purpose. 1-2 sentences. Be concrete: name functions, variables, config keys that changed. Never say generic things like "modified the application logic". No markdown. /no_think',
        },
        {
          role: 'user',
          content: `Turn #${turnIndex}:\n${summary}`,
        },
      ],
      {
        temperature: 0.6,
        max_tokens: 150,
        timeout_ms: 20_000,
        deadline_ms: 25_000,
        priority: -2,
        dedupe_key: `explain:${sessionId}:${turnIndex}`,
      },
    );

    const explanation = response.content.trim();
    if (explanation) {
      markExplained(sessionId, turnIndex); // Only after successful LLM response
      sendEvent('turn-explanation', {
        sessionId,
        turnIndex,
        explanation,
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err) {
    // Do NOT add to explainedTurns — allow retry on next attempt
    console.warn(`[inference] Explanation failed for ${sessionId}:${turnIndex}: ${(err as Error).message}`);
    sendFallbackExplanation(sessionId, turn, turnIndex);
  }
}

/**
 * Process a monitor turn event through the supervisor pipeline.
 * Queues the turn if supervisor is not yet initialized (waiting for LLM).
 */
async function processTurn(data: {
  sessionId: string;
  turn: Turn;
  turnIndex: number;
  projectDir: string;
}): Promise<void> {
  if (!supervisor) return enqueueTurn(data);

  const metrics = getOrCreateMetrics(data.sessionId);
  metrics.turnCount = data.turnIndex;

  try {
    const result = await supervisor.processTurn(
      data.sessionId,
      data.turn,
      data.turnIndex,
      metrics,
    );

    // Send classification if not ON_TRACK (main process applies tuning)
    if (result.classification.classification !== 'ON_TRACK') {
      const classObj = result.classification as unknown as Record<string, unknown>;
      sendEvent('classification', {
        sessionId: data.sessionId,
        turnIndex: data.turnIndex,
        ...classObj,
        severity: classObj.severity || 'medium',
      });
    }

    // Send rule evaluation results
    if (result.ruleEvaluations && result.ruleEvaluations.length > 0) {
      for (const evaluation of result.ruleEvaluations) {
        if (evaluation.verdict !== 'pass') {
          sendEvent('rule-evaluation', {
            sessionId: data.sessionId,
            turnIndex: data.turnIndex,
            ...evaluation,
            timestamp: new Date().toISOString(),
          });
        }
      }
    }

    // Send index update event
    if (result.indexUpdated) {
      const index = supervisor.getSessionIndex(data.sessionId);
      if (index) {
        sendEvent('index-update', {
          sessionId: data.sessionId,
          indexJson: JSON.stringify(index),
          lastProcessedTurn: index.lastProcessedTurn,
        });
      }
    }

    // Send plan change event + regenerate title to reflect new plan
    if (result.planChanged && result.newPlan) {
      sendEvent('session-plan-update', {
        sessionId: data.sessionId,
        turnIndex: data.turnIndex,
        plan: result.newPlan,
        changeType: result.planChangeType || 'reset',
      });

      // Title should reflect the current plan — allow re-generation
      regenedTitleSessions.delete(data.sessionId);
      regenerateSessionTitle(data.sessionId).catch((err) => {
        console.warn(`[inference] Title regeneration on plan change failed: ${(err as Error).message}`);
      });
    }

    // Update plan completion metrics (lifecycle tracking)
    if (result.planCompletionPct !== undefined) {
      metrics.planCompletionPct = result.planCompletionPct;
      sendEvent('plan-completion-update', {
        sessionId: data.sessionId,
        turnIndex: data.turnIndex,
        completionPct: result.planCompletionPct,
        completedSteps: result.completedSteps || [],
        remainingSteps: result.remainingSteps || [],
      });
    }

    // Send completion signals
    if (result.completionSignals.length > 0) {
      for (const signal of result.completionSignals) {
        sendEvent('completion-signal', {
          sessionId: data.sessionId,
          ...signal,
        });
      }

      // Regenerate session title at completion using full index context
      try {
        await regenerateSessionTitle(data.sessionId);
      } catch (err) {
        console.warn(`[inference] Title regeneration at completion failed: ${(err as Error).message}`);
      }
    }

    // Fire explanation independently — don't block title/plan generation.
    // On failure, sendFallbackExplanation provides metadata-based explanation.
    generateTurnExplanation(data.sessionId, data.turn, data.turnIndex).catch(err => {
      console.warn(`[inference] Turn explanation failed: ${(err as Error).message}`);
      sendFallbackExplanation(data.sessionId, data.turn, data.turnIndex);
    });

    // Title and plan still sequential (they are fast)
    try { await generateSessionTitle(data.sessionId, data.turn, data.turnIndex); } catch (err) {
      console.warn(`[inference] Title gen failed: ${(err as Error).message}`);
    }
    try { await generateSessionPlan(data.sessionId, data.turn, data.turnIndex); } catch (err) {
      console.warn(`[inference] Plan gen failed: ${(err as Error).message}`);
    }

    // Process pending explainer entries when enough triggers accumulate
    if (result.explainerTriggers >= 1) {
      try {
        const entries = await supervisor.generateExplanations(data.sessionId);
        for (const entry of entries) {
          sendEvent('explainer-entry', entry);
        }
      } catch (explainerErr) {
        sendEvent('error', { message: `Explainer error: ${explainerErr instanceof Error ? explainerErr.message : String(explainerErr)}` });
      }
    }
  } catch (err) {
    sendEvent('error', { message: `Supervisor error: ${err instanceof Error ? err.message : String(err)}` });
  }
}

// Supervisor requires LLM — don't initialize until LLM is ready.
// Turns arriving before LLM is ready are queued and processed once it starts.
sendEvent('supervisor-status', {
  initialized: false,
  llmRequired: true,
  llmAvailable: false,
  queuedTurns: 0,
});

// Listen for commands from main thread
port.on('message', async (msg: { command: string; data?: unknown }) => {
  switch (msg.command) {
    case 'start-llm':
      await startLLMServer();
      break;
    case 'stop-llm':
      await stopLLMServer();
      break;
    case 'download-model': {
      const modelId = (msg.data as { modelId: string })?.modelId;
      if (modelId) await handleDownloadModel(modelId);
      break;
    }
    case 'get-llm-status': {
      const status = await getLLMStatus();
      const isRunning = server ? await server.isRunning() : false;
      sendEvent('llm-status', {
        ...status,
        available: !!client && !!supervisor,
        serverRunning: isRunning,
        warmingUp: !!client && !supervisor,
        queueDepth: client?.getQueueStats().queued ?? 0,
      });
      break;
    }
    case 'process-turn': {
      const turnData = msg.data as { sessionId: string; turn: Turn; turnIndex: number; projectDir: string };
      if (turnData) {
        sessionLastSeen.set(turnData.sessionId, Date.now());
        messageCount++;

        // Periodic stale session cleanup every 100 messages
        if (messageCount % 100 === 0) {
          const staleThreshold = 30 * 60 * 1000; // 30 min
          const now = Date.now();
          for (const [sid, lastSeen] of sessionLastSeen) {
            if (now - lastSeen > staleThreshold) {
              clearSessionExplanationTracking(sid);
            }
          }
        }

        enqueueTurn(turnData);
      }
      break;
    }
    case 'load-rules': {
      const rulePath = (msg.data as { path: string })?.path;
      if (rulePath && ruleEngine) {
        try {
          const rules = await ruleEngine.loadFromMarkdown(rulePath);
          sendEvent('rules-loaded', { path: rulePath, count: rules.length });
        } catch (err) {
          sendEvent('error', { message: `Failed to load rules: ${err}` });
        }
      }
      break;
    }
    case 'load-rules-dir': {
      const dirPath = (msg.data as { path: string })?.path;
      if (dirPath && ruleEngine) {
        try {
          const rules = await ruleEngine.loadFromDirectory(dirPath);
          sendEvent('rules-loaded', { path: dirPath, count: rules.length });
        } catch (err) {
          sendEvent('error', { message: `Failed to load rules dir: ${err}` });
        }
      }
      break;
    }
    case 'set-active-correction-rules': {
      const data = msg.data as { rules?: CorrectionLedgerRule[] };
      activeCorrectionRules = Array.isArray(data?.rules) ? data.rules : [];
      break;
    }
    case 'set-rule-states': {
      const data = msg.data as { rules?: Array<{
        id: string;
        name: string;
        description?: string;
        category: string;
        detectionMethod: string;
        pattern?: string;
        sourceFile?: string;
        enabled: boolean;
      }> };
      if (!ruleEngine || !Array.isArray(data?.rules)) break;

      const desired = new Set(data.rules.map(rule => rule.id));
      for (const existing of ruleEngine.getAllRules()) {
        if (!desired.has(existing.id)) ruleEngine.removeRule(existing.id);
      }
      for (const row of data.rules) {
        const rule: Rule = {
          id: row.id,
          name: row.name,
          description: row.description,
          category: row.category,
          detectionMethod: row.detectionMethod as RuleDetectionMethod,
          pattern: row.pattern,
          sourceFile: row.sourceFile,
          enabled: row.enabled,
        };
        ruleEngine.addRule(rule);
      }
      sendEvent('rules-loaded', { source: 'database', count: data.rules.length });
      break;
    }
    case 'load-session-index': {
      const indexData = msg.data as { sessionId: string; indexJson: string };
      if (indexData && supervisor) {
        try {
          const parsed = JSON.parse(indexData.indexJson);
          supervisor.loadSessionIndex(indexData.sessionId, parsed);
        } catch (err) {
          console.warn(`[inference] Failed to load session index: ${(err as Error).message}`);
        }
      }
      break;
    }
    case 'check-plan-relevance': {
      const relData = msg.data as {
        sessionId: string;
        originalPlanText: string;
        subPlanText: string;
        subPlanCompletionPct: number;
        parentPlanId: number;
      };
      if (relData && supervisor) {
        try {
          const result = await withTimeout(supervisor.checkParentPlanRelevance(
            relData.sessionId,
            relData.originalPlanText,
            relData.subPlanText,
            relData.subPlanCompletionPct,
          ), 30000, 'relevance');
          if (result) {
            sendEvent('plan-relevance-result', {
              sessionId: relData.sessionId,
              parentPlanId: relData.parentPlanId,
              originalPlanText: relData.originalPlanText,
              ...result,
            });
          }
        } catch (err) {
          console.warn(`[inference] Plan relevance check failed for ${relData.sessionId}: ${(err as Error).message}`);
        }
      }
      break;
    }
    case 'set-explainer-depth': {
      const depth = (msg.data as { depth: 'junior' | 'mid' | 'senior' })?.depth;
      if (depth && supervisor) {
        supervisor.setExplainerDepth(depth);
      }
      break;
    }
    case 'generate-title': {
      const titleData = msg.data as { sessionId: string; firstUserMessage: string };
      if (titleData && client) {
        // Mark as titled to prevent inline generator from duplicating
        titledSessions.add(titleData.sessionId);
        try {
          const response = await client.chat(
            [
              { role: 'system', content: 'Generate a short title (3-6 words) for a coding session based on the user\'s initial request. No quotes, no punctuation at the end. Just the title. /no_think' },
              { role: 'user', content: titleData.firstUserMessage.slice(0, 500) },
            ],
            {
              temperature: 0.3,
              max_tokens: 30,
              timeout_ms: 15_000,
              deadline_ms: 20_000,
              priority: -1,
              dedupe_key: `title:${titleData.sessionId}`,
            },
          );
          const title = response.content.trim().replace(/^["']|["']$/g, '').replace(/\.+$/, '');
          if (title && title.length > 2 && title.length < 80) {
            sendEvent('session-title', { sessionId: titleData.sessionId, title });
          }
        } catch (err) {
          console.warn(`[inference] Title handler failed for ${titleData.sessionId}: ${(err as Error).message}`);
        }
      }
      break;
    }
    case 'generate-plan': {
      const planData = msg.data as { sessionId: string; firstUserMessage: string };
      if (planData && client) {
        // Mark as planned to prevent inline generator from duplicating
        plannedSessions.add(planData.sessionId);
        try {
          const response = await client.chat(
            [
              { role: 'system', content: 'Extract a concise plan (1-3 sentences) from the user\'s initial request to a coding assistant. Describe what the user wants to accomplish. No quotes. Just the plan. /no_think' },
              { role: 'user', content: planData.firstUserMessage.slice(0, 1000) },
            ],
            {
              temperature: 0.3,
              max_tokens: 150,
              timeout_ms: 30_000,
              deadline_ms: 40_000,
              priority: -1,
              dedupe_key: `plan:${planData.sessionId}`,
            },
          );
          const plan = response.content.trim();
          if (plan && plan.length > 5) {
            sendEvent('session-plan', { sessionId: planData.sessionId, plan });
          }
        } catch (err) {
          console.warn(`[inference] Plan handler failed for ${planData.sessionId}: ${(err as Error).message}`);
        }
      }
      break;
    }
    case 'generate-report': {
      const reportData = msg.data as { sessionId: string; heuristicReport: Record<string, unknown>; sessionSummary: string };
      if (reportData && client) {
        try {
          const response = await client.chat(
            [
              {
                role: 'system',
                content: `You analyze coding session data and provide insights. Given session metrics and a summary, generate a structured analysis.

Return a JSON object with these fields:
- "whatWentWell": string[] (2-4 items about positive aspects)
- "whatWentWrong": string[] (1-3 items about issues, empty if none)
- "recommendations": string[] (2-3 actionable suggestions)
- "incompleteWork": string[] (items that appear unfinished)
- "keyDecisions": string[] (notable technical decisions made)

Be specific and reference actual data from the session. Keep each item to 1-2 sentences.`,
              },
              {
                role: 'user',
                content: `Session data:\n${JSON.stringify(reportData.heuristicReport, null, 2)}\n\nSession summary:\n${reportData.sessionSummary}`,
              },
            ],
            {
              temperature: 0.6,
              max_tokens: 1000,
              response_format: { type: 'json_object' },
              timeout_ms: 60_000,
              deadline_ms: 70_000,
              priority: 3,
              dedupe_key: `review:${reportData.sessionId}`,
            },
          );

          const insights = JSON.parse(response.content.trim());
          sendEvent('report-insights', { sessionId: reportData.sessionId, insights });
        } catch (err) {
          console.warn(`[inference] Report generation failed for ${reportData.sessionId}: ${(err as Error).message}`);
          sendEvent('report-insights', { sessionId: reportData.sessionId, insights: null });
        }
      }
      break;
    }
    case 'generate-session-review': {
      const reviewData = msg.data as { bundle?: SessionReviewEvidenceBundle };
      if (reviewData?.bundle && client) {
        const config = getDefaultConfig();
        const generator = new SessionReviewGenerator(client, {
          model: config.modelId,
          timeoutMs: 180_000,
        });
        const review = await generator.generate(reviewData.bundle);
        sendEvent('session-review', {
          sessionId: reviewData.bundle.sessionId,
          review,
        });
      }
      break;
    }
    case 'clear-session-cache': {
      const clearData = msg.data as { sessionId: string };
      if (clearData?.sessionId) {
        clearSessionExplanationTracking(clearData.sessionId);
      }
      break;
    }
    case 'status':
      sendEvent('supervisor-status', {
        initialized: !!supervisor,
        llmAvailable: !!client,
        serverRunning: server ? await server.isRunning() : false,
        queueDepth: client?.getQueueStats().queued ?? 0,
      });
      break;
  }
});

// Clean up on thread termination
process.on('exit', () => {
  if (server) {
    server.stop().catch((stopErr) => {
      console.warn(`[inference] Server stop failed: ${(stopErr as Error).message}`);
    });
  }
});
