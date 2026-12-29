import { createHash, randomUUID } from 'crypto';
import type { KnowledgeLifecycle, KnowledgeMaintenanceAction, KnowledgeNode } from './types';

export function fingerprintEvidence(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function applyMaintenance(
  node: KnowledgeNode,
  nextLifecycle: KnowledgeLifecycle,
  reason: string,
  now = new Date().toISOString(),
  evidenceFingerprint?: string,
): { node: KnowledgeNode; action: KnowledgeMaintenanceAction } {
  const priorLifecycle = node.lifecycle;
  const type: KnowledgeMaintenanceAction['type'] = nextLifecycle === 'active'
    ? (priorLifecycle === 'archived' ? 'restore' : priorLifecycle === 'active' ? 'reconfirm' : 'reaffirm')
    : nextLifecycle === 'contested' ? 'contest'
      : nextLifecycle === 'stale' ? 'mark_stale'
        : nextLifecycle === 'archived' ? 'archive' : 'supersede';
  const action: KnowledgeMaintenanceAction = {
    actionId: `maintenance_${randomUUID().replace(/-/g, '')}`,
    type,
    nodeId: node.id, priorLifecycle, nextLifecycle, reason, performedAt: now, evidenceFingerprint,
  };
  return {
    node: { ...node, lifecycle: nextLifecycle, updatedAt: now, ...(nextLifecycle === 'active' ? { lastConfirmedAt: now } : {}) },
    action,
  };
}

/**
 * Advance generated knowledge that is absent from a complete corpus rebuild.
 * The first miss removes it from normal retrieval; a second complete miss
 * retires it into reversible history. Human-owned and terminal states are left
 * untouched.
 */
export function reconcileAbsentKnowledge(
  node: KnowledgeNode,
  now = new Date().toISOString(),
): { node: KnowledgeNode; action: KnowledgeMaintenanceAction } | null {
  if (node.ownership === 'human') return null;
  if (node.lifecycle === 'active') {
    return applyMaintenance(node, 'stale', 'Not reaffirmed by the latest complete session corpus.', now);
  }
  if (node.lifecycle === 'stale') {
    return applyMaintenance(node, 'archived', 'Automatically retired after two complete corpus reconciliations without reaffirmation.', now);
  }
  return null;
}

export function reverseMaintenance(
  node: KnowledgeNode,
  action: KnowledgeMaintenanceAction,
  now = new Date().toISOString(),
): { node: KnowledgeNode; action: KnowledgeMaintenanceAction } {
  if (action.nodeId !== node.id || action.reversedAt) throw new Error('Maintenance action cannot be reversed');
  return {
    node: { ...node, lifecycle: action.priorLifecycle, updatedAt: now },
    action: { ...action, reversedAt: now },
  };
}
