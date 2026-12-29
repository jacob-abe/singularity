import type { InferenceManager } from './inference-manager';

export interface ScheduledTurn {
  sessionId: string;
  turn: unknown;
  turnIndex: number;
  projectDir: string;
}

/**
 * Forwards every turn to the inference worker. Per canonical decision D8, turn
 * forwarding is NEVER gated or coalesced: the worker RAG-indexes every turn, and the
 * expensive LLM evaluation is already admission-controlled by the worker's
 * `evaluationCadence` plus the single serialized `LLMClient` queue. The previous
 * inFlight/pending coalescing dropped intermediate turns for healthy (ON_TRACK)
 * sessions — which never emit a completion signal — creating RAG-index gaps and a
 * regression from baseline. This scheduler is therefore a passthrough;
 * `markComplete`/`getPendingCount` are retained only for call-site compatibility.
 */
export class EvalScheduler {
  constructor(private readonly inferenceManager: InferenceManager) {}

  scheduleTurn(turn: ScheduledTurn): void {
    this.inferenceManager.forwardTurnEvent(turn);
  }

  // No-op: turn forwarding is no longer gated (D8). Eval admission is handled by the
  // worker cadence + the serialized LLM queue, not by holding turns here.
  markComplete(_sessionId: string): void {}

  getPendingCount(): number {
    return 0;
  }
}
