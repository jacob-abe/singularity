/**
 * Types for the Singularity Codex knowledge base engine.
 */

/** YAML frontmatter fields for a codex page */
export interface CodexFrontmatter {
  title: string;
  type: 'entity' | 'pattern' | 'decision' | 'session' | 'synthesis';
  created: string;
  updated: string;
  sessions?: string[];
  tags?: string[];
  related?: string[];
}

/** A parsed codex page (markdown file with frontmatter) */
export interface CodexPage {
  /** Relative path from codex root (e.g., "entities/auth-middleware.md") */
  id: string;
  /** Page title from frontmatter or first H1 */
  title: string;
  /** Page type from frontmatter */
  type: CodexFrontmatter['type'];
  /** Tags from frontmatter */
  tags: string[];
  /** All headings concatenated (for search weighting) */
  headings: string;
  /** Full markdown body (without frontmatter) */
  body: string;
  /** File modification time (ms since epoch) */
  mtime: number;
  /** Wikilinks extracted from body: [[target]] */
  wikilinks: string[];
  /** Related pages from frontmatter */
  related: string[];
  /** Session IDs that contributed to this page */
  sessions: string[];
  /** Created date from frontmatter */
  created: string;
  /** Updated date from frontmatter */
  updated: string;
}

/** Search result from MiniSearch */
export interface CodexSearchResult {
  /** Page ID (relative path) */
  id: string;
  /** Page title */
  title: string;
  /** Page type */
  type: string;
  /** Search relevance score */
  score: number;
  /** Tags */
  tags: string[];
  /** Matched terms */
  match: Record<string, string[]>;
}

/** Codex statistics */
export interface CodexStats {
  totalPages: number;
  entityCount: number;
  patternCount: number;
  decisionCount: number;
  sessionCount: number;
  synthesisCount: number;
  totalSizeBytes: number;
  lastCompiled: string | null;
}

/** Log entry in log.md */
export interface CodexLogEntry {
  date: string;
  operation: 'compile' | 'query' | 'lint';
  description: string;
  pagesUpdated?: string[];
  pagesCreated?: string[];
}

/** Options for CodexEngine initialization */
export interface CodexEngineOptions {
  /** Path to the codex directory (e.g., ~/.singularity/codex/<repo>/) */
  codexDir: string;
  /** Whether to watch for file changes and auto-reindex */
  watch?: boolean;
}
