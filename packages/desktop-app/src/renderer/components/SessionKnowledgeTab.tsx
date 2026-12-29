import React, { useEffect, useState } from 'react';
import type { KnowledgeNodeSummary, KnowledgeSessionData } from '../../shared/types';
import { LoadingState } from './LoadingState';

interface KnowledgeCategory {
  kind: string;
  label: string;
  mark: string;
  count: number;
  evidenceCount: number;
  lead: KnowledgeNodeSummary;
}

const CATEGORY_PRESENTATION: Record<string, { label: string; mark: string; priority: number }> = {
  decision: { label: 'Decisions', mark: 'DE', priority: 0 },
  failure_fix: { label: 'Fixes & learnings', mark: 'FX', priority: 1 },
  constraint: { label: 'Constraints', mark: 'CO', priority: 2 },
  architecture: { label: 'Architecture', mark: 'AR', priority: 3 },
  procedure: { label: 'Procedures', mark: 'PR', priority: 4 },
  pattern: { label: 'Patterns', mark: 'PA', priority: 5 },
  verification: { label: 'Verification', mark: 'VE', priority: 6 },
  release: { label: 'Releases', mark: 'RE', priority: 7 },
};

const MAJOR_KNOWLEDGE_PRIORITY = [
  'decision',
  'failure_fix',
  'constraint',
  'architecture',
  'procedure',
  'pattern',
  'verification',
  'release',
];

function presentationFor(kind: string): { label: string; mark: string; priority: number } {
  return CATEGORY_PRESENTATION[kind] ?? {
    label: kind.replaceAll('_', ' '),
    mark: kind.slice(0, 2).toUpperCase(),
    priority: 99,
  };
}

function compareNodes(left: KnowledgeNodeSummary, right: KnowledgeNodeSummary): number {
  const leftPriority = MAJOR_KNOWLEDGE_PRIORITY.indexOf(left.kind);
  const rightPriority = MAJOR_KNOWLEDGE_PRIORITY.indexOf(right.kind);
  const kindDifference = (leftPriority < 0 ? 99 : leftPriority) - (rightPriority < 0 ? 99 : rightPriority);
  if (kindDifference !== 0) return kindDifference;
  if (right.evidenceCount !== left.evidenceCount) return right.evidenceCount - left.evidenceCount;
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}

function majorKnowledge(nodes: KnowledgeNodeSummary[]): KnowledgeNodeSummary | undefined {
  const current = nodes.filter((node) => node.lifecycle === 'active');
  const candidates = current.length > 0 ? current : nodes;
  const durable = candidates.filter((node) => (
    node.kind !== 'file_structure'
    && node.kind !== 'session'
    && !/project map$/i.test(node.title)
  ));
  if (durable.length > 0) return [...durable].sort(compareNodes)[0];
  return [...candidates].sort(compareNodes)[0];
}

function knowledgeCategories(nodes: KnowledgeNodeSummary[]): KnowledgeCategory[] {
  const grouped = new Map<string, KnowledgeNodeSummary[]>();
  for (const node of nodes) {
    const group = grouped.get(node.kind) ?? [];
    group.push(node);
    grouped.set(node.kind, group);
  }

  return [...grouped.entries()]
    .map(([kind, group]) => {
      const presentation = presentationFor(kind);
      const ordered = [...group].sort((left, right) => {
        if (right.evidenceCount !== left.evidenceCount) return right.evidenceCount - left.evidenceCount;
        return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
      });
      return {
        kind,
        label: presentation.label,
        mark: presentation.mark,
        count: group.length,
        evidenceCount: group.reduce((total, node) => total + node.evidenceCount, 0),
        lead: ordered[0],
      };
    })
    .sort((left, right) => presentationFor(left.kind).priority - presentationFor(right.kind).priority);
}

export function SessionKnowledgeTab({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<KnowledgeSessionData | null>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    window.singularity.knowledge.session(sessionId)
      .then((next) => { if (active) setData(next); })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : 'Knowledge capture is unavailable'); });
    return () => { active = false; };
  }, [sessionId]);

  if (error) return <div className="session-knowledge session-knowledge--empty">{error}</div>;
  if (data === undefined) return <LoadingState message="Loading captured knowledge…" />;
  if (!data) return <div className="session-knowledge session-knowledge--empty">This session has not entered the knowledge materializer yet.</div>;

  const categories = knowledgeCategories(data.nodes);
  const major = majorKnowledge(data.nodes);
  const evidenceCount = data.nodes.reduce((total, node) => total + node.evidenceCount, 0);

  return (
    <div className="session-knowledge">
      <header>
        <div>
          <span>Knowledge captured</span>
          <h2>What this session added</h2>
          {data.captureStatus === 'captured' && data.nodes.length > 0 && (
            <p>{data.nodes.length} entries across {categories.length} categories · {evidenceCount} evidence links</p>
          )}
        </div>
        <i className={`knowledge-lifecycle knowledge-lifecycle--${data.captureStatus === 'captured' ? 'active' : 'stale'}`}>
          {data.captureStatus}
        </i>
      </header>
      {data.captureStatus !== 'captured' ? (
        <div className="session-knowledge__quarantine">
          <strong>Needs a project match</strong>
          <p>{data.failure ?? 'Singularity could not prove a trustworthy project or repository boundary yet. It will try again as project evidence improves.'}</p>
        </div>
      ) : data.nodes.length === 0 ? (
        <div className="session-knowledge--empty">No durable working knowledge was established in this session. File touches and chat activity stay as evidence, not agent context.</div>
      ) : (
        <>
          {major && (
            <section className="session-knowledge__major" aria-labelledby="session-major-knowledge">
              <div className="session-knowledge__major-mark" aria-hidden="true">
                <span />
              </div>
              <div>
                <span>Major knowledge · {presentationFor(major.kind).label}</span>
                <h3 id="session-major-knowledge">{major.title}</h3>
                <p>{major.summary}</p>
                <small>{major.evidenceCount} supporting evidence {major.evidenceCount === 1 ? 'link' : 'links'}</small>
              </div>
            </section>
          )}

          <section className="session-knowledge__manifest" aria-labelledby="session-captured-categories">
            <div className="session-knowledge__section-heading">
              <div>
                <span>Captured by category</span>
                <h3 id="session-captured-categories">Knowledge manifest</h3>
              </div>
              <p>A compact inventory of the context this session left behind.</p>
            </div>
            <div className="session-knowledge__grid">
              {categories.map((category) => (
                <article key={category.kind}>
                  <div className="session-knowledge__category-topline">
                    <span className="session-knowledge__category-mark">{category.mark}</span>
                    <strong>{category.count}</strong>
                  </div>
                  <h4>{category.label}</h4>
                  <p title={category.lead.title}>{category.lead.title}</p>
                  <small>{category.evidenceCount} evidence {category.evidenceCount === 1 ? 'link' : 'links'}</small>
                </article>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
