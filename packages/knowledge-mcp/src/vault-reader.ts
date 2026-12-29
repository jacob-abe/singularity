import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectPromptInjection, parseKnowledgeNode, type KnowledgeNode } from '@singularity/knowledge';

export interface VaultSnapshot {
  root: string;
  nodes: KnowledgeNode[];
  loadedAt: string;
  filesScanned: number;
  rejectedFiles: number;
  fingerprint: string;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function walkMarkdown(root: string, current: string, output: string[]): void {
  if (!inside(root, current)) throw new Error('Knowledge vault path escaped its root');
  try {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Refusing to read a symlinked knowledge directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const candidate = path.join(current, entry.name);
    if (!inside(root, candidate)) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === 'quarantine' || entry.name === 'legacy' || entry.name === '.trash') continue;
      walkMarkdown(root, candidate, output);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      if (output.length >= 50_000) throw new Error('Knowledge vault exceeds the safe file limit');
      output.push(candidate);
    }
  }
}

function statFingerprint(files: string[]): string {
  return files.map((file) => {
    const stat = fs.statSync(file);
    return `${file}:${stat.size}:${stat.mtimeMs}`;
  }).join('|');
}

/** Reads authoritative Markdown only. SQLite and deprecated ~/.singularity/codex are never consulted. */
export function loadVaultSnapshot(vaultRoot: string): VaultSnapshot {
  const root = path.resolve(vaultRoot);
  const files: string[] = [];
  walkMarkdown(root, path.join(root, 'projects'), files);
  files.sort();
  const nodes: KnowledgeNode[] = [];
  let rejectedFiles = 0;
  for (const file of files) {
    try {
      if (fs.statSync(file).size > 2_000_000) {
        rejectedFiles += 1;
        continue;
      }
      const node = parseKnowledgeNode(fs.readFileSync(file, 'utf8'));
      if (node.scopeResolution !== 'resolved') {
        rejectedFiles += 1;
        continue;
      }
      if (detectPromptInjection(`${node.title}\n${node.summary}\n${node.body}`).length > 0) {
        rejectedFiles += 1;
        continue;
      }
      const trustedEvidence = node.evidence.filter((evidence) => evidence.trust === 'trusted' && !evidence.quarantineReasons?.length);
      if (node.evidence.length > 0 && trustedEvidence.length === 0) {
        rejectedFiles += 1;
        continue;
      }
      nodes.push({ ...node, evidence: trustedEvidence });
    } catch {
      rejectedFiles += 1;
    }
  }
  return {
    root,
    nodes,
    loadedAt: new Date().toISOString(),
    filesScanned: files.length,
    rejectedFiles,
    fingerprint: statFingerprint(files),
  };
}
