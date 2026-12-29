import type { KnowledgeKind } from './types';

export interface WorkingKnowledgeCandidate {
  kind: KnowledgeKind;
  title: string;
  summary: string;
}

/** Deterministic floor beneath model-based semantic extraction. */
export function isCrucialWorkingKnowledgeCandidate(candidate: WorkingKnowledgeCandidate): boolean {
  const title = candidate.title.replace(/\s+/g, ' ').trim();
  const summary = candidate.summary.replace(/\s+/g, ' ').trim();
  if (!title || summary.length < 25) return false;
  if (/^(?:verify|check|run|continue|finish|review|merge|push|deploy|ship|complete|investigate|confirm|implement|add|remove)\b/i.test(title)) return false;
  const combined = `${title} ${summary}`;
  if (/\b(?:status update|repair chain|all fixes are in|now passes|work is complete|milestone marked complete|started via nohup|currently running|built and deployed|was published|was deployed|tests? (?:are|is|were) green|created from .+ export|partial job completion|had to move in lockstep)\b/i.test(combined)) return false;
  if (/\b(?:sha\s+[a-f0-9]{7,40}|turn\s+\d+\/\d+)\b/i.test(combined)) return false;
  if (/\bpr\s*#\d+\b/i.test(combined)) return false;
  if (/\b\d+\s+(?:turns|rows|branches|messages|checks)\b/i.test(summary)) return false;
  if (candidate.kind === 'decision'
    && /^(?:create|update|fix|consolidate|move|add|remove)\b/i.test(title)) return false;
  if (candidate.kind === 'procedure'
    && /^(?:update|revert|document)\b/i.test(title)) return false;
  if (candidate.kind === 'failure_fix') {
    const hasFailure = /\b(?:fail|incorrect|bug|issue|root cause|broken|skip|error|truncate|regression)\w*\b/i.test(summary);
    const hasFix = /\b(?:fixed|resolved|prevented|corrected)\s+by\b|\b(?:fix|solution)\s+(?:is|was)\b/i.test(summary);
    if (!hasFailure || !hasFix) return false;
  }
  if (candidate.kind === 'pattern'
    && !/\b(?:must|should|always|never|only|requires?|workflow|process|convention|default|invariant)\b/i.test(summary)) return false;
  if (candidate.kind === 'release'
    && !/\b(?:must|should|always|never|only|requires?|workflow|process|sequence|promotion|constraint)\b/i.test(summary)) return false;
  return true;
}
