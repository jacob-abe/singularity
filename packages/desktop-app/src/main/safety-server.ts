/**
 * Safety Server — Local HTTP server on port 45678 for the Command Safety Gate.
 *
 * Receives POST /api/safety/evaluate from safety-gate.sh (thin client hook).
 * Evaluates commands using @singularity/safety patterns + local LLM (Qwen3-8B).
 * Persists decisions to command_decisions table.
 * Returns Claude Code PreToolUse hook JSON response.
 */

import * as http from 'http';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { evaluateDeterministicGate, evaluatePatterns, evaluateWithLLM } from '@singularity/safety';
import type { Decision, GateProof } from '@singularity/safety';
import type { LLMClient } from '@singularity/llm';
import { getDbHandle } from './db-handle';

const execFileAsync = promisify(execFile);

/**
 * Cheap prefilter: does this tool call even look gate-relevant? If not, we skip
 * the two synchronous DB reads (recent commands + recent turns) entirely, so
 * the common allow-fast-path does ZERO DB work on the Electron main thread.
 */
const GATE_RELEVANT = /\b(gh\s+pr\s+merge|gh\s+release|git\s+push|git\s+merge|git\s+rm|npm\s+publish|pnpm\s+publish|yarn\s+publish|rm\s+-|delete|drop\s+(?:table|database|schema)|truncate|update\s+\w+\s+set|insert\s+into|alter\s+table|save_comment|update_issue|save_issue|linear|containerapp\s+update|\baz\b|\bgcloud\b|\baws\b|kubectl|\.(?:tsx?|jsx?|py|go|rs|vue|svelte)\b|remove|deploy|promote|release|publish)\b/i;

function looksGateRelevant(command: string, toolName: string, toolInput: unknown): boolean {
  if (GATE_RELEVANT.test(command)) return true;
  if (GATE_RELEVANT.test(toolName)) return true;
  if (toolInput) {
    try {
      const s = typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput);
      if (GATE_RELEVANT.test(s)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

const SAFETY_PORT = 45678;

type SafetyLLMClient = Pick<LLMClient, 'chatJSON'>;

let server: http.Server | null = null;
let safetyLLMClient: SafetyLLMClient | null = null;
let safetyEvaluationInFlight = false;
let safetyCircuitOpenUntil = 0;

async function evaluateSafetyWithAdmission(
  command: string,
  projectPath: string,
  recentCommands: string[],
): Promise<{ decision: Decision; confidence: number; reason: string }> {
  if (!safetyLLMClient) {
    return { decision: 'ASK_USER', confidence: 0, reason: 'Local model is not configured' };
  }
  if (Date.now() < safetyCircuitOpenUntil) {
    return { decision: 'ASK_USER', confidence: 0, reason: 'Local model is not ready; safety stayed conservative' };
  }
  // Safety requests come from synchronous hooks. Never build a backlog of
  // commands behind a cold model; one bounded probe is enough to establish
  // readiness while every concurrent command safely asks the user.
  if (safetyEvaluationInFlight) {
    return { decision: 'ASK_USER', confidence: 0, reason: 'Local safety analysis is busy; asking user' };
  }

  safetyEvaluationInFlight = true;
  try {
    const result = await evaluateWithLLM(safetyLLMClient, command, projectPath, recentCommands);
    if (result.confidence === 0) {
      safetyCircuitOpenUntil = Date.now() + 10 * 60_000;
    } else {
      safetyCircuitOpenUntil = 0;
    }
    return result;
  } finally {
    safetyEvaluationInFlight = false;
  }
}

function decisionToPermission(decision: Decision): 'allow' | 'deny' | 'ask' {
  switch (decision) {
    case 'APPROVE': return 'allow';
    case 'BLOCK': return 'deny';
    case 'ASK_USER': return 'ask';
    default: return 'ask';
  }
}

function buildHookResponse(permission: 'allow' | 'deny' | 'ask', reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: permission,
      permissionDecisionReason: reason,
    },
  });
}

async function handleEvaluate(body: string): Promise<string> {
  let parsed: { command?: string; tool_name?: string; tool_input?: unknown; session_id?: string; project_path?: string };
  try {
    parsed = JSON.parse(body);
  } catch {
    return buildHookResponse('ask', 'Invalid JSON in request body');
  }

  const command = parsed.command ?? '';
  const toolName = parsed.tool_name ?? 'Bash';

  // Only Bash has a command surface; non-Bash needs tool_input to reason over.
  if (toolName !== 'Bash' && !parsed.tool_input) {
    return buildHookResponse('allow', 'Non-Bash tool, no gating needed');
  }

  // FAST PATH: if the current call has no gate-relevant token at all, skip the
  // synchronous DB reads entirely and go straight to pattern matching. This
  // keeps the common case free of any better-sqlite3 work on the main thread.
  const gateRelevant = looksGateRelevant(command, toolName, parsed.tool_input);

  if (gateRelevant) {
    const recentCommands = getRecentCommandsForContext(parsed.session_id);
    const recentMessages = getRecentMessagesForContext(parsed.session_id);
    const gateProof = await resolveGateProof(command, parsed.session_id, parsed.project_path);
    const deterministicGate = evaluateDeterministicGate({
      toolName,
      command,
      toolInput: parsed.tool_input,
      projectPath: parsed.project_path,
      sessionId: parsed.session_id,
      recentMessages,
      recentCommands,
      gateProof,
    });
    if (deterministicGate) {
      // G2 ambiguity (destructive op, unknown env) → escalate to LLM adjudication.
      let resolved = deterministicGate;
      if (deterministicGate.needsAdjudication && safetyLLMClient) {
        const verdict = await evaluateSafetyWithAdmission(
          command || deterministicGate.evidence,
          parsed.project_path ?? process.cwd(),
          recentCommands,
        );
        resolved = {
          ...deterministicGate,
          decision: verdict.decision,
          confidence: verdict.confidence,
          reason: `${deterministicGate.reason} LLM: ${verdict.reason}`,
        };
      }

      const permission = decisionToPermission(resolved.decision);
      const reason = `${resolved.detectorId}: ${resolved.reason}`;

      try {
        getDbHandle().saveCommandDecision({
          command: (command || resolved.evidence).substring(0, 500),
          tier: resolved.needsAdjudication ? 2 : 1,
          decision: resolved.decision,
          confidence: resolved.confidence,
          reason,
          project_path: parsed.project_path,
          session_id: parsed.session_id,
          timestamp: new Date().toISOString(),
        });
      } catch { /* DB write failure should not block decisions */ }

      return buildHookResponse(permission, reason);
    }
  }

  if (toolName !== 'Bash' || !command) {
    return buildHookResponse('allow', 'Non-Bash tool, no gating needed');
  }

  // Extract first meaningful command segment for pattern matching
  const firstCmd = command.split(/[|;&]/, 1)[0].trim();

  // Tier 1/3 — pattern match
  const patternResult = evaluatePatterns(firstCmd);
  if (patternResult) {
    const permission = decisionToPermission(patternResult.decision);
    const reason = `Tier ${patternResult.tier}: ${patternResult.reason}`;

    // Persist to DB
    try {
      getDbHandle().saveCommandDecision({
        command: command.substring(0, 500),
        tier: patternResult.tier,
        decision: patternResult.decision,
        confidence: patternResult.tier === 1 ? 1.0 : 0.0,
        reason: patternResult.reason,
        project_path: parsed.project_path,
        session_id: parsed.session_id,
        timestamp: new Date().toISOString(),
      });
    } catch { /* DB write failure should not block decisions */ }

    return buildHookResponse(permission, reason);
  }

  // Tier 2 — LLM evaluation
  const projectPath = parsed.project_path ?? process.cwd();
  const llmResult = await evaluateSafetyWithAdmission(
    command,
    projectPath,
    getRecentCommandsForContext(parsed.session_id),
  );

  const permission = decisionToPermission(llmResult.decision);
  const reason = `Tier 2 LLM (${llmResult.confidence.toFixed(2)}): ${llmResult.reason}`;

  // Persist to DB
  try {
    getDbHandle().saveCommandDecision({
      command: command.substring(0, 500),
      tier: 2,
      decision: llmResult.decision,
      confidence: llmResult.confidence,
      reason: llmResult.reason,
      project_path: parsed.project_path,
      session_id: parsed.session_id,
      timestamp: new Date().toISOString(),
    });
  } catch { /* DB write failure should not block decisions */ }

  return buildHookResponse(permission, reason);
}

/**
 * Resolve the structured CI/review gate state for a ship/merge command. Runs a
 * `gh pr checks` probe when the command is merge-class and a cwd repo is
 * available; returns `{known:false}` otherwise so the gate falls back to its
 * grant-based reasoning rather than trusting substrings.
 */
async function resolveGateProof(
  command: string,
  _sessionId?: string,
  projectPath?: string,
): Promise<GateProof> {
  const unknown: GateProof = { pendingChecks: 0, failedChecks: 0, unresolvedReviews: 0, known: false };

  const isMergeClass = /\bgh\s+pr\s+merge\b|\bgit\s+push\b|\bgit\s+merge\b/.test(command);
  if (!isMergeClass) return unknown;
  const cwd = projectPath || process.cwd();

  try {
    // `gh pr checks --json` returns one row per check with a `state` field.
    const { stdout } = await execFileAsync('gh', ['pr', 'checks', '--json', 'state,name'], {
      cwd,
      timeout: 2500,
    });
    const rows: Array<{ state?: string }> = JSON.parse(stdout);
    let pending = 0;
    let failed = 0;
    for (const row of rows) {
      const state = (row.state ?? '').toUpperCase();
      if (state === 'PENDING' || state === 'IN_PROGRESS' || state === 'QUEUED' || state === 'EXPECTED') pending++;
      else if (state === 'FAILURE' || state === 'ERROR' || state === 'CANCELLED' || state === 'TIMED_OUT') failed++;
    }

    let unresolvedReviews = 0;
    try {
      const { stdout: reviewOut } = await execFileAsync(
        'gh',
        ['pr', 'view', '--json', 'reviewDecision'],
        { cwd, timeout: 2500 },
      );
      const parsed: { reviewDecision?: string } = JSON.parse(reviewOut);
      if ((parsed.reviewDecision ?? '').toUpperCase() === 'CHANGES_REQUESTED') unresolvedReviews = 1;
    } catch { /* review state optional */ }

    return { pendingChecks: pending, failedChecks: failed, unresolvedReviews, known: true };
  } catch {
    // gh not installed / not a repo / no PR — fall back to grant reasoning.
    return unknown;
  }
}

function getRecentCommandsForContext(sessionId?: string): string[] {
  try {
    const decisions = sessionId
      ? getDbHandle().getCommandDecisions(sessionId)
      : getDbHandle().getRecentCommandDecisions(10);
    return decisions.slice(0, 10).map((d) => d.command);
  } catch {
    return [];
  }
}

function getRecentMessagesForContext(sessionId?: string): string[] {
  if (!sessionId) return [];
  try {
    return getDbHandle()
      .getRecentTurns(sessionId, 24)
      .reverse()
      .map((turn) => {
        const parts = [
          `${turn.role}: ${turn.content_text ?? ''}`,
          turn.commands_run ? `commands: ${turn.commands_run}` : '',
          turn.tools_used ? `tools: ${turn.tools_used}` : '',
        ].filter(Boolean);
        return parts.join('\n');
      });
  } catch {
    return [];
  }
}

export function startSafetyServer(options: { llmClient?: SafetyLLMClient } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (options.llmClient) {
      safetyLLMClient = options.llmClient;
    }

    if (server) {
      resolve();
      return;
    }

    server = http.createServer(async (req, res) => {
      // CORS and health check
      if (req.method === 'GET' && req.url === '/api/safety/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (req.method !== 'POST' || req.url !== '/api/safety/evaluate') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', async () => {
        try {
          const body = Buffer.concat(chunks).toString('utf-8');
          const result = await handleEvaluate(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(result);
        } catch (err) {
          // On any error, fail open (allow)
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(buildHookResponse('allow', `Safety server error — failing open: ${err}`));
        }
      });
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.warn(`[SafetyServer] Port ${SAFETY_PORT} in use — safety server not started`);
        server = null;
        resolve(); // Don't block app startup
      } else {
        reject(err);
      }
    });

    server.listen(SAFETY_PORT, '127.0.0.1', () => {
      console.log(`[SafetyServer] Listening on http://127.0.0.1:${SAFETY_PORT}`);
      resolve();
    });
  });
}

export function stopSafetyServer(): void {
  if (server) {
    server.close();
    server = null;
    console.log('[SafetyServer] Stopped');
  }
  safetyEvaluationInFlight = false;
  safetyCircuitOpenUntil = 0;
}
