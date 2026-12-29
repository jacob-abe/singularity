import * as fs from 'fs';
import * as path from 'path';
import {
  deriveStoredSessionStatus,
  type CommandRun,
  type FileChange,
  type ToolUse,
  type Turn,
} from '@singularity/core';
import type { SingularityDB, ThreadEventRow } from '@singularity/db';
import type { AdapterCallbacks, UnifiedMessage, UnifiedSession } from '../types';
import { createCodexLineageState, registerCodexRun, resolveCodexLineage } from './lineage';
import { parseCodexSessionMetadata, type CodexRunMetadata } from './metadata';
import { parseLine } from './parser';
import {
  projectCodexTranscriptRange,
  type CodexProjectedEvent,
  type CodexProjectedMessage,
  type CodexProjectedToolCall,
  type CodexProjectedToolOutput,
} from './projector';
import { findCodexSessionFiles } from './paths';
import {
  codexProjectionNeedsRebuild,
  loadCodexProjectionState,
  markCodexProjectionCurrent,
  resetCodexProjectorState,
  saveCodexProjectionState,
} from './state';

const PROVIDER = 'codex' as const;
const COMPLETE_RECORD_SCAN_BYTES = 64 * 1024;
const MAX_CANONICAL_EVENTS_PER_THREAD = 1_000_000;
const MAX_RUN_GOAL_CHARS = 1_200;
const MAX_RUN_TITLE_CHARS = 84;

interface CachedCodexHeader {
  device: number;
  inode: number;
  minimumSize: number;
  descriptor: CodexSourceDescriptor;
}

const headerCache = new Map<string, CachedCodexHeader>();

export interface CodexSourceDescriptor {
  file: string;
  metadata: CodexRunMetadata;
  archived: boolean;
  size: number;
  modifiedAt: string;
}

export interface CodexSyncResult {
  filesDiscovered: number;
  filesProjected: number;
  projectedEvents: number;
  insertedEvents: number;
  rebuilt: boolean;
  rootSessions: number;
  childSessions: number;
}

export interface CodexSyncOptions {
  /** Files whose headers participate in lineage resolution. */
  discoveryFiles?: readonly string[];
  /** Subset to project. Defaults to discoveryFiles. */
  projectionFiles?: readonly string[];
  /** Force a full source-of-truth rebuild even when the version is current. */
  forceRebuild?: boolean;
}

interface TopologyEntry {
  source: CodexSourceDescriptor;
  rootRunId: string;
  depth: number;
  parentRunId?: string;
  canonicalRunId: string;
  canonicalThreadId: string;
  canonicalRootThreadId: string;
  canonicalParentThreadId?: string;
  canonicalAgentExecutionId?: string;
  canonicalParentExecutionId?: string;
}

interface LegacyTurnProjection {
  sourceEventId: string;
  sourceOffset: number;
  timestamp: string;
  turn: Turn;
}

interface ProjectedToolFact {
  callId: string;
  sourceOffset: number;
  tool: ToolUse;
  command?: CommandRun;
  file?: FileChange;
}

const NOOP_CALLBACKS: AdapterCallbacks = {
  onMessage: () => undefined,
  onEvent: () => undefined,
};

export function codexCanonicalRunId(externalRootRunId: string): string {
  return `${PROVIDER}:run:${externalRootRunId}`;
}

export function codexCanonicalThreadId(externalThreadId: string): string {
  return `${PROVIDER}:thread:${externalThreadId}`;
}

export function codexCanonicalAgentExecutionId(externalThreadId: string): string {
  return `${PROVIDER}:agent:${externalThreadId}`;
}

function canonicalSegmentId(externalThreadId: string, ordinal: number): string {
  return `${PROVIDER}:segment:${externalThreadId}:${ordinal}`;
}

function canonicalSourceEventId(sourceEventId: string): string {
  return sourceEventId.startsWith(`${PROVIDER}:`) ? sourceEventId : `${PROVIDER}:${sourceEventId}`;
}

function canonicalThreadEventId(
  externalThreadId: string,
  sourceOffset: number,
  eventType: string,
): string {
  return `${PROVIDER}:event:${externalThreadId}:${sourceOffset}:${eventType}`;
}

function isArchivedPath(file: string): boolean {
  return file.split(path.sep).includes('archived_sessions');
}

/**
 * Read the authoritative first session_meta independently of every ingestion
 * cursor. Spawned rollouts often contain a second inherited root header, which
 * must never relabel the physical child file.
 */
export function scanCodexSourceHeader(file: string): CodexSourceDescriptor | null {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(file);
    const cached = headerCache.get(file);
    if (cached
      && cached.device === stat.dev
      && cached.inode === stat.ino
      && stat.size >= cached.minimumSize) {
      return {
        ...cached.descriptor,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    }
    fd = fs.openSync(file, 'r');
    const length = Math.min(stat.size, COMPLETE_RECORD_SCAN_BYTES);
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    const prefix = buffer.subarray(0, bytesRead).toString('utf8');
    for (const raw of prefix.split(/\r?\n/)) {
      const line = parseLine(raw);
      if (line?.type !== 'session_meta') continue;
      const metadata = parseCodexSessionMetadata(line.payload);
      if (!metadata) continue;
      if (!metadata.timestamp && line.timestamp) metadata.timestamp = line.timestamp;
      const descriptor: CodexSourceDescriptor = {
        file,
        metadata,
        archived: isArchivedPath(file),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
      headerCache.set(file, {
        device: stat.dev,
        inode: stat.ino,
        minimumSize: stat.size,
        descriptor,
      });
      return descriptor;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed/unavailable */ }
    }
  }
  return null;
}

/** Cursor-independent, active+archived-capable metadata discovery. */
export function discoverCodexSources(files: readonly string[]): CodexSourceDescriptor[] {
  const byRun = new Map<string, CodexSourceDescriptor>();
  for (const file of [...new Set(files)].sort()) {
    const source = scanCodexSourceHeader(file);
    if (!source) continue;
    const previous = byRun.get(source.metadata.runId);
    // A rollout can briefly exist in both stores while Codex archives it. Keep
    // the active path, otherwise the newest copy, and never project both.
    if (!previous
      || (previous.archived && !source.archived)
      || (previous.archived === source.archived && source.modifiedAt > previous.modifiedAt)) {
      byRun.set(source.metadata.runId, source);
    }
  }
  return [...byRun.values()].sort((a, b) => a.file.localeCompare(b.file));
}

function makeTopology(sources: readonly CodexSourceDescriptor[]): TopologyEntry[] {
  let lineage = createCodexLineageState();
  for (const source of sources) lineage = registerCodexRun(lineage, source.metadata);

  return sources.map(source => {
    const resolved = resolveCodexLineage(lineage, source.metadata.runId);
    const rootRunId = resolved.rootRunId;
    const parentRunId = resolved.parentRunId;
    const isRoot = source.metadata.runId === rootRunId;
    return {
      source,
      rootRunId,
      depth: isRoot ? 0 : Math.max(1, resolved.depth),
      parentRunId,
      canonicalRunId: codexCanonicalRunId(rootRunId),
      canonicalThreadId: codexCanonicalThreadId(source.metadata.runId),
      canonicalRootThreadId: codexCanonicalThreadId(rootRunId),
      canonicalParentThreadId: parentRunId ? codexCanonicalThreadId(parentRunId) : undefined,
      canonicalAgentExecutionId: isRoot
        ? undefined
        : codexCanonicalAgentExecutionId(source.metadata.runId),
      canonicalParentExecutionId: parentRunId && parentRunId !== rootRunId
        ? codexCanonicalAgentExecutionId(parentRunId)
        : undefined,
    };
  }).sort((a, b) => a.depth - b.depth || a.source.file.localeCompare(b.source.file));
}

function maxTimestamp(values: Array<string | undefined>): string | undefined {
  return values.filter((value): value is string => !!value).sort().at(-1);
}

function normalizeObservedDirection(value: string | undefined, limit: number): string | undefined {
  if (!value) return undefined;
  const normalized = value
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return undefined;
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/**
 * Immediate, source-grounded title used until the local title compiler writes
 * a more polished one. It deliberately stays close to the first user turn.
 */
function provisionalRunTitle(goal: string | undefined): string | undefined {
  const normalized = normalizeObservedDirection(goal, MAX_RUN_GOAL_CHARS)
    ?.replace(/^(?:[-*>#]+\s*)+/, '')
    .trim();
  if (!normalized) return undefined;
  const firstSentence = normalized.match(/^.*?(?:[.!?](?=\s|$)|$)/)?.[0]
    ?.replace(/[.!?]+$/, '')
    .trim() || normalized;
  if (firstSentence.length <= MAX_RUN_TITLE_CHARS) return firstSentence;
  const clipped = firstSentence.slice(0, MAX_RUN_TITLE_CHARS - 1);
  const wordBoundary = clipped.lastIndexOf(' ');
  return `${clipped.slice(0, wordBoundary > 40 ? wordBoundary : clipped.length).trimEnd()}…`;
}

function eventTimestamp(event: CodexProjectedEvent, source: CodexSourceDescriptor): string {
  return event.timestamp || source.metadata.timestamp || source.modifiedAt;
}

function safeJson(value: unknown): string {
  return JSON.stringify(value);
}

function canonicalPlanPayload(input: unknown): {
  explanation?: string;
  steps: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
} | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const rawSteps = Array.isArray(record.plan) ? record.plan : [];
  const steps = rawSteps.slice(0, 20).flatMap(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const item = value as Record<string, unknown>;
    const step = typeof item.step === 'string' ? item.step.replace(/\s+/g, ' ').trim() : '';
    const status = item.status;
    if (!step || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return [];
    return [{
      step: step.slice(0, 500),
      status: status as 'pending' | 'in_progress' | 'completed',
    }];
  });
  const explanation = typeof record.explanation === 'string'
    ? record.explanation.replace(/\s+/g, ' ').trim().slice(0, 1_000)
    : undefined;
  if (!steps.length && !explanation) return undefined;
  return { ...(explanation ? { explanation } : {}), steps };
}

function eventPayload(event: CodexProjectedEvent): string | undefined {
  switch (event.kind) {
    case 'message':
      return safeJson({
        channel: event.channel,
        phase: event.phase,
        author: event.author,
        recipient: event.recipient,
      });
    case 'tool_call':
      // Store the observable fact, not the invocation body. In particular,
      // patches can contain source code or credentials and are not needed for
      // lineage, verification, or the live cockpit.
      const file = event.file ? {
        file_path: event.file.file_path,
        action: event.file.action,
        lines_added: event.file.lines_added,
        lines_removed: event.file.lines_removed,
        block_id: event.file.block_id,
      } : undefined;
      return safeJson({
        callId: event.callId,
        name: event.name,
        custom: event.custom,
        tool: {
          id: event.tool.id,
          name: event.tool.name,
          status: event.tool.status,
        },
        command: event.command,
        file,
        plan: event.name === 'update_plan' ? canonicalPlanPayload(event.tool.input) : undefined,
      });
    case 'tool_output':
      // Deliberately exclude outputPreview. Raw tool output never enters the DB.
      return safeJson({
        callId: event.callId,
        name: event.name,
        custom: event.custom,
        outputLength: event.outputLength,
        truncated: event.truncated,
        exitCode: event.exitCode,
        callSourceEventId: event.callSourceEventId
          ? canonicalSourceEventId(event.callSourceEventId)
          : undefined,
      });
    case 'context_compaction':
      return safeJson({ ordinal: event.ordinal, representation: event.representation });
    case 'lifecycle':
      return safeJson({
        status: event.status,
        turnId: event.turnId,
        startedAt: event.startedAt,
        modelContextWindow: event.modelContextWindow,
        collaborationMode: event.collaborationMode,
      });
    default:
      return undefined;
  }
}

function eventType(event: CodexProjectedEvent): string {
  return event.kind;
}

function eventRole(event: CodexProjectedEvent): 'user' | 'assistant' | 'tool' | undefined {
  if (event.kind === 'message') return event.role;
  if (event.kind === 'tool_call' || event.kind === 'tool_output') return 'tool';
  return undefined;
}

function eventContent(event: CodexProjectedEvent): string | undefined {
  return event.kind === 'message' ? event.text : undefined;
}

function parsePayload(row: ThreadEventRow): Record<string, unknown> {
  if (!row.structured_payload) return {};
  try {
    const parsed = JSON.parse(row.structured_payload);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function cloneTool(value: unknown): ToolUse | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Partial<ToolUse>;
  if (typeof item.id !== 'string' || typeof item.name !== 'string') return undefined;
  return {
    id: item.id,
    name: item.name,
    input: item.input,
    input_summary: item.input_summary,
    status: item.status,
  };
}

function cloneCommand(value: unknown): CommandRun | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Partial<CommandRun>;
  if (typeof item.command !== 'string' || typeof item.block_id !== 'string') return undefined;
  // Never copy a command output field from canonical payloads, including data
  // written by an older projection version.
  return { command: item.command, block_id: item.block_id, exit_code: item.exit_code };
}

function cloneFile(value: unknown): FileChange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Partial<FileChange>;
  if (typeof item.file_path !== 'string' || typeof item.block_id !== 'string') return undefined;
  return {
    file_path: item.file_path,
    action: item.action,
    diff_string: item.diff_string,
    lines_added: item.lines_added,
    lines_removed: item.lines_removed,
    block_id: item.block_id,
  };
}

/**
 * Compatibility projection: one legacy turn per canonical message event. Tool
 * calls attach exactly once to the next assistant message (or the immediately
 * preceding assistant at a user/end boundary). Mirrored response-item history
 * was never projected, so inherited child context cannot inflate these turns.
 */
export function buildCodexLegacyTurns(events: readonly ThreadEventRow[]): LegacyTurnProjection[] {
  const ordered = [...events].sort((a, b) => a.source_offset - b.source_offset || a.id.localeCompare(b.id));
  const turns: LegacyTurnProjection[] = [];
  const tools: ProjectedToolFact[] = [];
  const byCallId = new Map<string, ProjectedToolFact>();

  for (const row of ordered) {
    const payload = parsePayload(row);
    if (row.event_type === 'message'
      && (row.role === 'user' || row.role === 'assistant')
      && row.content_text?.trim()) {
      turns.push({
        sourceEventId: row.source_event_id || row.id,
        sourceOffset: row.source_offset,
        timestamp: row.timestamp,
        turn: { role: row.role, content: row.content_text },
      });
      continue;
    }

    if (row.event_type === 'tool_call') {
      const callId = typeof payload.callId === 'string' ? payload.callId : undefined;
      const tool = cloneTool(payload.tool);
      if (!callId || !tool || byCallId.has(callId)) continue;
      const fact: ProjectedToolFact = {
        callId,
        sourceOffset: row.source_offset,
        tool,
        command: cloneCommand(payload.command),
        file: cloneFile(payload.file),
      };
      tools.push(fact);
      byCallId.set(callId, fact);
      continue;
    }

    if (row.event_type === 'tool_output') {
      const callId = typeof payload.callId === 'string' ? payload.callId : undefined;
      const fact = callId ? byCallId.get(callId) : undefined;
      if (!fact) continue;
      fact.tool.status = 'completed';
      if (fact.command && typeof payload.exitCode === 'number') {
        fact.command.exit_code = payload.exitCode;
      }
    }
  }

  const assistantTurns = turns
    .map((turn, index) => ({ turn, index }))
    .filter(item => item.turn.turn.role === 'assistant');
  for (const fact of tools) {
    const next = assistantTurns.find(item => item.turn.sourceOffset >= fact.sourceOffset);
    const previous = [...assistantTurns].reverse().find(item => item.turn.sourceOffset < fact.sourceOffset);
    const target = next || previous;
    if (!target) continue;
    const turn = target.turn.turn;
    (turn.tools_used ||= []).push(fact.tool);
    if (fact.command) (turn.commands_run ||= []).push(fact.command);
    if (fact.file) (turn.files_changed ||= []).push(fact.file);
  }

  return turns;
}

function legacyMessages(
  sessionId: string,
  projectDir: string,
  turns: readonly LegacyTurnProjection[],
): UnifiedMessage[] {
  return turns.map((item, index) => ({
    sessionId,
    tool: PROVIDER,
    projectDir,
    turnIndex: index + 1,
    turn: item.turn,
    timestamp: item.timestamp,
  }));
}

function ensureLegacySession(
  db: SingularityDB,
  callbacks: AdapterCallbacks,
  source: CodexSourceDescriptor,
  rootRunId: string,
): void {
  const id = source.metadata.runId;
  const isRoot = id === rootRunId;
  const existed = !!db.getSession(id);
  if (!existed) {
    db.createSession(id, source.metadata.cwd || path.dirname(source.file), isRoot ? 'chat' : 'sub_agent', PROVIDER, id);
    callbacks.onEvent({
      type: 'new-session',
      session: {
        id,
        tool: PROVIDER,
        projectPath: source.metadata.cwd || path.dirname(source.file),
        sessionType: isRoot ? 'chat' : 'sub_agent',
        storageRef: source.file,
        startedAt: source.metadata.timestamp,
      },
    });
    if (!isRoot) {
      callbacks.onEvent({
        type: 'sub-agent-spawned',
        sessionId: rootRunId,
        agentId: id,
        tool: PROVIDER,
      });
    }
  }
  db.updateSession(id, {
    project_path: source.metadata.cwd || path.dirname(source.file),
    session_type: isRoot ? 'chat' : 'sub_agent',
    ide_source: PROVIDER,
    tool_external_id: id,
    started_at: source.metadata.timestamp,
    status: source.archived ? 'completed' : undefined,
    live: source.archived ? 0 : undefined,
  });
}

function ensureTopology(
  db: SingularityDB,
  callbacks: AdapterCallbacks,
  entries: readonly TopologyEntry[],
): void {
  const sourceByRun = new Map(entries.map(entry => [entry.source.metadata.runId, entry.source]));
  const roots = new Map<string, TopologyEntry>();
  for (const entry of entries) if (!roots.has(entry.rootRunId)) roots.set(entry.rootRunId, entry);

  for (const [rootRunId, representative] of roots) {
    const rootSource = sourceByRun.get(rootRunId);
    const workspace = rootSource?.metadata.cwd || representative.source.metadata.cwd;
    const startedAt = rootSource?.metadata.timestamp || representative.source.metadata.timestamp;
    const rootExisted = !!db.getSession(rootRunId);
    if (!rootExisted) {
      db.createSession(rootRunId, workspace || path.dirname(representative.source.file), 'chat', PROVIDER, rootRunId);
      callbacks.onEvent({
        type: 'new-session',
        session: {
          id: rootRunId,
          tool: PROVIDER,
          projectPath: workspace || path.dirname(representative.source.file),
          sessionType: 'chat',
          storageRef: rootSource?.file || representative.source.file,
          startedAt,
        },
      });
    }
    db.updateSession(rootRunId, {
      project_path: workspace || path.dirname(representative.source.file),
      session_type: 'chat',
      ide_source: PROVIDER,
      tool_external_id: rootRunId,
      started_at: startedAt,
    });
    db.upsertRun({
      id: representative.canonicalRunId,
      root_thread_id: representative.canonicalRootThreadId,
      primary_session_id: rootRunId,
      workspace,
      status: 'active',
      started_at: startedAt,
      metadata_json: safeJson({ provider: PROVIDER, externalRootRunId: rootRunId }),
    });

    // A root file can be missing while a child header still names it. Create a
    // structural placeholder so every explicit child has a valid root parent.
    db.upsertThread({
      id: representative.canonicalRootThreadId,
      run_id: representative.canonicalRunId,
      provider: PROVIDER,
      external_thread_id: rootRunId,
      relation: 'root',
      source_ref: rootSource?.file,
      workspace,
      depth: 0,
      status: 'active',
      started_at: startedAt,
      metadata_json: rootSource ? safeJson(rootSource.metadata) : safeJson({ synthetic: true }),
    });
    db.upsertContextSegment({
      id: canonicalSegmentId(rootRunId, 0),
      thread_id: representative.canonicalRootThreadId,
      ordinal: 0,
      cause: 'initial',
      started_at: startedAt,
    });
  }

  for (const entry of entries) {
    ensureLegacySession(db, callbacks, entry.source, entry.rootRunId);
    const isRoot = entry.depth === 0;
    const sourceStatus = entry.source.archived
      ? 'completed' as const
      : deriveStoredSessionStatus(entry.source.modifiedAt);
    db.upsertThread({
      id: entry.canonicalThreadId,
      run_id: entry.canonicalRunId,
      provider: PROVIDER,
      external_thread_id: entry.source.metadata.runId,
      parent_thread_id: isRoot ? undefined : (entry.canonicalParentThreadId || entry.canonicalRootThreadId),
      relation: isRoot ? 'root' : 'subagent',
      source_ref: entry.source.file,
      workspace: entry.source.metadata.cwd,
      depth: entry.depth,
      agent_external_id: isRoot ? undefined : entry.source.metadata.runId,
      agent_name: entry.source.metadata.agentNickname,
      agent_role: entry.source.metadata.subagent?.agentRole,
      agent_path: entry.source.metadata.agentPath,
      status: sourceStatus,
      started_at: entry.source.metadata.timestamp,
      metadata_json: safeJson(entry.source.metadata),
    });
    db.upsertContextSegment({
      id: canonicalSegmentId(entry.source.metadata.runId, 0),
      thread_id: entry.canonicalThreadId,
      ordinal: 0,
      cause: 'initial',
      started_at: entry.source.metadata.timestamp,
    });

    if (!isRoot && entry.canonicalAgentExecutionId) {
      db.upsertAgentExecution({
        id: entry.canonicalAgentExecutionId,
        run_id: entry.canonicalRunId,
        thread_id: entry.canonicalThreadId,
        provider: PROVIDER,
        external_agent_id: entry.source.metadata.runId,
        parent_execution_id: entry.canonicalParentExecutionId,
        depth: entry.depth,
        name: entry.source.metadata.agentNickname,
        role: entry.source.metadata.subagent?.agentRole,
        agent_path: entry.source.metadata.agentPath,
        status: sourceStatus === 'completed'
          ? 'completed'
          : sourceStatus === 'idle'
            ? 'idle'
            : 'running',
        spawned_at: entry.source.metadata.timestamp,
        metadata_json: safeJson({ parentRunId: entry.parentRunId }),
      });
      // The compatibility table is intentionally rooted at the user-visible
      // legacy session even for nested descendants.
      db.insertSubAgent({
        agent_id: entry.source.metadata.runId,
        session_id: entry.rootRunId,
        description: entry.source.metadata.subagent?.agentRole
          || entry.source.metadata.agentNickname
          || entry.source.metadata.agentPath
          || `Codex sub-agent ${entry.source.metadata.runId}`,
        status: sourceStatus === 'completed' ? 'completed' : 'running',
        turn_count: db.getTurns(entry.source.metadata.runId).length,
        jsonl_path: entry.source.file,
        spawned_at: entry.source.metadata.timestamp || entry.source.modifiedAt,
      });
    }
  }
}

function completedPrefix(buffer: Buffer, archived: boolean): Buffer {
  if (buffer.length === 0) return buffer;
  const lf = buffer.lastIndexOf(0x0a);
  const cr = buffer.lastIndexOf(0x0d);
  const finalTerminator = Math.max(lf, cr);
  // Archived files are immutable; accept a final complete JSON record without
  // a newline, but active files always retry such a fragment on the next poll.
  if (archived && finalTerminator < buffer.length - 1) {
    const trailing = buffer.subarray(finalTerminator + 1);
    try {
      JSON.parse(trailing.toString('utf8'));
      return buffer;
    } catch {
      // Keep the complete prefix and leave the malformed tail unconsumed.
    }
  }
  if (finalTerminator >= 0) return buffer.subarray(0, finalTerminator + 1);
  return buffer.subarray(0, 0);
}

function projectSource(
  db: SingularityDB,
  callbacks: AdapterCallbacks,
  entry: TopologyEntry,
  forceReset: boolean,
): { projected: number; inserted: number; insertedMessages: Set<string>; lastEventAt?: string } {
  const source = entry.source;
  const stat = fs.statSync(source.file);
  let state = forceReset
    ? resetCodexProjectorState()
    : loadCodexProjectionState(db, source.file, source.metadata.runId, stat.size)
      || resetCodexProjectorState();
  const startOffset = state.nextSourceOffset;
  const requestedBytes = Math.max(0, stat.size - startOffset);
  const contents = Buffer.allocUnsafe(requestedBytes);
  let bytesRead = 0;
  let fd: number | undefined;
  try {
    fd = fs.openSync(source.file, 'r');
    while (bytesRead < requestedBytes) {
      const read = fs.readSync(
        fd,
        contents,
        bytesRead,
        requestedBytes - bytesRead,
        startOffset + bytesRead,
      );
      if (read === 0) break;
      bytesRead += read;
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const observedEnd = startOffset + bytesRead;
  const prefix = completedPrefix(contents.subarray(0, bytesRead), source.archived);
  if (prefix.length === 0) {
    saveCodexProjectionState(
      db,
      source.file,
      source.metadata.runId,
      observedEnd,
      state,
    );
    return { projected: 0, inserted: 0, insertedMessages: new Set() };
  }
  const result = projectCodexTranscriptRange(prefix.toString('utf8'), state);
  state = result.state;
  const insertedMessages = new Set<string>();
  let inserted = 0;
  let currentSegmentOrdinal = Math.max(0, state.compactionCount - result.events.filter(event => event.kind === 'context_compaction').length);
  let currentSegmentId = canonicalSegmentId(source.metadata.runId, currentSegmentOrdinal);
  let lastEventAt: string | undefined;

  for (const event of result.events) {
    if (event.kind === 'session') continue;
    const sourceEventId = canonicalSourceEventId(event.sourceEventId);
    const timestamp = eventTimestamp(event, source);
    lastEventAt = maxTimestamp([lastEventAt, timestamp]);
    if (event.kind === 'context_compaction') {
      db.upsertContextSegment({
        id: currentSegmentId,
        thread_id: entry.canonicalThreadId,
        ordinal: currentSegmentOrdinal,
        cause: currentSegmentOrdinal === 0 ? 'initial' : 'compaction',
        end_source_event_id: sourceEventId,
        ended_at: timestamp,
      });
      currentSegmentOrdinal = event.ordinal;
      currentSegmentId = canonicalSegmentId(source.metadata.runId, currentSegmentOrdinal);
      db.upsertContextSegment({
        id: currentSegmentId,
        thread_id: entry.canonicalThreadId,
        ordinal: currentSegmentOrdinal,
        cause: 'compaction',
        start_source_event_id: sourceEventId,
        started_at: timestamp,
        metadata_json: safeJson({ representation: event.representation }),
      });
    }

    const upserted = db.upsertThreadEvent({
      id: canonicalThreadEventId(source.metadata.runId, event.sourceOffset, eventType(event)),
      thread_id: entry.canonicalThreadId,
      agent_execution_id: entry.canonicalAgentExecutionId,
      context_segment_id: currentSegmentId,
      source_ref: source.file,
      source_offset: event.sourceOffset,
      source_event_id: sourceEventId,
      event_type: eventType(event),
      role: eventRole(event),
      content_text: eventContent(event),
      structured_payload: eventPayload(event),
      timestamp,
    });
    if (upserted.inserted) {
      inserted++;
      if (event.kind === 'message') insertedMessages.add(sourceEventId);
      if (entry.depth > 0 && event.kind === 'lifecycle' && event.status === 'complete') {
        callbacks.onEvent({
          type: 'sub-agent-complete',
          sessionId: entry.rootRunId,
          agentId: source.metadata.runId,
          tool: PROVIDER,
        });
      }
      if (event.kind === 'context_compaction') {
        callbacks.onEvent({
          type: 'context-compaction',
          sessionId: source.metadata.runId,
          tool: PROVIDER,
          turnIndex: db.getTurns(source.metadata.runId).length,
        });
      }
    }
  }

  saveCodexProjectionState(
    db,
    source.file,
    source.metadata.runId,
    observedEnd,
    state,
  );
  return { projected: result.events.length, inserted, insertedMessages, lastEventAt };
}

function rebuildLegacyProjection(
  db: SingularityDB,
  callbacks: AdapterCallbacks,
  entry: TopologyEntry,
  insertedMessages: ReadonlySet<string>,
): { turns: LegacyTurnProjection[]; lastTurnAt?: string } {
  const rows = db.getThreadEvents(entry.canonicalThreadId, MAX_CANONICAL_EVENTS_PER_THREAD);
  const turns = buildCodexLegacyTurns(rows);
  const sessionId = entry.source.metadata.runId;
  db.deleteTurns(sessionId);
  for (const [index, projected] of turns.entries()) {
    db.insertTurn(sessionId, {
      session_id: sessionId,
      turn_index: index + 1,
      role: projected.turn.role,
      content_text: projected.turn.content,
      tools_used: projected.turn.tools_used?.length ? safeJson(projected.turn.tools_used) : undefined,
      files_changed: projected.turn.files_changed?.length ? safeJson(projected.turn.files_changed) : undefined,
      commands_run: projected.turn.commands_run?.length ? safeJson(projected.turn.commands_run) : undefined,
      timestamp: projected.timestamp,
    });
    if (insertedMessages.has(projected.sourceEventId)) {
      callbacks.onMessage({
        // Persist the child transcript under its physical legacy session, but
        // route the live event through the root so monitor/pill aggregation
        // recognizes it as agent activity for the user-visible run.
        sessionId: entry.depth > 0 ? entry.rootRunId : sessionId,
        tool: PROVIDER,
        projectDir: entry.source.metadata.cwd || path.dirname(entry.source.file),
        turnIndex: index + 1,
        turn: projected.turn,
        timestamp: projected.timestamp,
        agentId: entry.depth > 0 ? sessionId : undefined,
      });
    }
  }
  const lastTurnAt = maxTimestamp(turns.map(turn => turn.timestamp));
  const lastActivityAt = maxTimestamp(rows.map(row => row.timestamp)) || lastTurnAt;
  const lastLifecycle = [...rows]
    .sort((a, b) => b.source_offset - a.source_offset)
    .find(row => row.event_type === 'lifecycle');
  const childExecutionComplete = entry.depth > 0
    && lastLifecycle !== undefined
    && parsePayload(lastLifecycle).status === 'complete';
  const status = entry.source.archived || childExecutionComplete
    ? 'completed' as const
    : deriveStoredSessionStatus(lastActivityAt);
  db.updateSession(sessionId, {
    turn_count: turns.length,
    last_activity_at: lastActivityAt,
    last_turn_at: lastTurnAt,
    status,
    live: status === 'active' ? 1 : 0,
  });
  if (entry.depth > 0) {
    db.updateSubAgent(sessionId, {
      session_id: entry.rootRunId,
      status: status === 'active' ? 'running' : 'completed',
      turn_count: turns.length,
      completed_at: status === 'completed' ? lastActivityAt : undefined,
    });
    if (entry.canonicalAgentExecutionId) {
      db.upsertAgentExecution({
        id: entry.canonicalAgentExecutionId,
        run_id: entry.canonicalRunId,
        thread_id: entry.canonicalThreadId,
        provider: PROVIDER,
        external_agent_id: sessionId,
        parent_execution_id: entry.canonicalParentExecutionId,
        depth: entry.depth,
        status: status === 'active'
          ? 'running'
          : status === 'idle'
            ? 'idle'
            : 'completed',
        completed_at: status === 'completed' ? lastActivityAt : undefined,
      });
    }
  }
  db.upsertThread({
    id: entry.canonicalThreadId,
    run_id: entry.canonicalRunId,
    provider: PROVIDER,
    external_thread_id: sessionId,
    parent_thread_id: entry.depth > 0
      ? (entry.canonicalParentThreadId || entry.canonicalRootThreadId)
      : undefined,
    relation: entry.depth > 0 ? 'subagent' : 'root',
    source_ref: entry.source.file,
    workspace: entry.source.metadata.cwd,
    depth: entry.depth,
    status,
    started_at: entry.source.metadata.timestamp,
    last_event_at: lastActivityAt,
    ended_at: status === 'completed' ? lastActivityAt : undefined,
  });
  return { turns, lastTurnAt };
}

function updateRootAggregates(db: SingularityDB, entries: readonly TopologyEntry[]): void {
  const entriesByRun = new Map<string, TopologyEntry[]>();
  for (const entry of entries) {
    const bucket = entriesByRun.get(entry.canonicalRunId) || [];
    bucket.push(entry);
    entriesByRun.set(entry.canonicalRunId, bucket);
  }
  for (const [runId, runEntries] of entriesByRun) {
    const run = db.refreshRunAggregates(runId);
    if (!run) continue;
    const rootSession = run.primary_session_id ? db.getSession(run.primary_session_id) : null;
    const firstUserMessage = run.root_thread_id
      ? db.getThreadEvents(run.root_thread_id, 256)
        .find(event => event.event_type === 'message' && event.role === 'user')
      : undefined;
    const observedGoal = normalizeObservedDirection(firstUserMessage?.content_text, MAX_RUN_GOAL_CHARS);
    const observedTitle = provisionalRunTitle(observedGoal)
      || run.title
      || rootSession?.title?.trim();
    const latestPlanEvent = run.root_thread_id
      ? db.getLatestThreadToolEvent(run.root_thread_id, 'update_plan')
      : null;
    const latestPlan = latestPlanEvent ? parsePayload(latestPlanEvent).plan : undefined;
    // The newest root update is authoritative even when it deliberately clears
    // all steps or its payload cannot be recovered. Persist that fact instead
    // of allowing an older event page to resurrect a stale plan.
    const currentPlanJson = latestPlanEvent
      ? safeJson({
          eventId: latestPlanEvent.id,
          timestamp: latestPlanEvent.timestamp,
          available: !!latestPlan && typeof latestPlan === 'object',
          ...(latestPlan && typeof latestPlan === 'object'
            ? latestPlan as Record<string, unknown>
            : { steps: [] }),
        })
      : run.current_plan_json;
    const status = runEntries.every(entry => entry.source.archived)
      ? 'completed' as const
      : deriveStoredSessionStatus(run.last_event_at);
    db.upsertRun({
      id: run.id,
      title: observedTitle,
      goal: observedGoal || run.goal,
      current_plan_json: currentPlanJson,
      status: status === 'completed' ? 'completed' : 'active',
      last_event_at: run.last_event_at,
      ended_at: status === 'completed' ? run.last_event_at : undefined,
    });
    if (run.primary_session_id) {
      // Child activity keeps the user-visible root live, while last_turn_at
      // remains exclusively the root conversation's message time.
      db.updateSession(run.primary_session_id, {
        title: observedTitle,
        intent: observedGoal || rootSession?.intent,
        last_activity_at: run.last_event_at,
        status,
        live: status === 'active' ? 1 : 0,
      });
    }
  }
}

function resetProjection(db: SingularityDB, entries: readonly TopologyEntry[]): void {
  for (const runId of new Set(entries.map(entry => entry.canonicalRunId))) db.deleteRun(runId);
  for (const sessionId of new Set(entries.map(entry => entry.source.metadata.runId))) {
    db.deleteTurns(sessionId);
    db.updateSession(sessionId, { turn_count: 0 });
  }
}

/**
 * Reconcile Codex files into both the canonical shadow model and the legacy
 * sessions/turns compatibility model. Safe to call at startup or every poll.
 */
export function syncCodexSessionFiles(
  db: SingularityDB,
  callbacks: AdapterCallbacks = NOOP_CALLBACKS,
  options: CodexSyncOptions = {},
): CodexSyncResult {
  const discoveryFiles = options.discoveryFiles || findCodexSessionFiles(true);
  const projectionFiles = new Set(options.projectionFiles || discoveryFiles);
  const sources = discoverCodexSources(discoveryFiles);
  const entries = makeTopology(sources);
  const projectedEntries = entries.filter(entry => projectionFiles.has(entry.source.file));
  const rebuild = options.forceRebuild === true || codexProjectionNeedsRebuild(db);
  // Historical replay repairs storage only. Re-emitting every old message and
  // compaction would flood the live monitor/inference pipeline at startup.
  const effectiveCallbacks = rebuild ? NOOP_CALLBACKS : callbacks;

  if (rebuild) resetProjection(db, entries);
  ensureTopology(db, effectiveCallbacks, entries);

  let projectedEvents = 0;
  let insertedEvents = 0;
  for (const entry of projectedEntries) {
    const projection = projectSource(db, effectiveCallbacks, entry, rebuild);
    projectedEvents += projection.projected;
    insertedEvents += projection.inserted;
    if (projection.projected > 0 || rebuild) {
      rebuildLegacyProjection(db, effectiveCallbacks, entry, projection.insertedMessages);
    }
  }
  updateRootAggregates(db, entries);
  if (rebuild && projectedEntries.length === entries.length) markCodexProjectionCurrent(db);

  return {
    filesDiscovered: sources.length,
    filesProjected: projectedEntries.length,
    projectedEvents,
    insertedEvents,
    rebuilt: rebuild,
    rootSessions: new Set(entries.map(entry => entry.rootRunId)).size,
    childSessions: entries.filter(entry => entry.depth > 0).length,
  };
}

/** Full active+archived reconciliation, independent of watcher/poller state. */
export function reconcileCodexHistory(
  db: SingularityDB,
  callbacks: AdapterCallbacks = NOOP_CALLBACKS,
): CodexSyncResult {
  const files = findCodexSessionFiles(true);
  return syncCodexSessionFiles(db, callbacks, {
    discoveryFiles: files,
    projectionFiles: files,
  });
}

/** Active-file poll with full header lineage resolution but no archived tail. */
export function syncActiveCodexSessions(
  db: SingularityDB,
  callbacks: AdapterCallbacks,
): CodexSyncResult {
  const allFiles = findCodexSessionFiles(true);
  if (codexProjectionNeedsRebuild(db)) {
    return syncCodexSessionFiles(db, callbacks, {
      discoveryFiles: allFiles,
      projectionFiles: allFiles,
    });
  }
  return syncCodexSessionFiles(db, callbacks, {
    discoveryFiles: allFiles,
    projectionFiles: findCodexSessionFiles(false),
  });
}

/** Root-only list for the public adapter surface; children stay in lineage. */
export function listCodexUnifiedSessions(files = findCodexSessionFiles(true)): UnifiedSession[] {
  const sources = discoverCodexSources(files);
  const topology = makeTopology(sources);
  const byRoot = new Map<string, UnifiedSession>();
  const ordered = [...topology].sort((a, b) => a.depth - b.depth);
  for (const entry of ordered) {
    if (byRoot.has(entry.rootRunId)) continue;
    byRoot.set(entry.rootRunId, {
      id: entry.rootRunId,
      tool: PROVIDER,
      projectPath: entry.source.metadata.cwd || path.dirname(entry.source.file),
      sessionType: 'chat',
      storageRef: entry.source.file,
      startedAt: entry.source.metadata.timestamp,
      lastActivityAt: entry.source.modifiedAt,
    });
  }
  return [...byRoot.values()].sort((a, b) => (b.lastActivityAt || '').localeCompare(a.lastActivityAt || ''));
}

/** Project history without mutating the DB; useful for CLI/import consumers. */
export function extractCodexHistory(
  files = findCodexSessionFiles(true),
  sessionId?: string,
): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (const source of discoverCodexSources(files)) {
    if (sessionId && source.metadata.runId !== sessionId) continue;
    const contents = fs.readFileSync(source.file);
    const prefix = completedPrefix(contents, source.archived);
    if (prefix.length === 0) continue;
    const projection = projectCodexTranscriptRange(prefix.toString('utf8'), resetCodexProjectorState());
    const syntheticRows: ThreadEventRow[] = projection.events
      .filter(event => event.kind !== 'session')
      .map(event => ({
        id: canonicalThreadEventId(source.metadata.runId, event.sourceOffset, eventType(event)),
        thread_id: codexCanonicalThreadId(source.metadata.runId),
        source_ref: source.file,
        source_offset: event.sourceOffset,
        source_event_id: canonicalSourceEventId(event.sourceEventId),
        event_type: eventType(event),
        role: eventRole(event),
        content_text: eventContent(event),
        structured_payload: eventPayload(event),
        timestamp: eventTimestamp(event, source),
        created_at: eventTimestamp(event, source),
        updated_at: eventTimestamp(event, source),
      }));
    out.push(...legacyMessages(
      source.metadata.runId,
      source.metadata.cwd || path.dirname(source.file),
      buildCodexLegacyTurns(syntheticRows),
    ));
  }
  return out;
}
