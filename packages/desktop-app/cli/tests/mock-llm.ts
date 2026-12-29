/**
 * Shared MockLLMClient for tests.
 *
 * Returns predictable responses in sequence. Used across supervisor,
 * RAG, and e2e test suites.
 */

import type { LLMClient } from '@singularity/llm';

/**
 * Creates a mock LLM client that returns predictable JSON responses in order.
 * Both chat() and chatJSON() consume from the same response queue.
 */
export function createMockLLM(responses: Record<string, unknown>[]): LLMClient {
  let callIndex = 0;
  return {
    chat: async () => {
      const resp = responses[Math.min(callIndex++, responses.length - 1)];
      return {
        content: JSON.stringify(resp),
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        model: 'mock',
        finishReason: 'stop',
      };
    },
    chatJSON: async () => {
      const resp = responses[Math.min(callIndex++, responses.length - 1)];
      return resp;
    },
    isHealthy: async () => true,
  } as unknown as LLMClient;
}

/**
 * Creates a mock LLM that always returns a pass verdict for rule evaluation.
 * Useful for tests that need a functional LLM but don't care about evaluator output.
 */
export function createPassthroughMockLLM(): LLMClient {
  return createMockLLM([
    // Index builder: new phase
    { action: 'new_phase', title: 'Session Start', summary: 'Starting work', plan_changed: false },
    // Index builder: extend topic (for subsequent batches)
    { action: 'extend_topic', title: 'Continuing', summary: 'Continuing work', plan_changed: false },
    // Retriever: select all phases
    [0],
    // Evaluator: all rules pass
    [{ ruleId: 'default', verdict: 'pass', confidence: 0.9, reason: 'All good' }],
  ]);
}
