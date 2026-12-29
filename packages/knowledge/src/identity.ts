import { createHash } from 'crypto';
import * as path from 'path';
import type { KnowledgeKind, KnowledgeScope } from './types';

const SAFE_ID = /^[a-z][a-z0-9_]{2,95}$/;

function digest(parts: string[]): string {
  return createHash('sha256')
    .update(parts.map(part => part.trim().toLowerCase()).join('\0'))
    .digest('hex')
    .slice(0, 20);
}

export function createStableProjectId(projectRoot: string): string {
  const normalized = path.resolve(projectRoot);
  return `project_${digest([normalized])}`;
}

export function createStableRepoId(repoRoot: string, remote?: string): string {
  const normalized = remote?.trim() || path.resolve(repoRoot);
  return `repo_${digest([normalized])}`;
}

export function createStableKnowledgeId(input: {
  projectId: string;
  repoId?: string;
  scope: KnowledgeScope;
  kind: KnowledgeKind;
  canonicalKey: string;
}): string {
  const scopeKey = input.scope === 'repo' ? input.repoId : 'project';
  if (input.scope === 'repo' && !input.repoId) {
    throw new Error('Repo-scoped knowledge requires repoId');
  }
  return `knowledge_${digest([
    input.projectId,
    scopeKey ?? '',
    input.scope,
    input.kind,
    input.canonicalKey,
  ])}`;
}

export function createStableScopeCandidateId(input: {
  scope: KnowledgeScope;
  root?: string;
  remote?: string;
  alias?: string;
  projectCandidateId?: string;
}): string {
  const locator = input.remote?.trim() || (input.root ? path.resolve(input.root) : input.alias?.trim());
  if (!locator) throw new Error('Scope candidate requires a root, remote, or alias');
  return `candidate_${digest([input.scope, input.projectCandidateId ?? '', locator])}`;
}

export function assertSafeId(id: string, label = 'id'): void {
  if (!SAFE_ID.test(id)) {
    throw new Error(`Invalid ${label}: expected lowercase stable identifier`);
  }
}

export function isSafeId(id: string): boolean {
  return SAFE_ID.test(id);
}
