import { constants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { assertSafeId } from './identity';
import { parseKnowledgeNode, renderKnowledgeNode } from './parser';
import { KNOWLEDGE_KINDS, type KnowledgeKind, type KnowledgeNode, type ProjectRef, type RepoRef } from './types';

export interface KnowledgeVaultOptions {
  rootDir: string;
  project: ProjectRef;
  repos?: RepoRef[];
}

export interface UpdateNodeOptions {
  allowHumanOverwrite?: boolean;
}

export interface NodeSelector {
  id: string;
  kind: KnowledgeKind;
  scope: 'project' | 'repo';
  repoId?: string;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

export class KnowledgeVault {
  private rootDir: string;
  readonly project: ProjectRef;
  private readonly repos = new Map<string, RepoRef>();
  private canonicalRoot?: string;

  constructor(options: KnowledgeVaultOptions) {
    if (!path.isAbsolute(options.rootDir)) throw new Error('Knowledge vault rootDir must be absolute');
    assertSafeId(options.project.id, 'project id');
    if (!path.isAbsolute(options.project.root)) throw new Error('Project root must be absolute');
    this.rootDir = path.resolve(options.rootDir);
    this.project = { ...options.project, root: path.resolve(options.project.root) };
    for (const repo of options.repos ?? []) {
      assertSafeId(repo.id, 'repo id');
      if (!path.isAbsolute(repo.root)) throw new Error('Repo root must be absolute');
      if (this.repos.has(repo.id)) throw new Error(`Duplicate repo id: ${repo.id}`);
      this.repos.set(repo.id, { ...repo, root: path.resolve(repo.root) });
    }
  }

  async init(): Promise<void> {
    await fs.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    this.canonicalRoot = await fs.realpath(this.rootDir);
    this.rootDir = this.canonicalRoot;
    await fs.mkdir(this.projectBase(), { recursive: true, mode: 0o700 });
  }

  async createNode(node: KnowledgeNode): Promise<string> {
    this.assertNodeScope(node);
    const target = await this.safeTarget(this.selectorFor(node), true);
    try {
      await fs.access(target, constants.F_OK);
      throw new Error(`Knowledge node already exists: ${node.id}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.atomicWrite(target, renderKnowledgeNode(node));
    return target;
  }

  async updateNode(node: KnowledgeNode, options: UpdateNodeOptions = {}): Promise<string> {
    this.assertNodeScope(node);
    const target = await this.safeTarget(this.selectorFor(node), false);
    const existing = parseKnowledgeNode(await fs.readFile(target, 'utf8'));
    if (existing.id !== node.id || existing.projectId !== node.projectId || existing.repoId !== node.repoId) {
      throw new Error('Refusing to overwrite a mismatched knowledge node');
    }
    if (existing.ownership === 'human' && !options.allowHumanOverwrite) {
      throw new Error('Refusing to overwrite human-owned knowledge');
    }
    await this.atomicWrite(target, renderKnowledgeNode(node));
    return target;
  }

  async readNode(selector: NodeSelector): Promise<KnowledgeNode> {
    return parseKnowledgeNode(await fs.readFile(await this.safeTarget(selector, false), 'utf8'));
  }

  async loadAll(): Promise<KnowledgeNode[]> {
    await this.ensureInitialized();
    const nodes: KnowledgeNode[] = [];
    const locations: Array<{ scope: 'project' | 'repo'; repoId?: string; base: string }> = [
      { scope: 'project', base: path.join(this.projectBase(), 'project') },
      ...[...this.repos.values()].map(repo => ({ scope: 'repo' as const, repoId: repo.id, base: path.join(this.projectBase(), 'repos', repo.id) })),
    ];
    for (const location of locations) {
      for (const kind of KNOWLEDGE_KINDS) {
        const directory = path.join(location.base, kind);
        let entries: import('fs').Dirent[];
        try { entries = await fs.readdir(directory, { withFileTypes: true }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        for (const entry of entries) {
          if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) continue;
          const id = entry.name.slice(0, -3);
          const selector: NodeSelector = { id, kind, scope: location.scope, repoId: location.repoId };
          const node = await this.readNode(selector);
          this.assertNodeScope(node);
          if (node.kind !== kind || node.scope !== location.scope || node.repoId !== location.repoId) {
            throw new Error(`Knowledge node is stored in the wrong partition: ${entry.name}`);
          }
          nodes.push(node);
        }
      }
    }
    return nodes;
  }

  private selectorFor(node: KnowledgeNode): NodeSelector {
    return { id: node.id, kind: node.kind, scope: node.scope, repoId: node.repoId };
  }

  private projectBase(): string {
    return path.join(this.rootDir, 'projects', this.project.id);
  }

  private assertNodeScope(node: KnowledgeNode): void {
    assertSafeId(node.id, 'node id');
    if (node.scopeResolution !== 'resolved') throw new Error('Unresolved scope cannot be persisted');
    if (node.projectId !== this.project.id || !samePath(node.projectRoot, this.project.root)) {
      throw new Error('Knowledge node project does not match the configured vault');
    }
    if (node.scope === 'project') {
      if (node.repoId || node.repoRoot) throw new Error('Project node cannot claim a repository');
      return;
    }
    if (!node.repoId || !node.repoRoot) throw new Error('Repo node requires repoId and repoRoot');
    const repo = this.repos.get(node.repoId);
    if (!repo || !samePath(node.repoRoot, repo.root)) throw new Error('Knowledge node repository is not configured');
    if (node.remote && repo.remote && node.remote !== repo.remote) throw new Error('Knowledge node remote does not match repository');
  }

  private async safeTarget(selector: NodeSelector, createParent: boolean): Promise<string> {
    await this.ensureInitialized();
    assertSafeId(selector.id, 'node id');
    if (!KNOWLEDGE_KINDS.includes(selector.kind)) throw new Error('Invalid knowledge kind');
    let base: string;
    if (selector.scope === 'project') {
      if (selector.repoId) throw new Error('Project selector cannot include repoId');
      base = path.join(this.projectBase(), 'project');
    } else {
      if (!selector.repoId || !this.repos.has(selector.repoId)) throw new Error('Unknown repo selector');
      assertSafeId(selector.repoId, 'repo id');
      base = path.join(this.projectBase(), 'repos', selector.repoId);
    }
    const directory = path.join(base, selector.kind);
    if (createParent) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = path.resolve(directory, `${selector.id}.md`);
    this.assertContained(target);
    if (createParent || await this.exists(directory)) {
      const realDirectory = await fs.realpath(directory);
      this.assertContained(realDirectory);
    }
    if (await this.exists(target)) {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink()) throw new Error('Refusing to access a symlinked knowledge node');
      this.assertContained(await fs.realpath(target));
    }
    return target;
  }

  private assertContained(candidate: string): void {
    if (!this.canonicalRoot) throw new Error('Knowledge vault is not initialized');
    const relative = path.relative(this.canonicalRoot, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Knowledge path escapes vault root');
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    this.assertContained(temp);
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(temp, 'wx', 0o600);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temp, target);
      const directory = await fs.open(path.dirname(target), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await fs.unlink(temp).catch(() => undefined);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.canonicalRoot) await this.init();
  }

  private async exists(candidate: string): Promise<boolean> {
    try { await fs.access(candidate, constants.F_OK); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
}
