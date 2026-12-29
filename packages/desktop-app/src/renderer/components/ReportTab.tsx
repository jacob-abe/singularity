import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  SessionReviewEvidenceItem,
  SessionReviewFinding,
  SessionReviewFindingCategory,
  SessionReviewV2,
} from '@singularity/core';

interface ReportTabProps {
  sessionId: string;
}

type ReviewData = Omit<SessionReviewV2, 'evidence'> & {
  /** Older persisted reviews may not include the evidence collection. */
  evidence?: SessionReviewV2['evidence'];
};

type ReviewLoadState = 'loading' | 'idle' | 'generating' | 'ready' | 'degraded' | 'error';

function isAnalysisRunning(review: ReviewData): boolean {
  return review.status === 'degraded'
    && review.limitations.some((limitation) => limitation.toLowerCase().includes('while local analysis runs'));
}

function stateForReview(review: ReviewData): ReviewLoadState {
  if (review.status === 'ready') return 'ready';
  return isAnalysisRunning(review) ? 'generating' : 'degraded';
}

const FINDING_GROUPS: Array<{
  category: SessionReviewFindingCategory;
  eyebrow: string;
  title: string;
  description: string;
}> = [
  {
    category: 'success',
    eyebrow: 'Keep doing',
    title: 'What went well',
    description: 'Behaviors and outcomes worth preserving in the next session.',
  },
  {
    category: 'problem',
    eyebrow: 'Repair',
    title: 'What went wrong',
    description: 'Observed failures, friction, or avoidable rework.',
  },
  {
    category: 'missed',
    eyebrow: 'Recover',
    title: 'What was missed',
    description: 'Requirements, checks, or useful opportunities that were not handled.',
  },
  {
    category: 'deviation',
    eyebrow: 'Understand',
    title: 'Plan deviations',
    description: 'Where execution diverged from the intended path and why it matters.',
  },
  {
    category: 'decision',
    eyebrow: 'Remember',
    title: 'Key decisions',
    description: 'Choices that should carry into future work.',
  },
  {
    category: 'unfinished',
    eyebrow: 'Continue',
    title: 'Unfinished work',
    description: 'Work that remains open or lacks proof of completion.',
  },
];

function humanize(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function confidenceLabel(confidence: number): string {
  if (!Number.isFinite(confidence)) return 'Confidence unavailable';
  return `${Math.round(Math.max(0, Math.min(1, confidence)) * 100)}% confidence`;
}

function formattedGeneratedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Generation time unavailable';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function outcomeTone(outcome: SessionReviewV2['overview']['outcome']): string {
  if (outcome === 'completed') return 'verified';
  if (outcome === 'partial') return 'attention';
  if (outcome === 'failed') return 'critical';
  return 'neutral';
}

function planTone(status: SessionReviewV2['plan']['status']): string {
  if (status === 'on_track') return 'verified';
  if (status === 'deviated' || status === 'incomplete') return 'attention';
  return 'neutral';
}

function evidenceKindLabel(evidence: SessionReviewEvidenceItem): string {
  if (evidence.turnNumber !== undefined) {
    return `Turn ${evidence.turnNumber} · ${humanize(evidence.kind)}`;
  }
  return humanize(evidence.kind);
}

function EvidenceReference({ evidence, evidenceId }: { evidence?: SessionReviewEvidenceItem; evidenceId: string }) {
  if (!evidence) {
    return (
      <div className="review-evidence review-evidence--missing">
        <div className="review-evidence__meta">
          <span>Source unavailable</span>
          <code>{evidenceId}</code>
        </div>
        <p>This review references evidence that is not present in the stored evidence set.</p>
      </div>
    );
  }

  return (
    <div className={`review-evidence review-evidence--${evidence.kind}`}>
      <div className="review-evidence__meta">
        <span>{evidenceKindLabel(evidence)}</span>
        <code>{evidence.id}</code>
      </div>
      {evidence.label && <div className="review-evidence__label">{evidence.label}</div>}
      <p>{evidence.text}</p>
    </div>
  );
}

function FindingCard({
  finding,
  evidenceById,
}: {
  finding: SessionReviewFinding;
  evidenceById: Map<string, SessionReviewEvidenceItem>;
}) {
  const evidenceIds = finding.evidenceIds ?? [];

  return (
    <article className={`review-finding review-finding--${finding.category} review-finding--${finding.severity}`}>
      <div className="review-finding__header">
        <div>
          <h4>{finding.title}</h4>
          <span className="review-finding__confidence">{confidenceLabel(finding.confidence)}</span>
        </div>
        <span className={`review-severity review-severity--${finding.severity}`}>
          {finding.severity === 'info' ? 'Observation' : humanize(finding.severity)}
        </span>
      </div>
      <p className="review-finding__detail">{finding.detail}</p>
      <div className="review-finding__sources">
        <div className="review-finding__sources-label">
          {evidenceIds.length > 0
            ? `${evidenceIds.length} cited source${evidenceIds.length === 1 ? '' : 's'}`
            : 'No cited sources'}
        </div>
        {evidenceIds.length > 0 ? (
          evidenceIds.map((evidenceId) => (
            <EvidenceReference
              key={`${finding.id}-${evidenceId}`}
              evidenceId={evidenceId}
              evidence={evidenceById.get(evidenceId)}
            />
          ))
        ) : (
          <div className="review-evidence review-evidence--missing">
            <p>This finding has no evidence citation. Treat it as unverified.</p>
          </div>
        )}
      </div>
    </article>
  );
}

function EvidenceHorizon({ state, label }: { state: ReviewLoadState; label: string }) {
  return (
    <div className={`evidence-horizon evidence-horizon--${state}`} aria-hidden="true">
      <div className="evidence-horizon__orbit evidence-horizon__orbit--outer" />
      <div className="evidence-horizon__orbit evidence-horizon__orbit--middle" />
      <div className="evidence-horizon__orbit evidence-horizon__orbit--inner" />
      <div className="evidence-horizon__core" />
      <div className="evidence-horizon__scan" />
      <span>{label}</span>
    </div>
  );
}

function ReviewEmpty({
  state,
  error,
  onAnalyze,
}: {
  state: ReviewLoadState;
  error: string | null;
  onAnalyze: () => void;
}) {
  const loading = state === 'loading';
  const generating = state === 'generating';

  return (
    <div className="session-review session-review--empty">
      <div className="review-empty__visual">
        <EvidenceHorizon
          state={state}
          label={loading ? 'Loading evidence' : generating ? 'Reading the session' : 'Evidence horizon'}
        />
      </div>
      <div className="review-empty__copy">
        <span className="review-eyebrow">Session review</span>
        <h2>{generating ? 'Qwen is building the review' : loading ? 'Opening the evidence' : 'Analysis not ready'}</h2>
        <p>
          {generating
            ? 'The local model is comparing the goal, plan, execution, findings, and verification evidence. You can keep browsing while it works.'
            : loading
              ? 'Looking for a stored evidence-backed review.'
              : 'Run a local review to understand the outcome, deviations, missed checks, and the strongest next actions.'}
        </p>
        {error && <div className="review-inline-error" role="alert">{error}</div>}
        {!loading && !generating && (
          <button type="button" className="btn btn-primary review-analyze-button" onClick={onAnalyze}>
            Analyze with Qwen
          </button>
        )}
        {generating && (
          <div className="review-generating-status" role="status">
            <span className="review-generating-status__pulse" />
            Analysis runs locally. No session data leaves this Mac.
          </div>
        )}
      </div>
    </div>
  );
}

export function ReportTab({ sessionId }: ReportTabProps) {
  const [review, setReview] = useState<ReviewData | null>(null);
  const [loadState, setLoadState] = useState<ReviewLoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadReview = useCallback(async (showLoading = false) => {
    if (showLoading) setLoadState('loading');
    try {
      const next = await window.singularity.sessions.getReview(sessionId);
      setReview(next);
      setLoadState((current) => next ? stateForReview(next) : current === 'generating' ? current : 'idle');
      setError(null);
    } catch (caught) {
      setLoadState('error');
      setError(caught instanceof Error ? caught.message : 'The stored review could not be opened.');
    }
  }, [sessionId]);

  useEffect(() => {
    void loadReview(true);
  }, [loadReview]);

  useEffect(() => {
    const unsubscribe = window.singularity.llm.onSupervisorEvent((event) => {
      if ((event.type as string) !== 'session-review' || event.sessionId !== sessionId) return;
      void loadReview();
    });
    return unsubscribe;
  }, [loadReview, sessionId]);

  const handleAnalyze = useCallback(async () => {
    setError(null);
    setLoadState('generating');
    try {
      const next = await window.singularity.sessions.requestReview(sessionId);
      setReview(next);
      setLoadState(stateForReview(next));
    } catch (caught) {
      setLoadState('error');
      setError(caught instanceof Error ? caught.message : 'Qwen could not generate this review.');
    }
  }, [sessionId]);

  const handleCopy = useCallback(async () => {
    if (!review?.handoffPrompt) return;
    await navigator.clipboard.writeText(review.handoffPrompt);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }, [review?.handoffPrompt]);

  const evidenceById = useMemo(
    () => new Map((review?.evidence ?? []).map((item) => [item.id, item])),
    [review?.evidence],
  );

  const findingsByCategory = useMemo(() => {
    const grouped = new Map<SessionReviewFindingCategory, SessionReviewFinding[]>();
    for (const group of FINDING_GROUPS) grouped.set(group.category, []);
    for (const finding of review?.findings ?? []) {
      grouped.get(finding.category)?.push(finding);
    }
    return grouped;
  }, [review?.findings]);

  if (!review) {
    return <ReviewEmpty state={loadState} error={error} onAnalyze={handleAnalyze} />;
  }

  const verificationState = review.verification.failed.length > 0
    ? { value: `${review.verification.failed.length} failed`, tone: 'critical' }
    : review.verification.missing.length > 0
      ? { value: `${review.verification.missing.length} gap${review.verification.missing.length === 1 ? '' : 's'}`, tone: 'attention' }
      : review.verification.passed.length > 0
        ? { value: `${review.verification.passed.length} passed`, tone: 'verified' }
        : { value: 'Not observed', tone: 'neutral' };
  const planStatusLabel = review.plan.status === 'deviated' && (review.plan.completionPct ?? 0) >= 100
    ? 'Done + drift'
    : humanize(review.plan.status);
  const planValue = review.plan.completionPct === null
    ? planStatusLabel
    : `${Math.round(review.plan.completionPct)}% · ${planStatusLabel}`;
  const analysisRunning = isAnalysisRunning(review);

  return (
    <div className="session-review">
      <section className="review-hero">
        <div className="review-hero__copy">
          <div className="review-hero__topline">
            <span className="review-eyebrow">Evidence-backed session review</span>
            <span className={`review-status review-status--${loadState}`}>
              {analysisRunning ? 'Qwen organizing evidence' : review.status === 'degraded' ? 'Evidence-only' : 'Qwen analysis'}
            </span>
          </div>
          <h2>{review.overview.goal || 'Session outcome review'}</h2>
          <p className="review-hero__summary">
            The assessment below is grounded in {review.evidence?.length ?? 0} stored source{(review.evidence?.length ?? 0) === 1 ? '' : 's'} across {review.sourceTurnCount} messages.
          </p>
          <div className="review-hero__meta">
            <span>{formattedGeneratedAt(review.generatedAt)}</span>
            {review.model && <span>{review.model}</span>}
            <span>{confidenceLabel(review.overview.confidence)}</span>
          </div>
          {review.status === 'degraded' && (
            <div className="review-degraded-note">
              {review.limitations[0] || 'This review contains deterministic evidence only.'}
            </div>
          )}
        </div>
        <EvidenceHorizon state={loadState} label={`${review.evidence?.length ?? 0} sources`} />
      </section>

      <section className="review-truth-strip" aria-label="Session review summary">
        <div className={`review-truth review-truth--${outcomeTone(review.overview.outcome)}`}>
          <span>Outcome</span>
          <strong>{humanize(review.overview.outcome)}</strong>
        </div>
        <div className={`review-truth review-truth--${planTone(review.plan.status)}`}>
          <span>Plan</span>
          <strong>{planValue}</strong>
        </div>
        <div className={`review-truth review-truth--${verificationState.tone}`}>
          <span>Verification</span>
          <strong>{verificationState.value}</strong>
        </div>
        <div className={`review-truth ${review.findings.some((finding) => finding.severity === 'critical') ? 'review-truth--critical' : review.findings.length > 0 ? 'review-truth--attention' : 'review-truth--neutral'}`}>
          <span>Findings</span>
          <strong>{review.findings.length || 'None found'}</strong>
        </div>
      </section>

      <div className="review-layout">
        <main className="review-main">
          {FINDING_GROUPS.map((group) => {
            const findings = findingsByCategory.get(group.category) ?? [];
            if (findings.length === 0) return null;
            return (
              <section className={`review-section review-section--${group.category}`} key={group.category}>
                <div className="review-section__heading">
                  <div>
                    <span>{group.eyebrow}</span>
                    <h3>{group.title}</h3>
                  </div>
                  <p>{group.description}</p>
                </div>
                <div className="review-findings">
                  {findings.map((finding) => (
                    <FindingCard key={finding.id} finding={finding} evidenceById={evidenceById} />
                  ))}
                </div>
              </section>
            );
          })}

          {review.findings.length === 0 && (
            <section className="review-section review-section--quiet">
              <div className="review-section__heading">
                <div>
                  <span>Analysis</span>
                  <h3>No findings produced</h3>
                </div>
                <p>The review did not identify a supported success, problem, deviation, or missed item.</p>
              </div>
            </section>
          )}

          <section className="review-section review-section--plan">
            <div className="review-section__heading">
              <div>
                <span>Intent versus execution</span>
                <h3>Plan trace</h3>
              </div>
              <p>{review.plan.steps.length > 0 ? `${review.plan.steps.length} stored step${review.plan.steps.length === 1 ? '' : 's'} assessed.` : 'No structured plan was available for comparison.'}</p>
            </div>
            {review.plan.steps.length > 0 ? (
              <div className="review-plan">
                {review.plan.steps.map((step, index) => (
                  <article className={`review-plan-step review-plan-step--${step.status}`} key={step.id}>
                    <div className="review-plan-step__rail">
                      <span>{index + 1}</span>
                    </div>
                    <div className="review-plan-step__body">
                      <div className="review-plan-step__heading">
                        <h4>{step.title}</h4>
                        <span>{humanize(step.status)}</span>
                      </div>
                      <div className="review-plan-step__evidence">
                        {(step.evidenceIds ?? []).length > 0 ? step.evidenceIds.map((evidenceId) => (
                          <EvidenceReference
                            key={`${step.id}-${evidenceId}`}
                            evidenceId={evidenceId}
                            evidence={evidenceById.get(evidenceId)}
                          />
                        )) : (
                          <div className="review-evidence review-evidence--missing">
                            <p>No stored evidence was linked to this plan assessment.</p>
                          </div>
                        )}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="review-empty-panel">Plan adherence was not measured for this session.</div>
            )}
          </section>

          <section className="review-section review-section--verification">
            <div className="review-section__heading">
              <div>
                <span>Proof, not claims</span>
                <h3>Verification</h3>
              </div>
              <p>Checks the session showed as passed, failed, or still missing.</p>
            </div>
            <div className="review-verification">
              <div className="review-verification__column review-verification__column--passed">
                <h4>Passed <span>{review.verification.passed.length}</span></h4>
                {review.verification.passed.length > 0 ? (
                  <ul>{review.verification.passed.map((item, index) => <li key={`passed-${index}`}>{item}</li>)}</ul>
                ) : <p>None observed</p>}
              </div>
              <div className="review-verification__column review-verification__column--failed">
                <h4>Failed <span>{review.verification.failed.length}</span></h4>
                {review.verification.failed.length > 0 ? (
                  <ul>{review.verification.failed.map((item, index) => <li key={`failed-${index}`}>{item}</li>)}</ul>
                ) : <p>None observed</p>}
              </div>
              <div className="review-verification__column review-verification__column--missing">
                <h4>Missing <span>{review.verification.missing.length}</span></h4>
                {review.verification.missing.length > 0 ? (
                  <ul>{review.verification.missing.map((item, index) => <li key={`missing-${index}`}>{item}</li>)}</ul>
                ) : <p>No gaps identified</p>}
              </div>
            </div>
          </section>
        </main>

        <aside className="review-aside">
          <section className="review-side-card review-side-card--actions">
            <span className="review-eyebrow">Continue with clarity</span>
            <h3>Next actions</h3>
            {review.nextActions.length > 0 ? (
              <ol>
                {review.nextActions.map((action, index) => (
                  <li key={`action-${index}`}>
                    <span>{index + 1}</span>
                    <p>{action}</p>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="review-side-card__empty">No next action was supported by the evidence.</p>
            )}
          </section>

          {review.handoffPrompt && (
            <section className="review-side-card review-side-card--handoff">
              <div className="review-side-card__heading">
                <div>
                  <span className="review-eyebrow">Ready to paste</span>
                  <h3>Handoff</h3>
                </div>
                <button type="button" className="btn btn-sm btn-secondary" onClick={handleCopy}>
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre>{review.handoffPrompt}</pre>
            </section>
          )}

          {review.limitations.length > 0 && (
            <section className="review-side-card review-side-card--limitations">
              <span className="review-eyebrow">Read with care</span>
              <h3>Limitations</h3>
              <ul>{review.limitations.map((item, index) => <li key={`limitation-${index}`}>{item}</li>)}</ul>
            </section>
          )}

          <button type="button" className="btn btn-secondary review-regenerate" onClick={handleAnalyze} disabled={loadState === 'generating'}>
            {loadState === 'generating' ? 'Organizing evidence…' : 'Regenerate with Qwen'}
          </button>
          {error && <div className="review-inline-error" role="alert">{error}</div>}
        </aside>
      </div>
    </div>
  );
}
