/**
 * RAG-specific types (re-exported from core for convenience)
 */

export type {
  IndexNode,
  SessionIndex,
  RetrievedContext,
} from '@singularity/core';

/**
 * Result of an incremental index build step.
 * The LLM returns this to tell us how new turns fit into the tree.
 */
export interface IndexBuildResult {
  action: 'extend_topic' | 'new_topic' | 'new_phase';
  title: string;
  summary: string;
  planChanged: boolean;
  newPlan?: string;
}

/**
 * A batch of turns summarized for the builder.
 */
export interface TurnBatch {
  turns: Array<{
    index: number;
    role: string;
    summary: string;
  }>;
  startTurn: number;
  endTurn: number;
}
