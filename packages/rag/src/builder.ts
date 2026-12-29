/**
 * SessionIndexBuilder - Incrementally builds a hierarchical session index.
 *
 * Buffers turns and processes them in batches (every 3-5 turns).
 * Uses a single LLM call per batch to decide where new turns fit
 * in the Phase > Topic > Action tree.
 */

import type { LLMClient } from '@singularity/llm';
import type { Turn, IndexNode, SessionIndex } from '@singularity/core';
import type { IndexBuildResult } from './types';
import { buildIndexPrompt } from './prompts';

const BATCH_SIZE = 4; // Process every 4 turns
let nodeIdCounter = 0;

function nextNodeId(): string {
  return `node-${++nodeIdCounter}`;
}

/**
 * Summarize a turn into a compact string for the LLM.
 */
function summarizeTurn(turn: Turn, index: number): string {
  const parts: string[] = [`Turn ${index} (${turn.role}):`];
  if (turn.tools_used?.length) {
    const names = turn.tools_used.map(t => t.tool_name || t.name).filter(Boolean);
    if (names.length) parts.push(`Tools: ${names.join(', ')}`);
  }
  if (turn.files_changed?.length) {
    const paths = turn.files_changed.map(f => f.file_path).filter(Boolean);
    if (paths.length) parts.push(`Files: ${paths.slice(0, 5).join(', ')}`);
  }
  if (turn.commands_run?.length) {
    const cmds = turn.commands_run.map(c => c.command).filter(Boolean);
    if (cmds.length) parts.push(`Commands: ${cmds.slice(0, 3).join('; ')}`);
  }
  if (turn.content) {
    parts.push(`Content: ${turn.content.slice(0, 200)}`);
  }
  return parts.join(' | ');
}

/**
 * Serialize the tree to a compact string showing titles, summaries, and metadata.
 */
function serializeTree(nodes: IndexNode[]): string {
  if (nodes.length === 0) return '';
  const lines: string[] = [];
  for (const phase of nodes) {
    const phaseTurns = phase.turnRange[1] - phase.turnRange[0];
    lines.push(`Phase: "${phase.title}" (turns ${phase.turnRange[0]}-${phase.turnRange[1]}, ${phaseTurns} turns)`);
    lines.push(`  Summary: ${phase.summary}`);
    for (const topic of phase.children) {
      const topicTurns = topic.turnRange[1] - topic.turnRange[0];
      lines.push(`  Topic: "${topic.title}" (turns ${topic.turnRange[0]}-${topic.turnRange[1]}, ${topicTurns} turns)`);
      if (topic.metadata?.commands?.length) {
        lines.push(`    Commands: ${topic.metadata.commands.slice(0, 3).join(', ')}`);
      }
      if (topic.metadata?.files?.length) {
        const shortFiles = topic.metadata.files.slice(0, 3).map(f => f.split('/').pop());
        lines.push(`    Files: ${shortFiles.join(', ')}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Extract metadata from a set of turns.
 */
function extractMetadata(turns: Turn[]): IndexNode['metadata'] {
  const tools = new Set<string>();
  const files = new Set<string>();
  const commands = new Set<string>();
  for (const turn of turns) {
    for (const t of turn.tools_used ?? []) {
      const name = t.tool_name || t.name;
      if (name) tools.add(name);
    }
    for (const f of turn.files_changed ?? []) {
      if (f.file_path) files.add(f.file_path);
    }
    for (const c of turn.commands_run ?? []) {
      if (c.command) commands.add(c.command);
    }
  }
  return {
    tools: tools.size > 0 ? [...tools] : undefined,
    files: files.size > 0 ? [...files] : undefined,
    commands: commands.size > 0 ? [...commands] : undefined,
  };
}

/** Merge metadata from a new batch into existing node metadata. */
function mergeMetadata(
  existing: IndexNode['metadata'],
  incoming: IndexNode['metadata'],
): IndexNode['metadata'] {
  const tools = new Set([...(existing?.tools ?? []), ...(incoming?.tools ?? [])]);
  const files = new Set([...(existing?.files ?? []), ...(incoming?.files ?? [])]);
  const commands = new Set([...(existing?.commands ?? []), ...(incoming?.commands ?? [])]);
  return {
    tools: tools.size > 0 ? [...tools] : undefined,
    files: files.size > 0 ? [...files] : undefined,
    commands: commands.size > 0 ? [...commands] : undefined,
  };
}

/** Fingerprint of a topic's content: files, commands, tools used. */
interface TopicFingerprint {
  files: Set<string>;
  commands: Set<string>;
  tools: Set<string>;
}

/** Compute Jaccard similarity between two sets. */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/** Compute combined Jaccard across files, commands, tools. */
function combinedSimilarity(a: TopicFingerprint, b: TopicFingerprint): number {
  const fileSim = jaccardSimilarity(a.files, b.files);
  const cmdSim = jaccardSimilarity(a.commands, b.commands);
  const toolSim = jaccardSimilarity(a.tools, b.tools);
  // Weight files highest (most discriminative)
  return fileSim * 0.5 + cmdSim * 0.3 + toolSim * 0.2;
}

/** Build a fingerprint from a set of turns. */
function computeFingerprint(turns: Turn[]): TopicFingerprint {
  const files = new Set<string>();
  const commands = new Set<string>();
  const tools = new Set<string>();
  for (const turn of turns) {
    for (const f of turn.files_changed ?? []) {
      if (f.file_path) files.add(f.file_path.split('/').pop() || f.file_path);
    }
    for (const c of turn.commands_run ?? []) {
      if (c.command) {
        // Normalize: keep first 2 tokens
        const tokens = c.command.trim().split(/\s+/).slice(0, 2);
        commands.add(tokens.join(' '));
      }
    }
    for (const t of turn.tools_used ?? []) {
      const name = t.tool_name || t.name;
      if (name) tools.add(name);
    }
  }
  return { files, commands, tools };
}

/** Generate a human-readable diff between two fingerprints. */
function fingerprintDiff(prev: TopicFingerprint, curr: TopicFingerprint): string {
  const lines: string[] = [];
  const newFiles = [...curr.files].filter(f => !prev.files.has(f));
  const prevFiles = [...prev.files].slice(0, 5);
  const newCommands = [...curr.commands].filter(c => !prev.commands.has(c));
  const prevCommands = [...prev.commands].slice(0, 5);

  if (prevFiles.length > 0 || newFiles.length > 0) {
    lines.push(`Previous files: ${prevFiles.join(', ') || 'none'}`);
    lines.push(`New files: ${newFiles.join(', ') || 'same as before'}`);
  }
  if (prevCommands.length > 0 || newCommands.length > 0) {
    lines.push(`Previous commands: ${prevCommands.join(', ') || 'none'}`);
    lines.push(`New commands: ${newCommands.join(', ') || 'same as before'}`);
  }
  return lines.join('\n');
}

export class SessionIndexBuilder {
  private index: SessionIndex;
  private turnBuffer: Array<{ turn: Turn; index: number }> = [];
  private client: LLMClient;
  /** Fingerprint of the previous/current topic for diff computation. */
  private lastTopicFingerprint: TopicFingerprint | null = null;

  constructor(sessionId: string, client: LLMClient) {
    if (!client) {
      throw new Error('SessionIndexBuilder requires an LLM client.');
    }
    this.client = client;
    this.index = {
      sessionId,
      root: [],
      lastProcessedTurn: -1,
    };
  }

  /** Get the current index state. */
  getIndex(): SessionIndex {
    return this.index;
  }

  /** Load a previously saved index. */
  loadIndex(saved: SessionIndex): void {
    this.index = saved;
    // Reset the global node ID counter to avoid collisions with loaded nodes
    let maxId = 0;
    const scanNodes = (nodes: IndexNode[]) => {
      for (const node of nodes) {
        const match = node.id.match(/^node-(\d+)$/);
        if (match) maxId = Math.max(maxId, parseInt(match[1], 10));
        if (node.children) scanNodes(node.children);
      }
    };
    scanNodes(saved.root);
    if (maxId > nodeIdCounter) {
      nodeIdCounter = maxId;
    }
  }

  /** Add a turn to the buffer. Returns true if a batch is ready to process. */
  addTurn(turn: Turn, turnIndex: number): boolean {
    this.turnBuffer.push({ turn, index: turnIndex });
    return this.turnBuffer.length >= BATCH_SIZE;
  }

  /** Check if there are buffered turns waiting to be processed. */
  hasPendingTurns(): boolean {
    return this.turnBuffer.length > 0;
  }

  /**
   * Process the buffered turns and update the index via LLM.
   */
  async processBatch(): Promise<void> {
    if (this.turnBuffer.length === 0) return;

    const batch = [...this.turnBuffer];
    this.turnBuffer = [];

    const startTurn = batch[0].index;
    const endTurn = batch[batch.length - 1].index;
    const turns = batch.map(b => b.turn);
    const metadata = extractMetadata(turns);

    const batchSummary = batch
      .map(b => summarizeTurn(b.turn, b.index))
      .join('\n');

    const isFirstBatch = this.index.root.length === 0;
    const result = await this.buildWithLLM(batchSummary, turns);

    // First-batch plan fallback: if LLM didn't set planChanged, extract from first user message
    if (isFirstBatch && !result.planChanged && !this.index.currentPlan) {
      const firstUserTurn = batch.find(b => b.turn.role === 'user');
      if (firstUserTurn?.turn.content) {
        const content = firstUserTurn.turn.content.slice(0, 300);
        // Extract a reasonable plan from the user's first message
        const sentences = content.split(/[.!\n]/).filter(s => s.trim().length > 10);
        const plan = sentences[0]?.trim().slice(0, 100) || content.slice(0, 100);
        result.planChanged = true;
        result.newPlan = plan;
      }
    }

    // Apply the result to the tree
    this.applyResult(result, startTurn, endTurn, metadata);

    // Update fingerprint: on new_topic or new_phase, the batch starts a fresh topic
    const batchFingerprint = computeFingerprint(turns);
    if (result.action === 'new_topic' || result.action === 'new_phase') {
      this.lastTopicFingerprint = batchFingerprint;
    } else if (this.lastTopicFingerprint) {
      // Extend: merge batch fingerprint into current topic fingerprint
      for (const f of batchFingerprint.files) this.lastTopicFingerprint.files.add(f);
      for (const c of batchFingerprint.commands) this.lastTopicFingerprint.commands.add(c);
      for (const t of batchFingerprint.tools) this.lastTopicFingerprint.tools.add(t);
    } else {
      this.lastTopicFingerprint = batchFingerprint;
    }

    // Update plan if changed
    if (result.planChanged && result.newPlan) {
      this.index.currentPlan = result.newPlan;
    }

    this.index.lastProcessedTurn = endTurn;
  }

  private async buildWithLLM(batchSummary: string, batchTurns: Turn[]): Promise<IndexBuildResult> {
    const treeSummary = serializeTree(this.index.root);

    // Compute current topic/phase turn spans for the prompt hint
    const lastPhase = this.index.root[this.index.root.length - 1];
    const currentPhaseTurns = lastPhase
      ? lastPhase.turnRange[1] - lastPhase.turnRange[0]
      : 0;
    const lastTopic = lastPhase?.children[lastPhase.children.length - 1];
    const currentTopicTurns = lastTopic
      ? lastTopic.turnRange[1] - lastTopic.turnRange[0]
      : 0;

    // Compute enrichment: fingerprint diff, used titles, Jaccard similarity
    const batchFingerprint = computeFingerprint(batchTurns);
    let topicDiff: string | undefined;
    let similarity: number | undefined;
    if (this.lastTopicFingerprint) {
      topicDiff = fingerprintDiff(this.lastTopicFingerprint, batchFingerprint);
      similarity = combinedSimilarity(this.lastTopicFingerprint, batchFingerprint);
    }

    // Collect all existing titles as a blacklist
    const usedTitles: string[] = [];
    for (const phase of this.index.root) {
      usedTitles.push(phase.title);
      for (const topic of phase.children) {
        usedTitles.push(topic.title);
      }
    }

    const prompt = buildIndexPrompt(
      treeSummary, batchSummary, this.index.currentPlan,
      currentTopicTurns, currentPhaseTurns,
      {
        topicDiff,
        usedTitles: usedTitles.length > 0 ? usedTitles : undefined,
        similarity,
      },
    );

    const callLLM = async (): Promise<IndexBuildResult> => {
      const response = await this.client.chatJSON<IndexBuildResult>(
        [
          { role: 'system', content: 'You analyze coding sessions and output JSON only. No markdown. /no_think' },
          { role: 'user', content: prompt },
        ],
        { temperature: 0.7, max_tokens: 512 },
      );
      const action = response.action;
      // Only accept valid actions
      const validActions = ['extend_topic', 'new_topic', 'new_phase'];
      return {
        action: validActions.includes(action) ? action : 'extend_topic',
        title: response.title || 'Untitled',
        summary: response.summary || '',
        planChanged: response.planChanged || false,
        newPlan: response.newPlan,
      };
    };

    let result: IndexBuildResult;
    try {
      result = await callLLM();
    } catch {
      // Single retry before falling back
      try {
        result = await callLLM();
      } catch {
        // Smart fallback: if the current topic/phase is very long, split instead of extending
        let action: IndexBuildResult['action'];
        if (this.index.root.length === 0) {
          action = 'new_phase';
        } else if (currentPhaseTurns > 120) {
          action = 'new_phase';
        } else if (currentTopicTurns > 30) {
          action = 'new_topic';
        } else {
          action = 'extend_topic';
        }
        return {
          action,
          title: 'Continued work',
          summary: 'Auto-categorized (LLM unavailable)',
          planChanged: false,
        };
      }
    }

    // Hard override: LLM tends to always return extend_topic for coherent sessions.
    // Force structural splits at thresholds even when LLM succeeds — this prevents
    // monolithic phases/topics that span the entire session.
    // Phase threshold: 120 turns (allows ~4 phases in a 500-turn session)
    // Topic threshold: 30 turns (allows ~4 topics per phase)
    if (result.action === 'extend_topic') {
      if (currentPhaseTurns > 120) {
        result.action = 'new_phase';
      } else if (currentTopicTurns > 30) {
        result.action = 'new_topic';
      }
    } else if (result.action === 'new_topic' && currentPhaseTurns > 120) {
      result.action = 'new_phase';
    }

    return result;
  }

  private applyResult(
    result: IndexBuildResult,
    startTurn: number,
    endTurn: number,
    metadata: IndexNode['metadata'],
  ): void {
    const actionNode: IndexNode = {
      id: nextNodeId(),
      level: 'action',
      title: result.title,
      summary: result.summary,
      turnRange: [startTurn, endTurn],
      children: [],
      metadata,
    };

    switch (result.action) {
      case 'new_phase': {
        const phase: IndexNode = {
          id: nextNodeId(),
          level: 'phase',
          title: result.title,
          summary: result.summary,
          turnRange: [startTurn, endTurn],
          children: [actionNode],
          metadata,
        };
        this.index.root.push(phase);
        break;
      }
      case 'new_topic': {
        const currentPhase = this.index.root[this.index.root.length - 1];
        if (!currentPhase) {
          // No phase yet - create one
          const phase: IndexNode = {
            id: nextNodeId(),
            level: 'phase',
            title: result.title,
            summary: result.summary,
            turnRange: [startTurn, endTurn],
            children: [actionNode],
            metadata,
          };
          this.index.root.push(phase);
        } else {
          const topic: IndexNode = {
            id: nextNodeId(),
            level: 'topic',
            title: result.title,
            summary: result.summary,
            turnRange: [startTurn, endTurn],
            children: [actionNode],
            metadata,
          };
          currentPhase.children.push(topic);
          currentPhase.turnRange[1] = endTurn;
        }
        break;
      }
      case 'extend_topic':
      default: {
        const currentPhase = this.index.root[this.index.root.length - 1];
        if (!currentPhase) {
          // Bootstrap
          const phase: IndexNode = {
            id: nextNodeId(),
            level: 'phase',
            title: result.title,
            summary: result.summary,
            turnRange: [startTurn, endTurn],
            children: [actionNode],
            metadata,
          };
          this.index.root.push(phase);
        } else {
          const currentTopic = currentPhase.children[currentPhase.children.length - 1];
          if (currentTopic) {
            currentTopic.children.push(actionNode);
            currentTopic.turnRange[1] = endTurn;
            currentTopic.summary = result.summary;
            // Merge metadata so serialized tree shows accumulated commands/files
            currentTopic.metadata = mergeMetadata(currentTopic.metadata, metadata);
          } else {
            currentPhase.children.push(actionNode);
          }
          currentPhase.turnRange[1] = endTurn;
        }
        break;
      }
    }
  }
}
