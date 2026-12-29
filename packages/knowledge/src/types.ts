export const KNOWLEDGE_KINDS = [
  'architecture',
  'decision',
  'constraint',
  'procedure',
  'pattern',
  'failure_fix',
  'verification',
  'release',
  'file_structure',
  'session',
] as const;

export type KnowledgeKind = typeof KNOWLEDGE_KINDS[number];

export const KNOWLEDGE_STAGES = [
  'discovery',
  'planning',
  'coding',
  'testing',
  'verification',
  'git',
  'release',
] as const;

export type KnowledgeStage = typeof KNOWLEDGE_STAGES[number];

export const KNOWLEDGE_LIFECYCLES = [
  'active',
  'superseded',
  'contested',
  'stale',
  'archived',
] as const;

export type KnowledgeLifecycle = typeof KNOWLEDGE_LIFECYCLES[number];

export const KNOWLEDGE_RELATIONS = [
  'depends_on',
  'implements',
  'supersedes',
  'contests',
  'reaffirms',
  'contradicts',
  'verified_by',
  'affects',
  'learned_from',
  'related_to',
] as const;

export type KnowledgeRelationType = typeof KNOWLEDGE_RELATIONS[number];
export type KnowledgeScope = 'project' | 'repo';
export type ScopeResolution = 'resolved' | 'unresolved';
export type EvidenceTrust = 'trusted' | 'untrusted';
export type KnowledgeOwnership = 'generated' | 'human';

export interface ProjectRef {
  id: string;
  root: string;
  aliases?: string[];
}

export interface RepoRef {
  id: string;
  root: string;
  remote?: string;
  branch?: string;
  head?: string;
  aliases?: string[];
}

export type DiscoveryStatus = 'unresolved' | 'ambiguous' | 'confirmed' | 'merged' | 'rejected';

export interface ScopeDiscoveryEvidence {
  sessionId: string;
  timestamp: string;
  provider?: string;
  threadId?: string;
  observedRoot?: string;
  observedRemote?: string;
  observedName?: string;
  excerpt?: string;
  trust: EvidenceTrust;
}

/** A candidate is never eligible for persistence until explicitly confirmed. */
export interface ScopeCandidate {
  candidateId: string;
  scope: KnowledgeScope;
  projectCandidateId?: string;
  root?: string;
  remote?: string;
  aliases: string[];
  confidence: number;
  status: DiscoveryStatus;
  evidence: ScopeDiscoveryEvidence[];
  resolvedId?: string;
  mergedIntoCandidateId?: string;
  ambiguityCandidateIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceRef {
  sessionId: string;
  timestamp: string;
  provider?: string;
  threadId?: string;
  eventId?: string;
  turnIndex?: number;
  excerpt?: string;
  trust: EvidenceTrust;
  quarantineReasons?: string[];
  /** Hashes allow maintenance to revalidate evidence without storing source payloads. */
  sourceFingerprint?: string;
  fileFingerprint?: string;
  gitFingerprint?: string;
}

export interface KnowledgeRelation {
  type: KnowledgeRelationType;
  targetId: string;
  note?: string;
}

/**
 * Markdown is authoritative. Every persisted node is independently useful and
 * contains enough provenance to trace its claims back to an observed session.
 */
export interface KnowledgeNode {
  schemaVersion: 1;
  id: string;
  kind: KnowledgeKind;
  title: string;
  summary: string;
  body: string;
  stages: KnowledgeStage[];
  lifecycle: KnowledgeLifecycle;
  scope: KnowledgeScope;
  scopeResolution: ScopeResolution;
  projectId: string;
  projectRoot: string;
  repoId?: string;
  repoRoot?: string;
  remote?: string;
  branch?: string;
  head?: string;
  tags: string[];
  evidence: EvidenceRef[];
  relations: KnowledgeRelation[];
  ownership: KnowledgeOwnership;
  confidence?: number;
  createdAt: string;
  updatedAt: string;
  lastConfirmedAt?: string;
  validFrom?: string;
  validTo?: string;
}

export interface KnowledgeSearchResult {
  node: KnowledgeNode;
  score: number;
  lexicalScore: number;
  reasons: string[];
  expandedFrom?: string;
}

export type TraversalScope = 'repo' | 'project';

export interface KnowledgeQueryScope {
  projectId: string;
  repoId?: string;
  /** Defaults to repo when repoId is supplied, otherwise project. */
  traversalScope?: TraversalScope;
}

export interface PrepareContextRequest extends KnowledgeQueryScope {
  stage: KnowledgeStage;
  task: string;
  paths?: string[];
  branch?: string;
  sessionId?: string;
  limit?: number;
  now?: string;
  /** Historical nodes remain queryable, but are excluded unless requested. */
  includeHistorical?: boolean;
}

export interface PreparedContext {
  projectId: string;
  repoId?: string;
  traversalScope: TraversalScope;
  stage: KnowledgeStage;
  task: string;
  results: KnowledgeSearchResult[];
  coverage: KnowledgeCoverage;
  generatedAt: string;
}

export interface KnowledgeCoverage {
  coveredStages: KnowledgeStage[];
  missingStages: KnowledgeStage[];
  stageRatio: number;
  coveredKinds: KnowledgeKind[];
  sourceSessions: number;
  unresolvedScope: number;
}

export interface RepoKnowledgeStats {
  repoId: string;
  nodeCount: number;
  sessionCount: number;
  byKind: Partial<Record<KnowledgeKind, number>>;
  byStage: Partial<Record<KnowledgeStage, number>>;
}

export interface ProjectKnowledgeStats {
  projectId: string;
  nodeCount: number;
  projectNodeCount: number;
  sessionCount: number;
  unresolvedScope: number;
  repos: Record<string, RepoKnowledgeStats>;
}

export interface KnowledgeStats {
  totalNodes: number;
  totalSessions: number;
  totalEvidence: number;
  trustedEvidence: number;
  untrustedEvidence: number;
  unresolvedScope: number;
  orphanNodes: number;
  byKind: Record<KnowledgeKind, number>;
  byStage: Record<KnowledgeStage, number>;
  byLifecycle: Record<KnowledgeLifecycle, number>;
  projects: Record<string, ProjectKnowledgeStats>;
}

export type KnowledgeMaintenanceActionType =
  | 'reconfirm'
  | 'reaffirm'
  | 'contest'
  | 'mark_stale'
  | 'archive'
  | 'restore'
  | 'supersede';

export interface KnowledgeMaintenanceAction {
  actionId: string;
  type: KnowledgeMaintenanceActionType;
  nodeId: string;
  priorLifecycle: KnowledgeLifecycle;
  nextLifecycle: KnowledgeLifecycle;
  reason: string;
  evidenceFingerprint?: string;
  performedAt: string;
  reversedAt?: string;
}

export interface GraphNeighbor {
  node: KnowledgeNode;
  relation: KnowledgeRelationType;
  direction: 'outgoing' | 'incoming';
}
