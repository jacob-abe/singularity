import * as path from 'path';
import { createStableProjectId, createStableRepoId, createStableScopeCandidateId } from './identity';
import { redactSecrets, secureEvidenceRef } from './security';
import type {
  ProjectRef,
  RepoRef,
  ScopeCandidate,
  ScopeDiscoveryEvidence,
} from './types';

export interface ScopeObservation extends ScopeDiscoveryEvidence {
  scope: 'project' | 'repo';
  projectCandidateId?: string;
  confidence?: number;
}

function normalizedRoot(root?: string): string | undefined {
  return root ? path.resolve(root) : undefined;
}

function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

/**
 * Fresh-install discovery registry. Observations remain quarantined candidates;
 * only confirm() emits a ProjectRef/RepoRef eligible for vault configuration.
 */
export class ScopeDiscoveryRegistry {
  private readonly candidates = new Map<string, ScopeCandidate>();

  observe(input: ScopeObservation): ScopeCandidate {
    const root = normalizedRoot(input.observedRoot);
    const remote = input.observedRemote?.trim();
    const alias = input.observedName?.trim();
    const candidateId = createStableScopeCandidateId({
      scope: input.scope,
      root,
      remote,
      alias,
      projectCandidateId: input.projectCandidateId,
    });
    const timestamp = new Date(input.timestamp).toISOString();
    const evidence = secureEvidenceRef({
      sessionId: input.sessionId,
      timestamp,
      provider: input.provider,
      threadId: input.threadId,
      excerpt: input.excerpt,
      trust: input.trust,
    });
    const existing = this.candidates.get(candidateId);
    const aliases = [...new Set([...(existing?.aliases ?? []), ...(alias ? [alias] : [])])];
    const candidate: ScopeCandidate = {
      candidateId,
      scope: input.scope,
      projectCandidateId: input.projectCandidateId,
      root,
      remote: remote ? redactSecrets(remote).text : undefined,
      aliases,
      confidence: Math.max(existing?.confidence ?? 0, Math.min(1, Math.max(0, input.confidence ?? 0.5))),
      status: existing?.status === 'confirmed' ? 'confirmed' : 'unresolved',
      evidence: [...(existing?.evidence ?? []), { ...input, ...evidence, timestamp }],
      resolvedId: existing?.resolvedId,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.candidates.set(candidateId, candidate);
    this.recomputeAmbiguities();
    return this.require(candidateId);
  }

  confirm(candidateId: string, confirmedRoot?: string): ProjectRef | RepoRef {
    const candidate = this.require(candidateId);
    if (candidate.status === 'merged' || candidate.status === 'rejected') throw new Error('Cannot confirm an inactive candidate');
    if (candidate.scope === 'repo') {
      if (!candidate.projectCandidateId) throw new Error('Repo confirmation requires a project candidate');
      const project = this.require(candidate.projectCandidateId);
      if (project.scope !== 'project' || project.status !== 'confirmed') {
        throw new Error('Repo confirmation requires a confirmed project');
      }
    }
    const root = normalizedRoot(confirmedRoot ?? candidate.root);
    if (!root) throw new Error('Confirmation requires an absolute root');
    const aliases = [...candidate.aliases];
    const resolvedId = candidate.scope === 'project'
      ? createStableProjectId(root)
      : createStableRepoId(root, candidate.remote);
    this.candidates.set(candidateId, {
      ...candidate,
      root,
      resolvedId,
      status: 'confirmed',
      ambiguityCandidateIds: undefined,
      confidence: 1,
      updatedAt: new Date().toISOString(),
    });
    if (candidate.scope === 'project') return { id: resolvedId, root, aliases };
    return { id: resolvedId, root, remote: candidate.remote, aliases };
  }

  merge(sourceCandidateId: string, targetCandidateId: string): ScopeCandidate {
    if (sourceCandidateId === targetCandidateId) throw new Error('Cannot merge a candidate into itself');
    const source = this.require(sourceCandidateId);
    const target = this.require(targetCandidateId);
    if (source.scope !== target.scope || source.projectCandidateId !== target.projectCandidateId) {
      throw new Error('Cannot merge candidates from different scopes or projects');
    }
    const updatedTarget: ScopeCandidate = {
      ...target,
      aliases: [...new Set([...target.aliases, ...source.aliases])],
      evidence: [...target.evidence, ...source.evidence],
      confidence: Math.max(target.confidence, source.confidence),
      updatedAt: new Date().toISOString(),
    };
    this.candidates.set(targetCandidateId, updatedTarget);
    this.candidates.set(sourceCandidateId, {
      ...source,
      status: 'merged',
      mergedIntoCandidateId: targetCandidateId,
      updatedAt: updatedTarget.updatedAt,
    });
    this.recomputeAmbiguities();
    return this.require(targetCandidateId);
  }

  reject(candidateId: string): void {
    const candidate = this.require(candidateId);
    this.candidates.set(candidateId, { ...candidate, status: 'rejected', updatedAt: new Date().toISOString() });
    this.recomputeAmbiguities();
  }

  list(): ScopeCandidate[] {
    return [...this.candidates.values()].map(candidate => structuredClone(candidate));
  }

  private require(candidateId: string): ScopeCandidate {
    const candidate = this.candidates.get(candidateId);
    if (!candidate) throw new Error(`Unknown scope candidate: ${candidateId}`);
    return structuredClone(candidate);
  }

  private recomputeAmbiguities(): void {
    const active = [...this.candidates.values()].filter(candidate => !['merged', 'rejected', 'confirmed'].includes(candidate.status));
    for (const candidate of active) {
      const aliases = new Set(candidate.aliases.map(normalizeAlias));
      const conflicts = active.filter(other => other.candidateId !== candidate.candidateId
        && other.scope === candidate.scope
        && other.projectCandidateId === candidate.projectCandidateId
        && other.aliases.some(alias => aliases.has(normalizeAlias(alias))));
      this.candidates.set(candidate.candidateId, {
        ...candidate,
        status: conflicts.length ? 'ambiguous' : 'unresolved',
        ambiguityCandidateIds: conflicts.length ? conflicts.map(item => item.candidateId).sort() : undefined,
      });
    }
  }
}
