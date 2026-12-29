/**
 * ContextRetriever - LLM-guided tree traversal for context retrieval.
 *
 * Given a session index and a query (what rules need to evaluate),
 * uses 1-2 LLM calls to navigate the tree and return relevant context.
 */

import type { LLMClient } from '@singularity/llm';
import type { IndexNode, SessionIndex, RetrievedContext } from '@singularity/core';
import { buildPhaseSelectionPrompt, buildTopicSelectionPrompt } from './prompts';

/** Append commands/files metadata to a topic summary string for richer context. */
function topicMetadataSuffix(topic: IndexNode): string {
  const parts: string[] = [];
  if (topic.metadata?.commands?.length) {
    parts.push(`[Commands: ${topic.metadata.commands.slice(0, 5).join(', ')}]`);
  }
  if (topic.metadata?.files?.length) {
    const shortFiles = topic.metadata.files.slice(0, 5).map(f => f.split('/').pop());
    parts.push(`[Files: ${shortFiles.join(', ')}]`);
  }
  return parts.length > 0 ? ' ' + parts.join(' ') : '';
}

/**
 * Retrieve context from a session index for rule evaluation.
 *
 * Strategy:
 * 1. If the index is small (≤3 phases), return everything
 * 2. Otherwise, use LLM to pick relevant phases → topics
 * 3. Always include the most recent phase
 *
 * Falls back to returning recent context if LLM is unavailable.
 */
export class ContextRetriever {
  private client: LLMClient;

  constructor(client: LLMClient) {
    if (!client) {
      throw new Error('ContextRetriever requires an LLM client.');
    }
    this.client = client;
  }

  /**
   * Retrieve context relevant to a query from the session index.
   *
   * @param index - The session index tree
   * @param query - What we're evaluating (e.g., "Is the agent stuck in a debug loop?")
   * @returns Retrieved context with summaries, plan, and recent actions
   */
  async retrieve(index: SessionIndex, query: string): Promise<RetrievedContext> {
    const { root } = index;

    if (root.length === 0) {
      return {
        relevantSummaries: [],
        currentPlan: index.currentPlan,
        recentActions: [],
        turnRange: [0, 0],
      };
    }

    // Small-to-medium index: return everything (no LLM needed).
    // Most sessions produce 3-5 phases. Extracting all avoids an extra
    // LLM call per evaluation turn, which prevents inference timeouts.
    if (root.length <= 5) {
      return this.extractAll(index);
    }

    // Use LLM to navigate the tree
    return this.retrieveWithLLM(index, query);
  }

  /**
   * Extract all context from a small index.
   */
  private extractAll(index: SessionIndex): RetrievedContext {
    const summaries: string[] = [];
    const actions: string[] = [];
    let minTurn = Infinity;
    let maxTurn = 0;

    for (const phase of index.root) {
      summaries.push(`[${phase.title}] ${phase.summary}`);
      minTurn = Math.min(minTurn, phase.turnRange[0]);
      maxTurn = Math.max(maxTurn, phase.turnRange[1]);

      for (const topic of phase.children) {
        let topicLine = `  - ${topic.title}: ${topic.summary}`;
        topicLine += topicMetadataSuffix(topic);
        summaries.push(topicLine);
        for (const action of topic.children) {
          actions.push(action.summary);
        }
      }
    }

    return {
      relevantSummaries: summaries,
      currentPlan: index.currentPlan,
      recentActions: actions.slice(-5),
      turnRange: [minTurn === Infinity ? 0 : minTurn, maxTurn],
    };
  }

  /**
   * Extract only recent context (last 2 phases).
   */
  private extractRecent(index: SessionIndex): RetrievedContext {
    const recentPhases = index.root.slice(-2);
    const summaries: string[] = [];
    const actions: string[] = [];
    let minTurn = Infinity;
    let maxTurn = 0;

    for (const phase of recentPhases) {
      summaries.push(`[${phase.title}] ${phase.summary}`);
      minTurn = Math.min(minTurn, phase.turnRange[0]);
      maxTurn = Math.max(maxTurn, phase.turnRange[1]);

      for (const topic of phase.children) {
        let topicLine = `  - ${topic.title}: ${topic.summary}`;
        topicLine += topicMetadataSuffix(topic);
        summaries.push(topicLine);
        for (const action of topic.children) {
          actions.push(action.summary);
        }
      }
    }

    return {
      relevantSummaries: summaries,
      currentPlan: index.currentPlan,
      recentActions: actions.slice(-5),
      turnRange: [minTurn === Infinity ? 0 : minTurn, maxTurn],
    };
  }

  /**
   * Use LLM to navigate the tree and extract relevant context.
   * 1-2 LLM calls: phase selection, then topic selection.
   */
  private async retrieveWithLLM(index: SessionIndex, query: string): Promise<RetrievedContext> {
    const { root } = index;

    // Step 1: Select relevant phases
    const phaseTitles = root.map(p => p.title);
    let selectedPhaseIndices: number[];

    try {
      const phasePrompt = buildPhaseSelectionPrompt(phaseTitles, query);
      const phaseResponse = await this.client.chatJSON<number[]>(
        [
          { role: 'system', content: 'You select relevant session phases. Respond with a JSON array of indices only. /no_think' },
          { role: 'user', content: phasePrompt },
        ],
        { temperature: 0.7, max_tokens: 100 },
      );
      selectedPhaseIndices = Array.isArray(phaseResponse) ? phaseResponse : [root.length - 1];
    } catch {
      // Fallback to last 2 phases
      selectedPhaseIndices = root.length > 1
        ? [root.length - 2, root.length - 1]
        : [0];
    }

    // Always include the last phase
    if (!selectedPhaseIndices.includes(root.length - 1)) {
      selectedPhaseIndices.push(root.length - 1);
    }

    // Clamp indices
    selectedPhaseIndices = selectedPhaseIndices
      .filter(i => i >= 0 && i < root.length);

    const selectedPhases = selectedPhaseIndices.map(i => root[i]);

    // Step 2: Select relevant topics within selected phases
    const allTopics: Array<{ phaseTitle: string; topicTitle: string; index: number; node: IndexNode }> = [];
    let topicIdx = 0;
    for (const phase of selectedPhases) {
      for (const topic of phase.children) {
        allTopics.push({
          phaseTitle: phase.title,
          topicTitle: topic.title,
          index: topicIdx++,
          node: topic,
        });
      }
    }

    let selectedTopics: IndexNode[];
    if (allTopics.length <= 8) {
      // Few enough topics, use all
      selectedTopics = allTopics.map(t => t.node);
    } else {
      try {
        const topicPrompt = buildTopicSelectionPrompt(
          allTopics.map(t => ({ phaseTitle: t.phaseTitle, topicTitle: t.topicTitle, index: t.index })),
          query,
        );
        const topicResponse = await this.client.chatJSON<number[]>(
          [
            { role: 'system', content: 'You select relevant session topics. Respond with a JSON array of indices only. /no_think' },
            { role: 'user', content: topicPrompt },
          ],
          { temperature: 0.7, max_tokens: 100 },
        );
        const indices = Array.isArray(topicResponse) ? topicResponse : [];
        selectedTopics = indices
          .filter(i => i >= 0 && i < allTopics.length)
          .map(i => allTopics[i].node);
        if (selectedTopics.length === 0) {
          selectedTopics = allTopics.slice(-5).map(t => t.node);
        }
      } catch {
        selectedTopics = allTopics.slice(-3).map(t => t.node);
      }
    }

    // Build context from selected content
    const summaries: string[] = [];
    const actions: string[] = [];
    let minTurn = Infinity;
    let maxTurn = 0;

    for (const phase of selectedPhases) {
      summaries.push(`[${phase.title}] ${phase.summary}`);
      minTurn = Math.min(minTurn, phase.turnRange[0]);
      maxTurn = Math.max(maxTurn, phase.turnRange[1]);
    }

    for (const topic of selectedTopics) {
      let topicLine = `  - ${topic.title}: ${topic.summary}`;
      topicLine += topicMetadataSuffix(topic);
      summaries.push(topicLine);
      for (const action of topic.children) {
        actions.push(action.summary);
      }
    }

    return {
      relevantSummaries: summaries,
      currentPlan: index.currentPlan,
      recentActions: actions.slice(-5),
      turnRange: [minTurn === Infinity ? 0 : minTurn, maxTurn],
    };
  }
}
