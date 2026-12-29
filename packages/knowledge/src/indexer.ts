import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_LIFECYCLES,
  KNOWLEDGE_STAGES,
  type GraphNeighbor,
  type KnowledgeCoverage,
  type KnowledgeLifecycle,
  type KnowledgeNode,
  type KnowledgeQueryScope,
  type KnowledgeSearchResult,
  type KnowledgeStats,
  type PrepareContextRequest,
  type PreparedContext,
  type TraversalScope,
} from './types';

export interface SearchOptions extends KnowledgeQueryScope {
  stage?: PrepareContextRequest['stage'];
  paths?: string[];
  branch?: string;
  sessionId?: string;
  limit?: number;
  now?: string;
  includeHistorical?: boolean;
  /** Session dossiers and file observations are provenance, not working context. */
  includeOperational?: boolean;
}

const HISTORICAL = new Set<KnowledgeLifecycle>(['stale', 'archived']);
const OPERATIONAL_KINDS = new Set<KnowledgeNode['kind']>(['session', 'file_structure']);
const LIFECYCLE_WEIGHT: Record<KnowledgeLifecycle, number> = {
  active: 1, contested: 0.7, superseded: 0.35, stale: 0.2, archived: 0.1,
};

function tokens(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9][a-z0-9_.\/-]{1,}/g) ?? [])];
}

function emptyCounts<T extends readonly string[]>(values: T): Record<T[number], number> {
  return Object.fromEntries(values.map(value => [value, 0])) as Record<T[number], number>;
}

function traversal(scope: KnowledgeQueryScope): TraversalScope {
  const result = scope.traversalScope ?? (scope.repoId ? 'repo' : 'project');
  if (result === 'repo' && !scope.repoId) throw new Error('Repo traversal requires repoId');
  return result;
}

export class KnowledgeIndex {
  private nodes = new Map<string, KnowledgeNode>();
  private incoming = new Map<string, Array<{ sourceId: string; type: KnowledgeNode['relations'][number]['type'] }>>();
  private weightedTokens = new Map<string, Map<string, number>>();

  constructor(nodes: KnowledgeNode[] = []) { this.rebuild(nodes); }

  rebuild(nodes: KnowledgeNode[]): void {
    this.nodes.clear();
    this.incoming.clear();
    this.weightedTokens.clear();
    for (const node of nodes) {
      if (this.nodes.has(node.id)) throw new Error(`Duplicate knowledge node id: ${node.id}`);
      this.nodes.set(node.id, structuredClone(node));
      const weights = new Map<string, number>();
      const add = (value: string, weight: number): void => {
        for (const token of tokens(value)) weights.set(token, (weights.get(token) ?? 0) + weight);
      };
      add(node.title, 5); add(node.summary, 3); add(node.body, 1);
      for (const tag of node.tags) add(tag, 4);
      this.weightedTokens.set(node.id, weights);
      for (const relation of node.relations) {
        const list = this.incoming.get(relation.targetId) ?? [];
        list.push({ sourceId: node.id, type: relation.type });
        this.incoming.set(relation.targetId, list);
      }
    }
  }

  search(query: string, options: SearchOptions): KnowledgeSearchResult[] {
    const queryTokens = tokens(query);
    const now = Date.parse(options.now ?? new Date().toISOString());
    const pathTokens = tokens((options.paths ?? []).join(' '));
    const results: KnowledgeSearchResult[] = [];
    for (const node of this.eligible(options)) {
      if (!options.includeOperational && OPERATIONAL_KINDS.has(node.kind)) continue;
      if (!options.includeHistorical && HISTORICAL.has(node.lifecycle)) continue;
      const weights = this.weightedTokens.get(node.id) ?? new Map();
      let lexicalScore = 0;
      for (const token of queryTokens) {
        lexicalScore += weights.get(token) ?? 0;
        for (const [candidate, weight] of weights) {
          if (candidate !== token && Math.min(candidate.length, token.length) >= 3
            && (candidate.startsWith(token) || token.startsWith(candidate))) lexicalScore += weight * 0.2;
        }
      }
      const reasons: string[] = [];
      let boost = 0;
      if (options.stage && node.stages.includes(options.stage)) { boost += 7; reasons.push(`stage:${options.stage}`); }
      if (pathTokens.some(token => weights.has(token))) { boost += 5; reasons.push('path'); }
      if (options.branch && node.branch === options.branch) { boost += 4; reasons.push('branch'); }
      if (options.sessionId && node.evidence.some(item => item.sessionId === options.sessionId)) { boost += 6; reasons.push('session'); }
      const confirmedAt = Date.parse(node.lastConfirmedAt ?? node.updatedAt);
      const ageDays = Number.isFinite(confirmedAt) ? Math.max(0, now - confirmedAt) / 86_400_000 : 365;
      const freshness = Math.max(0.35, Math.exp(-ageDays / 365));
      const score = (lexicalScore + boost) * LIFECYCLE_WEIGHT[node.lifecycle] * freshness;
      if (score > 0 || queryTokens.length === 0) {
        if (lexicalScore > 0) reasons.push('lexical');
        reasons.push(`lifecycle:${node.lifecycle}`, `freshness:${freshness.toFixed(2)}`);
        results.push({ node: structuredClone(node), score, lexicalScore, reasons });
      }
    }
    return results.sort((a, b) => b.score - a.score || b.node.updatedAt.localeCompare(a.node.updatedAt))
      .slice(0, options.limit ?? 20);
  }

  prepareContext(request: PrepareContextRequest): PreparedContext {
    const traversalScope = traversal(request);
    const primary = this.search(request.task, request);
    const byId = new Map(primary.map(result => [result.node.id, result]));
    for (const result of primary) {
      for (const neighbor of this.neighbors(result.node.id, request)) {
        if (!request.includeHistorical && HISTORICAL.has(neighbor.node.lifecycle)) continue;
        if (OPERATIONAL_KINDS.has(neighbor.node.kind)) continue;
        if (byId.has(neighbor.node.id)) continue;
        byId.set(neighbor.node.id, {
          node: neighbor.node,
          score: result.score * 0.3,
          lexicalScore: 0,
          reasons: [`one-hop:${neighbor.direction}:${neighbor.relation}`],
          expandedFrom: result.node.id,
        });
      }
    }
    const results = [...byId.values()].sort((a, b) => b.score - a.score).slice(0, request.limit ?? 20);
    return {
      projectId: request.projectId,
      repoId: request.repoId,
      traversalScope,
      stage: request.stage,
      task: request.task,
      results,
      coverage: this.getCoverage(request),
      generatedAt: new Date(request.now ?? Date.now()).toISOString(),
    };
  }

  getBySession(
    sessionId: string,
    scope: KnowledgeQueryScope,
    options: Pick<SearchOptions, 'includeHistorical' | 'includeOperational'> = {},
  ): KnowledgeNode[] {
    return this.eligible(scope)
      .filter(node => options.includeOperational || !OPERATIONAL_KINDS.has(node.kind))
      .filter(node => options.includeHistorical || !HISTORICAL.has(node.lifecycle))
      .filter(node => node.evidence.some(item => item.sessionId === sessionId))
      .map(node => structuredClone(node));
  }

  neighbors(id: string, scope: KnowledgeQueryScope): GraphNeighbor[] {
    const source = this.nodes.get(id);
    if (!source || !this.isEligible(source, scope)) return [];
    const result: GraphNeighbor[] = [];
    for (const relation of source.relations) {
      const node = this.nodes.get(relation.targetId);
      if (node && this.isEligible(node, scope)) result.push({ node: structuredClone(node), relation: relation.type, direction: 'outgoing' });
    }
    for (const incoming of this.incoming.get(id) ?? []) {
      const node = this.nodes.get(incoming.sourceId);
      if (node && this.isEligible(node, scope)) result.push({ node: structuredClone(node), relation: incoming.type, direction: 'incoming' });
    }
    return result;
  }

  getCoverage(scope: KnowledgeQueryScope): KnowledgeCoverage {
    const nodes = this.eligible(scope).filter(node => !OPERATIONAL_KINDS.has(node.kind));
    const coveredStages = KNOWLEDGE_STAGES.filter(stage => nodes.some(node => node.stages.includes(stage)));
    const sessions = new Set(nodes.flatMap(node => node.evidence.map(item => item.sessionId)));
    return {
      coveredStages,
      missingStages: KNOWLEDGE_STAGES.filter(stage => !coveredStages.includes(stage)),
      stageRatio: coveredStages.length / KNOWLEDGE_STAGES.length,
      coveredKinds: KNOWLEDGE_KINDS.filter(kind => nodes.some(node => node.kind === kind)),
      sourceSessions: sessions.size,
      unresolvedScope: nodes.filter(node => node.scopeResolution === 'unresolved').length,
    };
  }

  getStats(): KnowledgeStats {
    const byKind = emptyCounts(KNOWLEDGE_KINDS);
    const byStage = emptyCounts(KNOWLEDGE_STAGES);
    const byLifecycle = emptyCounts(KNOWLEDGE_LIFECYCLES);
    const sessions = new Set<string>();
    const projects: KnowledgeStats['projects'] = {};
    let totalEvidence = 0, trustedEvidence = 0, unresolvedScope = 0, orphanNodes = 0;
    for (const node of this.nodes.values()) {
      byKind[node.kind]++; byLifecycle[node.lifecycle]++;
      for (const stage of node.stages) byStage[stage]++;
      totalEvidence += node.evidence.length;
      trustedEvidence += node.evidence.filter(item => item.trust === 'trusted').length;
      for (const evidence of node.evidence) sessions.add(evidence.sessionId);
      if (node.scopeResolution === 'unresolved') unresolvedScope++;
      if (node.relations.length === 0 && (this.incoming.get(node.id)?.length ?? 0) === 0) orphanNodes++;
      const project = projects[node.projectId] ?? {
        projectId: node.projectId, nodeCount: 0, projectNodeCount: 0, sessionCount: 0, unresolvedScope: 0, repos: {},
      };
      project.nodeCount++;
      if (node.scope === 'project') project.projectNodeCount++;
      if (node.scopeResolution === 'unresolved') project.unresolvedScope++;
      if (node.repoId) {
        const repo = project.repos[node.repoId] ?? { repoId: node.repoId, nodeCount: 0, sessionCount: 0, byKind: {}, byStage: {} };
        repo.nodeCount++; repo.byKind[node.kind] = (repo.byKind[node.kind] ?? 0) + 1;
        for (const stage of node.stages) repo.byStage[stage] = (repo.byStage[stage] ?? 0) + 1;
        project.repos[node.repoId] = repo;
      }
      projects[node.projectId] = project;
    }
    for (const [projectId, project] of Object.entries(projects)) {
      const projectNodes = [...this.nodes.values()].filter(node => node.projectId === projectId);
      project.sessionCount = new Set(projectNodes.flatMap(node => node.evidence.map(item => item.sessionId))).size;
      for (const repo of Object.values(project.repos)) {
        repo.sessionCount = new Set(projectNodes.filter(node => node.repoId === repo.repoId).flatMap(node => node.evidence.map(item => item.sessionId))).size;
      }
    }
    return {
      totalNodes: this.nodes.size, totalSessions: sessions.size, totalEvidence, trustedEvidence,
      untrustedEvidence: totalEvidence - trustedEvidence, unresolvedScope, orphanNodes,
      byKind, byStage, byLifecycle, projects,
    };
  }

  private eligible(scope: KnowledgeQueryScope): KnowledgeNode[] {
    traversal(scope);
    return [...this.nodes.values()].filter(node => this.isEligible(node, scope));
  }

  private isEligible(node: KnowledgeNode, scope: KnowledgeQueryScope): boolean {
    if (node.projectId !== scope.projectId) return false;
    if (traversal(scope) === 'project') return true;
    return node.scope === 'project' || node.repoId === scope.repoId;
  }
}
