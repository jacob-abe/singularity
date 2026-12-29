import type { CommandRun, FileChange, ToolUse } from '@singularity/core';
import {
  classifyFunctionCall,
  parseArgs,
  parseExitCode,
  parseLine,
  normalizeCustomToolCall,
} from './parser';
import { parseCodexSessionMetadata, type CodexRunMetadata } from './metadata';

export interface CodexSourceLine {
  raw: string;
  /** One-based physical line number. */
  sourceLine: number;
  /** Zero-based UTF-8 byte offset in the rollout file. */
  sourceOffset: number;
  /** UTF-8 bytes including the original line terminator, when present. */
  sourceLength: number;
}

interface CodexProjectedBase {
  sourceEventId: string;
  sourceLine: number;
  sourceOffset: number;
  sourceLength: number;
  timestamp?: string;
  runId?: string;
}

export interface CodexProjectedSession extends CodexProjectedBase {
  kind: 'session';
  metadata: CodexRunMetadata;
}

export interface CodexProjectedMessage extends CodexProjectedBase {
  kind: 'message';
  role: 'user' | 'assistant';
  text: string;
  channel: 'conversation' | 'agent';
  phase?: string;
  author?: string;
  recipient?: string;
}

export interface CodexProjectedToolCall extends CodexProjectedBase {
  kind: 'tool_call';
  callId: string;
  name: string;
  custom: boolean;
  tool: ToolUse;
  command?: CommandRun;
  file?: FileChange;
}

export interface CodexProjectedToolOutput extends CodexProjectedBase {
  kind: 'tool_output';
  callId: string;
  name?: string;
  custom: boolean;
  /** Bounded, persistence-safe preview. Full tool output is never held in state. */
  outputPreview: string;
  outputLength: number;
  truncated: boolean;
  exitCode?: number;
  callSourceEventId?: string;
}

export interface CodexProjectedCompaction extends CodexProjectedBase {
  kind: 'context_compaction';
  ordinal: number;
  representation: 'compacted' | 'context_compacted';
}

export interface CodexProjectedLifecycle extends CodexProjectedBase {
  kind: 'lifecycle';
  status: 'started' | 'complete';
  turnId?: string;
  startedAt?: number;
  modelContextWindow?: number;
  collaborationMode?: string;
}

export type CodexProjectedEvent =
  | CodexProjectedSession
  | CodexProjectedMessage
  | CodexProjectedToolCall
  | CodexProjectedToolOutput
  | CodexProjectedCompaction
  | CodexProjectedLifecycle;

export interface CodexPendingToolCallState {
  callId: string;
  name: string;
  custom: boolean;
  sourceEventId: string;
}

export interface CodexPendingCompactionState {
  sourceEventId: string;
  sourceLine: number;
  timestamp?: string;
}

/** Entirely JSON-serializable and safe to persist between line-range reads. */
export interface CodexProjectorState {
  version: 1;
  nextSourceLine: number;
  nextSourceOffset: number;
  metadata?: CodexRunMetadata;
  /**
   * Codex multi-agent v2 child rollouts begin with a replay of the parent's
   * visible event stream. The first inter-agent envelope is the source-native
   * boundary after that inherited prefix; only events after it belong to the
   * physical child. This marker is safe to persist and contains no transcript
   * content.
   */
  childReplayPrefix?: 'suppressing' | 'complete';
  pendingCalls: Record<string, CodexPendingToolCallState>;
  pendingCompaction?: CodexPendingCompactionState;
  compactionCount: number;
}

export interface CodexProjectionResult {
  events: CodexProjectedEvent[];
  state: CodexProjectorState;
}

export function createCodexProjectorState(
  nextSourceLine = 1,
  nextSourceOffset = 0,
): CodexProjectorState {
  return {
    version: 1,
    nextSourceLine,
    nextSourceOffset,
    pendingCalls: {},
    compactionCount: 0,
  };
}

/**
 * Split text into source-addressed lines without losing CRLF/LF byte lengths.
 * A range must start and end on line boundaries; projector state carries the
 * next line and byte offset across process restarts.
 */
export function scanCodexSourceLines(
  text: string,
  startSourceLine = 1,
  startSourceOffset = 0,
): CodexSourceLine[] {
  const lines: CodexSourceLine[] = [];
  let charOffset = 0;
  let byteOffset = startSourceOffset;
  let sourceLine = startSourceLine;

  while (charOffset < text.length) {
    let end = charOffset;
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end++;
    let terminatorEnd = end;
    if (terminatorEnd < text.length) {
      if (text[terminatorEnd] === '\r' && text[terminatorEnd + 1] === '\n') terminatorEnd += 2;
      else terminatorEnd += 1;
    }
    const raw = text.slice(charOffset, end);
    const sourceLength = Buffer.byteLength(text.slice(charOffset, terminatorEnd), 'utf8');
    lines.push({ raw, sourceLine, sourceOffset: byteOffset, sourceLength });
    sourceLine++;
    byteOffset += sourceLength;
    charOffset = terminatorEnd;
  }
  return lines;
}

function cloneState(previous?: CodexProjectorState): CodexProjectorState {
  if (!previous) return createCodexProjectorState();
  return {
    ...previous,
    metadata: previous.metadata ? { ...previous.metadata } : undefined,
    pendingCalls: { ...previous.pendingCalls },
    pendingCompaction: previous.pendingCompaction
      ? { ...previous.pendingCompaction }
      : undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(contentText).filter(Boolean).join('');
  }
  const record = asRecord(value);
  if (!record) return '';
  const direct = stringValue(record.text)
    || stringValue(record.output_text)
    || stringValue(record.input_text);
  if (direct !== undefined) return direct;
  if ('content' in record) return contentText(record.content);
  return '';
}

function outputText(value: unknown): string {
  const text = contentText(value);
  if (text) return text;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const TOOL_OUTPUT_PREVIEW_CHARS = 2_000;

function timestampDistanceMs(a?: string, b?: string): number | undefined {
  if (!a || !b) return undefined;
  const left = Date.parse(a);
  const right = Date.parse(b);
  return Number.isFinite(left) && Number.isFinite(right) ? Math.abs(left - right) : undefined;
}

function nativeId(payload: Record<string, unknown>): string | undefined {
  return stringValue(payload.id)
    || stringValue(payload.client_id)
    || stringValue(payload.call_id);
}

function baseEvent(
  kind: string,
  source: CodexSourceLine,
  timestamp: string | undefined,
  state: CodexProjectorState,
  native?: string,
): CodexProjectedBase {
  const runId = state.metadata?.runId;
  const identity = native || String(source.sourceLine);
  return {
    sourceEventId: `${runId || 'codex'}:${kind}:${identity}:${source.sourceOffset}`,
    sourceLine: source.sourceLine,
    sourceOffset: source.sourceOffset,
    sourceLength: source.sourceLength,
    timestamp,
    runId,
  };
}

function projectLine(
  source: CodexSourceLine,
  state: CodexProjectorState,
): CodexProjectedEvent[] {
  const line = parseLine(source.raw);
  if (!line) return [];
  const payload = line.payload || {};
  const timestamp = line.timestamp || stringValue(payload.timestamp);

  if (line.type === 'session_meta') {
    // The first header is authoritative. Forked rollouts can contain inherited
    // session_meta records later in the file; accepting one would relabel the
    // child as its parent midway through incremental projection.
    if (state.metadata) return [];
    const metadata = parseCodexSessionMetadata(payload);
    if (!metadata) return [];
    state.metadata = metadata;
    // Current Codex Desktop multi-agent v2 rollouts replay the root's
    // event_msg/compaction history before the first child task envelope. Those
    // records are context supplied *to* the child, not work performed *by* it.
    // Older/other child formats are left untouched unless they explicitly
    // identify this protocol, so genuine child messages are never guessed away.
    if (metadata.subagent && metadata.multiAgentVersion === 'v2') {
      state.childReplayPrefix = 'suppressing';
    }
    return [{
      ...baseEvent('session', source, timestamp || metadata.timestamp, state, metadata.runId),
      kind: 'session',
      metadata,
    }];
  }

  if (state.childReplayPrefix === 'suppressing') {
    if (line.type === 'inter_agent_communication_metadata') {
      // The envelope itself carries routing metadata rather than user-visible
      // evidence. Resume after it with a clean child-local context/tool state.
      state.childReplayPrefix = 'complete';
      state.pendingCalls = {};
      state.pendingCompaction = undefined;
      state.compactionCount = 0;
    }
    return [];
  }

  if (line.type === 'compacted') {
    state.compactionCount++;
    const event: CodexProjectedCompaction = {
      ...baseEvent('context_compaction', source, timestamp, state),
      kind: 'context_compaction',
      ordinal: state.compactionCount,
      representation: 'compacted',
    };
    state.pendingCompaction = {
      sourceEventId: event.sourceEventId,
      sourceLine: source.sourceLine,
      timestamp,
    };
    return [event];
  }

  if (line.type === 'event_msg') {
    const payloadType = String(payload.type || payload.kind || '');
    if (payloadType === 'context_compacted') {
      const pending = state.pendingCompaction;
      const distance = timestampDistanceMs(pending?.timestamp, timestamp);
      const paired = pending
        && source.sourceLine - pending.sourceLine <= 8
        && (distance === undefined || distance <= 5_000);
      state.pendingCompaction = undefined;
      if (paired) return [];
      state.compactionCount++;
      return [{
        ...baseEvent('context_compaction', source, timestamp, state, nativeId(payload)),
        kind: 'context_compaction',
        ordinal: state.compactionCount,
        representation: 'context_compacted',
      }];
    }

    if (payloadType === 'user_message' || payloadType === 'agent_message') {
      const text = stringValue(payload.message) || stringValue(payload.text);
      if (!text?.trim()) return [];
      return [{
        ...baseEvent('message', source, timestamp, state, nativeId(payload)),
        kind: 'message',
        role: payloadType === 'user_message' ? 'user' : 'assistant',
        text,
        channel: 'conversation',
        phase: stringValue(payload.phase),
      }];
    }

    if (payloadType === 'task_started' || payloadType === 'task_complete') {
      return [{
        ...baseEvent('lifecycle', source, timestamp, state, stringValue(payload.turn_id)),
        kind: 'lifecycle',
        status: payloadType === 'task_started' ? 'started' : 'complete',
        turnId: stringValue(payload.turn_id),
        startedAt: typeof payload.started_at === 'number' ? payload.started_at : undefined,
        modelContextWindow: typeof payload.model_context_window === 'number'
          ? payload.model_context_window
          : undefined,
        collaborationMode: stringValue(payload.collaboration_mode_kind),
      }];
    }

    // task_complete.last_agent_message is deliberately not a message source. It
    // duplicates the incremental agent_message stream and used to create one huge
    // synthetic turn. Reasoning/status/token events are intentionally ignored.
    return [];
  }

  if (line.type !== 'response_item') return [];
  const wrapped = asRecord(payload.item);
  const item = wrapped || payload;
  const itemType = String(item.type || '');

  if (itemType === 'function_call' || itemType === 'custom_tool_call') {
    const callId = stringValue(item.call_id) || stringValue(item.id);
    if (!callId) return [];
    const outerName = stringValue(item.name) || itemType;
    const unwrapped = itemType === 'custom_tool_call'
      ? normalizeCustomToolCall(outerName, item.input)
      : null;
    const name = unwrapped?.name || outerName;
    const args = unwrapped?.args
      || parseArgs(itemType === 'custom_tool_call' ? item.input : item.arguments);
    const classified = classifyFunctionCall(name, callId, args);
    const event: CodexProjectedToolCall = {
      ...baseEvent('tool_call', source, timestamp, state, stringValue(item.id) || callId),
      kind: 'tool_call',
      callId,
      name,
      custom: itemType === 'custom_tool_call',
      tool: classified.tool,
      command: classified.command,
      file: classified.file,
    };
    state.pendingCalls[callId] = {
      callId,
      name,
      custom: event.custom,
      sourceEventId: event.sourceEventId,
    };
    return [event];
  }

  if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
    const callId = stringValue(item.call_id) || stringValue(item.id);
    if (!callId) return [];
    const pending = state.pendingCalls[callId];
    const output = outputText(item.output);
    const outputPreview = output.slice(0, TOOL_OUTPUT_PREVIEW_CHARS);
    const explicitExit = typeof item.exit_code === 'number' ? item.exit_code : undefined;
    const event: CodexProjectedToolOutput = {
      ...baseEvent('tool_output', source, timestamp, state, callId),
      kind: 'tool_output',
      callId,
      name: pending?.name,
      custom: itemType === 'custom_tool_call_output' || pending?.custom === true,
      outputPreview,
      outputLength: output.length,
      truncated: output.length > outputPreview.length,
      exitCode: explicitExit ?? parseExitCode(output),
      callSourceEventId: pending?.sourceEventId,
    };
    delete state.pendingCalls[callId];
    return [event];
  }

  // response_item.message and response_item.agent_message mirror the canonical
  // event_msg message stream and are ignored across every range/restart. Reasoning
  // is never emitted or persisted in projector state.
  return [];
}

/** Project a caller-supplied, source-addressed line range using prior state. */
export function projectCodexLineRange(
  lines: readonly CodexSourceLine[],
  previousState?: CodexProjectorState,
): CodexProjectionResult {
  const state = cloneState(previousState);
  const events: CodexProjectedEvent[] = [];
  for (const source of lines) {
    events.push(...projectLine(source, state));
    state.nextSourceLine = source.sourceLine + 1;
    state.nextSourceOffset = source.sourceOffset + source.sourceLength;
  }
  return { events, state };
}

/** Full-file convenience API; equivalent to one incremental range from line 1. */
export function projectCodexTranscript(text: string): CodexProjectionResult {
  return projectCodexLineRange(scanCodexSourceLines(text));
}

/**
 * Text-range convenience API for restart-safe readers. `text` must contain
 * complete physical lines beginning at state.nextSourceOffset.
 */
export function projectCodexTranscriptRange(
  text: string,
  previousState: CodexProjectorState,
): CodexProjectionResult {
  return projectCodexLineRange(
    scanCodexSourceLines(text, previousState.nextSourceLine, previousState.nextSourceOffset),
    previousState,
  );
}
