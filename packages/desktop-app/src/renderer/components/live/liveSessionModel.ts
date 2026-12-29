import type {
  CanonicalRunGraph,
  CanonicalThreadEvent,
  SessionSummary,
} from '../../../shared/types';
import type {
  LiveActivityLane,
  LiveAgentNode,
  LiveAgentState,
  LiveAttentionItem,
  LiveCockpitData,
  LiveEvidenceReference,
  LiveMeaningfulEvent,
  LivePlanStep,
  LiveVerification,
} from './LiveSessionCockpit';

export interface LiveAlertRecord {
  id: string;
  turn_number: number;
  classification: string;
  confidence: number;
  reason: string;
  severity: string;
  detector_id?: string;
  source?: string;
  label?: string;
  evidence?: string;
  evidence_turns?: string;
  suggested_action?: string;
  dismissed: number;
  timestamp: string;
}

export interface LiveTaskActionRecord {
  task_id: string;
  action: 'create' | 'update' | 'complete';
  subject?: string;
  status?: string;
  blocked_by?: string;
  turn_index: number;
  timestamp: string;
}

export interface LivePlanRecord {
  id?: number;
  plan_text: string;
  plan_visual_json?: string;
  plan_version: number;
  extracted_at_turn?: number;
  is_active: number;
  created_at: string;
}

export interface LiveLegacyTurnRecord {
  id?: number;
  turn_index: number;
  role: 'user' | 'assistant';
  content_text?: string;
  commands_run?: string;
  files_changed?: string;
  timestamp: string;
}

export interface LiveCockpitModelInput {
  session: SessionSummary;
  graph: CanonicalRunGraph | null;
  eventsByThread: Readonly<Record<string, readonly CanonicalThreadEvent[]>>;
  hasOlderByThread?: Readonly<Record<string, boolean>>;
  alerts: readonly LiveAlertRecord[];
  taskActions: readonly LiveTaskActionRecord[];
  plans: readonly LivePlanRecord[];
  legacyTurns: readonly LiveLegacyTurnRecord[];
  now?: Date;
}

interface ParsedToolCall {
  callId?: string;
  name?: string;
  command?: string;
  filePath?: string;
  fileAction?: string;
  plan?: {
    explanation?: string;
    steps: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
  };
}

interface ParsedToolOutput {
  callId?: string;
  exitCode?: number;
}

interface EventWithSortKey {
  event: LiveMeaningfulEvent;
  timestamp: string;
  actorId: string;
}

const MAX_COPY = 180;
const MAX_COMMAND = 96;
const MAX_LANE_EVENTS = 18;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function parseJsonRecord(value?: string): Record<string, unknown> {
  if (!value) return {};
  try {
    return asRecord(JSON.parse(value)) || {};
  } catch {
    return {};
  }
}

function parseJsonArray(value?: string): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeCopy(value: string | undefined, limit = MAX_COPY): string {
  if (!value) return '';
  const clean = value
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > limit ? `${clean.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : clean;
}

function redactCommand(value: string): string {
  return value
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH)[A-Z0-9_]*)=(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s]+)/gi,
      '$1=<redacted>',
    )
    .replace(
      /(\s--?(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|credential|authorization)(?:=|\s+))(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s]+)/gi,
      '$1<redacted>',
    )
    .replace(/(\bBearer\s+)[^\s'";]+/gi, '$1<redacted>')
    .replace(/([?&](?:token|secret|password|passwd|api[-_]?key|credential)=)[^&\s'";]+/gi, '$1<redacted>')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1<redacted>@');
}

function safeCommand(value: string | undefined): string {
  return safeCopy(value ? redactCommand(value) : value, MAX_COMMAND);
}

function displayGoal(direction: string | undefined, title: string): string | undefined {
  if (!direction) return undefined;
  let value = direction.trim();
  const normalizedTitle = title.trim().replace(/[.!?]+$/, '');
  if (normalizedTitle && value.toLowerCase().startsWith(normalizedTitle.toLowerCase())) {
    const remainder = value.slice(normalizedTitle.length).replace(/^[.!?:;\s-]+/, '').trim();
    if (remainder) value = remainder;
  }
  return safeCopy(value, 320) || undefined;
}

function basename(value: string): string {
  const normalized = value.replace(/\\/g, '/');
  return normalized.split('/').filter(Boolean).at(-1) || value;
}

function formatElapsed(start: string, now: Date): string | undefined {
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return undefined;
  const minutes = Math.max(0, Math.floor((now.getTime() - startMs) / 60_000));
  if (minutes < 1) return '<1m elapsed';
  if (minutes < 60) return `${minutes}m elapsed`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return `${hours}h${remainder ? ` ${remainder}m` : ''} elapsed`;
}

function observedAt(timestamp: string, now: Date): string {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return 'Observed';
  const minutes = Math.max(0, Math.floor((now.getTime() - time) / 60_000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(time).toLocaleDateString();
}

function sourceLabel(source: SessionSummary['ide_source']): string {
  switch (source) {
    case 'codex': return 'Codex';
    case 'opencode': return 'OpenCode';
    case 'claude-code': return 'Claude Code';
    case 'claude-code-desktop': return 'Claude Desktop';
    case 'cursor': return 'Cursor';
    case 'vscode-copilot': return 'VS Code';
    default: return 'Coding agent';
  }
}

function agentStateFromStatus(status: string | undefined): LiveAgentState {
  switch (status) {
    case 'active':
    case 'running': return 'working';
    case 'idle': return 'idle';
    case 'failed': return 'blocked';
    case 'completed': return 'complete';
    case 'cancelled':
    case 'abandoned': return 'idle';
    default: return 'idle';
  }
}

function parseToolCall(event: CanonicalThreadEvent): ParsedToolCall {
  const payload = parseJsonRecord(event.structured_payload);
  const command = asRecord(payload.command);
  const file = asRecord(payload.file);
  const plan = asRecord(payload.plan);
  const planSteps = Array.isArray(plan?.steps) ? plan.steps.flatMap(value => {
    const item = asRecord(value);
    const step = typeof item?.step === 'string' ? item.step : undefined;
    const status = item?.status;
    if (!step || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return [];
    return [{ step, status }];
  }) : [];
  return {
    callId: typeof payload.callId === 'string' ? payload.callId : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    command: typeof command?.command === 'string' ? command.command : undefined,
    filePath: typeof file?.file_path === 'string' ? file.file_path : undefined,
    fileAction: typeof file?.action === 'string' ? file.action : undefined,
    plan: plan && planSteps.length ? {
      explanation: typeof plan.explanation === 'string' ? plan.explanation : undefined,
      steps: planSteps,
    } : undefined,
  };
}

function parseToolOutput(event: CanonicalThreadEvent): ParsedToolOutput {
  const payload = parseJsonRecord(event.structured_payload);
  return {
    callId: typeof payload.callId === 'string' ? payload.callId : undefined,
    exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : undefined,
  };
}

function isVerificationCommand(command: string): boolean {
  // Classify the executable in each shell segment, not arbitrary arguments.
  // Otherwise searches such as `rg ... packages/foo/tests` become fake tests.
  return command.split(/&&|\|\||;|\n/).some((rawSegment) => {
    const segment = rawSegment
      .trim()
      .replace(/^(?:env\s+)?(?:[A-Z_][A-Z0-9_]*=[^\s]+\s+)*/i, '');
    return /^(?:\.\/)?(?:pytest|jest|vitest|mocha|xcodebuild|tsc)(?:\s|$)/i.test(segment)
      || /^(?:cargo|go|swift)\s+test(?:\s|$)/i.test(segment)
      || /^git\s+diff\s+--check(?:\s|$)/i.test(segment)
      || /^(?:pnpm|npm|yarn|bun)(?:(?:\s+(?:-r|-w|--recursive))|(?:\s+--filter\s+\S+))*\s+(?:run\s+)?(?:test|lint|build|typecheck|check)(?::[^\s]+)?(?:\s|$)/i.test(segment)
      || /^(?:pnpm|npm|yarn|bun)\s+(?:exec\s+)?(?:pytest|jest|vitest|mocha|tsc)(?:\s|$)/i.test(segment);
  });
}

function isMeaningfulCommand(command: string): boolean {
  return isVerificationCommand(command)
    || /\bgit\s+(commit|push|merge|rebase|cherry-pick|tag|add|restore|switch|checkout)\b/i.test(command)
    || /\b(pnpm|npm|yarn|bun)\s+(install|add|remove)\b/i.test(command)
    || /(^|\s)(rm|mv|cp|mkdir|chmod)\s/i.test(command);
}

function eventEvidence(event: CanonicalThreadEvent, kind: LiveEvidenceReference['kind'], label: string): LiveEvidenceReference[] {
  return [{ id: event.id, kind, label }];
}

function condenseLaneEvents(events: EventWithSortKey[]): EventWithSortKey[] {
  const result: EventWithSortKey[] = [];
  let pendingChanges: EventWithSortKey[] = [];
  const flushChanges = () => {
    if (pendingChanges.length === 0) return;
    const latest = pendingChanges.at(-1)!;
    const files = [...new Set(pendingChanges.flatMap((item) => item.event.evidence?.map((evidence) => evidence.label) ?? []))];
    result.push({
      ...latest,
      event: {
        id: `change-group:${pendingChanges[0].event.id}:${latest.event.id}`,
        kind: 'change',
        title: `Changed ${files.length} file${files.length === 1 ? '' : 's'}`,
        summary: files.slice(0, 4).map(basename).join(' · ') + (files.length > 4 ? ` · +${files.length - 4} more` : ''),
        timestampLabel: latest.event.timestampLabel,
        source: latest.event.source,
        evidence: pendingChanges.flatMap((item) => item.event.evidence ?? []).slice(0, 5),
      },
    });
    pendingChanges = [];
  };

  const lastAgentUpdate = events.findLastIndex((item) => item.event.kind === 'milestone' && item.event.title === 'Agent update');
  for (const [index, item] of events.entries()) {
    if (item.event.kind === 'change') {
      pendingChanges.push(item);
      continue;
    }
    flushChanges();
    if (item.event.kind === 'milestone' && item.event.title === 'Agent update' && index !== lastAgentUpdate) continue;
    if (item.event.kind === 'verification' && item.event.title === 'Check started') {
      const command = item.event.summary ?? '';
      const hasResult = events.slice(index + 1).some((later) => (
        later.event.kind === 'verification'
        && later.event.title !== 'Check started'
        && Boolean(command)
        && (later.event.summary ?? '').startsWith(command)
      ));
      if (hasResult) continue;
    }
    result.push(item);
  }
  flushChanges();
  const directions = result.filter((item) => item.event.kind === 'direction');
  const keepDirections = new Set(directions.slice(-4).map((item) => item.event.id));
  return result
    .filter((item) => item.event.kind !== 'direction' || keepDirections.has(item.event.id))
    .slice(-MAX_LANE_EVENTS);
}

function contextNumber(
  event: CanonicalThreadEvent,
  graph: CanonicalRunGraph,
): number | undefined {
  if (!event.context_segment_id) return undefined;
  const segment = graph.context_segments.find((item) => item.id === event.context_segment_id);
  return segment ? segment.ordinal + 1 : undefined;
}

function canonicalEventsForLane(
  threadId: string,
  actorId: string,
  rows: readonly CanonicalThreadEvent[],
  graph: CanonicalRunGraph,
  now: Date,
): EventWithSortKey[] {
  const ordered = [...rows].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.source_offset - b.source_offset);
  const calls = new Map<string, { event: CanonicalThreadEvent; parsed: ParsedToolCall }>();
  let messageOrdinal = 0;
  const meaningful: EventWithSortKey[] = [];

  for (const row of ordered) {
    const contextSegment = contextNumber(row, graph);
    const timestampLabel = observedAt(row.timestamp, now);
    if (row.event_type === 'message' && (row.role === 'user' || row.role === 'assistant')) {
      const summary = safeCopy(row.content_text);
      if (!summary) continue;
      messageOrdinal++;
      const event: LiveMeaningfulEvent = {
        id: row.id,
        kind: row.role === 'user' ? 'direction' : 'milestone',
        title: row.role === 'user' ? 'Direction received' : 'Agent update',
        summary,
        timestampLabel,
        source: { turn: messageOrdinal, contextSegment },
        evidence: eventEvidence(row, 'turn', `Message ${messageOrdinal}`),
      };
      meaningful.push({ event, timestamp: row.timestamp, actorId });
      continue;
    }

    if (row.event_type === 'context_compaction') {
      const payload = parseJsonRecord(row.structured_payload);
      const ordinal = typeof payload.ordinal === 'number' ? payload.ordinal : Math.max(1, (contextSegment || 2) - 1);
      meaningful.push({
        timestamp: row.timestamp,
        actorId,
        event: {
          id: row.id,
          kind: 'compaction',
          title: 'Context compacted',
          timestampLabel,
          source: { contextSegment },
          evidence: eventEvidence(row, 'event', `Context boundary ${ordinal}`),
          continuity: {
            fromContextLabel: `Context ${Math.max(1, ordinal)}`,
            toContextLabel: `Context ${Math.max(1, ordinal + 1)}`,
            summary: 'The same run and agent lineage continued across this boundary.',
          },
        },
      });
      continue;
    }

    if (row.event_type === 'tool_call') {
      const parsed = parseToolCall(row);
      if (parsed.callId) calls.set(parsed.callId, { event: row, parsed });
      if (parsed.filePath) {
        meaningful.push({
          timestamp: row.timestamp,
          actorId,
          event: {
            id: row.id,
            kind: 'change',
            title: `${parsed.fileAction === 'create' ? 'Creating' : 'Changing'} ${basename(parsed.filePath)}`,
            summary: safeCopy(parsed.filePath),
            timestampLabel,
            source: { contextSegment },
            evidence: eventEvidence(row, 'file', parsed.filePath),
          },
        });
      } else if (parsed.command && isMeaningfulCommand(parsed.command)) {
        meaningful.push({
          timestamp: row.timestamp,
          actorId,
          event: {
            id: row.id,
            kind: isVerificationCommand(parsed.command) ? 'verification' : 'milestone',
            title: isVerificationCommand(parsed.command) ? 'Check started' : 'Command started',
            summary: safeCommand(parsed.command),
            timestampLabel,
            source: { contextSegment },
            evidence: eventEvidence(row, 'command', safeCommand(parsed.command)),
          },
        });
      }
      continue;
    }

    if (row.event_type === 'tool_output') {
      const output = parseToolOutput(row);
      const call = output.callId ? calls.get(output.callId) : undefined;
      if (!call?.parsed.command || !isMeaningfulCommand(call.parsed.command)) continue;
      const verification = isVerificationCommand(call.parsed.command);
      if (output.exitCode == null && !verification) continue;
      meaningful.push({
        timestamp: row.timestamp,
        actorId,
        event: {
          id: row.id,
          kind: verification ? 'verification' : 'milestone',
          title: output.exitCode === 0
            ? (verification ? 'Check passed' : 'Command completed')
            : output.exitCode == null
              ? 'Check completed'
              : (verification ? 'Check failed' : 'Command failed'),
          summary: `${safeCommand(call.parsed.command)}${output.exitCode == null ? ' · exit status unavailable' : ` · exit ${output.exitCode}`}`,
          timestampLabel,
          source: { contextSegment },
          evidence: eventEvidence(call.event, verification ? 'test' : 'command', safeCommand(call.parsed.command)),
        },
      });
      continue;
    }

    if (row.event_type === 'lifecycle') {
      const payload = parseJsonRecord(row.structured_payload);
      if (payload.status !== 'complete') continue;
      meaningful.push({
        timestamp: row.timestamp,
        actorId,
        event: {
          id: row.id,
          kind: 'milestone',
          title: 'Agent marked work complete',
          summary: 'Completion was reported; verification remains separate.',
          timestampLabel,
          source: { contextSegment },
          evidence: eventEvidence(row, 'event', 'Completion event'),
        },
      });
    }
  }
  return condenseLaneEvents(meaningful);
}

function latestLaneTask(events: readonly LiveMeaningfulEvent[]): string | undefined {
  const latest = events.at(-1);
  if (!latest) return undefined;
  if (latest.kind === 'compaction') return `Continued in ${latest.continuity.toContextLabel}`;
  return safeCopy(latest.title, 72);
}

function agentDisplayName(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const leaf = value.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || value;
  return leaf.replace(/[_-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function buildCanonicalLanes(
  input: LiveCockpitModelInput,
  now: Date,
): { agents: LiveAgentNode[]; lanes: LiveActivityLane[]; allEvents: EventWithSortKey[] } {
  const graph = input.graph;
  if (!graph) return { agents: [], lanes: [], allEvents: [] };
  const rootThread = graph.threads.find((thread) => thread.relation === 'root')
    || graph.threads.find((thread) => thread.depth === 0)
    || graph.threads[0];
  if (!rootThread) return { agents: [], lanes: [], allEvents: [] };

  const primaryId = `primary:${rootThread.id}`;
  const executionByThread = new Map(graph.agent_executions.map((execution) => [execution.thread_id, execution]));
  const actorByThread = new Map<string, string>([[rootThread.id, primaryId]]);
  for (const thread of graph.threads) {
    if (thread.id === rootThread.id) continue;
    actorByThread.set(thread.id, executionByThread.get(thread.id)?.id || `agent:${thread.id}`);
  }

  const agents: LiveAgentNode[] = [{
    id: primaryId,
    name: 'Primary agent',
    role: 'primary',
    state: agentStateFromStatus(input.session.status),
    contextLabel: `${graph.context_segments.filter((segment) => segment.thread_id === rootThread.id).length || 1} context${graph.context_segments.filter((segment) => segment.thread_id === rootThread.id).length === 1 ? '' : 's'}`,
  }];
  const lanes: LiveActivityLane[] = [];
  const allEvents: EventWithSortKey[] = [];

  for (const [index, thread] of [...graph.threads].sort((a, b) => a.depth - b.depth || (a.started_at || '').localeCompare(b.started_at || '')).entries()) {
    const execution = executionByThread.get(thread.id);
    const actorId = actorByThread.get(thread.id) || primaryId;
    const eventRows = input.eventsByThread[thread.id] || [];
    const laneEvents = canonicalEventsForLane(thread.id, actorId, eventRows, graph, now);
    allEvents.push(...laneEvents);
    const events = laneEvents.map((item) => item.event);
    const isRoot = thread.id === rootThread.id;
    const label = isRoot
      ? 'Primary'
      : agentDisplayName(execution?.name || thread.agent_name || execution?.agent_path || thread.agent_path, `Agent ${index}`);
    const state = isRoot
      ? agentStateFromStatus(input.session.status)
      : agentStateFromStatus(execution?.status || thread.status);
    if (!isRoot) {
      agents.push({
        id: actorId,
        parentId: execution?.parent_execution_id
          || (thread.parent_thread_id ? actorByThread.get(thread.parent_thread_id) : undefined)
          || primaryId,
        name: label,
        role: 'subagent',
        state,
        currentTask: safeCopy(execution?.role || thread.agent_role, 72) || latestLaneTask(events),
        contextLabel: `Depth ${Math.max(1, thread.depth)}`,
      });
    } else {
      agents[0] = { ...agents[0], currentTask: latestLaneTask(events) };
    }
    lanes.push({
      id: thread.id,
      agentId: actorId,
      label,
      roleLabel: isRoot ? 'Primary conversation' : `Agent branch · depth ${Math.max(1, thread.depth)}`,
      state,
      currentTask: latestLaneTask(events),
      events,
      hasOlderEvents: input.hasOlderByThread?.[thread.id] === true,
    });
  }
  return { agents, lanes, allEvents };
}

function parseLegacyCommand(value: unknown): { command?: string; exitCode?: number } {
  const record = asRecord(value);
  return {
    command: typeof record?.command === 'string' ? record.command : undefined,
    exitCode: typeof record?.exit_code === 'number' ? record.exit_code : undefined,
  };
}

function parseLegacyFile(value: unknown): { path?: string; action?: string } {
  if (typeof value === 'string') return { path: value };
  const record = asRecord(value);
  return {
    path: typeof record?.file_path === 'string' ? record.file_path : undefined,
    action: typeof record?.action === 'string' ? record.action : undefined,
  };
}

function buildLegacyLane(input: LiveCockpitModelInput, now: Date): {
  agents: LiveAgentNode[];
  lanes: LiveActivityLane[];
  allEvents: EventWithSortKey[];
} {
  const agentId = `primary:${input.session.id}`;
  const events: EventWithSortKey[] = [];
  for (const turn of input.legacyTurns) {
    const timestampLabel = observedAt(turn.timestamp, now);
    const summary = safeCopy(turn.content_text);
    if (summary) {
      events.push({
        timestamp: turn.timestamp,
        actorId: agentId,
        event: {
          id: `turn:${turn.id || turn.turn_index}`,
          kind: turn.role === 'user' ? 'direction' : 'milestone',
          title: turn.role === 'user' ? 'Direction received' : 'Agent update',
          summary,
          timestampLabel,
          source: { turn: turn.turn_index },
          evidence: [{ id: `turn:${turn.turn_index}`, kind: 'turn', label: `Turn ${turn.turn_index}` }],
        },
      });
    }
    for (const [fileIndex, value] of parseJsonArray(turn.files_changed).entries()) {
      const file = parseLegacyFile(value);
      if (!file.path) continue;
      events.push({
        timestamp: turn.timestamp,
        actorId: agentId,
        event: {
          id: `turn:${turn.turn_index}:file:${fileIndex}`,
          kind: 'change',
          title: `${file.action === 'create' ? 'Creating' : 'Changing'} ${basename(file.path)}`,
          summary: safeCopy(file.path),
          timestampLabel,
          source: { turn: turn.turn_index },
          evidence: [{ id: `turn:${turn.turn_index}:file:${fileIndex}`, kind: 'file', label: file.path }],
        },
      });
    }
    for (const [commandIndex, value] of parseJsonArray(turn.commands_run).entries()) {
      const command = parseLegacyCommand(value);
      if (!command.command || !isMeaningfulCommand(command.command)) continue;
      const verification = isVerificationCommand(command.command);
      events.push({
        timestamp: turn.timestamp,
        actorId: agentId,
        event: {
          id: `turn:${turn.turn_index}:command:${commandIndex}`,
          kind: verification ? 'verification' : 'milestone',
          title: command.exitCode === 0
            ? (verification ? 'Check passed' : 'Command completed')
            : command.exitCode == null
              ? (verification ? 'Check observed' : 'Command observed')
              : (verification ? 'Check failed' : 'Command failed'),
          summary: `${safeCommand(command.command)}${command.exitCode == null ? '' : ` · exit ${command.exitCode}`}`,
          timestampLabel,
          source: { turn: turn.turn_index },
          evidence: [{ id: `turn:${turn.turn_index}:command:${commandIndex}`, kind: verification ? 'test' : 'command', label: safeCommand(command.command) }],
        },
      });
    }
  }
  const sliced = condenseLaneEvents(events);
  const liveEvents = sliced.map((item) => item.event);
  const state = agentStateFromStatus(input.session.status);
  return {
    agents: [{ id: agentId, name: 'Primary agent', role: 'primary', state, currentTask: latestLaneTask(liveEvents) }],
    lanes: [{
      id: `legacy:${input.session.id}`,
      agentId,
      label: 'Primary',
      roleLabel: 'Primary conversation',
      state,
      currentTask: latestLaneTask(liveEvents),
      events: liveEvents,
      hasOlderEvents: false,
    }],
    allEvents: sliced,
  };
}

function mergeTaskActions(actions: readonly LiveTaskActionRecord[]): LivePlanStep[] {
  const merged = new Map<string, { first: LiveTaskActionRecord; latest: LiveTaskActionRecord; subject: string }>();
  for (const action of [...actions].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.turn_index - b.turn_index)) {
    const existing = merged.get(action.task_id);
    if (!existing) {
      merged.set(action.task_id, { first: action, latest: action, subject: action.subject || action.task_id });
    } else {
      existing.latest = action;
      if (action.subject) existing.subject = action.subject;
    }
  }
  return [...merged.entries()].map(([id, task]) => {
    const status = task.latest.action === 'complete' ? 'complete' : task.latest.status || 'pending';
    const state: LivePlanStep['state'] = status === 'completed' || status === 'complete' || status === 'done'
      ? 'complete'
      : status === 'in_progress' || status === 'active'
        ? 'active'
        : status === 'blocked'
          ? 'blocked'
          : status === 'skipped'
            ? 'skipped'
            : 'pending';
    const blockedBy = parseJsonArray(task.latest.blocked_by).filter((value): value is string => typeof value === 'string');
    return {
      id: `task:${id}`,
      label: safeCopy(task.subject, 100),
      state,
      detail: blockedBy.length ? `Blocked by ${blockedBy.join(', ')}` : undefined,
      evidence: [{ id: `turn:${task.latest.turn_index}`, kind: 'plan', label: `Turn ${task.latest.turn_index}` }],
    };
  });
}

function parsePlanSteps(plan: LivePlanRecord): LivePlanStep[] {
  if (plan.plan_visual_json) {
    try {
      const parsed = asRecord(JSON.parse(plan.plan_visual_json));
      const steps = Array.isArray(parsed?.steps) ? parsed.steps : [];
      const visual = steps.flatMap((value, index): LivePlanStep[] => {
        const step = asRecord(value);
        const label = typeof step?.label === 'string'
          ? step.label
          : typeof step?.title === 'string'
            ? step.title
            : typeof step?.name === 'string'
              ? step.name
              : undefined;
        if (!label) return [];
        const rawStatus = typeof step?.status === 'string' ? step.status : '';
        const state: LivePlanStep['state'] = /complete|done/i.test(rawStatus)
          ? 'complete'
          : /progress|active|current/i.test(rawStatus)
            ? 'active'
            : /block/i.test(rawStatus)
              ? 'blocked'
              : /skip/i.test(rawStatus)
                ? 'skipped'
                : 'pending';
        return [{
          id: `plan:${plan.id || plan.plan_version}:${index}`,
          label: safeCopy(label, 100),
          state,
          evidence: [{ id: `plan:${plan.id || plan.plan_version}`, kind: 'plan', label: `Plan v${plan.plan_version}` }],
        }];
      });
      if (visual.length) return visual.slice(0, 10);
    } catch {
      // Fall back to the human-readable plan below.
    }
  }
  const lines = plan.plan_text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^([-*•]|\d+[.)]|\[[ xX]\])\s+/.test(line))
    .map((line) => line.replace(/^([-*•]|\d+[.)]|\[[ xX]\])\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 10);
  return lines.map((label, index) => ({
    id: `plan:${plan.id || plan.plan_version}:${index}`,
    label: safeCopy(label, 100),
    state: 'pending',
    evidence: [{ id: `plan:${plan.id || plan.plan_version}`, kind: 'plan', label: `Plan v${plan.plan_version}` }],
  }));
}

function buildPlan(input: LiveCockpitModelInput): LivePlanStep[] {
  if (input.graph) {
    const persistedRaw = input.graph.run.current_plan_json;
    const persisted = parseJsonRecord(persistedRaw);
    const persistedEventId = typeof persisted.eventId === 'string' ? persisted.eventId : `run:${input.graph.run.id}:plan`;
    const persistedSteps = Array.isArray(persisted.steps) ? persisted.steps.flatMap(value => {
      const item = asRecord(value);
      const step = typeof item?.step === 'string' ? item.step : undefined;
      const status = item?.status;
      if (!step || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return [];
      return [{ step, status }];
    }) : [];
    if (persistedSteps.length) {
      return persistedSteps.slice(0, 10).map((item, index) => ({
        id: `${persistedEventId}:plan:${index}`,
        label: safeCopy(item.step, 100),
        state: item.status === 'completed'
          ? 'complete'
          : item.status === 'in_progress'
            ? 'active'
            : 'pending',
        evidence: [{ id: persistedEventId, kind: 'plan', label: 'Observed plan update' }],
      }));
    }
    if (persistedRaw) return [];
    const root = input.graph.threads.find(thread => thread.relation === 'root')
      || input.graph.threads.find(thread => thread.depth === 0);
    const rows = root ? [...(input.eventsByThread[root.id] || [])].reverse() : [];
    const observed = rows.find(row => row.event_type === 'tool_call' && parseToolCall(row).plan);
    const parsed = observed ? parseToolCall(observed).plan : undefined;
    if (observed && parsed) {
      return parsed.steps.slice(0, 10).map((item, index) => ({
        id: `${observed.id}:plan:${index}`,
        label: safeCopy(item.step, 100),
        state: item.status === 'completed'
          ? 'complete'
          : item.status === 'in_progress'
            ? 'active'
            : 'pending',
        evidence: [{ id: observed.id, kind: 'plan', label: 'Observed plan update' }],
      }));
    }
  }
  const tasks = mergeTaskActions(input.taskActions);
  if (tasks.length) return tasks;
  const active = [...input.plans].reverse().find((plan) => plan.is_active === 1) || input.plans.at(-1);
  return active ? parsePlanSteps(active) : [];
}

function canonicalVerifications(input: LiveCockpitModelInput, now: Date): LiveVerification[] {
  if (!input.graph) return [];
  const checks: Array<LiveVerification & { timestamp: string }> = [];
  for (const thread of input.graph.threads) {
    const rows = [...(input.eventsByThread[thread.id] || [])].sort((a, b) => a.source_offset - b.source_offset);
    const outputs = new Map<string, { row: CanonicalThreadEvent; parsed: ParsedToolOutput }>();
    for (const row of rows) {
      if (row.event_type !== 'tool_output') continue;
      const parsed = parseToolOutput(row);
      if (parsed.callId) outputs.set(parsed.callId, { row, parsed });
    }
    for (const row of rows) {
      if (row.event_type !== 'tool_call') continue;
      const call = parseToolCall(row);
      if (!call.command || !isVerificationCommand(call.command)) continue;
      const output = call.callId ? outputs.get(call.callId) : undefined;
      const state: LiveVerification['state'] = !output
        ? 'running'
        : output.parsed.exitCode === 0
          ? 'passed'
          : typeof output.parsed.exitCode === 'number'
            ? 'failed'
            : 'stale';
      checks.push({
        id: row.id,
        label: safeCommand(call.command),
        state,
        detail: !output
          ? 'Command invocation observed; no result yet.'
          : typeof output.parsed.exitCode === 'number'
            ? `Exit ${output.parsed.exitCode} observed.`
            : 'Command completed, but no exit status was observed.',
        observedAtLabel: observedAt((output || { row }).row.timestamp, now),
        evidence: eventEvidence(row, 'test', safeCommand(call.command)),
        timestamp: (output || { row }).row.timestamp,
      });
    }
  }
  return checks.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 6).map(({ timestamp: _timestamp, ...check }) => check);
}

function legacyVerifications(input: LiveCockpitModelInput, now: Date): LiveVerification[] {
  const checks: Array<LiveVerification & { timestamp: string }> = [];
  for (const turn of input.legacyTurns) {
    for (const [index, value] of parseJsonArray(turn.commands_run).entries()) {
      const command = parseLegacyCommand(value);
      if (!command.command || !isVerificationCommand(command.command)) continue;
      checks.push({
        id: `turn:${turn.turn_index}:test:${index}`,
        label: safeCommand(command.command),
        state: command.exitCode === 0 ? 'passed' : typeof command.exitCode === 'number' ? 'failed' : 'stale',
        detail: typeof command.exitCode === 'number' ? `Exit ${command.exitCode} observed.` : 'No exit status was observed.',
        observedAtLabel: observedAt(turn.timestamp, now),
        evidence: [{ id: `turn:${turn.turn_index}:test:${index}`, kind: 'test', label: `Turn ${turn.turn_index}` }],
        timestamp: turn.timestamp,
      });
    }
  }
  return checks.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 6).map(({ timestamp: _timestamp, ...check }) => check);
}

function evidenceTurns(alert: LiveAlertRecord): number[] {
  return parseJsonArray(alert.evidence_turns).filter((value): value is number => typeof value === 'number');
}

function buildAttentions(alerts: readonly LiveAlertRecord[]): LiveAttentionItem[] {
  return alerts
    .filter((alert) => alert.dismissed === 0 && alert.source !== 'legacy' && Boolean(alert.evidence?.trim()))
    .filter((alert) => {
      const provenance = `${alert.source || ''} ${alert.detector_id || ''}`;
      const deterministic = /deterministic|watchdog|safety|rule\b|(^|\s)[WGR]\d+/i.test(provenance);
      return deterministic || alert.confidence >= 0.75;
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, 6)
    .map((alert) => {
      const turns = evidenceTurns(alert);
      const evidence: [LiveEvidenceReference, ...LiveEvidenceReference[]] = turns.length
        ? turns.map((turn) => ({ id: `turn:${turn}`, kind: 'turn' as const, label: `Turn ${turn}` })) as [LiveEvidenceReference, ...LiveEvidenceReference[]]
        : [{ id: `alert:${alert.id}`, kind: 'event', label: alert.detector_id ? `Finding ${alert.detector_id}` : 'Verified finding' }];
      const severity: LiveAttentionItem['severity'] = alert.severity === 'critical'
        ? 'critical'
        : alert.severity === 'high' || alert.severity === 'medium'
          ? 'attention'
          : 'watch';
      const classification = alert.classification.toUpperCase();
      const action = /PLAN|DRIFT|SCOPE|DIRECTION/.test(classification)
        ? { kind: 're-anchor' as const, label: 'Re-anchor', emphasis: 'primary' as const }
        : /VERIFY|TEST|CLAIM|FAIL|COMPLET/.test(classification)
          ? { kind: 'run-verification' as const, label: 'Request verification', emphasis: 'primary' as const }
          : severity === 'critical'
            ? { kind: 'pause' as const, label: 'Pause and review', emphasis: 'primary' as const }
            : { kind: 'request-checkpoint' as const, label: 'Request checkpoint', emphasis: 'secondary' as const };
      const provenance = `${alert.source || ''} ${alert.detector_id || ''}`;
      const deterministic = /deterministic|watchdog|safety|rule\b|(^|\s)[WGR]\d+/i.test(provenance);
      return {
        id: alert.id,
        severity,
        certainty: deterministic || alert.confidence >= 0.9 ? 'confirmed' : 'high',
        title: safeCopy(alert.label || alert.classification.replace(/_/g, ' '), 90),
        summary: safeCopy(alert.reason, 220),
        evidence,
        actions: [action],
      };
    });
}

function firstUserDirection(input: LiveCockpitModelInput): string | undefined {
  if (input.graph) {
    const root = input.graph.threads.find((thread) => thread.relation === 'root') || input.graph.threads[0];
    const first = root && (input.eventsByThread[root.id] || []).find((event) => event.event_type === 'message' && event.role === 'user');
    const summary = safeCopy(first?.content_text, 150);
    if (summary) return summary;
  }
  return safeCopy(input.legacyTurns.find((turn) => turn.role === 'user')?.content_text, 150) || undefined;
}

function countFileChanges(input: LiveCockpitModelInput): number {
  if (input.graph) {
    return Object.values(input.eventsByThread).flat().filter((event) => {
      if (event.event_type !== 'tool_call') return false;
      return Boolean(parseToolCall(event).filePath);
    }).length;
  }
  return input.legacyTurns.reduce((sum, turn) => sum + parseJsonArray(turn.files_changed).length, 0);
}

export function deriveLiveCockpitData(input: LiveCockpitModelInput): LiveCockpitData {
  const now = input.now || new Date();
  const canonical = buildCanonicalLanes(input, now);
  const lineage = canonical.lanes.length ? canonical : buildLegacyLane(input, now);
  const allEvents = [...lineage.allEvents].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const latest = allEvents.at(-1);
  const plan = buildPlan(input);
  const verifications = input.graph ? canonicalVerifications(input, now) : legacyVerifications(input, now);
  const attentions = buildAttentions(input.alerts);
  const rootThreadId = input.graph?.threads.find((thread) => thread.relation === 'root')?.id
    || input.graph?.threads.find((thread) => thread.depth === 0)?.id
    || input.graph?.threads[0]?.id;
  const rootSegments = input.graph?.context_segments.filter((segment) => segment.thread_id === rootThreadId) || [];
  const compactionCount = rootSegments.filter((segment) => segment.cause === 'compaction').length;
  const contextCount = rootSegments.length || 1;
  const fileChanges = countFileChanges(input);
  const activeAgents = lineage.agents.filter((agent) => agent.state === 'working').length;
  const agentBranches = lineage.agents.filter((agent) => agent.role === 'subagent');
  const activeAgentBranches = agentBranches.filter((agent) => agent.state === 'working').length;
  const primaryAgentActive = lineage.agents.some((agent) => agent.role === 'primary' && agent.state === 'working');
  const latestVerification = verifications[0];
  const latestConclusiveVerification = verifications.find(check => check.state === 'passed' || check.state === 'failed');
  const hasNewerInconclusiveVerification = Boolean(
    latestVerification
    && latestConclusiveVerification
    && latestVerification.id !== latestConclusiveVerification.id
    && (latestVerification.state === 'running' || latestVerification.state === 'stale'),
  );
  const rootContexts = rootSegments.length || 1;
  const loadedCanonicalEvents = Object.values(input.eventsByThread).reduce((sum, events) => sum + events.length, 0);
  const canonicalEventTotal = input.graph?.event_counts.reduce((sum, row) => sum + row.event_count, 0) || 0;
  const historyIsPartial = Boolean(input.graph && (
    canonicalEventTotal > loadedCanonicalEvents
    || Object.values(input.hasOlderByThread || {}).some(Boolean)
  ));
  const observationScope = historyIsPartial ? 'recent loaded activity' : 'this run';
  const direction = input.graph?.run.goal || input.session.intent || firstUserDirection(input);
  const runTitle = input.graph?.run.title || input.session.title || basename(input.session.project_path) || 'Live coding run';

  const awaiting = input.session.runtime_state === 'awaiting-input';
  const currentEvent = latest?.event;
  const isGenericAgentUpdate = currentEvent?.kind === 'message' && currentEvent.title === 'Agent update';
  const currentSummary = currentEvent
    ? currentEvent.kind === 'compaction'
      ? `Continuing in ${currentEvent.continuity.toContextLabel}`
      : isGenericAgentUpdate && currentEvent.summary
        ? currentEvent.summary
        : currentEvent.title
    : undefined;
  const currentEvidence = currentEvent && currentEvent.kind !== 'compaction'
    ? isGenericAgentUpdate
      ? undefined
      : currentEvent.summary
    : currentEvent?.kind === 'compaction'
      ? currentEvent.continuity.summary
      : undefined;

  return {
    run: {
      id: input.graph?.run.id || input.session.run_id || input.session.id,
      title: runTitle,
      goal: displayGoal(direction, runTitle),
      workspace: input.session.project_path,
      sourceLabel: sourceLabel(input.session.ide_source),
      elapsedLabel: formatElapsed(input.session.started_at, now),
    },
    continuity: {
      sourceThreadCount: input.graph?.threads.length || 1,
      contextSegmentCount: contextCount,
      compactionCount,
      activeContextLabel: rootContexts > 1 ? `Primary in Context ${rootContexts}` : undefined,
    },
    posture: awaiting ? 'awaiting-user' : attentions.some((item) => item.severity === 'critical')
      ? 'intervene'
      : attentions.length
        ? 'attention'
        : 'observe',
    currentAction: currentSummary && latest ? {
      actorId: latest.actorId,
      summary: currentSummary,
      evidenceSummary: currentEvidence,
      startedAtLabel: currentEvent?.timestampLabel,
    } : undefined,
    evidenceHorizon: [
      {
        id: 'scope',
        label: 'Scope',
        state: direction ? 'verified' : 'quiet',
        summary: direction
          ? 'User direction is anchored.'
          : historyIsPartial
            ? 'No explicit direction in recent loaded activity.'
            : 'No explicit direction observed in this run.',
      },
      {
        id: 'plan',
        label: 'Plan',
        state: attentions.some((item) => /plan|scope|drift/i.test(item.title)) ? 'warning' : plan.length ? 'active' : 'quiet',
        summary: plan.length ? `${plan.length} explicit step${plan.length === 1 ? '' : 's'} tracked.` : 'No explicit plan observed.',
      },
      {
        id: 'changes',
        label: 'Changes',
        state: fileChanges ? 'active' : 'quiet',
        summary: fileChanges
          ? `${fileChanges} file change${fileChanges === 1 ? '' : 's'} observed in ${observationScope}.`
          : `No file changes observed in ${observationScope}.`,
      },
      {
        id: 'checks',
        label: 'Checks',
        state: hasNewerInconclusiveVerification
          ? 'active'
          : latestConclusiveVerification?.state === 'failed'
            ? 'failed'
            : latestConclusiveVerification?.state === 'passed'
              ? 'verified'
              : latestVerification
                ? 'active'
                : 'quiet',
        summary: hasNewerInconclusiveVerification
          ? `Latest check is inconclusive; the prior conclusive check ${latestConclusiveVerification?.state === 'passed' ? 'passed' : 'failed'}.`
          : latestConclusiveVerification?.state === 'failed'
            ? `Latest conclusive check in ${observationScope} failed.`
            : latestConclusiveVerification?.state === 'passed'
              ? `Latest conclusive check in ${observationScope} passed.`
              : latestVerification
                ? `A check in ${observationScope} is awaiting a conclusive result.`
                : `No verification observed in ${observationScope}.`,
        observedAtLabel: latestVerification?.observedAtLabel,
      },
      {
        id: 'findings',
        label: 'Findings',
        state: attentions.length ? 'warning' : 'quiet',
        summary: attentions.length ? `${attentions.length} verified item${attentions.length === 1 ? '' : 's'} need attention.` : 'No verified finding needs action.',
      },
      {
        id: 'agents',
        label: 'Agents',
        state: activeAgents ? 'active' : 'quiet',
        summary: agentBranches.length
          ? `${agentBranches.length} branch${agentBranches.length === 1 ? '' : 'es'} observed${activeAgentBranches ? ` · ${activeAgentBranches} active` : ''}${primaryAgentActive ? ' · primary active' : ''}.`
          : `Primary agent observed${primaryAgentActive ? ' · active' : ''}.`,
      },
    ],
    plan,
    verifications,
    agents: lineage.agents,
    activityLanes: lineage.lanes,
    attentions,
    awaitingUser: awaiting ? {
      prompt: 'The agent is waiting for your input.',
      context: currentEvidence ? safeCopy(currentEvidence, 150) : undefined,
      options: [{ id: 'respond', label: 'Open response composer', description: 'Stage a response in the active agent window.' }],
    } : undefined,
  };
}
