import React, { useMemo, useState } from 'react';
import './live-session-cockpit.css';

export type LivePosture = 'observe' | 'attention' | 'awaiting-user' | 'intervene';

export type LiveEvidenceState = 'quiet' | 'active' | 'verified' | 'warning' | 'failed';

export interface LiveEvidenceReference {
  id: string;
  kind: 'turn' | 'file' | 'command' | 'test' | 'plan' | 'event';
  /** Short, human-readable locator. Never pass raw command output here. */
  label: string;
}

export interface LiveEvidenceChannel {
  id: string;
  label: string;
  state: LiveEvidenceState;
  /** A terse statement of what has actually been observed. */
  summary: string;
  observedAtLabel?: string;
}

export interface LiveRunIdentity {
  id: string;
  title: string;
  goal?: string;
  workspace?: string;
  sourceLabel?: string;
  elapsedLabel?: string;
}

export interface LiveRunContinuity {
  /** Physical source threads folded into this single user-visible run. */
  sourceThreadCount: number;
  /** Context windows in the canonical run, including the current one. */
  contextSegmentCount: number;
  compactionCount: number;
  activeContextLabel?: string;
}

export type LiveAgentState = 'working' | 'waiting' | 'blocked' | 'complete' | 'idle';

export interface LiveAgentNode {
  id: string;
  parentId?: string;
  name: string;
  role: 'primary' | 'subagent';
  state: LiveAgentState;
  currentTask?: string;
  contextLabel?: string;
}

export interface LiveCurrentAction {
  actorId: string;
  summary: string;
  /** Evidence-backed explanation of the action, not hidden reasoning. */
  evidenceSummary?: string;
  startedAtLabel?: string;
}

export type LivePlanStepState = 'pending' | 'active' | 'complete' | 'blocked' | 'skipped';

export interface LivePlanStep {
  id: string;
  label: string;
  state: LivePlanStepState;
  actorId?: string;
  evidence?: readonly LiveEvidenceReference[];
  detail?: string;
}

export type LiveVerificationState = 'not-run' | 'running' | 'passed' | 'failed' | 'stale';

export interface LiveVerification {
  id: string;
  label: string;
  state: LiveVerificationState;
  detail?: string;
  observedAtLabel?: string;
  evidence?: readonly LiveEvidenceReference[];
}

export type LiveEventKind =
  | 'direction'
  | 'milestone'
  | 'change'
  | 'verification'
  | 'finding'
  | 'decision'
  | 'agent'
  | 'compaction';

interface LiveEventBase {
  id: string;
  kind: LiveEventKind;
  title: string;
  /** A safe summary of the observable result. Never raw reasoning or raw tool output. */
  summary?: string;
  timestampLabel: string;
  evidence?: readonly LiveEvidenceReference[];
  source?: {
    turn?: number;
    contextSegment?: number;
  };
}

export interface LiveObservedEvent extends LiveEventBase {
  kind: Exclude<LiveEventKind, 'compaction'>;
}

export interface LiveCompactionEvent extends LiveEventBase {
  kind: 'compaction';
  continuity: {
    fromContextLabel: string;
    toContextLabel: string;
    /** What remained continuous across the boundary. */
    summary: string;
  };
}

export type LiveMeaningfulEvent = LiveObservedEvent | LiveCompactionEvent;

export interface LiveActivityLane {
  id: string;
  agentId: string;
  label: string;
  roleLabel: string;
  state: LiveAgentState;
  currentTask?: string;
  events: readonly LiveMeaningfulEvent[];
  hasOlderEvents?: boolean;
}

export type LiveCockpitActionKind =
  | 'watch'
  | 'request-checkpoint'
  | 're-anchor'
  | 'run-verification'
  | 'answer'
  | 'pause';

export interface LiveAttentionAction {
  kind: LiveCockpitActionKind;
  label: string;
  emphasis?: 'primary' | 'secondary';
}

export interface LiveAttentionItem {
  id: string;
  severity: 'watch' | 'attention' | 'critical';
  /** Only evidence-backed findings belong here. Low-confidence guesses have no UI type. */
  certainty: 'high' | 'confirmed';
  title: string;
  summary: string;
  evidence: readonly [LiveEvidenceReference, ...LiveEvidenceReference[]];
  actions?: readonly LiveAttentionAction[];
}

export interface LiveAwaitingUser {
  prompt: string;
  context?: string;
  recommendedOptionId?: string;
  options: readonly {
    id: string;
    label: string;
    description?: string;
  }[];
}

export interface LiveCockpitData {
  run: LiveRunIdentity;
  continuity: LiveRunContinuity;
  posture?: LivePosture;
  currentAction?: LiveCurrentAction;
  evidenceHorizon: readonly LiveEvidenceChannel[];
  plan: readonly LivePlanStep[];
  verifications: readonly LiveVerification[];
  agents: readonly LiveAgentNode[];
  activityLanes: readonly LiveActivityLane[];
  attentions: readonly LiveAttentionItem[];
  awaitingUser?: LiveAwaitingUser;
}

export interface LiveCockpitAction {
  kind: LiveCockpitActionKind;
  attentionId?: string;
  optionId?: string;
}

export interface LiveCockpitLoaders {
  loadOlderEvents?: (laneId: string, beforeEventId?: string) => void | Promise<void>;
  loadingOlderLaneIds?: ReadonlySet<string>;
  onSelectEvidence?: (evidence: LiveEvidenceReference) => void;
  onSelectAgent?: (agentId: string) => void;
  onAction?: (action: LiveCockpitAction) => void;
  onOpenReview?: () => void;
}

export interface LiveSessionCockpitProps {
  data: LiveCockpitData;
  loaders?: LiveCockpitLoaders;
  className?: string;
}

const POSTURE_COPY: Record<LivePosture, { label: string; description: string }> = {
  observe: {
    label: 'Observe',
    description: 'Progress is coherent. No action needed.',
  },
  attention: {
    label: 'Attention',
    description: 'A grounded concern is worth watching.',
  },
  'awaiting-user': {
    label: 'Awaiting you',
    description: 'The agent needs a decision to continue.',
  },
  intervene: {
    label: 'Intervene',
    description: 'Evidence supports steering this run now.',
  },
};

const EVENT_LABELS: Record<Exclude<LiveEventKind, 'compaction'>, string> = {
  direction: 'Direction',
  milestone: 'Milestone',
  change: 'Changed',
  verification: 'Verified',
  finding: 'Finding',
  decision: 'Decision',
  agent: 'Agent',
};

function derivePosture(data: LiveCockpitData): LivePosture {
  if (data.posture) return data.posture;
  if (data.awaitingUser) return 'awaiting-user';
  if (data.attentions.some((item) => item.severity === 'critical')) return 'intervene';
  if (data.attentions.length > 0) return 'attention';
  return 'observe';
}

function titleCase(value: string): string {
  return value.replace(/-/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function verificationStateLabel(state: LiveVerification['state']): string {
  if (state === 'stale') return 'Needs rerun';
  if (state === 'not-run') return 'Not run';
  return titleCase(state);
}

function Icon({ name, size = 14 }: { name: 'pulse' | 'branch' | 'check' | 'alert' | 'clock' | 'arrow' | 'pause' | 'target' | 'spark'; size?: number }) {
  const paths: Record<typeof name, React.ReactNode> = {
    pulse: <path d="M3 12h3l2.1-5.2L12 17l2.4-7H21" />,
    branch: <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="7" r="2" /><circle cx="18" cy="17" r="2" /><path d="M8 5h2a4 4 0 0 1 4 4v4a4 4 0 0 0 4 4M14 10a4 4 0 0 1 4-3" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    alert: <><path d="M12 3 2.8 20h18.4L12 3Z" /><path d="M12 9v4M12 17h.01" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
    pause: <path d="M8 6v12M16 6v12" />,
    target: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /></>,
    spark: <path d="m12 3 1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z" />,
  };
  return (
    <svg
      className="live-cockpit__icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

function EvidenceLinks({
  evidence,
  onSelect,
  compact = false,
}: {
  evidence?: readonly LiveEvidenceReference[];
  onSelect?: (evidence: LiveEvidenceReference) => void;
  compact?: boolean;
}) {
  if (!evidence?.length) return null;
  return (
    <div className={`live-evidence-links${compact ? ' live-evidence-links--compact' : ''}`}>
      {evidence.map((item) => (
        onSelect ? (
          <button key={item.id} type="button" onClick={() => onSelect(item)} title={`Open ${item.kind} evidence`}>
            <span>{item.kind}</span>{item.label}
          </button>
        ) : (
          <span key={item.id} className="live-evidence-links__static">
            <span>{item.kind}</span>{item.label}
          </span>
        )
      ))}
    </div>
  );
}

function EventGlyph({ kind }: { kind: LiveEventKind }) {
  if (kind === 'verification') return <Icon name="check" size={13} />;
  if (kind === 'finding') return <Icon name="alert" size={13} />;
  if (kind === 'agent') return <Icon name="branch" size={13} />;
  if (kind === 'decision') return <Icon name="target" size={13} />;
  return <Icon name="spark" size={13} />;
}

function EventSource({ source }: { source?: LiveEventBase['source'] }) {
  if (!source || (source.turn == null && source.contextSegment == null)) return null;
  const parts: string[] = [];
  if (source.turn != null) parts.push(`Turn ${source.turn}`);
  if (source.contextSegment != null) parts.push(`Context ${source.contextSegment}`);
  return <span>{parts.join(' · ')}</span>;
}

function ActivityEvent({
  event,
  onSelectEvidence,
}: {
  event: LiveMeaningfulEvent;
  onSelectEvidence?: (evidence: LiveEvidenceReference) => void;
}) {
  if (event.kind === 'compaction') {
    return (
      <div className="live-feed__compaction" role="note">
        <div className="live-feed__compaction-line" />
        <div className="live-feed__compaction-mark"><Icon name="branch" size={12} /></div>
        <div className="live-feed__compaction-copy">
          <div>
            <strong>Context compacted</strong>
            <span>{event.continuity.fromContextLabel} → {event.continuity.toContextLabel}</span>
            <time>{event.timestampLabel}</time>
          </div>
          <p>{event.continuity.summary}</p>
        </div>
      </div>
    );
  }

  return (
    <article className={`live-feed__event live-feed__event--${event.kind}`}>
      <div className="live-feed__event-mark"><EventGlyph kind={event.kind} /></div>
      <div className="live-feed__event-body">
        <div className="live-feed__event-topline">
          <span className="live-feed__event-kind">{EVENT_LABELS[event.kind]}</span>
          <span className="live-feed__event-source"><EventSource source={event.source} /></span>
          <time>{event.timestampLabel}</time>
        </div>
        <h4>{event.title}</h4>
        {event.summary && <p>{event.summary}</p>}
        <EvidenceLinks evidence={event.evidence} onSelect={onSelectEvidence} compact />
      </div>
    </article>
  );
}

function AgentTree({ agents, onSelect }: { agents: readonly LiveAgentNode[]; onSelect?: (agentId: string) => void }) {
  const { byId, children, roots } = useMemo(() => {
    const nextById = new Map(agents.map((agent) => [agent.id, agent]));
    const nextChildren = new Map<string, LiveAgentNode[]>();
    const nextRoots: LiveAgentNode[] = [];

    for (const agent of agents) {
      if (agent.parentId && nextById.has(agent.parentId) && agent.parentId !== agent.id) {
        const siblings = nextChildren.get(agent.parentId) || [];
        siblings.push(agent);
        nextChildren.set(agent.parentId, siblings);
      } else {
        nextRoots.push(agent);
      }
    }
    return { byId: nextById, children: nextChildren, roots: nextRoots.length > 0 ? nextRoots : [...agents] };
  }, [agents]);

  const renderNode = (agent: LiveAgentNode, depth: number, ancestors: ReadonlySet<string>): React.ReactNode => {
    if (ancestors.has(agent.id)) return null;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(agent.id);
    const descendants = children.get(agent.id) || [];
    return (
      <React.Fragment key={agent.id}>
        <button
          type="button"
          className="live-agent-tree__node"
          data-depth={depth}
          style={{ '--agent-depth': depth } as React.CSSProperties}
          onClick={() => onSelect?.(agent.id)}
          disabled={!onSelect}
        >
          <span className={`live-agent-tree__state live-agent-tree__state--${agent.state}`} />
          <span className="live-agent-tree__identity">
            <strong>{agent.name}</strong>
            <span>{agent.role === 'primary' ? 'Primary agent' : 'Subagent'}{agent.contextLabel ? ` · ${agent.contextLabel}` : ''}</span>
          </span>
          <span className="live-agent-tree__task">{agent.currentTask || titleCase(agent.state)}</span>
        </button>
        {descendants.map((child) => renderNode(child, depth + 1, nextAncestors))}
      </React.Fragment>
    );
  };

  if (byId.size === 0) return <p className="live-rail__empty">No agent lineage observed yet.</p>;
  return <div className="live-agent-tree">{roots.map((root) => renderNode(root, 0, new Set()))}</div>;
}

function PlanTrace({ plan, onSelectEvidence }: { plan: readonly LivePlanStep[]; onSelectEvidence?: (evidence: LiveEvidenceReference) => void }) {
  if (plan.length === 0) {
    return <p className="live-rail__empty">No explicit plan observed. Progress will stay unscored until one appears.</p>;
  }
  return (
    <ol className="live-plan-trace">
      {plan.map((step) => (
        <li key={step.id} className={`live-plan-trace__step live-plan-trace__step--${step.state}`}>
          <span className="live-plan-trace__mark">
            {step.state === 'complete' ? <Icon name="check" size={11} /> : step.state === 'blocked' ? '!' : ''}
          </span>
          <div>
            <div className="live-plan-trace__topline">
              <strong>{step.label}</strong>
              <span>{titleCase(step.state)}</span>
            </div>
            {step.detail && <p>{step.detail}</p>}
            <EvidenceLinks evidence={step.evidence} onSelect={onSelectEvidence} compact />
          </div>
        </li>
      ))}
    </ol>
  );
}

function VerificationLedger({ checks, onSelectEvidence }: { checks: readonly LiveVerification[]; onSelectEvidence?: (evidence: LiveEvidenceReference) => void }) {
  if (checks.length === 0) {
    return <p className="live-rail__empty">No checks reported yet. Singularity will not infer success.</p>;
  }
  return (
    <div className="live-verification-list">
      {checks.map((check) => (
        <div key={check.id} className={`live-verification live-verification--${check.state}`}>
          <span className="live-verification__mark">
            {check.state === 'passed' ? <Icon name="check" size={11} /> : check.state === 'failed' ? '!' : ''}
          </span>
          <div className="live-verification__body">
            <div>
              <strong>{check.label}</strong>
              <span>{verificationStateLabel(check.state)}</span>
            </div>
            {check.detail && <p>{check.detail}</p>}
            {check.observedAtLabel && <time>{check.observedAtLabel}</time>}
            <EvidenceLinks evidence={check.evidence} onSelect={onSelectEvidence} compact />
          </div>
        </div>
      ))}
    </div>
  );
}

function DecisionGate({ awaiting, onAction }: { awaiting: LiveAwaitingUser; onAction?: (action: LiveCockpitAction) => void }) {
  return (
    <section className="live-decision-gate" aria-labelledby="live-decision-title">
      <div className="live-decision-gate__header">
        <span><Icon name="clock" size={13} /> Awaiting you</span>
        <span>Agent paused</span>
      </div>
      <h3 id="live-decision-title">{awaiting.prompt}</h3>
      {awaiting.context && <p>{awaiting.context}</p>}
      <div className="live-decision-gate__options">
        {awaiting.options.map((option) => {
          const recommended = option.id === awaiting.recommendedOptionId;
          return (
            <button
              key={option.id}
              type="button"
              className={recommended ? 'live-decision-gate__option live-decision-gate__option--recommended' : 'live-decision-gate__option'}
              onClick={() => onAction?.({ kind: 'answer', optionId: option.id })}
              disabled={!onAction}
            >
              <span>
                <strong>{option.label}</strong>
                {recommended && <em>Recommended</em>}
              </span>
              {option.description && <small>{option.description}</small>}
            </button>
          );
        })}
      </div>
    </section>
  );
}

function AttentionQueue({
  items,
  onSelectEvidence,
  onAction,
}: {
  items: readonly LiveAttentionItem[];
  onSelectEvidence?: (evidence: LiveEvidenceReference) => void;
  onAction?: (action: LiveCockpitAction) => void;
}) {
  if (items.length === 0) {
    return (
      <div className="live-attention-empty">
        <span><Icon name="check" size={12} /></span>
        <div><strong>No intervention warranted</strong><p>Watching the run for evidence that changes that.</p></div>
      </div>
    );
  }
  return (
    <div className="live-attention-list">
      {items.map((item) => (
        <article key={item.id} className={`live-attention live-attention--${item.severity}`}>
          <div className="live-attention__eyebrow">
            <span><Icon name="alert" size={11} /> {item.severity === 'watch' ? 'Watch' : titleCase(item.severity)}</span>
            <span>{item.certainty === 'confirmed' ? 'Confirmed' : 'High confidence'}</span>
          </div>
          <h4>{item.title}</h4>
          <p>{item.summary}</p>
          <EvidenceLinks evidence={item.evidence} onSelect={onSelectEvidence} compact />
          {item.actions && item.actions.length > 0 && (
            <div className="live-attention__actions">
              {item.actions.map((action) => (
                <button
                  key={`${item.id}-${action.kind}`}
                  type="button"
                  className={action.emphasis === 'primary' ? 'live-action live-action--primary' : 'live-action'}
                  onClick={() => onAction?.({ kind: action.kind, attentionId: item.id })}
                  disabled={!onAction}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

export function LiveSessionCockpit({ data, loaders, className = '' }: LiveSessionCockpitProps) {
  const posture = derivePosture(data);
  const postureCopy = POSTURE_COPY[posture];
  const [selectedLaneId, setSelectedLaneId] = useState<string>('primary');
  const currentActor = data.agents.find((agent) => agent.id === data.currentAction?.actorId);
  const primaryLane = data.activityLanes.find((lane) => lane.roleLabel.toLowerCase().includes('primary'))
    || data.activityLanes[0];
  const selectedLanes = selectedLaneId === 'all'
    ? data.activityLanes
    : selectedLaneId === 'primary'
      ? (primaryLane ? [primaryLane] : data.activityLanes.slice(0, 1))
      : data.activityLanes.filter((lane) => lane.id === selectedLaneId);
  const agentLanes = data.activityLanes.filter((lane) => lane.id !== primaryLane?.id);
  const agentBranchCount = data.agents.filter((agent) => agent.role === 'subagent').length;
  const selectAgent = (agentId: string) => {
    const lane = data.activityLanes.find((item) => item.agentId === agentId);
    if (lane) setSelectedLaneId(lane.id);
    loaders?.onSelectAgent?.(agentId);
  };
  const continuityParts = [
    '1 run',
    `${data.continuity.sourceThreadCount || 1} source thread${data.continuity.sourceThreadCount === 1 ? '' : 's'}`,
    `${data.continuity.contextSegmentCount || 1} primary context${data.continuity.contextSegmentCount === 1 ? '' : 's'}`,
    agentBranchCount > 0
      ? `Primary + ${agentBranchCount} agent branch${agentBranchCount === 1 ? '' : 'es'}`
      : 'Primary agent',
  ];
  if (data.continuity.compactionCount > 0) {
    continuityParts.push(`${data.continuity.compactionCount} compaction${data.continuity.compactionCount === 1 ? '' : 's'}`);
  }
  if (data.continuity.activeContextLabel) continuityParts.push(data.continuity.activeContextLabel);
  const completedSteps = data.plan.filter((step) => step.state === 'complete').length;
  const relevantPlan = [
    ...data.plan.filter((step) => step.state === 'blocked' || step.state === 'active'),
    ...data.plan.filter((step) => step.state === 'pending'),
  ].slice(0, 4);
  const latestChecks = data.verifications.slice(-4).reverse();
  const attention = data.attentions[0];
  const needsYouTitle = data.awaitingUser?.prompt ?? attention?.title ?? 'Nothing right now';
  const needsYouCopy = data.awaitingUser?.context ?? attention?.summary ?? 'Singularity is watching. You only need to return if the evidence changes.';
  const workingAgents = data.agents.filter((agent) => agent.state === 'working' || agent.state === 'waiting' || agent.state === 'blocked');

  return (
    <main className={`live-cockpit ${className}`.trim()} data-posture={posture} aria-label={`Live supervision for ${data.run.title}`}>
      <header className="live-cockpit__header live-cockpit__header--simple">
        <div className="live-cockpit__identity">
          <div className="live-cockpit__eyebrow">
            <span className="live-cockpit__live-mark"><span /> Live run</span>
            {data.run.sourceLabel && <span>{data.run.sourceLabel}</span>}
            {data.run.elapsedLabel && <span>{data.run.elapsedLabel}</span>}
          </div>
          <h1>{data.run.title}</h1>
          {data.run.goal && <p>{data.run.goal}</p>}
          <div className="live-cockpit__continuity" aria-label="Run continuity"><span>{continuityParts.join(' · ')}</span></div>
        </div>

        <div className="live-cockpit__supervision">
          <div className="live-cockpit__posture live-cockpit__posture--simple">
            <strong><span className="live-cockpit__posture-dot" />{postureCopy.label}</strong>
            <p>{postureCopy.description}</p>
          </div>
          <div className="live-cockpit__header-actions">
            <button className="live-cockpit__steer" type="button" onClick={() => loaders?.onAction?.({ kind: 're-anchor' })} disabled={!loaders?.onAction}>
              Steer <Icon name="arrow" size={12} />
            </button>
          </div>
        </div>
      </header>

      <section className="live-run-summary" aria-label="Run summary">
        <div className="live-run-summary__item live-run-summary__item--now">
          <span>Now</span>
          <strong>{data.currentAction?.summary ?? 'Waiting for observable work'}</strong>
          <p>{data.currentAction?.evidenceSummary ?? 'No current action has been confirmed.'}</p>
          <small>{currentActor?.name ?? 'Primary agent'}{data.currentAction?.startedAtLabel ? ` · ${data.currentAction.startedAtLabel}` : ''}</small>
        </div>
        <div className={`live-run-summary__item live-run-summary__item--needs live-run-summary__item--${posture}`}>
          <span>Needs you</span>
          <strong>{needsYouTitle}</strong>
          <p>{needsYouCopy}</p>
          <small>{data.attentions.length > 0 ? `${data.attentions.length} grounded concern${data.attentions.length === 1 ? '' : 's'}` : 'No action needed'}</small>
        </div>
        <div className="live-run-summary__item live-run-summary__item--progress">
          <span>Progress</span>
          <strong>{data.plan.length > 0 ? `${completedSteps} of ${data.plan.length} planned steps done` : 'No explicit plan yet'}</strong>
          <p>{latestChecks[0] ? `${latestChecks[0].label} · ${verificationStateLabel(latestChecks[0].state)}` : 'No verification result observed yet.'}</p>
          <small>{workingAgents.length} agent{workingAgents.length === 1 ? '' : 's'} active · {agentBranchCount} branches</small>
        </div>
      </section>

      <div className="live-cockpit__workspace live-cockpit__workspace--simple">
        <section className="live-feed-panel" aria-labelledby="live-feed-title">
          <div className="live-panel-header">
            <div>
              <h2 id="live-feed-title">Activity</h2>
              <p>Only decisions, grouped changes, checks, and material updates.</p>
            </div>
            <div className="live-panel-header__actions">
              {data.activityLanes.length > 1 && (
                <select value={selectedLaneId} aria-label="Activity lane" onChange={(event) => setSelectedLaneId(event.target.value)}>
                  <option value="primary">Primary</option>
                  <option value="all">All agents</option>
                  {agentLanes.map((lane) => <option key={lane.id} value={lane.id}>{lane.label}</option>)}
                </select>
              )}
              {loaders?.onOpenReview && <button type="button" onClick={loaders.onOpenReview}>Review</button>}
            </div>
          </div>

          <div className="live-feed__scroll">
            {selectedLanes.length === 0 ? (
              <div className="live-feed__empty">
                <Icon name="pulse" size={18} />
                <strong>Waiting for the first meaningful event</strong>
                <p>Tool mechanics will remain folded unless they produce evidence.</p>
              </div>
            ) : selectedLanes.map((lane) => (
              <section key={lane.id} className="live-feed__lane" aria-label={`${lane.label} activity`}>
                <header className="live-feed__lane-header">
                  <div>
                    <span className={`live-feed__lane-state live-feed__lane-state--${lane.state}`} />
                    <strong>{lane.label}</strong>
                    <span>{lane.roleLabel}</span>
                  </div>
                  <p>{lane.currentTask || titleCase(lane.state)}</p>
                </header>

                {lane.hasOlderEvents && loaders?.loadOlderEvents && (
                  <button
                    type="button"
                    className="live-feed__load-older"
                    onClick={() => loaders.loadOlderEvents?.(lane.id, lane.events[0]?.id)}
                    disabled={loaders.loadingOlderLaneIds?.has(lane.id)}
                  >
                    {loaders.loadingOlderLaneIds?.has(lane.id) ? 'Loading earlier evidence…' : 'Load earlier evidence'}
                  </button>
                )}

                <div className="live-feed__events">
                  {lane.events.length === 0 ? (
                    <p className="live-feed__lane-empty">No meaningful event from this branch yet.</p>
                  ) : lane.events.map((event) => (
                    <ActivityEvent key={event.id} event={event} onSelectEvidence={loaders?.onSelectEvidence} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </section>

        <aside className="live-cockpit__rail" aria-label="Supervisor evidence rail">
          {data.awaitingUser && <DecisionGate awaiting={data.awaitingUser} onAction={loaders?.onAction} />}

          {data.attentions.length > 0 && (
            <section className="live-rail-section live-rail-section--attention">
              <div className="live-rail-section__header"><h3>Needs attention</h3><span>{data.attentions.length}</span></div>
              <AttentionQueue items={data.attentions} onSelectEvidence={loaders?.onSelectEvidence} onAction={loaders?.onAction} />
            </section>
          )}

          <section className="live-rail-section">
            <div className="live-rail-section__header">
              <h3>Next</h3>
              <span>{completedSteps}/{data.plan.length || '—'} done</span>
            </div>
            <PlanTrace plan={relevantPlan} onSelectEvidence={loaders?.onSelectEvidence} />
          </section>

          <section className="live-rail-section">
            <div className="live-rail-section__header">
              <h3>Checks</h3>
              <span>{latestChecks.length}</span>
            </div>
            <VerificationLedger checks={latestChecks} onSelectEvidence={loaders?.onSelectEvidence} />
          </section>

          <details className="live-rail-section live-rail-section--agents">
            <summary className="live-rail-section__header"><h3>Agents</h3><span>{workingAgents.length} active · {agentBranchCount} branches</span></summary>
            <AgentTree agents={data.agents} onSelect={selectAgent} />
          </details>
        </aside>
      </div>
    </main>
  );
}
