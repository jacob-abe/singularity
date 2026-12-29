export type CodexThreadSource = 'user' | 'subagent' | string;

export interface CodexSubagentSpawnMetadata {
  parentThreadId: string;
  depth?: number;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
}

/**
 * Stable identity and ancestry carried by a Codex rollout's session_meta line.
 * `runId` identifies the physical rollout. `sessionId` is Codex's logical
 * session/root hint and may therefore differ for a forked child rollout.
 */
export interface CodexRunMetadata {
  runId: string;
  sessionId: string;
  parentRunId?: string;
  forkedFromRunId?: string;
  threadSource?: CodexThreadSource;
  cwd?: string;
  timestamp?: string;
  originator?: string;
  cliVersion?: string;
  modelProvider?: string;
  historyMode?: string;
  multiAgentVersion?: string;
  contextWindowId?: string;
  agentPath?: string;
  agentNickname?: string;
  subagent?: CodexSubagentSpawnMetadata;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Parse both root and modern source.subagent.thread_spawn session metadata. */
export function parseCodexSessionMetadata(payload: unknown): CodexRunMetadata | null {
  const p = asRecord(payload);
  if (!p) return null;

  const runId = asString(p.id) || asString(p.session_id);
  if (!runId) return null;

  const source = asRecord(p.source);
  const subagentSource = asRecord(source?.subagent);
  const threadSpawn = asRecord(subagentSource?.thread_spawn);
  const spawnParent = asString(threadSpawn?.parent_thread_id);
  const explicitParent = asString(p.parent_thread_id);
  const forkedFromRunId = asString(p.forked_from_id);
  const sessionId = asString(p.session_id) || runId;

  const agentPath = asString(p.agent_path) || asString(threadSpawn?.agent_path);
  const agentNickname = asString(p.agent_nickname) || asString(threadSpawn?.agent_nickname);
  const agentRole = asString(threadSpawn?.agent_role);
  const parentRunId = spawnParent || explicitParent || forkedFromRunId
    || (sessionId !== runId ? sessionId : undefined);
  const contextWindow = asRecord(p.context_window);

  const subagent = parentRunId && (threadSpawn || p.thread_source === 'subagent')
    ? {
        parentThreadId: parentRunId,
        depth: asNumber(threadSpawn?.depth),
        agentPath,
        agentNickname,
        agentRole,
      }
    : undefined;

  return {
    runId,
    sessionId,
    parentRunId,
    forkedFromRunId,
    threadSource: asString(p.thread_source)
      || (typeof p.source === 'string' ? p.source : undefined),
    cwd: asString(p.cwd),
    timestamp: asString(p.timestamp),
    originator: asString(p.originator),
    cliVersion: asString(p.cli_version),
    modelProvider: asString(p.model_provider),
    historyMode: asString(p.history_mode),
    multiAgentVersion: asString(p.multi_agent_version),
    contextWindowId: asString(contextWindow?.window_id),
    agentPath,
    agentNickname,
    subagent,
  };
}
