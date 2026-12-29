import * as path from 'path';
import { assertSafeId } from './identity';
import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_LIFECYCLES,
  KNOWLEDGE_RELATIONS,
  KNOWLEDGE_STAGES,
  type KnowledgeNode,
} from './types';

function assertDate(value: string | undefined, label: string): void {
  if (value !== undefined && Number.isNaN(Date.parse(value))) throw new Error(`Invalid ${label}`);
}

export function validateKnowledgeNode(node: KnowledgeNode): KnowledgeNode {
  if (node.schemaVersion !== 1) throw new Error('Unsupported knowledge schema version');
  assertSafeId(node.id, 'node id');
  assertSafeId(node.projectId, 'project id');
  if (!path.isAbsolute(node.projectRoot)) throw new Error('projectRoot must be absolute');
  if (!KNOWLEDGE_KINDS.includes(node.kind)) throw new Error(`Invalid knowledge kind: ${node.kind}`);
  if (!KNOWLEDGE_LIFECYCLES.includes(node.lifecycle)) throw new Error(`Invalid lifecycle: ${node.lifecycle}`);
  if (!node.title.trim() || !node.summary.trim()) throw new Error('Knowledge title and summary are required');
  if (node.scopeResolution !== 'resolved' && node.scopeResolution !== 'unresolved') throw new Error('Invalid scope resolution');
  if (node.scope === 'repo') {
    if (!node.repoId || !node.repoRoot) throw new Error('Repo-scoped knowledge requires repoId and repoRoot');
    assertSafeId(node.repoId, 'repo id');
    if (!path.isAbsolute(node.repoRoot)) throw new Error('repoRoot must be absolute');
  } else if (node.scope !== 'project') {
    throw new Error('Invalid knowledge scope');
  } else if (node.repoId || node.repoRoot) {
    throw new Error('Project-scoped knowledge cannot claim a repository');
  }
  if (node.confidence !== undefined && (node.confidence < 0 || node.confidence > 1)) throw new Error('confidence must be between 0 and 1');
  for (const stage of node.stages) if (!KNOWLEDGE_STAGES.includes(stage)) throw new Error(`Invalid stage: ${stage}`);
  for (const relation of node.relations) {
    if (!KNOWLEDGE_RELATIONS.includes(relation.type)) throw new Error(`Invalid relation: ${relation.type}`);
    assertSafeId(relation.targetId, 'relation target id');
  }
  for (const evidence of node.evidence) {
    if (!evidence.sessionId.trim()) throw new Error('Evidence sessionId is required');
    if (evidence.trust !== 'trusted' && evidence.trust !== 'untrusted') throw new Error('Invalid evidence trust');
    assertDate(evidence.timestamp, 'evidence timestamp');
  }
  assertDate(node.createdAt, 'createdAt');
  assertDate(node.updatedAt, 'updatedAt');
  assertDate(node.lastConfirmedAt, 'lastConfirmedAt');
  assertDate(node.validFrom, 'validFrom');
  assertDate(node.validTo, 'validTo');
  return node;
}
