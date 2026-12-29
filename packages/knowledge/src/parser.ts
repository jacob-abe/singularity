import matter from 'gray-matter';
import { secureKnowledgeNode } from './security';
import type { KnowledgeNode } from './types';
import { validateKnowledgeNode } from './validation';

const FRONTMATTER_KEYS: Array<[string, keyof KnowledgeNode]> = [
  ['schema_version', 'schemaVersion'], ['id', 'id'], ['kind', 'kind'], ['title', 'title'],
  ['summary', 'summary'], ['stages', 'stages'], ['lifecycle', 'lifecycle'], ['scope', 'scope'],
  ['scope_resolution', 'scopeResolution'], ['project_id', 'projectId'], ['project_root', 'projectRoot'],
  ['repo_id', 'repoId'], ['repo_root', 'repoRoot'], ['remote', 'remote'], ['branch', 'branch'], ['head', 'head'],
  ['tags', 'tags'], ['evidence', 'evidence'], ['relations', 'relations'], ['ownership', 'ownership'],
  ['confidence', 'confidence'], ['created_at', 'createdAt'], ['updated_at', 'updatedAt'],
  ['last_confirmed_at', 'lastConfirmedAt'], ['valid_from', 'validFrom'], ['valid_to', 'validTo'],
];

export function renderKnowledgeNode(input: KnowledgeNode): string {
  const node = validateKnowledgeNode(secureKnowledgeNode(input));
  const lines = ['---'];
  for (const [yamlKey, key] of FRONTMATTER_KEYS) {
    const value = node[key];
    if (value !== undefined) lines.push(`${yamlKey}: ${JSON.stringify(value)}`);
  }
  lines.push('---', '', node.body.trimEnd(), '');
  return lines.join('\n');
}

export function parseKnowledgeNode(raw: string): KnowledgeNode {
  const parsed = matter(raw);
  const values: Record<string, unknown> = { body: parsed.content.replace(/^\n/, '').trimEnd() };
  for (const [yamlKey, key] of FRONTMATTER_KEYS) values[key] = parsed.data[yamlKey];
  return validateKnowledgeNode(secureKnowledgeNode(values as unknown as KnowledgeNode));
}
