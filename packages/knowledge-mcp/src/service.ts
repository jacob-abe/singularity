import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  KNOWLEDGE_STAGES,
  type EvidenceRef,
  type KnowledgeNode,
  type KnowledgeStage,
} from '@singularity/knowledge';
import { DEFAULT_VAULT_ROOT } from './runtime.js';
import { loadVaultSnapshot, type VaultSnapshot } from './vault-reader.js';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const MAX_QUERY_LENGTH = 2_000;
const MAX_BODY_LENGTH = 12_000;
const HISTORICAL = new Set(['stale', 'archived', 'superseded']);
const OPERATIONAL = new Set(['session', 'file_structure']);

export type TraversalScope = 'repo' | 'project';

export interface ScopeInput {
  project_id?: string;
  project_root?: string;
  repo_id?: string;
  repo_root?: string;
  traversal_scope?: TraversalScope;
  include_historical?: boolean;
}

export interface PrepareInput extends ScopeInput {
  stage: KnowledgeStage;
  task: string;
  files?: string[];
  branch?: string;
  head?: string;
  session_id?: string;
  limit?: number;
}

export interface SearchInput extends ScopeInput {
  query: string;
  stage?: KnowledgeStage;
  files?: string[];
  kinds?: string[];
  limit?: number;
}

export interface ReadInput extends ScopeInput { id: string }
export interface NeighborsInput extends ScopeInput { id: string; limit?: number }
export interface SessionInput extends ScopeInput { session_id: string; limit?: number }

interface ResolvedScope {
  projectId: string;
  projectRoot: string;
  repoId?: string;
  repoRoot?: string;
  traversalScope: TraversalScope;
  includeHistorical: boolean;
}

interface RankedNode { node: KnowledgeNode; score: number; reasons: string[] }

function boundedLimit(value?: number): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isFinite(value)) throw new Error('limit must be a finite number');
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(value)));
}

function canonicalRoot(value: string): string {
  const resolved = path.resolve(value);
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  if (value.length > MAX_QUERY_LENGTH) throw new Error(`${label} is too long`);
  return value.trim();
}

function tokens(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9_./-]{2,}/g) ?? [])].slice(0, 80);
}

function evidenceCitation(evidence: EvidenceRef): Record<string, unknown> {
  return {
    session_id: evidence.sessionId,
    timestamp: evidence.timestamp,
    provider: evidence.provider,
    thread_id: evidence.threadId,
    event_id: evidence.eventId,
    turn_index: evidence.turnIndex,
    excerpt: evidence.excerpt?.slice(0, 320),
    source_fingerprint: evidence.sourceFingerprint,
  };
}

function summary(node: KnowledgeNode, score?: number, reasons?: string[]): Record<string, unknown> {
  return {
    id: node.id,
    kind: node.kind,
    title: node.title,
    summary: node.summary,
    lifecycle: node.lifecycle,
    stages: node.stages,
    scope: node.scope,
    project_id: node.projectId,
    repo_id: node.repoId,
    branch: node.branch,
    head: node.head,
    tags: node.tags,
    updated_at: node.updatedAt,
    score,
    reasons,
    citations: node.evidence.slice(0, 5).map(evidenceCitation),
  };
}

export class KnowledgeToolService {
  private snapshot: VaultSnapshot;

  constructor(private readonly vaultRoot = process.env.SINGULARITY_KNOWLEDGE_ROOT ?? DEFAULT_VAULT_ROOT) {
    this.snapshot = loadVaultSnapshot(vaultRoot);
  }

  reload(): void {
    this.snapshot = loadVaultSnapshot(this.vaultRoot);
  }

  private scope(input: ScopeInput): ResolvedScope {
    this.reload();
    const nodes = this.snapshot.nodes;
    const projectRoot = input.project_root ? canonicalRoot(input.project_root) : undefined;
    const projectIds = new Set(nodes
      .filter((node) => (!input.project_id || node.projectId === input.project_id)
        && (!projectRoot || canonicalRoot(node.projectRoot) === projectRoot))
      .map((node) => node.projectId));
    if (!input.project_id && !projectRoot) throw new Error('Provide an exact project_id or project_root');
    if (projectIds.size !== 1) throw new Error(projectIds.size === 0 ? 'Project scope was not found' : 'Project scope is ambiguous');
    const projectId = [...projectIds][0];
    const projectNode = nodes.find((node) => node.projectId === projectId)!;

    const repoRoot = input.repo_root ? canonicalRoot(input.repo_root) : undefined;
    const repoIds = new Set(nodes
      .filter((node) => node.projectId === projectId && node.repoId
        && (!input.repo_id || node.repoId === input.repo_id)
        && (!repoRoot || (node.repoRoot && canonicalRoot(node.repoRoot) === repoRoot)))
      .map((node) => node.repoId as string));
    const repoRequested = Boolean(input.repo_id || repoRoot);
    if (repoRequested && repoIds.size !== 1) throw new Error(repoIds.size === 0 ? 'Repository scope was not found in this project' : 'Repository scope is ambiguous');
    const repoId = repoRequested ? [...repoIds][0] : undefined;
    const repoNode = repoId ? nodes.find((node) => node.projectId === projectId && node.repoId === repoId) : undefined;

    if (repoId && input.traversal_scope === 'project') {
      throw new Error('Cross-repository traversal requires project scope without a repository selector');
    }
    if (!repoId && input.traversal_scope !== 'project') {
      throw new Error('Set traversal_scope="project" explicitly for cross-repository project queries');
    }
    return {
      projectId,
      projectRoot: projectNode.projectRoot,
      repoId,
      repoRoot: repoNode?.repoRoot,
      traversalScope: repoId ? 'repo' : 'project',
      includeHistorical: input.include_historical === true,
    };
  }

  private visible(scope: ResolvedScope): KnowledgeNode[] {
    return this.snapshot.nodes.filter((node) => {
      if (node.projectId !== scope.projectId || node.scopeResolution !== 'resolved') return false;
      if (OPERATIONAL.has(node.kind)) return false;
      if (!scope.includeHistorical && HISTORICAL.has(node.lifecycle)) return false;
      if (scope.traversalScope === 'repo') {
        return node.scope === 'project' || (node.scope === 'repo' && node.repoId === scope.repoId);
      }
      return true;
    });
  }

  private ranked(nodes: KnowledgeNode[], query: string, options: { stage?: KnowledgeStage; files?: string[]; kinds?: string[]; branch?: string; head?: string; sessionId?: string } = {}): RankedNode[] {
    const queryTokens = tokens(query);
    const wantedPaths = (options.files ?? []).map((file) => file.toLowerCase());
    return nodes.map((node): RankedNode => {
      const haystack = `${node.title}\n${node.summary}\n${node.body}\n${node.tags.join(' ')}`.toLowerCase();
      const haystackTokens = new Set(tokens(haystack));
      const reasons: string[] = [];
      let score = 0;
      const hits = queryTokens.filter((token) => haystackTokens.has(token)
        || (token.length >= 4 && [...haystackTokens].some((candidate) => candidate.startsWith(token) || token.startsWith(candidate))));
      if (hits.length) {
        score += hits.length * 3 + (hits.length / Math.max(1, queryTokens.length)) * 8;
        reasons.push(`matched ${hits.slice(0, 6).join(', ')}`);
      }
      if (options.stage && node.stages.includes(options.stage)) { score += 8; reasons.push(`stage ${options.stage}`); }
      if (options.kinds?.includes(node.kind)) { score += 5; reasons.push(`kind ${node.kind}`); }
      const pathHit = wantedPaths.some((file) => haystack.includes(file));
      if (pathHit) { score += 7; reasons.push('file context'); }
      if (options.branch && node.branch === options.branch) { score += 2; reasons.push('same branch'); }
      if (options.head && node.head === options.head) { score += 3; reasons.push('same git head'); }
      if (options.sessionId && node.evidence.some((entry) => entry.sessionId === options.sessionId)) { score += 7; reasons.push('same session'); }
      if (node.lifecycle === 'contested') { score -= 2; reasons.push('contested'); }
      return { node, score, reasons };
    }).filter((item) => item.score > 0 || queryTokens.length === 0)
      .sort((a, b) => b.score - a.score || b.node.updatedAt.localeCompare(a.node.updatedAt));
  }

  prepare(input: PrepareInput): Record<string, unknown> {
    if (!KNOWLEDGE_STAGES.includes(input.stage)) throw new Error('Invalid knowledge stage');
    const task = requiredText(input.task, 'task');
    const scope = this.scope(input);
    const ranked = this.ranked(this.visible(scope), task, {
      stage: input.stage, files: input.files, branch: input.branch, head: input.head, sessionId: input.session_id,
    }).slice(0, boundedLimit(input.limit));
    return {
      stage: input.stage,
      task,
      scope: this.publicScope(scope),
      instruction: 'Use these evidence-backed notes as context, verify drift-prone claims against the current repository, and cite node IDs when acting on them.',
      results: ranked.map((item) => summary(item.node, item.score, item.reasons)),
      coverage: this.coverage(this.visible(scope)),
      generated_at: new Date().toISOString(),
    };
  }

  search(input: SearchInput): Record<string, unknown> {
    const query = requiredText(input.query, 'query');
    const scope = this.scope(input);
    const visible = this.visible(scope).filter((node) => !input.kinds?.length || input.kinds.includes(node.kind));
    const ranked = this.ranked(visible, query, { stage: input.stage, files: input.files, kinds: input.kinds })
      .slice(0, boundedLimit(input.limit));
    return { query, scope: this.publicScope(scope), results: ranked.map((item) => summary(item.node, item.score, item.reasons)) };
  }

  read(input: ReadInput): Record<string, unknown> {
    const id = requiredText(input.id, 'id');
    const scope = this.scope(input);
    const node = this.visible(scope).find((candidate) => candidate.id === id);
    if (!node) throw new Error('Knowledge node was not found in the requested scope');
    return {
      ...summary(node),
      body: node.body.slice(0, MAX_BODY_LENGTH),
      body_truncated: node.body.length > MAX_BODY_LENGTH,
      relations: node.relations,
      citations: node.evidence.slice(0, 20).map(evidenceCitation),
      scope: this.publicScope(scope),
    };
  }

  neighbors(input: NeighborsInput): Record<string, unknown> {
    const id = requiredText(input.id, 'id');
    const scope = this.scope(input);
    const visible = this.visible(scope);
    const source = visible.find((node) => node.id === id);
    if (!source) throw new Error('Knowledge node was not found in the requested scope');
    const output: Array<Record<string, unknown>> = [];
    for (const relation of source.relations) {
      const target = visible.find((node) => node.id === relation.targetId);
      if (target) output.push({ direction: 'outgoing', relation: relation.type, note: relation.note, node: summary(target) });
    }
    for (const node of visible) {
      for (const relation of node.relations.filter((entry) => entry.targetId === id)) {
        output.push({ direction: 'incoming', relation: relation.type, note: relation.note, node: summary(node) });
      }
    }
    return { id, scope: this.publicScope(scope), neighbors: output.slice(0, boundedLimit(input.limit)) };
  }

  session(input: SessionInput): Record<string, unknown> {
    const sessionId = requiredText(input.session_id, 'session_id');
    const scope = this.scope(input);
    const nodes = this.visible(scope).filter((node) => node.id === sessionId
      || (node.kind === 'session' && node.evidence.some((entry) => entry.sessionId === sessionId))
      || node.evidence.some((entry) => entry.sessionId === sessionId));
    return { session_id: sessionId, scope: this.publicScope(scope), results: nodes.slice(0, boundedLimit(input.limit)).map((node) => summary(node)) };
  }

  status(input: ScopeInput = {}): Record<string, unknown> {
    this.reload();
    if (input.project_id || input.project_root) {
      const scope = this.scope({
        ...input,
        traversal_scope: input.traversal_scope ?? (input.repo_id || input.repo_root ? 'repo' : 'project'),
      });
      const nodes = this.visible(scope);
      return { healthy: true, vault_root: this.snapshot.root, scope: this.publicScope(scope), ...this.snapshotStatus(), coverage: this.coverage(nodes) };
    }
    const projects = new Map<string, { root: string; nodes: number; repos: Set<string> }>();
    for (const node of this.snapshot.nodes) {
      const project = projects.get(node.projectId) ?? { root: node.projectRoot, nodes: 0, repos: new Set<string>() };
      project.nodes += 1;
      if (node.repoId) project.repos.add(node.repoId);
      projects.set(node.projectId, project);
    }
    return {
      healthy: true,
      vault_root: this.snapshot.root,
      ...this.snapshotStatus(),
      projects: [...projects].map(([id, value]) => ({ id, root: value.root, node_count: value.nodes, repo_count: value.repos.size })),
    };
  }

  private snapshotStatus(): Record<string, unknown> {
    return { loaded_at: this.snapshot.loadedAt, node_count: this.snapshot.nodes.length, files_scanned: this.snapshot.filesScanned, rejected_files: this.snapshot.rejectedFiles };
  }

  private publicScope(scope: ResolvedScope): Record<string, unknown> {
    return { project_id: scope.projectId, project_root: scope.projectRoot, repo_id: scope.repoId, repo_root: scope.repoRoot, traversal_scope: scope.traversalScope };
  }

  private coverage(nodes: KnowledgeNode[]): Record<string, unknown> {
    const stages = KNOWLEDGE_STAGES.filter((stage) => nodes.some((node) => node.stages.includes(stage)));
    return {
      node_count: nodes.length,
      session_count: new Set(nodes.flatMap((node) => node.evidence.map((entry) => entry.sessionId))).size,
      covered_stages: stages,
      missing_stages: KNOWLEDGE_STAGES.filter((stage) => !stages.includes(stage)),
      active_nodes: nodes.filter((node) => node.lifecycle === 'active').length,
      contested_nodes: nodes.filter((node) => node.lifecycle === 'contested').length,
    };
  }
}
