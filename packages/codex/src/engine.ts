/**
 * CodexEngine — core knowledge base engine.
 *
 * Manages a directory of markdown files as a searchable knowledge base.
 * Handles indexing, search, file watching, and persistence.
 */

import * as fs from 'fs';
import * as path from 'path';
import { CodexSearch } from './search';
import { parsePage, renderPage } from './parser';
import type { CodexPage, CodexStats, CodexEngineOptions, CodexSearchResult } from './types';

const INDEX_FILE = 'codex-search-index.json';
const INDEX_META_FILE = 'codex-index-meta.json';

/** Directories that contain codex pages */
const PAGE_DIRS = ['entities', 'patterns', 'decisions', 'sessions', 'synthesis'];

export class CodexEngine {
  private codexDir: string;
  private search: CodexSearch;
  private pages = new Map<string, CodexPage>();
  private watcher: unknown = null;
  private watchEnabled: boolean;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingUpdates = new Map<string, 'add' | 'change' | 'unlink'>();

  constructor(options: CodexEngineOptions) {
    this.codexDir = options.codexDir;
    this.search = new CodexSearch();
    this.watchEnabled = options.watch ?? false;
  }

  /**
   * Initialize the engine: ensure directories exist, load index,
   * scan for changes, start file watcher if enabled.
   */
  async init(): Promise<void> {
    // Ensure codex directory and subdirectories exist
    this.ensureDirectories();

    // Try to load persisted search index
    const loaded = this.loadPersistedIndex();

    if (!loaded) {
      // Full scan — build index from scratch
      await this.fullScan();
    } else {
      // Incremental scan — check for changed files since index was saved
      await this.incrementalScan();
    }

    // Start file watcher if enabled
    if (this.watchEnabled) {
      await this.startWatcher();
    }
  }

  /**
   * Search the codex with a query string.
   */
  query(queryStr: string, limit = 10): CodexSearchResult[] {
    return this.search.search(queryStr, limit);
  }

  /**
   * Read a specific page by its ID (relative path).
   */
  readPage(id: string): CodexPage | null {
    return this.pages.get(id) ?? null;
  }

  /**
   * Read a page's raw markdown content from disk.
   */
  readPageRaw(id: string): string | null {
    const filePath = path.join(this.codexDir, id);
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * List all pages, optionally filtered by type.
   */
  listPages(type?: string): CodexPage[] {
    const all = Array.from(this.pages.values());
    if (type) {
      return all.filter((p) => p.type === type);
    }
    return all;
  }

  /**
   * Write a page to disk and update the index.
   */
  writePage(id: string, page: Pick<CodexPage, 'title' | 'type' | 'tags' | 'sessions' | 'related'>, body: string): void {
    const filePath = path.join(this.codexDir, id);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const content = renderPage(page, body);
    fs.writeFileSync(filePath, content, 'utf-8');

    // Re-index
    const stat = fs.statSync(filePath);
    const parsed = parsePage(id, content, stat.mtimeMs);
    this.pages.set(id, parsed);
    this.search.replace(parsed);
    this.persistIndex();
  }

  /**
   * Delete a page from disk and the index.
   */
  deletePage(id: string): void {
    const filePath = path.join(this.codexDir, id);
    try {
      fs.unlinkSync(filePath);
    } catch {
      // File may not exist
    }
    this.pages.delete(id);
    this.search.remove(id);
    this.persistIndex();
  }

  /**
   * Compute backlinks: which pages link TO the given page.
   */
  getBacklinks(pageId: string): string[] {
    const slug = pageId.replace(/\.md$/, '').split('/').pop() ?? '';
    const backlinks: string[] = [];

    for (const [id, page] of this.pages) {
      if (id === pageId) continue;
      if (page.wikilinks.some((wl) => wl === slug || wl === pageId)) {
        backlinks.push(id);
      }
    }

    return backlinks;
  }

  /**
   * Get codex statistics.
   */
  getStats(): CodexStats {
    const pages = Array.from(this.pages.values());
    let totalSize = 0;
    for (const page of pages) {
      totalSize += Buffer.byteLength(page.body, 'utf-8');
    }

    // Read last compile time from log.md
    let lastCompiled: string | null = null;
    const logPath = path.join(this.codexDir, 'log.md');
    if (fs.existsSync(logPath)) {
      const logContent = fs.readFileSync(logPath, 'utf-8');
      const lastEntry = logContent.match(/^## \[(\d{4}-\d{2}-\d{2}[^\]]*)\]/m);
      lastCompiled = lastEntry ? lastEntry[1] : null;
    }

    return {
      totalPages: pages.length,
      entityCount: pages.filter((p) => p.type === 'entity').length,
      patternCount: pages.filter((p) => p.type === 'pattern').length,
      decisionCount: pages.filter((p) => p.type === 'decision').length,
      sessionCount: pages.filter((p) => p.type === 'session').length,
      synthesisCount: pages.filter((p) => p.type === 'synthesis').length,
      totalSizeBytes: totalSize,
      lastCompiled,
    };
  }

  /**
   * Append an entry to log.md.
   */
  appendLog(entry: string): void {
    const logPath = path.join(this.codexDir, 'log.md');
    const timestamp = new Date().toISOString().split('T')[0];
    const line = `## [${timestamp}] ${entry}\n\n`;

    if (fs.existsSync(logPath)) {
      fs.appendFileSync(logPath, line, 'utf-8');
    } else {
      fs.writeFileSync(logPath, `# Codex Log\n\n${line}`, 'utf-8');
    }
  }

  /**
   * Regenerate index.md from current pages.
   */
  updateIndexPage(): void {
    const pages = Array.from(this.pages.values());
    const byType = new Map<string, CodexPage[]>();

    for (const page of pages) {
      const list = byType.get(page.type) ?? [];
      list.push(page);
      byType.set(page.type, list);
    }

    const sections: string[] = [
      `# Codex Index\n`,
      `Last updated: ${new Date().toISOString().split('T')[0]} (${pages.length} pages)\n`,
    ];

    const typeOrder: Array<[string, string]> = [
      ['entity', 'Entities'],
      ['pattern', 'Patterns'],
      ['decision', 'Decisions'],
      ['session', 'Sessions'],
      ['synthesis', 'Synthesis'],
    ];

    for (const [type, label] of typeOrder) {
      const typePages = byType.get(type) ?? [];
      if (typePages.length === 0) continue;

      sections.push(`## ${label} (${typePages.length} pages)`);
      // Sort by updated date descending
      typePages.sort((a, b) => b.updated.localeCompare(a.updated));
      for (const page of typePages) {
        const tags = page.tags.length > 0 ? `, ${page.tags.join(', ')}` : '';
        sections.push(`- [${page.title}](${page.id}) — ${page.type}${tags}`);
      }
      sections.push('');
    }

    const indexPath = path.join(this.codexDir, 'index.md');
    fs.writeFileSync(indexPath, sections.join('\n'), 'utf-8');
  }

  /**
   * Stop the file watcher and persist the index.
   */
  async close(): Promise<void> {
    if (this.watcher) {
      const w = this.watcher as { close(): Promise<void> };
      await w.close();
      this.watcher = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.persistIndex();
  }

  /** The codex directory path */
  get dir(): string {
    return this.codexDir;
  }

  // ==========================================================================
  // Private
  // ==========================================================================

  private ensureDirectories(): void {
    if (!fs.existsSync(this.codexDir)) {
      fs.mkdirSync(this.codexDir, { recursive: true });
    }
    for (const dir of PAGE_DIRS) {
      const dirPath = path.join(this.codexDir, dir);
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
    }
  }

  private async fullScan(): Promise<void> {
    this.pages.clear();
    const files = this.findAllMarkdownFiles();

    for (const relPath of files) {
      const filePath = path.join(this.codexDir, relPath);
      try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const stat = fs.statSync(filePath);
        const page = parsePage(relPath, raw, stat.mtimeMs);
        this.pages.set(relPath, page);
        this.search.add(page);
      } catch {
        // Skip unparseable files
      }
    }

    this.persistIndex();
  }

  private async incrementalScan(): Promise<void> {
    const files = this.findAllMarkdownFiles();
    const indexed = new Set(this.pages.keys());

    for (const relPath of files) {
      const filePath = path.join(this.codexDir, relPath);
      try {
        const stat = fs.statSync(filePath);
        const existing = this.pages.get(relPath);

        if (!existing || stat.mtimeMs > existing.mtime) {
          // New or modified file — re-index
          const raw = fs.readFileSync(filePath, 'utf-8');
          const page = parsePage(relPath, raw, stat.mtimeMs);
          this.pages.set(relPath, page);
          this.search.replace(page);
        }

        indexed.delete(relPath);
      } catch {
        // Skip
      }
    }

    // Remove pages that no longer exist on disk
    for (const removed of indexed) {
      this.pages.delete(removed);
      this.search.remove(removed);
    }

    if (files.length > 0) {
      this.persistIndex();
    }
  }

  private findAllMarkdownFiles(): string[] {
    const files: string[] = [];

    for (const dir of PAGE_DIRS) {
      const dirPath = path.join(this.codexDir, dir);
      if (!fs.existsSync(dirPath)) continue;

      const entries = fs.readdirSync(dirPath);
      for (const entry of entries) {
        if (entry.endsWith('.md')) {
          files.push(`${dir}/${entry}`);
        }
      }
    }

    return files;
  }

  private persistIndex(): void {
    try {
      const indexPath = path.join(this.codexDir, INDEX_FILE);
      fs.writeFileSync(indexPath, this.search.serialize(), 'utf-8');

      // Save metadata (page map) separately for incremental scan
      const metaPath = path.join(this.codexDir, INDEX_META_FILE);
      const meta = Object.fromEntries(
        Array.from(this.pages.entries()).map(([id, page]) => [
          id,
          { mtime: page.mtime, title: page.title, type: page.type },
        ]),
      );
      fs.writeFileSync(metaPath, JSON.stringify(meta), 'utf-8');
    } catch {
      // Index persistence is best-effort
    }
  }

  private loadPersistedIndex(): boolean {
    const indexPath = path.join(this.codexDir, INDEX_FILE);
    const metaPath = path.join(this.codexDir, INDEX_META_FILE);

    if (!fs.existsSync(indexPath) || !fs.existsSync(metaPath)) {
      return false;
    }

    try {
      const indexJson = fs.readFileSync(indexPath, 'utf-8');
      this.search = CodexSearch.deserialize(indexJson);

      // Rebuild page map from disk (meta only has mtime/title/type)
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      for (const [id, info] of Object.entries(meta as Record<string, { mtime: number }>)) {
        const filePath = path.join(this.codexDir, id);
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, 'utf-8');
          const page = parsePage(id, raw, info.mtime);
          this.pages.set(id, page);
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  private async startWatcher(): Promise<void> {
    try {
      const chokidar = await import('chokidar');
      const w = chokidar.watch(this.codexDir, {
        ignored: /(^|[/\\])\.|codex-search-index\.json|codex-index-meta\.json/,
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
      });

      w.on('add', (p: string) => this.enqueue(p, 'add'));
      w.on('change', (p: string) => this.enqueue(p, 'change'));
      w.on('unlink', (p: string) => this.enqueue(p, 'unlink'));

      this.watcher = w;
    } catch {
      // chokidar not available — no watching
    }
  }

  private enqueue(filePath: string, event: 'add' | 'change' | 'unlink'): void {
    if (!filePath.endsWith('.md')) return;
    const relPath = path.relative(this.codexDir, filePath);
    this.pendingUpdates.set(relPath, event);

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.flush(), 300);
  }

  private flush(): void {
    const batch = new Map(this.pendingUpdates);
    this.pendingUpdates.clear();

    for (const [relPath, event] of batch) {
      if (event === 'unlink') {
        this.pages.delete(relPath);
        this.search.remove(relPath);
      } else {
        const filePath = path.join(this.codexDir, relPath);
        try {
          const raw = fs.readFileSync(filePath, 'utf-8');
          const stat = fs.statSync(filePath);
          const page = parsePage(relPath, raw, stat.mtimeMs);
          this.pages.set(relPath, page);
          this.search.replace(page);
        } catch {
          // Skip
        }
      }
    }

    this.persistIndex();
  }
}
