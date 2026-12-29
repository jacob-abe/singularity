import type { SingularityDB } from '@singularity/db';
import type {
  SessionReviewEvidenceBundle,
  SessionReviewEvidenceItem,
  SessionReviewEvidenceKind,
  SessionReviewEvidenceOutcome,
} from '@singularity/core';

export const SESSION_REVIEW_DATA_VERSION = 'session-review-data-v2';

export const SESSION_REVIEW_LIMITS = {
  earlyTurns: 6,
  materialTurns: 12,
  finalTurns: 8,
  plans: 12,
  tasks: 40,
  pinnedAsks: 20,
  corrections: 20,
  alerts: 30,
  commands: 80,
  files: 80,
  agents: 20,
  agentDetailExecutions: 6,
  agentTailEvents: 300,
  agentFacts: 1,
  textChars: 36_000,
  turnTextChars: 900,
  evidenceTextChars: 900,
  itemTextChars: 600,
} as const;

export type ReviewTurnSegment = 'early' | 'material' | 'final';

export interface ReviewTurnEvidence {
  id: string;
  turnIndex: number;
  role: 'user' | 'assistant';
  timestamp: string;
  segments: ReviewTurnSegment[];
  text?: string;
  toolNames: string[];
  commandRefs: string[];
  fileRefs: string[];
  classification?: string;
}

export interface ReviewCommandEvidence {
  id: string;
  turnRef: string;
  command: string;
  exitCode?: number;
  outcome: 'passed' | 'failed' | 'unknown';
  hasCapturedOutput: boolean;
}

export interface ReviewFileEvidence {
  id: string;
  turnRef: string;
  path: string;
  action?: string;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface ReviewTestSignal {
  id: string;
  commandRef: string;
  turnRef: string;
  kind: 'test' | 'build' | 'lint' | 'typecheck';
  outcome: 'passed' | 'failed' | 'unknown';
}

export interface ReviewAgentEvidence {
  id: string;
  threadId: string;
  parentId?: string;
  depth: number;
  name: string;
  role?: string;
  path?: string;
  status: string;
  eventCount: number;
  spawnedAt?: string;
  completedAt?: string;
  latestClaim?: {
    id: string;
    text: string;
    timestamp: string;
  };
  commands: Array<{
    id: string;
    command: string;
    outcome: ReviewCommandEvidence['outcome'];
    timestamp: string;
  }>;
  files: Array<{
    id: string;
    path: string;
    action?: string;
    timestamp: string;
  }>;
}

export interface SessionReviewDataSnapshot {
  version: typeof SESSION_REVIEW_DATA_VERSION;
  generatedAt: string;
  sourceRevision: string;
  session: {
    id: string;
    tool: string;
    projectPath: string;
    title?: string;
    intent?: string;
    status: string;
    startedAt: string;
    endedAt?: string;
    lastTurnAt?: string;
    totalTurns: number;
  };
  coverage: {
    selectedTurns: number;
    planVersions: number;
    taskActions: number;
    pinnedAsks: number;
    corrections: number;
    evidenceBackedAlerts: number;
    commandsSelected: number;
    filesSelected: number;
    agentExecutions: number;
    agentDetailsSelected: number;
  };
  turns: ReviewTurnEvidence[];
  plans: Array<{
    id: string;
    version: number;
    text: string;
    turnRef?: string;
    trigger?: string;
    relevanceStatus?: string;
    active: boolean;
  }>;
  tasks: Array<{
    id: string;
    taskId?: string;
    subject: string;
    status: string;
    firstTurnRef: string;
    lastTurnRef: string;
    blockedBy: string[];
  }>;
  pinnedAsks: Array<{
    id: string;
    turnRef: string;
    kind: string;
    text: string;
  }>;
  corrections: Array<{
    id: string;
    turnRef: string;
    status: string;
    scope: string;
    rule: string;
    correction: string;
  }>;
  alerts: Array<{
    id: string;
    turnRef: string;
    evidenceTurnRefs: string[];
    classification: string;
    label?: string;
    detectorId?: string;
    source: string;
    severity: string;
    confidence: number;
    reason: string;
    evidence: string;
    episodeKey?: string;
    analysisVersion?: string;
  }>;
  commands: ReviewCommandEvidence[];
  files: ReviewFileEvidence[];
  testSignals: ReviewTestSignal[];
  agents: ReviewAgentEvidence[];
  truncation: {
    transcript: boolean;
    plans: boolean;
    tasks: boolean;
    pinnedAsks: boolean;
    corrections: boolean;
    alerts: boolean;
    commands: boolean;
    files: boolean;
    agents: boolean;
    textBudgetExhausted: boolean;
  };
  textBudget: { limit: number; used: number };
}

class TextBudget {
  used = 0;

  constructor(readonly limit: number) {}

  take(raw: unknown, itemLimit: number): string {
    if (raw == null) return '';
    const sanitized = redactSecrets(String(raw));
    if (!sanitized) return '';
    const remaining = this.limit - this.used;
    if (remaining <= 0) return '';
    const max = Math.max(0, Math.min(itemLimit, remaining));
    const value = sanitized.length > max
      ? `${sanitized.slice(0, Math.max(0, max - 1))}…`
      : sanitized;
    this.used += value.length;
    return value;
  }
}

function canonicalCurrentPlan(
  raw: string | undefined,
  budget: TextBudget,
): SessionReviewDataSnapshot['plans'][number] | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const explanation = typeof record.explanation === 'string'
      ? record.explanation.trim()
      : '';
    const steps = Array.isArray(record.steps)
      ? record.steps.flatMap((candidate) => {
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return [];
          const step = candidate as Record<string, unknown>;
          if (typeof step.step !== 'string' || !step.step.trim()) return [];
          if (step.status !== 'pending'
            && step.status !== 'in_progress'
            && step.status !== 'completed') return [];
          const marker = step.status === 'completed' ? '[x]' : step.status === 'in_progress' ? '[~]' : '[ ]';
          return [`- ${marker} ${step.step.trim()}`];
        })
      : [];
    if (!explanation && steps.length === 0) return null;
    const eventId = typeof record.eventId === 'string' && record.eventId.trim()
      ? record.eventId.trim().slice(0, 200)
      : 'canonical-current';
    return {
      id: `plan:${eventId}`,
      version: 1,
      text: budget.take([explanation, ...steps].filter(Boolean).join('\n'), SESSION_REVIEW_LIMITS.evidenceTextChars),
      trigger: 'observed update_plan',
      active: true,
    };
  } catch {
    return null;
  }
}

/**
 * Build a compact, citation-ready evidence bundle for one post-session review.
 * Raw command output, file diffs, and thinking logs are intentionally excluded.
 */
export function buildSessionReviewDataSnapshot(
  db: SingularityDB,
  sessionId: string,
): SessionReviewDataSnapshot {
  const session = db.getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  // Evidence classes get explicit quotas. A command-heavy session must never
  // consume the objective, current plan, user direction, or delegated outcomes
  // before the local review model sees them.
  const identityBudget = new TextBudget(3_000);
  const planBudget = new TextBudget(2_000);
  const taskBudget = new TextBudget(3_000);
  const directionBudget = new TextBudget(4_000);
  const agentBudget = new TextBudget(8_000);
  const transcriptBudget = new TextBudget(8_000);
  const commandBudget = new TextBudget(4_000);
  const fileBudget = new TextBudget(4_000);
  const budgets = [
    identityBudget,
    planBudget,
    taskBudget,
    directionBudget,
    agentBudget,
    transcriptBudget,
    commandBudget,
    fileBudget,
  ];
  const canonicalAgents = buildReviewAgentEvidence(db, sessionId, agentBudget);
  const segmentByTurn = new Map<number, Set<ReviewTurnSegment>>();
  const turnByIndex = new Map<number, ReturnType<SingularityDB['getEarliestTurns']>[number]>();

  const addTurns = (
    rows: ReturnType<SingularityDB['getEarliestTurns']>,
    segment: ReviewTurnSegment,
  ) => {
    for (const row of rows) {
      turnByIndex.set(row.turn_index, row);
      const segments = segmentByTurn.get(row.turn_index) ?? new Set<ReviewTurnSegment>();
      segments.add(segment);
      segmentByTurn.set(row.turn_index, segments);
    }
  };

  addTurns(db.getEarliestTurns(sessionId, SESSION_REVIEW_LIMITS.earlyTurns), 'early');
  addTurns(db.getMaterialTurns(sessionId, SESSION_REVIEW_LIMITS.materialTurns), 'material');
  addTurns(db.getRecentTurns(sessionId, SESSION_REVIEW_LIMITS.finalTurns), 'final');

  const commandRows = db.getSessionCommandEvidence(sessionId, SESSION_REVIEW_LIMITS.commands + 1);
  const fileRows = db.getSessionFileEvidence(sessionId, SESSION_REVIEW_LIMITS.files + 1);
  const commandTruncated = commandRows.length > SESSION_REVIEW_LIMITS.commands;
  const fileTruncated = fileRows.length > SESSION_REVIEW_LIMITS.files;
  const selectedCommandRows = commandRows.slice(-SESSION_REVIEW_LIMITS.commands);
  const selectedFileRows = fileRows.slice(-SESSION_REVIEW_LIMITS.files);
  const commandTextLimit = fairItemLimit(commandBudget, selectedCommandRows.length, SESSION_REVIEW_LIMITS.itemTextChars, 40);
  const fileTextLimit = fairItemLimit(fileBudget, selectedFileRows.length, SESSION_REVIEW_LIMITS.itemTextChars, 40);

  const commands: ReviewCommandEvidence[] = selectedCommandRows.map(row => ({
    id: `command:${row.turn_index}:${row.command_index}`,
    turnRef: turnRef(row.turn_index),
    command: commandBudget.take(row.command, commandTextLimit),
    exitCode: row.exit_code ?? undefined,
    outcome: commandOutcome(row.exit_code),
    hasCapturedOutput: row.has_output === 1,
  }));

  const files: ReviewFileEvidence[] = selectedFileRows.map(row => ({
    id: `file:${row.turn_index}:${row.file_index}`,
    turnRef: turnRef(row.turn_index),
    path: fileBudget.take(row.file_path, fileTextLimit),
    action: row.action || undefined,
    linesAdded: row.lines_added ?? undefined,
    linesRemoved: row.lines_removed ?? undefined,
  }));

  const commandRefsByTurn = groupRefsByTurn(commands.map(item => [item.turnRef, item.id]));
  const fileRefsByTurn = groupRefsByTurn(files.map(item => [item.turnRef, item.id]));
  const turnTextLimit = fairItemLimit(transcriptBudget, turnByIndex.size, SESSION_REVIEW_LIMITS.turnTextChars, 240);

  const turns: ReviewTurnEvidence[] = [...turnByIndex.values()]
    .sort((a, b) => a.turn_index - b.turn_index)
    .map(row => {
      const ref = turnRef(row.turn_index);
      const segments = [...(segmentByTurn.get(row.turn_index) ?? [])];
      const text = transcriptBudget.take(
        compactTurnText(row.content_text, row.role, segments),
        turnTextLimit,
      );
      return {
        id: ref,
        turnIndex: row.turn_index,
        role: row.role,
        timestamp: row.timestamp,
        segments,
        text: text || undefined,
        toolNames: parseToolNames(row.tools_used),
        commandRefs: commandRefsByTurn.get(ref) ?? [],
        fileRefs: fileRefsByTurn.get(ref) ?? [],
        classification: row.classification || undefined,
      };
    });

  const allPlans = db.getSessionPlans(sessionId);
  const selectedPlans = takeHeadAndTail(allPlans, SESSION_REVIEW_LIMITS.plans, 2);
  const planTextLimit = fairItemLimit(planBudget, Math.max(1, selectedPlans.length), SESSION_REVIEW_LIMITS.evidenceTextChars, 160);
  const legacyPlans = selectedPlans.map(plan => ({
    id: `plan:${plan.id ?? `version-${plan.plan_version}`}`,
    version: plan.plan_version,
    text: planBudget.take(plan.plan_text, planTextLimit),
    turnRef: plan.extracted_at_turn == null ? undefined : turnRef(plan.extracted_at_turn),
    trigger: plan.trigger || undefined,
    relevanceStatus: plan.relevance_status || undefined,
    active: plan.is_active === 1,
  }));
  // Codex update_plan calls live in the canonical event stream. Persisting the
  // latest one on the run keeps Live and Review truthful even after that call
  // falls outside a paged event window and before legacy plan extraction runs.
  const observedPlan = allPlans.length === 0
    ? canonicalCurrentPlan(db.getRunByPrimarySession(sessionId)?.current_plan_json, planBudget)
    : null;
  const plans = observedPlan ? [observedPlan] : legacyPlans;

  const allTaskActions = db.getTaskActions(sessionId);
  const distinctTaskCount = new Set(allTaskActions.map(action => action.task_id?.trim() || `row-${action.id ?? action.turn_index}`)).size;
  const taskTextLimit = fairItemLimit(taskBudget, distinctTaskCount, SESSION_REVIEW_LIMITS.itemTextChars, 60);
  const mergedTasks = mergeTaskActions(allTaskActions, taskBudget, taskTextLimit);
  const consolidatedTasks = consolidateTasks(mergedTasks);
  const tasks = prioritizeTasks(consolidatedTasks).slice(0, SESSION_REVIEW_LIMITS.tasks);

  const allPinnedAsks = db.getPinnedAsks(sessionId);
  const selectedPinnedAsks = allPinnedAsks.slice(-SESSION_REVIEW_LIMITS.pinnedAsks);
  const pinnedAsks = selectedPinnedAsks.map(ask => ({
    id: `ask:${ask.id ?? ask.turn_index}`,
    turnRef: turnRef(ask.turn_index),
    kind: ask.kind,
    text: directionBudget.take(ask.verbatim_text, SESSION_REVIEW_LIMITS.itemTextChars),
  }));

  const allCorrections = db.getCorrectionRules()
    .filter(rule => rule.source_session_id === sessionId)
    .sort((a, b) => a.source_turn_index - b.source_turn_index);
  const selectedCorrections = allCorrections.slice(-SESSION_REVIEW_LIMITS.corrections);
  const corrections = selectedCorrections.map(rule => ({
    id: `correction:${rule.id}`,
    turnRef: turnRef(rule.source_turn_index),
    status: rule.status,
    scope: rule.scope,
    rule: directionBudget.take(rule.text, SESSION_REVIEW_LIMITS.itemTextChars),
    correction: directionBudget.take(rule.verbatim_correction, SESSION_REVIEW_LIMITS.itemTextChars),
  }));

  // Dismissed findings are user-rejected attention, not review evidence.
  const allAlerts = db.getEvidenceBackedAlerts(sessionId);
  const selectedAlerts = allAlerts.slice(-SESSION_REVIEW_LIMITS.alerts);
  const alerts = selectedAlerts.map(alert => ({
    id: `alert:${alert.id}`,
    turnRef: turnRef(alert.turn_number),
    evidenceTurnRefs: parseEvidenceTurnRefs(alert.evidence_turns, alert.turn_number),
    classification: alert.classification,
    label: alert.label || undefined,
    detectorId: alert.detector_id || undefined,
    source: alert.source || 'legacy',
    severity: alert.severity,
    confidence: alert.confidence,
    reason: directionBudget.take(alert.reason, SESSION_REVIEW_LIMITS.itemTextChars),
    evidence: directionBudget.take(alert.evidence, SESSION_REVIEW_LIMITS.evidenceTextChars),
    episodeKey: alert.episode_key || undefined,
    analysisVersion: alert.analysis_version || undefined,
  }));

  const testSignals: ReviewTestSignal[] = [];
  for (const command of commands) {
    const kind = classifyQualityCommand(command.command);
    if (!kind) continue;
    testSignals.push({
      id: `signal:${command.id}`,
      commandRef: command.id,
      turnRef: command.turnRef,
      kind,
      outcome: command.outcome,
    });
  }

  return {
    version: SESSION_REVIEW_DATA_VERSION,
    generatedAt: new Date().toISOString(),
    sourceRevision: canonicalAgents.revision,
    session: {
      id: session.id,
      tool: session.ide_source,
      projectPath: identityBudget.take(session.project_path, SESSION_REVIEW_LIMITS.itemTextChars),
      title: optionalBudgetText(identityBudget, session.title, SESSION_REVIEW_LIMITS.itemTextChars),
      intent: optionalBudgetText(identityBudget, session.intent, SESSION_REVIEW_LIMITS.evidenceTextChars),
      status: session.status,
      startedAt: session.started_at,
      endedAt: session.ended_at,
      lastTurnAt: session.last_turn_at || session.last_activity_at,
      totalTurns: session.turn_count,
    },
    coverage: {
      selectedTurns: turns.length,
      planVersions: allPlans.length || plans.length,
      taskActions: allTaskActions.length,
      pinnedAsks: allPinnedAsks.length,
      corrections: allCorrections.length,
      evidenceBackedAlerts: allAlerts.length,
      commandsSelected: commands.length,
      filesSelected: files.length,
      agentExecutions: canonicalAgents.total,
      agentDetailsSelected: canonicalAgents.detailed,
    },
    turns,
    plans,
    tasks,
    pinnedAsks,
    corrections,
    alerts,
    commands,
    files,
    testSignals,
    agents: canonicalAgents.agents,
    truncation: {
      transcript: session.turn_count > turns.length,
      plans: allPlans.length > selectedPlans.length,
      tasks: consolidatedTasks.length > tasks.length,
      pinnedAsks: allPinnedAsks.length > selectedPinnedAsks.length,
      corrections: allCorrections.length > selectedCorrections.length,
      alerts: allAlerts.length > selectedAlerts.length,
      commands: commandTruncated,
      files: fileTruncated,
      agents: canonicalAgents.total > canonicalAgents.detailed,
      textBudgetExhausted: budgets.some(item => item.used >= item.limit),
    },
    textBudget: {
      limit: SESSION_REVIEW_LIMITS.textChars,
      used: budgets.reduce((sum, item) => sum + item.used, 0),
    },
  };
}

function compactTurnText(
  raw: string | undefined,
  role: 'user' | 'assistant',
  segments: ReviewTurnSegment[],
): string | undefined {
  if (!raw || raw.length <= SESSION_REVIEW_LIMITS.turnTextChars) return raw;
  // Codex may persist an entire streamed rollout as one assistant turn. For a
  // final segment, retain both the opening intent and the closing outcome;
  // prefix-only truncation systematically erased completion/verification.
  if (role === 'assistant' && segments.includes('final')) {
    const head = Math.floor(SESSION_REVIEW_LIMITS.turnTextChars * 0.22);
    const tail = SESSION_REVIEW_LIMITS.turnTextChars - head - 5;
    return `${raw.slice(0, head)}\n…\n${raw.slice(-tail)}`;
  }
  return raw.slice(0, SESSION_REVIEW_LIMITS.turnTextChars);
}

/**
 * Canonical schema-v2 input consumed by the supervisor review model. The rich
 * snapshot above is intentionally collapsed into immutable, stable-ID facts so
 * model findings can cite evidence without repeating or inventing quotations.
 */
export function buildSessionReviewEvidenceBundle(
  db: SingularityDB,
  sessionId: string,
): SessionReviewEvidenceBundle {
  return toModelEvidenceBundle(buildSessionReviewDataSnapshot(db, sessionId));
}

export function toModelEvidenceBundle(snapshot: SessionReviewDataSnapshot): SessionReviewEvidenceBundle {
  const evidence: SessionReviewEvidenceItem[] = [];
  const push = (
    id: string,
    kind: SessionReviewEvidenceKind,
    text: string | undefined,
    fields: Omit<SessionReviewEvidenceItem, 'id' | 'kind' | 'text'> = {},
  ) => {
    if (!text?.trim()) return;
    evidence.push({ id, kind, text, ...fields });
  };

  for (const ask of snapshot.pinnedAsks) {
    const kind: SessionReviewEvidenceKind = ask.kind === 'correction'
      ? 'user_correction'
      : ask.kind === 'decision'
        ? 'decision'
        : 'user_ask';
    push(ask.id, kind, ask.text, { turnNumber: numericTurnRef(ask.turnRef) });
  }
  for (const correction of snapshot.corrections) {
    push(correction.id, 'user_correction', `${correction.correction}\nRule: ${correction.rule}`, {
      label: `${correction.status} ${correction.scope} correction`,
      turnNumber: numericTurnRef(correction.turnRef),
    });
  }
  for (const plan of snapshot.plans) {
    push(plan.id, 'plan', plan.text, {
      label: `Plan v${plan.version}${plan.active ? ' (active)' : ''}`,
      turnNumber: plan.turnRef ? numericTurnRef(plan.turnRef) : undefined,
    });
  }
  for (const task of snapshot.tasks) {
    push(task.id, 'plan_step', `${task.subject}\nStatus: ${task.status}`, {
      label: task.status,
      turnNumber: numericTurnRef(task.lastTurnRef),
      planStepIds: [task.id],
      outcome: taskOutcome(task.status),
    });
  }
  for (const turn of snapshot.turns) {
    const kind: SessionReviewEvidenceKind = turn.role === 'user'
      ? 'user_ask'
      : turn.segments.includes('final') && isCompletionClaim(turn.text)
        ? 'completion_claim'
        : 'assistant_claim';
    push(
      turn.id,
      kind,
      turn.text,
      {
        label: turn.segments.join(', '),
        turnNumber: turn.turnIndex,
        timestamp: turn.timestamp,
      },
    );
  }
  for (const command of snapshot.commands) {
    const qualityKind = classifyQualityCommand(command.command);
    push(command.id, qualityKind ? 'verification' : 'command', command.command, {
      label: qualityKind
        ? `${qualityKind}: ${command.command.slice(0, 180)}`
        : 'command',
      turnNumber: numericTurnRef(command.turnRef),
      outcome: reviewOutcome(command.outcome),
    });
  }
  for (const file of snapshot.files) {
    const lineSummary = file.linesAdded == null && file.linesRemoved == null
      ? ''
      : ` (+${file.linesAdded ?? 0}/-${file.linesRemoved ?? 0})`;
    push(file.id, 'file_change', `${file.action || 'changed'} ${file.path}${lineSummary}`, {
      turnNumber: numericTurnRef(file.turnRef),
      outcome: 'neutral',
    });
  }
  for (const alert of snapshot.alerts) {
    const kind: SessionReviewEvidenceKind = alert.classification.includes('PLAN')
      ? 'plan_deviation'
      : 'alert';
    push(alert.id, kind, `${alert.reason}\nEvidence: ${alert.evidence}`, {
      label: alert.label || alert.classification,
      turnNumber: numericTurnRef(alert.turnRef),
      outcome: 'failure',
    });
  }
  for (const agent of snapshot.agents) {
    const parent = agent.parentId ? ` Parent execution: ${agent.parentId}.` : '';
    push(
      agent.id,
      'phase_summary',
      `${agent.name} was a depth-${agent.depth} ${agent.status} agent branch with ${agent.eventCount} recorded events.${parent}`,
      { label: agent.role || agent.path || agent.name, timestamp: agent.spawnedAt },
    );
    if (agent.latestClaim) {
      push(agent.latestClaim.id, 'assistant_claim', agent.latestClaim.text, {
        label: `${agent.name} latest report`,
        timestamp: agent.latestClaim.timestamp,
      });
    }
    for (const command of agent.commands) {
      const qualityKind = classifyQualityCommand(command.command);
      push(command.id, qualityKind ? 'verification' : 'command', command.command, {
        label: `${agent.name}: ${qualityKind || 'command'}`,
        timestamp: command.timestamp,
        outcome: reviewOutcome(command.outcome),
      });
    }
    for (const file of agent.files) {
      push(file.id, 'file_change', `${file.action || 'changed'} ${file.path}`, {
        label: `${agent.name} file change`,
        timestamp: file.timestamp,
        outcome: 'neutral',
      });
    }
  }

  const activePlan = snapshot.plans.find(plan => plan.active) ?? snapshot.plans.at(-1);
  const goal = selectReviewGoal(snapshot);
  const planSteps = snapshot.tasks.map(task => ({ id: task.id, title: task.subject }));

  return {
    schemaVersion: 2,
    sessionId: snapshot.session.id,
    sourceTurnCount: snapshot.session.totalTurns,
    sourceRevision: snapshot.sourceRevision,
    goal,
    currentPlan: activePlan?.text,
    planSteps: planSteps.length > 0 ? planSteps : undefined,
    evidence,
  };
}

function selectReviewGoal(snapshot: SessionReviewDataSnapshot): string | undefined {
  const title = snapshot.session.title?.trim();
  const projectName = snapshot.session.projectPath.split('/').filter(Boolean).at(-1)?.toLowerCase();
  const genericTitles = new Set(['singularity', 'cursor', 'codex', 'claude code', 'vscode copilot']);
  if (title && title.length >= 8 && title.length <= 120
      && !genericTitles.has(title.toLowerCase())
      && title.toLowerCase() !== projectName) {
    return title;
  }

  const taskAsk = snapshot.pinnedAsks.find(ask => ask.kind === 'task')?.text;
  const candidates = [snapshot.session.intent, taskAsk, title];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const cleaned = candidate
      .replace(/^#+\s*/gm, '')
      .replace(/Files mentioned by the user:[\s\S]*?My request for (?:Codex|Claude):/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned.slice(0, 240);
  }
  return undefined;
}

function reviewOutcome(outcome: ReviewCommandEvidence['outcome']): SessionReviewEvidenceOutcome {
  if (outcome === 'passed') return 'success';
  if (outcome === 'failed') return 'failure';
  return 'unknown';
}

function taskOutcome(status: string): SessionReviewEvidenceOutcome {
  const normalized = status.trim().toLowerCase();
  if (['done', 'complete', 'completed', 'success', 'succeeded'].includes(normalized)) return 'success';
  if (['failed', 'blocked', 'cancelled', 'canceled', 'missed'].includes(normalized)) return 'failure';
  return 'neutral';
}

function isCompletionClaim(text: string | undefined): boolean {
  if (!text) return false;
  return /\b(?:implemented|completed|finished|fixed|resolved|shipped|(?:validation|verification) pass(?:ed)?|all (?:tests|checks) pass(?:ed)?|tests? pass(?:ed)?|build pass(?:ed)?|ready to (?:ship|merge|use))\b/i.test(text);
}

function optionalBudgetText(budget: TextBudget, value: string | undefined, limit: number): string | undefined {
  const selected = budget.take(value, limit);
  return selected || undefined;
}

function fairItemLimit(
  budget: TextBudget,
  itemCount: number,
  ceiling: number,
  floor: number,
): number {
  if (itemCount <= 0) return ceiling;
  return Math.min(ceiling, Math.max(floor, Math.floor(budget.limit / itemCount)));
}

function buildReviewAgentEvidence(
  db: SingularityDB,
  sessionId: string,
  budget: TextBudget,
): { total: number; detailed: number; agents: ReviewAgentEvidence[]; revision: string } {
  const graph = db.getRunGraphByPrimarySession(sessionId);
  const session = db.getSession(sessionId);
  const legacyRevision = `review:${SESSION_REVIEW_DATA_VERSION}|turns:${session?.turn_count ?? 0}`;
  if (!graph) return { total: 0, detailed: 0, agents: [], revision: `${legacyRevision}|canonical:none` };
  const counts = new Map(graph.event_counts.map(item => [item.thread_id, item.event_count]));
  const selected = graph.agent_executions.slice(0, SESSION_REVIEW_LIMITS.agents);
  const detailedIds = new Set(
    [...selected]
      .sort((a, b) => (b.spawned_at || '').localeCompare(a.spawned_at || ''))
      .slice(0, SESSION_REVIEW_LIMITS.agentDetailExecutions)
      .map(execution => execution.id),
  );
  const agentDetailLimit = fairItemLimit(
    budget,
    detailedIds.size * (1 + (SESSION_REVIEW_LIMITS.agentFacts * 2)),
    SESSION_REVIEW_LIMITS.itemTextChars,
    200,
  );
  const agents = selected.map(execution => {
    const eventCount = counts.get(execution.thread_id) ?? 0;
    const offset = Math.max(0, eventCount - SESSION_REVIEW_LIMITS.agentTailEvents);
    const events = detailedIds.has(execution.id)
      ? db.getThreadEvents(
          execution.thread_id,
          SESSION_REVIEW_LIMITS.agentTailEvents,
          offset,
        )
      : [];
    const outputs = new Map<string, number | undefined>();
    for (const event of events) {
      if (event.event_type !== 'tool_output') continue;
      const payload = parseStructuredPayload(event.structured_payload);
      const callId = stringField(payload.callId);
      if (callId) outputs.set(callId, numberField(payload.exitCode));
    }

    const assistantMessages = events.filter(event => (
      event.event_type === 'message'
      && event.role === 'assistant'
      && event.content_text?.trim()
    ));
    const latestMessage = assistantMessages.at(-1);
    const commandFacts: ReviewAgentEvidence['commands'] = [];
    const fileFacts: ReviewAgentEvidence['files'] = [];
    for (const event of [...events].reverse()) {
      if (event.event_type !== 'tool_call') continue;
      const payload = parseStructuredPayload(event.structured_payload);
      const callId = stringField(payload.callId);
      const command = objectField(payload.command);
      const commandText = stringField(command?.command);
      if (commandText && commandFacts.length < SESSION_REVIEW_LIMITS.agentFacts) {
        const exitCode = callId ? outputs.get(callId) : undefined;
        commandFacts.unshift({
          id: `agent-command:${event.id}`,
          command: budget.take(commandText, agentDetailLimit),
          outcome: commandOutcome(exitCode),
          timestamp: event.timestamp,
        });
      }
      const file = objectField(payload.file);
      const filePath = stringField(file?.file_path);
      if (filePath && fileFacts.length < SESSION_REVIEW_LIMITS.agentFacts) {
        fileFacts.unshift({
          id: `agent-file:${event.id}`,
          path: budget.take(filePath, agentDetailLimit),
          action: stringField(file?.action),
          timestamp: event.timestamp,
        });
      }
    }

    const fallbackName = execution.agent_path?.split('/').filter(Boolean).at(-1)
      || execution.external_agent_id.slice(0, 12);
    return {
      id: `agent:${execution.id}`,
      threadId: execution.thread_id,
      parentId: execution.parent_execution_id,
      depth: execution.depth,
      name: execution.name || fallbackName,
      role: execution.role,
      path: execution.agent_path,
      status: execution.status,
      eventCount,
      spawnedAt: execution.spawned_at,
      completedAt: execution.completed_at,
      latestClaim: latestMessage ? {
        id: `agent-claim:${latestMessage.id}`,
        text: budget.take(latestMessage.content_text, agentDetailLimit),
        timestamp: latestMessage.timestamp,
      } : undefined,
      commands: commandFacts,
      files: fileFacts,
    };
  });
  return {
    total: graph.agent_executions.length,
    detailed: detailedIds.size,
    agents,
    revision: `${legacyRevision}|events:${graph.run.event_count}|agents:${graph.run.agent_count}|contexts:${graph.run.context_segment_count}|last:${graph.run.last_event_at || ''}`,
  };
}

function parseStructuredPayload(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return objectField(parsed) || {};
  } catch {
    return {};
  }
}

function objectField(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function turnRef(turnIndex: number): string {
  return `turn:${turnIndex}`;
}

function groupRefsByTurn(entries: Array<[string, string]>): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const [ref, id] of entries) {
    const refs = result.get(ref) ?? [];
    refs.push(id);
    result.set(ref, refs);
  }
  return result;
}

function parseToolNames(raw?: string): string[] {
  if (!raw) return [];
  try {
    const items = JSON.parse(raw) as Array<{ tool_name?: string; name?: string }>;
    if (!Array.isArray(items)) return [];
    return [...new Set(items.map(item => item.tool_name || item.name || '').filter(Boolean))].slice(0, 12);
  } catch {
    return [];
  }
}

function parseEvidenceTurnRefs(raw: string | undefined, fallback: number): string[] {
  if (!raw) return [turnRef(fallback)];
  try {
    const values = JSON.parse(raw) as unknown;
    if (!Array.isArray(values)) return [turnRef(fallback)];
    const refs = values.flatMap(value => {
      if (typeof value === 'number' && Number.isFinite(value)) return [turnRef(value)];
      if (typeof value === 'string' && /^turn:\d+$/.test(value)) return [value];
      if (typeof value === 'string' && /^\d+$/.test(value)) return [turnRef(Number(value))];
      return [];
    });
    return refs.length > 0 ? [...new Set(refs)].slice(0, 20) : [turnRef(fallback)];
  } catch {
    return [turnRef(fallback)];
  }
}

function commandOutcome(exitCode: number | undefined): ReviewCommandEvidence['outcome'] {
  if (exitCode == null) return 'unknown';
  return exitCode === 0 ? 'passed' : 'failed';
}

function classifyQualityCommand(command: string): ReviewTestSignal['kind'] | null {
  const value = command.toLowerCase();
  if (/\b(?:pytest|cargo\s+test|go\s+test|dotnet\s+test|swift\s+test|xcodebuild\b[^\n]*\btest)\b/.test(value)
      || /\b(?:npm|pnpm|yarn|bun)\b[^\n]{0,180}\b(?:test|vitest|jest|bench:replay|bench:judge)\b/.test(value)
      || /\b(?:vitest|jest|mocha)\b/.test(value)) return 'test';
  if (/\b(?:npm|pnpm|yarn|bun)\b[^\n]{0,180}\b(?:lint|eslint)\b/.test(value)
      || /\b(?:ruff|flake8)\b/.test(value)
      || /\bgit\s+diff\s+--check\b/.test(value)) return 'lint';
  if (/\b(?:tsc|typecheck|type-check|mypy|pyright)\b/.test(value)) return 'typecheck';
  if (/\b(?:npm|pnpm|yarn|bun)\b[^\n]{0,120}\bbuild\b/.test(value)
      || /\b(?:cargo\s+build|go\s+build|dotnet\s+build|xcodebuild)\b/.test(value)) return 'build';
  return null;
}

function takeHeadAndTail<T>(items: T[], limit: number, headCount: number): T[] {
  if (items.length <= limit) return items;
  const head = items.slice(0, Math.min(headCount, limit));
  return [...head, ...items.slice(-(limit - head.length))];
}

type TaskAction = ReturnType<SingularityDB['getTaskActions']>[number];
type ReviewTask = SessionReviewDataSnapshot['tasks'][number];

function mergeTaskActions(actions: TaskAction[], budget: TextBudget, itemLimit: number): ReviewTask[] {
  const tasks = new Map<string, ReviewTask>();
  for (const action of actions) {
    const taskKey = action.task_id?.trim() || `row-${action.id ?? action.turn_index}`;
    const id = `task:${taskKey}`;
    const existing = tasks.get(id);
    const blockedBy = parseStringArray(action.blocked_by).slice(0, 20);
    if (!existing) {
      tasks.set(id, {
        id,
        taskId: action.task_id?.trim() || undefined,
        subject: budget.take(action.subject || 'Untitled task', itemLimit),
        status: action.status || 'unknown',
        firstTurnRef: turnRef(action.turn_index),
        lastTurnRef: turnRef(action.turn_index),
        blockedBy,
      });
      continue;
    }
    if ((!existing.subject || existing.subject === 'Untitled task') && action.subject) {
      existing.subject = budget.take(action.subject, itemLimit);
    }
    if (action.status) existing.status = action.status;
    existing.lastTurnRef = turnRef(action.turn_index);
    if (blockedBy.length > 0) existing.blockedBy = blockedBy;
  }
  return [...tasks.values()];
}

function prioritizeTasks(tasks: ReviewTask[]): ReviewTask[] {
  const priority = (status: string) => {
    const normalized = status.toLowerCase();
    if (normalized === 'blocked') return 0;
    if (normalized === 'in_progress') return 1;
    if (normalized === 'pending' || normalized === 'unknown') return 2;
    return 3;
  };
  return [...tasks].sort((a, b) => {
    const statusOrder = priority(a.status) - priority(b.status);
    if (statusOrder !== 0) return statusOrder;
    return numericTurnRef(a.firstTurnRef) - numericTurnRef(b.firstTurnRef);
  });
}

function consolidateTasks(tasks: ReviewTask[]): ReviewTask[] {
  const bySubject = new Map<string, ReviewTask>();
  for (const task of tasks) {
    const key = task.subject.toLowerCase().replace(/\s+/g, ' ').trim();
    const existing = bySubject.get(key);
    if (!existing) {
      bySubject.set(key, { ...task, blockedBy: [...task.blockedBy] });
      continue;
    }
    if (numericTurnRef(task.lastTurnRef) >= numericTurnRef(existing.lastTurnRef)) {
      existing.status = task.status;
      existing.lastTurnRef = task.lastTurnRef;
      existing.taskId = task.taskId || existing.taskId;
    }
    if (numericTurnRef(task.firstTurnRef) < numericTurnRef(existing.firstTurnRef)) {
      existing.firstTurnRef = task.firstTurnRef;
    }
    existing.blockedBy = [...new Set([...existing.blockedBy, ...task.blockedBy])].slice(0, 20);
  }
  return [...bySubject.values()];
}

function numericTurnRef(ref: string): number {
  return Number(ref.slice('turn:'.length)) || 0;
}

function parseStringArray(raw?: string): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** Conservative redaction applied to every text field admitted to the bundle. */
export function redactSecrets(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|password|passwd|private[_-]?key|connection[_-]?string|database[_-]?url)[A-Za-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s]+)/gi, '$1=[REDACTED]')
    .replace(/("(?:api[_-]?key|token|secret|password|private[_-]?key|connection[_-]?string)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/(--(?:api[_-]?key|token|secret|password|passwd|private[_-]?key))(?:(=)|\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/gi, (_match, flag: string, equals: string | undefined) => `${flag}${equals ? '=' : ' '}[REDACTED]`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .trim();
}
