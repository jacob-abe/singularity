/**
 * @singularity/codex - Knowledge base engine
 *
 * Manages a persistent, searchable collection of markdown files
 * that captures knowledge from AI coding sessions. The engine handles:
 * - Full-text search with field weighting and recency boost
 * - Markdown parsing with frontmatter and wikilink extraction
 * - File watching with debounced incremental re-indexing
 * - Index persistence for fast startup
 */

export { CodexEngine } from './engine';
export { CodexSearch } from './search';
export { CodexCompiler } from './compiler';
export { parsePage, renderPage } from './parser';

export type {
  CodexPage,
  CodexFrontmatter,
  CodexSearchResult,
  CodexStats,
  CodexLogEntry,
  CodexEngineOptions,
} from './types';

export type { SessionCompileData, FileAction, ErrorPattern, ToolUsage } from './prompts/compile';
