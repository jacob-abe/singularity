/**
 * MiniSearch wrapper for the codex knowledge base.
 *
 * Provides full-text search with field weighting, recency boost,
 * incremental updates, and JSON persistence.
 */

import MiniSearch from 'minisearch';
import type { CodexPage, CodexSearchResult } from './types';

/** Fields indexed by MiniSearch */
const SEARCH_FIELDS = ['title', 'tags', 'headings', 'body'] as const;

/** Fields stored alongside documents (available in results without re-reading) */
const STORED_FIELDS = ['title', 'tags', 'type', 'mtime', 'wikilinks'] as const;

export class CodexSearch {
  private engine: MiniSearch<CodexPage>;

  constructor() {
    this.engine = new MiniSearch<CodexPage>({
      fields: [...SEARCH_FIELDS],
      storeFields: [...STORED_FIELDS],
      idField: 'id',
      tokenize: (text: string) =>
        text.toLowerCase().split(/[\s\-/_.,:;!?()[\]{}]+/).filter(Boolean),
      processTerm: (term: string) => (term.length > 1 ? term : null),
    });
  }

  /** Add a document to the index */
  add(page: CodexPage): void {
    this.engine.add(page);
  }

  /** Remove a document by ID */
  remove(id: string): void {
    try {
      this.engine.discard(id);
    } catch {
      // Document may not exist in index
    }
  }

  /** Replace a document (remove + add) */
  replace(page: CodexPage): void {
    this.remove(page.id);
    // MiniSearch requires vacuum after discard before re-adding same ID
    this.engine.vacuum();
    this.add(page);
  }

  /** Search with field weights and recency boost */
  search(query: string, limit = 10): CodexSearchResult[] {
    const WEEK = 7 * 24 * 60 * 60 * 1000;

    const results = this.engine.search(query, {
      boost: { title: 4, tags: 3, headings: 2, body: 1 },
      prefix: true,
      fuzzy: 0.2,
      boostDocument: (_id: string, _term: string, storedFields?: Record<string, unknown>) => {
        const mtime = (storedFields?.mtime as number) ?? 0;
        const age = Date.now() - mtime;
        return 1 + Math.exp(-age / WEEK);
      },
    });

    return results.slice(0, limit).map((r) => ({
      id: r.id as string,
      title: (r.title as string) ?? '',
      type: (r.type as string) ?? 'entity',
      score: r.score,
      tags: Array.isArray(r.tags) ? r.tags as string[] : [],
      match: r.match,
    }));
  }

  /** Get the number of indexed documents */
  get size(): number {
    return this.engine.documentCount;
  }

  /** Serialize the index to JSON string (for persistence) */
  serialize(): string {
    return JSON.stringify(this.engine);
  }

  /** Load index from a previously serialized JSON string */
  static deserialize(json: string): CodexSearch {
    const instance = new CodexSearch();
    instance.engine = MiniSearch.loadJSON<CodexPage>(json, {
      fields: [...SEARCH_FIELDS],
      storeFields: [...STORED_FIELDS],
      idField: 'id',
      tokenize: (text: string) =>
        text.toLowerCase().split(/[\s\-/_.,:;!?()[\]{}]+/).filter(Boolean),
      processTerm: (term: string) => (term.length > 1 ? term : null),
    });
    return instance;
  }
}
