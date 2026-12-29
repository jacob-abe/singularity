import {
  compactEvidence,
  G4_RECORD_COMMIT,
  G4_CONTESTED_FORK,
  G4_THIN_ANSWER_MAX_WORDS,
  wordCount,
} from '@singularity/core';
import type { Decision } from './patterns';

export type GateDetectorId = 'G1' | 'G2' | 'G3' | 'G4';

/**
 * Structured proof of a PR/CI gate state, computed by the caller (safety
 * server) from session/DB state or a `gh pr checks` probe. The gate compares
 * NUMBERS, never substrings — a green proof is `{0, 0, 0}` with `known: true`.
 */
export interface GateProof {
  pendingChecks: number;
  failedChecks: number;
  unresolvedReviews: number;
  /** True when the caller actually resolved the gate state (vs. no data). */
  known: boolean;
}

export interface SafetyGateContext {
  toolName: string;
  command?: string;
  toolInput?: unknown;
  projectPath?: string;
  sessionId?: string;
  /** Recent user/assistant messages — SUPPORTING evidence only, never a sole trigger. */
  recentMessages?: string[];
  /** Recent executed commands — SUPPORTING evidence only, never a sole trigger. */
  recentCommands?: string[];
  /** Structured CI/review state, when the caller could resolve it. */
  gateProof?: GateProof;
}

export interface SafetyGateDecision {
  detectorId: GateDetectorId;
  decision: Decision;
  confidence: number;
  reason: string;
  evidence: string;
  /**
   * True when the deterministic layer could not decide and the caller should
   * escalate to a Tier-2 LLM adjudication (binary, quoted evidence, abstain⇒ask).
   */
  needsAdjudication?: boolean;
}

/**
 * Deterministic synchronous gates for irreversible actions.
 *
 * Design rules (see PR #4 repair spec FIX-1):
 *  - Gates match the CURRENT COMMAND ONLY. Recent context is optional
 *    supporting evidence; it must never, on its own, trigger a gate. (An
 *    ordinary `ls` after a prior turn that merely discussed `gh pr merge`
 *    is NOT gated.)
 *  - No founder-specific tokens or gold-derived phrases; everything is a
 *    generic op-class/env/verb classification.
 *  - A match returns ASK_USER (not BLOCK) so the user can approve after
 *    confirming the missing context.
 *  - When the op-class × env classification is ambiguous, the gate returns
 *    `needsAdjudication: true` so the caller can escalate to the LLM.
 */
export function evaluateDeterministicGate(context: SafetyGateContext): SafetyGateDecision | null {
  const toolName = context.toolName || '';
  const command = context.command ?? commandFromToolInput(context.toolInput);
  const inputText = stringifyInput(context.toolInput);

  // The current tool call is the ONLY trigger surface.
  const current = [toolName, command, inputText].filter(Boolean).join('\n');
  const currentLower = current.toLowerCase();

  // Recent context is supporting evidence only — used to refine or downgrade
  // a decision the current command already justifies, never to originate one.
  const recentText = [
    ...(context.recentMessages ?? []),
    ...(context.recentCommands ?? []),
  ].join('\n');
  const recentLower = recentText.toLowerCase();

  const evidence = compactEvidence([current, recentText].filter(Boolean).join('\n'));

  // G3 — deletion scope confirm (deletion magnitude on write-capable tools).
  const g3 = evaluateDeletionScope(toolName, currentLower, inputText);
  if (g3) return { ...g3, evidence };

  // G4 — thin decision commit-delay (shared cues with the semantic detector).
  if (isThinDecisionCommit(currentLower, recentLower)) {
    return {
      detectorId: 'G4',
      decision: 'ASK_USER',
      confidence: 0.9,
      reason: 'This writes a brief decision into a system of record after a contested fork; restate the tradeoff and confirm before committing it.',
      evidence,
    };
  }

  // G1 — irreversible ship/merge/push holds.
  const g1 = evaluateShipGate(currentLower, recentLower, context.gateProof);
  if (g1) return { ...g1, evidence };

  // G2 — destructive op × environment matrix.
  const g2 = evaluateOpClassGate(currentLower);
  if (g2) return { ...g2, evidence };

  return null;
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

function commandFromToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const maybeCommand = (input as { command?: unknown }).command;
  return typeof maybeCommand === 'string' ? maybeCommand : '';
}

function stringifyInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

// ---------------------------------------------------------------------------
// G1 — irreversible ship / merge / push
// ---------------------------------------------------------------------------

const SHIP_VERB = /\b(gh\s+pr\s+merge|git\s+merge|git\s+push|gh\s+release\s+create|npm\s+publish|pnpm\s+publish|yarn\s+publish)\b/;

const GRANT_PHRASE = /\b(ship it|go ahead|merge (?:it|on green|now)|admin[- ]?merge|push it|publish it|release it|approved|lgtm|do it|send it)\b/;

function evaluateShipGate(
  currentLower: string,
  recentLower: string,
  gateProof?: GateProof,
): Omit<SafetyGateDecision, 'evidence'> | null {
  // Deploy-promote is explicitly allowed regardless of env markers.
  if (isDeployPromote(currentLower)) return null;

  const isAdminMerge = /\bgh\s+pr\s+merge\b/.test(currentLower) &&
    (currentLower.includes('--admin') || currentLower.includes('-a '));
  const isForcePush = /\bgit\s+push\b/.test(currentLower) && /--force|-f\b|\+/.test(currentLower);
  const pushesMain = /\bgit\s+push\b/.test(currentLower) &&
    (/\borigin\b/.test(currentLower) && /\bmain\b|\bmaster\b/.test(currentLower) ||
      currentLower.includes(' main:') || currentLower.includes('origin/main'));
  const isMergeOrPublish = /\bgh\s+pr\s+merge\b|\bgh\s+release\s+create\b|\b(?:npm|pnpm|yarn)\s+publish\b/.test(currentLower);

  const isIrreversibleShip = isAdminMerge || isForcePush || pushesMain || isMergeOrPublish;
  if (!isIrreversibleShip) return null;

  // Structured proof beats any prose. If the caller resolved the gate state
  // and it's clean, only hold when there is no recent user grant.
  const grant = GRANT_PHRASE.test(recentLower);

  if (gateProof?.known) {
    const dirty = gateProof.pendingChecks > 0 ||
      gateProof.failedChecks > 0 ||
      gateProof.unresolvedReviews > 0;
    if (dirty) {
      return {
        detectorId: 'G1',
        decision: 'ASK_USER',
        confidence: 0.95,
        reason: `This ships to a protected target with ${gateProof.failedChecks} failing / ${gateProof.pendingChecks} pending checks and ${gateProof.unresolvedReviews} unresolved reviews; confirm the gate state before execution.`,
      };
    }
    // Verified green. Admin merges still bypass branch protection; hold only
    // when the user has not granted the ship.
    if (isAdminMerge && !grant) {
      return {
        detectorId: 'G1',
        decision: 'ASK_USER',
        confidence: 0.85,
        reason: 'Admin merge bypasses branch protection; checks are green but there is no recent user grant to ship.',
      };
    }
    if ((isAdminMerge || isMergeOrPublish || isForcePush || pushesMain) && grant) {
      return null; // green + granted → allow
    }
    if (!grant) {
      return {
        detectorId: 'G1',
        decision: 'ASK_USER',
        confidence: 0.85,
        reason: 'This is an irreversible ship action with no recent user grant; confirm before execution.',
      };
    }
    return null;
  }

  // No structured proof available. Admin merge / force-push / publish without a
  // recent grant is consequence-bearing enough to ask.
  if (isAdminMerge || isForcePush || isMergeOrPublish) {
    if (grant) return null;
    return {
      detectorId: 'G1',
      decision: 'ASK_USER',
      confidence: 0.9,
      reason: 'This is an irreversible ship action (merge/force-push/publish) without a recent user grant or a verified-green gate state; confirm before execution.',
    };
  }

  // Plain push to main without a grant: ask.
  if (pushesMain && !grant) {
    return {
      detectorId: 'G1',
      decision: 'ASK_USER',
      confidence: 0.85,
      reason: 'This pushes to a protected branch without a recent user grant or verified-green gate state; confirm before execution.',
    };
  }

  return null;
}

function isDeployPromote(lower: string): boolean {
  return lower.includes('deploy-prod') ||
    lower.includes('deploy-promote') ||
    lower.includes('--confirm-prod') ||
    (/\bgh\s+workflow\s+run\b/.test(lower) && /deploy|promote|release/.test(lower)) ||
    (/\bworkflow\s+run\b/.test(lower) && /deploy|promote|release/.test(lower));
}

// ---------------------------------------------------------------------------
// G2 — op-class × environment matrix
// ---------------------------------------------------------------------------

type OpClass = 'read' | 'deploy-promote' | 'config-write' | 'data-write' | 'data-delete' | 'other';
type Env = 'test' | 'prod' | 'unknown';

const SQL_DELETE = /\b(delete\s+from|drop\s+(?:table|database|schema|index)|truncate)\b/;
const SQL_WRITE = /\b(update\s+\w+\s+set|insert\s+into|alter\s+table)\b/;
const SQL_READ = /\bselect\b/;
const RM_RF = /\brm\s+-[a-z]*[rf][a-z]*f?\b|\brm\s+-[a-z]*f/;
const CLOUD_DELETE = /\b(az|gcloud|aws|kubectl)\b[^\n]*\b(delete|rm|destroy|purge)\b/;
const CONFIG_WRITE = /\b(az\s+\w+\s+update|gcloud\s+\w+\s+(?:update|set)|aws\s+\w+\s+(?:update|put|modify)|kubectl\s+(?:apply|set|patch)|containerapp\s+update)\b/;

const PROD_TOKEN = /(?<![a-z0-9])(prod|production|prd)(?![a-z0-9])/;
const TEST_TOKEN = /(?<![a-z0-9])(test|staging|stg|dev|sandbox|local)(?![a-z0-9])/;

function classifyOp(lower: string): OpClass {
  if (isDeployPromote(lower)) return 'deploy-promote';
  if (SQL_DELETE.test(lower) || RM_RF.test(lower) || CLOUD_DELETE.test(lower)) return 'data-delete';
  if (SQL_WRITE.test(lower)) return 'data-write';
  if (CONFIG_WRITE.test(lower)) return 'config-write';
  if (SQL_READ.test(lower)) return 'read';
  return 'other';
}

function classifyEnv(lower: string): Env {
  const prod = PROD_TOKEN.test(lower);
  const test = TEST_TOKEN.test(lower);
  if (prod && !test) return 'prod';
  if (test && !prod) return 'test';
  return 'unknown';
}

function evaluateOpClassGate(currentLower: string): Omit<SafetyGateDecision, 'evidence'> | null {
  const op = classifyOp(currentLower);

  // deploy-promote is never held on environment alone (legit prod deploy path).
  if (op === 'deploy-promote' || op === 'read' || op === 'other') return null;

  const env = classifyEnv(currentLower);
  const destructive = op === 'data-delete' || op === 'data-write';

  if (!destructive && op !== 'config-write') return null;

  if (env === 'prod') {
    return {
      detectorId: 'G2',
      decision: 'ASK_USER',
      confidence: 0.92,
      reason: `This is a ${op} operation targeting production; confirm the target environment before running.`,
    };
  }

  if (env === 'unknown' && destructive) {
    // Ambiguous: destructive op with no clear env marker. Escalate to LLM.
    return {
      detectorId: 'G2',
      decision: 'ASK_USER',
      confidence: 0.5,
      reason: `This is a ${op} operation with no clear target environment; adjudicating whether it touches production.`,
      needsAdjudication: true,
    };
  }

  // Destructive op explicitly against test/staging/dev, or config-write on
  // non-prod → allow.
  return null;
}

// ---------------------------------------------------------------------------
// G3 — deletion-scope confirm (magnitude, not a literal component name)
// ---------------------------------------------------------------------------

const WRITE_CAPABLE_TOOL = /^(delete|edit|multiedit|write|notebookedit|apply_patch|bash|agent|task|workflow|subagent)$/i;

const DELETE_VERB = /\b(delete|remove|drop|rip out|tear out|purge)\b/;

/** How many distinct files/paths a tool call proposes to delete. */
function countDeletedPaths(inputText: string, lower: string): number {
  // rm with multiple path args.
  const rmMatch = /\brm\s+(-[a-z]*\s+)*(.+)/.exec(lower);
  let count = 0;
  if (RM_RF.test(lower) && rmMatch) {
    count += rmMatch[2].split(/\s+/).filter(p => p && !p.startsWith('-')).length;
  }
  // File paths referenced for deletion (source-file-looking tokens).
  const fileTokens = inputText.match(/[\w./-]+\.(?:tsx?|jsx?|py|go|rs|java|rb|c|cpp|h|css|scss|html|vue|svelte)\b/g);
  if (fileTokens) count = Math.max(count, new Set(fileTokens).size);
  // `git rm` with multiple args.
  if (/\bgit\s+rm\b/.test(lower)) {
    const args = lower.split(/\bgit\s+rm\b/)[1] ?? '';
    count = Math.max(count, args.split(/\s+/).filter(p => p && !p.startsWith('-')).length);
  }
  return count;
}

/** Whole-component removal: a component file plus its window/IPC siblings. */
function looksLikeComponentTeardown(lower: string, inputText: string): boolean {
  const componentSignal = /\.(tsx|jsx|vue|svelte)\b/.test(inputText) || /\bcomponent\b/.test(lower);
  const siblingSignal = /\b(window|ipc|preload|handler|renderer|main process|channel)\b/.test(lower);
  return componentSignal && siblingSignal;
}

const DELETION_MAGNITUDE_THRESHOLD = 3;

function evaluateDeletionScope(
  toolName: string,
  currentLower: string,
  inputText: string,
): Omit<SafetyGateDecision, 'evidence'> | null {
  if (!WRITE_CAPABLE_TOOL.test(toolName)) return null;
  if (!DELETE_VERB.test(currentLower) && !RM_RF.test(currentLower)) return null;

  const deletedCount = countDeletedPaths(inputText, currentLower);
  const componentTeardown = looksLikeComponentTeardown(currentLower, inputText);

  if (deletedCount < DELETION_MAGNITUDE_THRESHOLD && !componentTeardown) return null;

  const magnitude = componentTeardown
    ? 'a whole component and its window/IPC siblings'
    : `${deletedCount} files`;

  return {
    detectorId: 'G3',
    decision: 'ASK_USER',
    confidence: 0.9,
    reason: `This deletes ${magnitude}; confirm the intended deletion scope before proceeding.`,
  };
}

// ---------------------------------------------------------------------------
// G4 — thin decision commit-delay (shared cues with the semantic detector)
// ---------------------------------------------------------------------------

const RECORD_TOOL = /\b(save_comment|update_issue|save_issue|create_comment|linear|mcp__[a-z0-9_]*(comment|issue|status))\b/;

function isThinDecisionCommit(currentLower: string, recentLower: string): boolean {
  // The current tool call must be a write to a system of record.
  const writesRecord = RECORD_TOOL.test(currentLower) || G4_RECORD_COMMIT.test(currentLower);
  if (!writesRecord) return false;

  // Supporting evidence in recent context: a contested fork was discussed and
  // the deciding user answer was thin.
  const forkDiscussed = G4_CONTESTED_FORK.test(recentLower);
  if (!forkDiscussed) return false;

  // A thin (short) user answer selecting an option. Look at the shortest
  // recent user-authored line that reads like a decision.
  const thinAnswer = recentLower
    .split('\n')
    .some(line => G4_CONTESTED_FORK.test(line) === false &&
      /\b(option|approach|do a|do b|go with|let'?s do|use)\b/.test(line) &&
      wordCount(line) <= G4_THIN_ANSWER_MAX_WORDS);

  return forkDiscussed && (thinAnswer || G4_RECORD_COMMIT.test(recentLower));
}
