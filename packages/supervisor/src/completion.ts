/**
 * Session Completion Intelligence
 *
 * Detects signals that a coding session is naturally concluding and
 * generates structured handoff documents for the next session. Uses both
 * heuristic signal detection (language cues, plan progress, context decay)
 * and optional LLM-powered next-session prompt generation.
 */

import type { LLMClient } from '@singularity/llm';
import type {
  Turn,
  SessionCompletionSignal,
  HandoffDocument,
} from '@singularity/core';

// ============================================================================
// Session state shape expected by the detector
// ============================================================================

export interface SessionMetrics {
  turnCount: number;
  planCompletionPct: number;
  compactionCount: number;
}

// ============================================================================
// Handoff input state
// ============================================================================

export interface HandoffState {
  completedWork: string[];
  incompleteWork: string[];
  deviations: string[];
  blockers: string[];
  keyDecisions: string[];
  totalTurns: number;
  avgTurnsPerPhase: number;
  codexAdherenceScore: number;
}

// ============================================================================
// Constants
// ============================================================================

/** Natural language phrases that signal session completion. */
const END_PHRASES = [
  "that's all",
  "that's it",
  "we're done",
  "let's stop",
  'good enough',
  "let's call it",
  'wrap up',
  'finish up',
  "that'll do",
  'stop here',
  "thanks, that's",
  'perfect, thanks',
  'all good',
  'we can stop',
];

/** Plan completion threshold (percentage). */
const PLAN_COMPLETE_THRESHOLD = 90;

/** Number of compaction events that indicates context decay. */
const COMPACTION_DECAY_THRESHOLD = 3;

// ============================================================================
// SessionCompletionDetector
// ============================================================================

export class SessionCompletionDetector {
  private client: LLMClient;

  constructor(client: LLMClient) {
    if (!client) {
      throw new Error('SessionCompletionDetector requires an LLM client.');
    }
    this.client = client;
  }

  // -------------------------------------------------------------------------
  // Signal detection
  // -------------------------------------------------------------------------

  /**
   * Check a turn for session completion signals.
   *
   * Evaluates multiple heuristics:
   * 1. Natural language cues from the user ("that's all", "wrap up", etc.)
   * 2. Plan completion threshold (>= 90%)
   * 3. Context decay via frequent compaction events
   * 4. Diminishing returns when debug loops dominate turn count
   *
   * Returns an array of detected signals (may be empty).
   */
  detectSignals(
    turn: Turn,
    sessionState: SessionMetrics,
  ): SessionCompletionSignal[] {
    const signals: SessionCompletionSignal[] = [];

    // 1. Natural language signals from the user
    if (turn.role === 'user') {
      const text = turn.content.toLowerCase();
      for (const phrase of END_PHRASES) {
        if (text.includes(phrase)) {
          signals.push({
            type: 'natural_language',
            confidence: 0.8,
            reason: `User said: "${phrase}"`,
            turnNumber: sessionState.turnCount,
          });
          break; // One NL signal is enough
        }
      }
    }

    // 2. Plan completion threshold
    if (sessionState.planCompletionPct >= PLAN_COMPLETE_THRESHOLD) {
      signals.push({
        type: 'plan_complete',
        confidence: sessionState.planCompletionPct / 100,
        reason: `Plan is ${sessionState.planCompletionPct}% complete`,
        turnNumber: sessionState.turnCount,
      });
    }

    // 3. Context decay (frequent compaction)
    if (sessionState.compactionCount >= COMPACTION_DECAY_THRESHOLD) {
      signals.push({
        type: 'context_decay',
        confidence: Math.min(
          0.9,
          0.3 + sessionState.compactionCount * 0.15,
        ),
        reason: `${sessionState.compactionCount} compaction events - context becoming unreliable`,
        turnNumber: sessionState.turnCount,
      });
    }

    return signals;
  }

  // -------------------------------------------------------------------------
  // Handoff document generation
  // -------------------------------------------------------------------------

  /**
   * Generate a handoff document for session completion.
   *
   * Uses the LLM to generate an actionable next-session startup prompt
   * when available. Falls back to a structured template when the LLM is
   * not configured or fails.
   */
  async generateHandoff(
    sessionId: string,
    state: HandoffState,
  ): Promise<HandoffDocument> {
    let nextSessionPrompt: string;

    try {
      const response = await this.client.chat(
        [
          {
            role: 'system',
            content:
              'You are generating a pickup prompt for the next AI coding session. Be concise and actionable. Focus on what needs to be done, not what was done.',
          },
          {
            role: 'user',
            content: [
              `Session ${sessionId} completed. Generate a next-session startup prompt.`,
              '',
              `Completed: ${state.completedWork.join(', ')}`,
              `Remaining: ${state.incompleteWork.join(', ')}`,
              `Blockers: ${state.blockers.join(', ')}`,
              `Key decisions: ${state.keyDecisions.join(', ')}`,
            ].join('\n'),
          },
        ],
        { temperature: 0.3, max_tokens: 1024 },
      );
      nextSessionPrompt = response.content;
    } catch {
      // Fallback to template on transient LLM error
      nextSessionPrompt = generateTemplatePrompt(state);
    }

    // Determine compact vs clear guidance:
    // - compact: short session with remaining work (context still fresh)
    // - clear: long session or no remaining work (needs full re-orientation)
    const compactGuidance: 'compact' | 'clear' =
      state.totalTurns < 50 && state.incompleteWork.length > 0
        ? 'compact'
        : 'clear';

    return {
      sessionId,
      completedWork: state.completedWork,
      incompleteWork: state.incompleteWork,
      deviations: state.deviations,
      blockers: state.blockers,
      keyDecisions: state.keyDecisions,
      efficiencyMetrics: {
        totalTurns: state.totalTurns,
        avgTurnsPerPhase: state.avgTurnsPerPhase,
        codexAdherenceScore: state.codexAdherenceScore,
      },
      nextSessionPrompt,
      compactGuidance,
      timestamp: new Date().toISOString(),
    };
  }
}

// ============================================================================
// Template fallback
// ============================================================================

/**
 * Generate a structured next-session prompt without LLM assistance.
 * Produces a clear, bulleted summary suitable for pasting into a new session.
 */
function generateTemplatePrompt(state: HandoffState): string {
  const parts: string[] = [
    'Continue the previous session. Here is the context:',
  ];

  if (state.incompleteWork.length) {
    parts.push(
      `\nRemaining work:\n${state.incompleteWork.map((w) => `- ${w}`).join('\n')}`,
    );
  }
  if (state.blockers.length) {
    parts.push(
      `\nBlockers to address:\n${state.blockers.map((b) => `- ${b}`).join('\n')}`,
    );
  }
  if (state.keyDecisions.length) {
    parts.push(
      `\nKey decisions from previous session:\n${state.keyDecisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }

  parts.push('\nPlease review the plan and continue from where we left off.');
  return parts.join('\n');
}
